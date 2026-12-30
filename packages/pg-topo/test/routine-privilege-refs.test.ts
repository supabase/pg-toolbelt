import { describe, expect, test } from "bun:test";
import { analyzeAndSort } from "../src/analyze-and-sort";

const cases = [
  {
    name: "grant on routine naming a function",
    routine: "f",
    privilege: "grant execute on routine app.f() to r;",
    create: "create function app.f() returns int language sql as 'select 1';",
  },
  {
    name: "revoke on routine naming a function",
    routine: "f",
    privilege: "revoke execute on routine app.f() from r;",
    create: "create function app.f() returns int language sql as 'select 1';",
  },
  {
    name: "grant on routine naming a procedure",
    routine: "p",
    privilege: "grant execute on routine app.p(int) to r;",
    create: "create procedure app.p(a int) language sql as 'select 1';",
  },
  {
    name: "revoke on routine naming a procedure",
    routine: "p",
    privilege: "revoke execute on routine app.p(int) from r;",
    create: "create procedure app.p(a int) language sql as 'select 1';",
  },
  {
    name: "grant on routine naming an aggregate",
    routine: "agg",
    privilege: "grant execute on routine app.agg(int) to r;",
    create:
      "create aggregate app.agg(int) (sfunc = pg_catalog.int4pl, stype = int, initcond = '0');",
  },
];

describe("ON ROUTINE privilege references", () => {
  for (const { name, routine, privilege, create } of cases) {
    test(`${name} depends on the routine it names`, async () => {
      const result = await analyzeAndSort([
        privilege,
        "create role r;",
        "create schema app;",
        create,
      ]);

      const privilegeNode = result.ordered.find(
        (node) => node.id.filePath === "<input:0>",
      );
      const createNode = result.ordered.find(
        (node) => node.id.filePath === "<input:3>",
      );
      expect(privilegeNode).toBeDefined();
      expect(createNode).toBeDefined();
      expect(result.ordered.indexOf(privilegeNode!)).toBeGreaterThan(
        result.ordered.indexOf(createNode!),
      );

      expect(
        result.graph.edges.some(
          (edge) =>
            edge.reason.startsWith("requires") &&
            edge.from.filePath === createNode?.id.filePath &&
            edge.to.filePath === privilegeNode?.id.filePath &&
            edge.objectRef?.kind === "function" &&
            edge.objectRef.schema === "app" &&
            edge.objectRef.name === routine,
        ),
      ).toBe(true);
      expect(
        result.diagnostics.filter(
          (diagnostic) => diagnostic.code === "UNRESOLVED_DEPENDENCY",
        ),
      ).toEqual([]);
    });
  }
});
