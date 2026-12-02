import { describe, expect, test } from "bun:test";
import { analyzeAndSort } from "../src/analyze-and-sort";

const cases = [
  {
    name: "grant on routine naming a function",
    privilege: "grant execute on routine app.f() to r;",
    create: "create function app.f() returns int language sql as 'select 1';",
    createClass: "CREATE_FUNCTION",
    privilegeClass: "GRANT",
  },
  {
    name: "revoke on routine naming a function",
    privilege: "revoke execute on routine app.f() from r;",
    create: "create function app.f() returns int language sql as 'select 1';",
    createClass: "CREATE_FUNCTION",
    privilegeClass: "GRANT",
  },
  {
    name: "grant on routine naming a procedure",
    privilege: "grant execute on routine app.p(int) to r;",
    create: "create procedure app.p(a int) language sql as 'select 1';",
    createClass: "CREATE_PROCEDURE",
    privilegeClass: "GRANT",
  },
  {
    name: "revoke on routine naming a procedure",
    privilege: "revoke execute on routine app.p(int) from r;",
    create: "create procedure app.p(a int) language sql as 'select 1';",
    createClass: "CREATE_PROCEDURE",
    privilegeClass: "GRANT",
  },
  {
    name: "grant on routine naming an aggregate",
    privilege: "grant execute on routine app.agg(int) to r;",
    create:
      "create aggregate app.agg(int) (sfunc = pg_catalog.int4pl, stype = int, initcond = '0');",
    createClass: "CREATE_AGGREGATE",
    privilegeClass: "GRANT",
  },
];

describe("ON ROUTINE privilege references", () => {
  for (const {
    name,
    privilege,
    create,
    createClass,
    privilegeClass,
  } of cases) {
    test(`${name} depends on the routine it names`, async () => {
      const result = await analyzeAndSort([
        privilege,
        "create role r;",
        "create schema app;",
        create,
      ]);

      const classes = result.ordered.map((node) => node.statementClass);
      expect(classes.indexOf(createClass)).toBeGreaterThanOrEqual(0);
      expect(classes.indexOf(privilegeClass)).toBeGreaterThan(
        classes.indexOf(createClass),
      );

      const createNode = result.ordered.find(
        (node) => node.statementClass === createClass,
      );
      const privilegeNode = result.ordered.find(
        (node) => node.statementClass === privilegeClass,
      );
      expect(
        result.graph.edges.some(
          (edge) =>
            edge.reason.startsWith("requires") &&
            edge.from.filePath === createNode?.id.filePath &&
            edge.to.filePath === privilegeNode?.id.filePath &&
            edge.objectRef?.kind === "function" &&
            edge.objectRef.schema === "app",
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
