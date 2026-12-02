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

const defaultPrivilegeEdges = (result: AnalyzeResult) =>
  result.graph.edges
    .filter((edge) => edge.reason === "default_privileges_order")
    .map((edge) => [
      edge.from.filePath,
      edge.from.statementIndex,
      edge.to.filePath,
      edge.to.statementIndex,
    ]);

describe("ALTER DEFAULT PRIVILEGES ordering", () => {
  const harness = createTempFixtureHarness("pg-topo-default-privileges-");

  afterAll(async () => {
    await harness.cleanup();
  });

  test("runs before the creates written after it in its schema", async () => {
    const result = await analyzeAndSort([
      [
        "create schema app;",
        "alter default privileges in schema app grant select on tables to anon;",
        "create table app.t (id int);",
      ].join("\n"),
    ]);

    expect(result.ordered.map((node) => node.sql)).toEqual([
      "create schema app;",
      "alter default privileges in schema app grant select on tables to anon;",
      "create table app.t (id int);",
    ]);
    expect(defaultPrivilegeEdges(result)).toEqual([
      ["<input:0>", 1, "<input:0>", 2],
    ]);
  });

  test("stays after the creates written before it", async () => {
    const result = await analyzeAndSort([
      [
        "create schema app;",
        "create table app.before (id int);",
        "alter default privileges in schema app grant select on tables to anon;",
        "create table app.after (id int);",
      ].join("\n"),
    ]);

    expect(positionOf(result, "create table app.before")).toBeLessThan(
      positionOf(result, "alter default privileges"),
    );
    expect(positionOf(result, "alter default privileges")).toBeLessThan(
      positionOf(result, "create table app.after"),
    );
  });

  test("follows file order across files", async () => {
    const root = await harness.createSqlFixture({
      "roles.sql":
        "alter default privileges in schema public revoke execute on functions from public;",
      "schemas/public.sql":
        "create function public.secret() returns int language sql as 'select 1';",
    });
    const result = await analyzeAndSortFromFiles([root]);

    expect(result.ordered.map((node) => node.sql)).toEqual([
      "alter default privileges in schema public revoke execute on functions from public;",
      "create function public.secret() returns int language sql as 'select 1';",
    ]);
  });

  test("without IN SCHEMA covers every schema, and with it only its own", async () => {
    const result = await analyzeAndSort([
      "create schema app;\ncreate schema other;",
      [
        "alter default privileges grant usage on sequences to anon;",
        "alter default privileges in schema app grant select on tables to anon;",
      ].join("\n"),
      [
        "create sequence app.s;",
        "create sequence other.s;",
        "create table other.t (id int);",
      ].join("\n"),
    ]);

    expect(defaultPrivilegeEdges(result)).toEqual([
      ["<input:1>", 0, "<input:2>", 0],
      ["<input:1>", 0, "<input:2>", 1],
      ["<input:1>", 0, "<input:2>", 2],
    ]);
  });

  test("functions also cover procedures and aggregates, and types cover domains", async () => {
    const result = await analyzeAndSort([
      "create schema app;",
      [
        "alter default privileges in schema app grant execute on functions to anon;",
        "alter default privileges in schema app grant usage on types to anon;",
      ].join("\n"),
      [
        "create procedure app.p() language sql as 'select 1';",
        "create function app.add(int, int) returns int language sql as 'select $1 + $2';",
        "create aggregate app.total(int) (sfunc = app.add, stype = int);",
        "create domain app.d as int;",
      ].join("\n"),
    ]);

    const fromFirst = defaultPrivilegeEdges(result).filter(
      ([, fromIndex]) => fromIndex === 0,
    );
    expect(
      fromFirst
        .map(([, , , toIndex]) => toIndex)
        .sort((a, b) => Number(a) - Number(b)),
    ).toEqual([0, 1, 2]);
    expect(positionOf(result, "on types")).toBeLessThan(
      positionOf(result, "create domain app.d"),
    );
  });

  test("on schemas runs before the schemas created after it", async () => {
    const result = await analyzeAndSort([
      "alter default privileges grant usage on schemas to anon;",
      "create schema app;",
    ]);

    expect(result.ordered.map((node) => node.sql)).toEqual([
      "alter default privileges grant usage on schemas to anon;",
      "create schema app;",
    ]);
  });

  test("skips an edge that would close a cycle and warns the default may not apply", async () => {
    const result = await analyzeAndSort([
      [
        "create schema app;",
        "create table app.base (id int);",
        "-- pg-topo:depends_on app.later\nalter default privileges in schema app grant select on tables to anon;",
        "create table app.later (id int);",
      ].join("\n"),
    ]);

    expect(result.diagnostics.some((d) => d.code === "CYCLE_DETECTED")).toBe(
      false,
    );
    const skipped = result.diagnostics.filter(
      (d) => d.code === "CYCLE_EDGE_SKIPPED",
    );
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.message).toContain(
      "the default privileges may not apply to table:app:later",
    );
  });
});
