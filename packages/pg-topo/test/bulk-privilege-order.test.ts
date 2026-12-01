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
  kind: string;
  create: string;
  perObject: string;
  bulk: string;
};

const BULK_CASES: BulkCase[] = [
  {
    kind: "tables",
    create: "create table app.secret (id int);",
    perObject: "revoke all on table app.secret from anon;",
    bulk: "grant select on all tables in schema app to anon;",
  },
  {
    kind: "sequences",
    create: "create sequence app.secret_seq;",
    perObject: "revoke all on sequence app.secret_seq from anon;",
    bulk: "grant usage on all sequences in schema app to anon;",
  },
  {
    kind: "functions",
    create:
      "create function app.secret() returns int language sql as 'select 1';",
    perObject: "revoke all on function app.secret() from public, anon;",
    bulk: "grant execute on all functions in schema app to anon;",
  },
  {
    kind: "procedures",
    create: "create procedure app.secret() language sql as 'select 1';",
    perObject: "revoke all on procedure app.secret() from public, anon;",
    bulk: "grant execute on all procedures in schema app to anon;",
  },
  {
    kind: "routines",
    create:
      "create function app.secret() returns int language sql as 'select 1';",
    perObject: "revoke all on function app.secret() from public, anon;",
    bulk: "grant execute on all routines in schema app to anon;",
  },
];

describe("ON ALL … IN SCHEMA ordering", () => {
  const harness = createTempFixtureHarness("pg-topo-bulk-privilege-");

  afterAll(async () => {
    await harness.cleanup();
  });

  for (const bulkCase of BULK_CASES) {
    describe(`on all ${bulkCase.kind}`, () => {
      const objectFile = `${bulkCase.create}\n${bulkCase.perObject}`;
      const inputOrders: [string, string[]][] = [
        ["object file first", [objectFile, bulkCase.bulk]],
        ["bulk file first", [bulkCase.bulk, objectFile]],
      ];

      for (const [label, files] of inputOrders) {
        test(`orders the bulk statement between the create and the per-object revoke (${label})`, async () => {
          const result = await analyzeAndSort(["create schema app;", ...files]);

          const create = positionOf(result, bulkCase.create);
          const bulk = positionOf(result, bulkCase.bulk);
          const perObject = positionOf(result, bulkCase.perObject);
          expect(create).toBeLessThan(bulk);
          expect(bulk).toBeLessThan(perObject);
        });
      }

      test("links the create and the per-object statement to the bulk statement", async () => {
        const result = await analyzeAndSort([
          "create schema app;",
          objectFile,
          bulkCase.bulk,
        ]);

        const pairs = bulkOrderEdges(result).map((edge) => [
          edge.from.statementIndex,
          edge.to.statementIndex,
        ]);
        expect(pairs).toEqual([
          [0, 0],
          [0, 1],
        ]);
      });
    });
  }

  test("a per-object grant still wins over a bulk revoke in a later file", async () => {
    const result = await analyzeAndSort([
      "create schema app;",
      "create table app.a (id int);\ngrant select on table app.a to anon;",
      "revoke all on all tables in schema app from anon;",
    ]);

    expect(
      positionOf(result, "revoke all on all tables in schema app"),
    ).toBeLessThan(positionOf(result, "grant select on table app.a"));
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

  test("a per-object statement with an unqualified name follows the bulk statement for its producer's schema", async () => {
    const result = await analyzeAndSort([
      "create function public.secret() returns int language sql as 'select 1';\nrevoke all on function secret() from anon;",
      "grant execute on all functions in schema public to anon;",
    ]);

    expect(positionOf(result, "grant execute on all functions")).toBeLessThan(
      positionOf(result, "revoke all on function secret()"),
    );
  });

  test("ignores objects in other schemas and other object families", async () => {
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

    expect(bulkOrderEdges(result)).toEqual([]);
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

  test("skips an ordering edge that would close a cycle and reports it", async () => {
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
    expect(
      result.diagnostics.filter((d) => d.code === "CYCLE_EDGE_SKIPPED"),
    ).toHaveLength(1);
  });
});
