import { afterAll, describe, expect, test } from "bun:test";
import { analyzeAndSort } from "../src/analyze-and-sort";
import { analyzeAndSortFromFiles } from "../src/from-files";
import type { AnalyzeResult } from "../src/model/types";
import { createTempFixtureHarness } from "./support/temp-fixture";

const positionOf = (result: AnalyzeResult, sqlFragment: string): number => {
  const index = result.ordered.findIndex((node) =>
    node.sql.includes(sqlFragment),
  );
  if (index < 0) {
    throw new Error(`No ordered statement contains '${sqlFragment}'.`);
  }
  return index;
};

const bulkOrderEdges = (result: AnalyzeResult) =>
  result.graph.edges.filter((edge) => edge.reason === "all_in_schema_order");

type BulkCase = {
  name: string;
  create: string;
  perObject: string;
  bulk: string;
};

const BULK_CASES: BulkCase[] = [
  {
    name: "tables",
    create: "create table app.secret (id int);",
    perObject: "revoke all on table app.secret from anon;",
    bulk: "grant select on all tables in schema app to anon;",
  },
  {
    name: "sequences",
    create: "create sequence app.secret_seq;",
    perObject: "revoke all on sequence app.secret_seq from anon;",
    bulk: "grant usage on all sequences in schema app to anon;",
  },
  {
    name: "functions",
    create:
      "create function app.secret() returns int language sql as 'select 1';",
    perObject: "revoke all on function app.secret() from public, anon;",
    bulk: "grant execute on all functions in schema app to anon;",
  },
  {
    name: "functions, revoked on routine",
    create:
      "create function app.secret() returns int language sql as 'select 1';",
    perObject: "revoke all on routine app.secret() from public, anon;",
    bulk: "grant execute on all functions in schema app to anon;",
  },
  {
    name: "procedures",
    create: "create procedure app.secret() language sql as 'select 1';",
    perObject: "revoke all on procedure app.secret() from public, anon;",
    bulk: "grant execute on all procedures in schema app to anon;",
  },
  {
    name: "routines",
    create:
      "create function app.secret() returns int language sql as 'select 1';",
    perObject: "revoke all on function app.secret() from public, anon;",
    bulk: "grant execute on all routines in schema app to anon;",
  },
  {
    name: "routines, revoked on routine",
    create: "create procedure app.secret() language sql as 'select 1';",
    perObject: "revoke all on routine app.secret() from public, anon;",
    bulk: "grant execute on all routines in schema app to anon;",
  },
];

