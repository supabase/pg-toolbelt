import { describe, expect, test } from "bun:test";
import { analyzeAndSort } from "../src/analyze-and-sort";

const setup = [
  "create schema app;",
  "create role r;",
  "create function app.f(int) returns int language sql as 'select 1';",
  "create function app.f(text) returns int language sql as 'select 1';",
  "create function app.f(int[]) returns int language sql as 'select 1';",
  "create function app.v(variadic int[]) returns int language sql as 'select 1';",
  "create type app.t as (a int);",
  "create function app.u(app.t) returns int language sql as 'select 1';",
];

const providersOf = async (statement: string): Promise<string[]> => {
  const result = await analyzeAndSort([...setup, statement]);
  const target = `<input:${setup.length}>`;
  return result.graph.edges
    .filter(
      (edge) =>
        edge.to.filePath === target && edge.objectRef?.kind === "function",
    )
    .map((edge) => setup[Number(/\d+/.exec(edge.from.filePath)![0])]!)
    .sort();
};

// Cases marked `bug` reproduce #715: the reference drops its argument types
// and links to every overload. The fix removes the flag.
describe("function references by signature", () => {
  for (const [statement, provider, bug] of [
    ["grant execute on function app.f(int) to r;", setup[2], true],
    ["revoke execute on function app.f(text) from r;", setup[3], true],
    ["grant execute on function app.f(int[]) to r;", setup[4], true],
    ["comment on function app.f(text) is 'x';", setup[3], true],
    ["alter function app.f(int) owner to r;", setup[2], true],
    ["grant execute on function app.v(variadic int[]) to r;", setup[5], false],
    ["grant execute on function app.v(int[]) to r;", setup[5], false],
    [
      "set search_path = app; grant execute on function app.u(t) to r;",
      setup[7],
      false,
    ],
  ] as const) {
    (bug ? test.failing : test)(
      `${statement} depends on that overload only`,
      async () => {
        expect(await providersOf(statement)).toEqual([provider!]);
      },
    );
  }
});