describe("ON ALL … IN SCHEMA ordering", () => {
  const harness = createTempFixtureHarness("pg-topo-bulk-privilege-");

  afterAll(async () => {
    await harness.cleanup();
  });

  for (const bulkCase of BULK_CASES) {
    describe(`grant on all ${bulkCase.name}`, () => {
      const objectFile = `${bulkCase.create}\n${bulkCase.perObject}`;
      const inputOrders: [string, string[]][] = [
        ["object file first", [objectFile, bulkCase.bulk]],
        ["bulk file first", [bulkCase.bulk, objectFile]],
      ];

      for (const [label, files] of inputOrders) {
        test(`orders the bulk grant between the create and the per-object revoke (${label})`, async () => {
          const result = await analyzeAndSort(["create schema app;", ...files]);

          const create = positionOf(result, bulkCase.create);
          const bulk = positionOf(result, bulkCase.bulk);
          const perObject = positionOf(result, bulkCase.perObject);
          expect(create).toBeLessThan(bulk);
          expect(bulk).toBeLessThan(perObject);
        });
      }

      test("links the create and the per-object revoke to the bulk grant", async () => {
        const result = await analyzeAndSort([
          "create schema app;",
          objectFile,
          bulkCase.bulk,
        ]);

        const edges = bulkOrderEdges(result).map((edge) => [
          edge.from.filePath,
          edge.from.statementIndex,
          edge.to.filePath,
          edge.to.statementIndex,
        ]);
        expect(edges).toEqual([
          ["<input:1>", 0, "<input:2>", 0],
          ["<input:2>", 0, "<input:1>", 1],
        ]);
      });
    });
  }

  test("a bulk revoke follows the creates and keeps its written order against per-object grants", async () => {
    const result = await analyzeAndSort([
      "create schema app;",
      [
        "create table app.t (id int);",
        "grant select on table app.t to anon;",
        "revoke all on all tables in schema app from anon;",
      ].join("\n"),
    ]);

    expect(result.ordered.map((node) => node.sql)).toEqual([
      "create schema app;",
      "create table app.t (id int);",
      "grant select on table app.t to anon;",
      "revoke all on all tables in schema app from anon;",
    ]);
    expect(
      bulkOrderEdges(result).map((edge) => [
        edge.from.statementIndex,
        edge.to.statementIndex,
      ]),
    ).toEqual([
      [0, 2],
      [1, 2],
    ]);
  });

  test("an unrelated bulk grant does not move a per-object grant past a bulk revoke", async () => {
    const result = await analyzeAndSort([
      [
        "create table public.t (id int);",
        "grant select on public.t to authenticated;",
        "revoke all on all tables in schema public from authenticated;",
      ].join("\n"),
      "create schema other;\ngrant select on all tables in schema other to anon;",
    ]);

    expect(
      positionOf(result, "grant select on public.t to authenticated"),
    ).toBeLessThan(positionOf(result, "revoke all on all tables"));
  });

  test("a bulk grant, then a per-object grant, then a bulk revoke on the same schema leaves the revoke last", async () => {
    const result = await analyzeAndSort([
      [
        "create table public.t (id int);",
        "grant select on public.t to authenticated;",
        "revoke all on all tables in schema public from authenticated;",
      ].join("\n"),
      "grant select on all tables in schema public to authenticated;",
    ]);

    expect(result.ordered.map((node) => node.sql)).toEqual([
      "create table public.t (id int);",
      "grant select on all tables in schema public to authenticated;",
      "grant select on public.t to authenticated;",
      "revoke all on all tables in schema public from authenticated;",
    ]);
    expect(
      result.diagnostics.filter((d) => d.code === "CYCLE_EDGE_SKIPPED"),
    ).toEqual([]);
  });

  test("bulk statements on the same target follow the first one instead of every create", async () => {
    const result = await analyzeAndSort([
      "create schema app;",
      "create table app.a (id int);\ncreate table app.b (id int);",
      [
        "grant select on all tables in schema app to anon;",
        "grant select on all tables in schema app to authenticated;",
        "revoke all on all tables in schema app from public;",
      ].join("\n"),
    ]);

    expect(
      bulkOrderEdges(result).map((edge) => [
        edge.from.filePath,
        edge.from.statementIndex,
        edge.to.filePath,
        edge.to.statementIndex,
      ]),
    ).toEqual([
      ["<input:1>", 0, "<input:2>", 0],
      ["<input:1>", 1, "<input:2>", 0],
      ["<input:2>", 0, "<input:2>", 1],
      ["<input:2>", 0, "<input:2>", 2],
    ]);
  });

  test("the reported repro keeps public.secret() revoked whatever the file names", async () => {
    const secret = [
      "create function public.secret() returns int language sql as 'select 1';",
      "revoke all on function public.secret() from public, anon, authenticated;",
    ].join("\n");
    const bulk =
      "grant execute on all functions in schema public to authenticated;";

    for (const [secretPath, bulkPath] of [
      ["public/secret.sql", "roles.sql"],
      ["roles/secret.sql", "public.sql"],
    ]) {
      const root = await harness.createSqlFixture({
        [secretPath as string]: secret,
        [bulkPath as string]: bulk,
      });
      const result = await analyzeAndSortFromFiles([root]);

      expect(result.ordered.map((node) => node.sql)).toEqual([
        "create function public.secret() returns int language sql as 'select 1';",
        bulk,
        "revoke all on function public.secret() from public, anon, authenticated;",
      ]);
    }
  });

  test("a per-object revoke on an unqualified name under set search_path follows the bulk grant", async () => {
    const result = await analyzeAndSort([
      "create schema app;",
      [
        "set search_path = app;",
        "create function secret() returns int language sql as 'select 1';",
        "revoke all on function secret() from anon;",
      ].join("\n"),
      "grant execute on all functions in schema app to anon;",
    ]);

    expect(positionOf(result, "grant execute on all functions")).toBeLessThan(
      positionOf(result, "revoke all on function secret()"),
    );
  });

  test("orders per-object statements on the same family in any schema, and ignores other families", async () => {
    const result = await analyzeAndSort([
      "create schema app;\ncreate schema other;",
      [
        "create table other.t (id int);",
        "revoke all on table other.t from anon;",
        "create function app.f() returns int language sql as 'select 1';",
        "revoke all on function app.f() from anon;",
      ].join("\n"),
      "grant select on all tables in schema app to anon;",
    ]);

    expect(
      bulkOrderEdges(result).map((edge) => [
        edge.from.filePath,
        edge.from.statementIndex,
        edge.to.filePath,
        edge.to.statementIndex,
      ]),
    ).toEqual([["<input:2>", 0, "<input:1>", 1]]);
  });

  test("a bulk grant on several schemas follows the creates in each", async () => {
    const result = await analyzeAndSort([
      "create schema app;\ncreate schema other;",
      "create table app.a (id int);\ncreate table other.b (id int);",
      "grant select on all tables in schema app, other to anon;",
    ]);

    expect(
      bulkOrderEdges(result).map((edge) => edge.objectRef?.schema),
    ).toEqual(["app", "other"]);
  });

  test("a bulk grant on a quoted schema follows the creates in it", async () => {
    const result = await analyzeAndSort([
      'create schema "My App";',
      'create table "My App".t (id int);',
      'grant select on all tables in schema "My App" to anon;',
    ]);

    expect(
      bulkOrderEdges(result).map((edge) => edge.objectRef?.schema),
    ).toEqual(["My App"]);
  });

  test("bulk tables also follow views and materialized views in the schema", async () => {
    const result = await analyzeAndSort([
      "create schema app;",
      [
        "create view app.v as select 1 as id;",
        "create materialized view app.mv as select 1 as id;",
      ].join("\n"),
      "grant select on all tables in schema app to anon;",
    ]);

    expect(
      bulkOrderEdges(result).map((edge) => edge.from.statementIndex),
    ).toEqual([0, 1]);
  });

  test("bulk functions also follow aggregates, and bulk procedures ignore functions", async () => {
    const result = await analyzeAndSort([
      "create schema app;",
      [
        "create function app.add(int, int) returns int language sql as 'select $1 + $2';",
        "create aggregate app.total(int) (sfunc = app.add, stype = int);",
      ].join("\n"),
      "grant execute on all functions in schema app to anon;",
      "grant execute on all procedures in schema app to anon;",
    ]);

    const edges = bulkOrderEdges(result).map((edge) => [
      edge.from.filePath,
      edge.from.statementIndex,
      edge.to.filePath,
    ]);
    expect(edges).toEqual([
      ["<input:1>", 0, "<input:2>"],
      ["<input:1>", 1, "<input:2>"],
    ]);
  });

  test("bulk sequences follow tables in the schema, which can own serial sequences", async () => {
    const result = await analyzeAndSort([
      "create schema app;",
      "create table app.t (id serial);",
      "grant usage on all sequences in schema app to anon;",
    ]);

    expect(bulkOrderEdges(result)).toHaveLength(1);
  });

  test("a bulk statement stays after objects left in a cycle", async () => {
    const result = await analyzeAndSort([
      "create schema app;",
      "create view app.a as select * from app.b;\ncreate view app.b as select * from app.a;",
      "grant select on all tables in schema app to anon;",
    ]);

    expect(result.diagnostics.some((d) => d.code === "CYCLE_DETECTED")).toBe(
      true,
    );
    const bulk = positionOf(result, "grant select on all tables");
    expect(positionOf(result, "create view app.a")).toBeLessThan(bulk);
    expect(positionOf(result, "create view app.b")).toBeLessThan(bulk);
  });

  test("skips a create edge that would close a cycle and keeps the revoke after the bulk grant", async () => {
    const result = await analyzeAndSort([
      "create schema app;",
      [
        "create function app.f() returns int language sql as 'select 1';",
        "-- pg-topo:provides table:app.marker\nrevoke all on function app.f() from anon;",
        "-- pg-topo:depends_on app.marker\ncreate function app.g() returns int language sql as 'select 2';",
      ].join("\n"),
      "grant execute on all functions in schema app to anon;",
    ]);

    expect(result.diagnostics.some((d) => d.code === "CYCLE_DETECTED")).toBe(
      false,
    );
    const skipped = result.diagnostics.filter(
      (d) => d.code === "CYCLE_EDGE_SKIPPED",
    );
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.statementId).toMatchObject({
      filePath: "<input:2>",
      statementIndex: 0,
    });
    expect(skipped[0]?.details?.producerStatementId).toMatchObject({
      filePath: "<input:1>",
      statementIndex: 2,
    });
    expect(skipped[0]?.message).toContain("create function app.g()");
    expect(skipped[0]?.message).not.toContain("pg-topo:");
    expect(positionOf(result, "grant execute on all functions")).toBeLessThan(
      positionOf(result, "revoke all on function app.f()"),
    );
  });

  test("skips a written-order edge that would close a cycle and warns the bulk revoke may not cover the object", async () => {
    const result = await analyzeAndSort([
      "create schema app;",
      [
        "create table app.t (id int);",
        "-- pg-topo:depends_on app.marker\ngrant select on table app.t to anon;",
        "-- pg-topo:provides table:app.marker\nrevoke all on all tables in schema app from anon;",
      ].join("\n"),
    ]);

    expect(result.diagnostics.some((d) => d.code === "CYCLE_DETECTED")).toBe(
      false,
    );
    const skipped = result.diagnostics.filter(
      (d) => d.code === "CYCLE_EDGE_SKIPPED",
    );
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.message).toContain("may not cover table:app:t");
  });

  test("skips a per-object edge that would close a cycle and warns the object may be re-opened", async () => {
    const result = await analyzeAndSort([
      "create schema app;",
      [
        "create function app.f() returns int language sql as 'select 1';",
        "-- pg-topo:provides table:app.marker\nrevoke all on function app.f() from anon;",
      ].join("\n"),
      "-- pg-topo:depends_on app.marker\ngrant execute on all functions in schema app to anon;",
    ]);

    expect(result.diagnostics.some((d) => d.code === "CYCLE_DETECTED")).toBe(
      false,
    );
    const skipped = result.diagnostics.filter(
      (d) => d.code === "CYCLE_EDGE_SKIPPED",
    );
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.statementId).toMatchObject({
      filePath: "<input:1>",
      statementIndex: 1,
    });
    expect(skipped[0]?.details?.producerStatementId).toMatchObject({
      filePath: "<input:2>",
      statementIndex: 0,
    });
    expect(skipped[0]?.message).toContain("may re-open function:app:f");
    expect(skipped[0]?.message).not.toContain("pg-topo:");
  });
});
