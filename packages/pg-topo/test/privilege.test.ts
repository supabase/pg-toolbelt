import { describe, expect, test } from "bun:test";
import { analyzeAndSort } from "../src/analyze-and-sort";
import { validateWithPostgres } from "./support/postgres/postgres-validator";

describe("StatementNode.privilege", () => {
  test("hosted dump REVOKE ALL then GRANT SELECT on public for postgres → anon", async () => {
    const result = await analyzeAndSort([
      `ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON TABLES FROM anon;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT SELECT ON TABLES TO anon;`,
    ]);

    expect(result.ordered).toHaveLength(2);
    expect(result.ordered.map((node) => node.statementClass)).toEqual([
      "ALTER_DEFAULT_PRIVILEGES",
      "ALTER_DEFAULT_PRIVILEGES",
    ]);

    const revoke = result.ordered[0]?.privilege;
    const grant = result.ordered[1]?.privilege;
    expect(revoke).toEqual({
      kind: "alter_default_privileges",
      isGrant: false,
      grantors: ["postgres"],
      schemas: ["public"],
      grantees: ["anon"],
      objectKind: "tables",
      privileges: "all",
    });
    expect(grant).toEqual({
      kind: "alter_default_privileges",
      isGrant: true,
      grantors: ["postgres"],
      schemas: ["public"],
      grantees: ["anon"],
      objectKind: "tables",
      privileges: ["select"],
    });
  });

  test("REVOKE-only default ACL fills isGrant false with the same roles and schema", async () => {
    const result = await analyzeAndSort([
      `ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE SELECT ON TABLES FROM anon;`,
    ]);

    expect(result.ordered).toHaveLength(1);
    expect(result.ordered[0]?.statementClass).toBe("ALTER_DEFAULT_PRIVILEGES");
    expect(result.ordered[0]?.privilege).toEqual({
      kind: "alter_default_privileges",
      isGrant: false,
      grantors: ["postgres"],
      schemas: ["public"],
      grantees: ["anon"],
      objectKind: "tables",
      privileges: ["select"],
    });
  });

  test("a parsed REVOKE is classified REVOKE and keeps its written order against GRANT", async () => {
    const sql = [
      "create table public.t (id int);",
      "revoke all on table public.t from anon;",
      "grant select on table public.t to anon;",
      "revoke insert on table public.t from anon;",
    ];
    const result = await analyzeAndSort([sql.join("\n")]);

    expect(
      result.ordered.map((node) => [node.sql, node.statementClass]),
    ).toEqual([
      [sql[0], "CREATE_TABLE"],
      [sql[1], "REVOKE"],
      [sql[2], "GRANT"],
      [sql[3], "REVOKE"],
    ]);
  });

  test("GrantStmt GRANT and REVOKE on a table fill kind and grantees", async () => {
    const result = await analyzeAndSort([
      `GRANT SELECT ON TABLE public.t TO anon;
REVOKE UPDATE ON TABLE public.t FROM app_reader;`,
    ]);

    expect(result.ordered).toHaveLength(2);
    expect(result.ordered[0]?.privilege).toEqual({
      kind: "grant",
      isGrant: true,
      grantors: [],
      schemas: [],
      grantees: ["anon"],
      objectKind: "tables",
      privileges: ["select"],
    });
    expect(result.ordered[1]?.privilege).toEqual({
      kind: "revoke",
      isGrant: false,
      grantors: [],
      schemas: [],
      grantees: ["app_reader"],
      objectKind: "tables",
      privileges: ["update"],
    });
  });

  test("quoted identifiers and PUBLIC grantee match role ObjectRef names", async () => {
    const quoted = await analyzeAndSort([
      `ALTER DEFAULT PRIVILEGES FOR ROLE "Postgres" IN SCHEMA "Public"
  GRANT SELECT ON TABLES TO "Anon";`,
    ]);
    expect(quoted.ordered[0]?.privilege).toEqual({
      kind: "alter_default_privileges",
      isGrant: true,
      grantors: ["Postgres"],
      schemas: ["Public"],
      grantees: ["Anon"],
      objectKind: "tables",
      privileges: ["select"],
    });

    const pub = await analyzeAndSort([
      `GRANT SELECT ON TABLE public."Users" TO PUBLIC;`,
    ]);
    expect(pub.ordered[0]?.privilege?.grantees).toEqual(["public"]);
    const publicRequire = pub.ordered[0]?.requires.find(
      (ref) => ref.kind === "role" && ref.name === "public",
    );
    expect(publicRequire?.name).toBe(pub.ordered[0]?.privilege?.grantees[0]);
  });

  test("missing IN SCHEMA yields an empty schemas list", async () => {
    const result = await analyzeAndSort([
      `ALTER DEFAULT PRIVILEGES FOR ROLE postgres
  REVOKE ALL ON TABLES FROM anon;`,
    ]);

    expect(result.ordered[0]?.privilege).toEqual({
      kind: "alter_default_privileges",
      isGrant: false,
      grantors: ["postgres"],
      schemas: [],
      grantees: ["anon"],
      objectKind: "tables",
      privileges: "all",
    });
  });

  test("file-header comment does not prevent AST privilege extraction", async () => {
    const result = await analyzeAndSort([
      `-- write revoke SQL
alter default privileges for role postgres in schema public
  revoke select on tables from anon;`,
    ]);

    expect(result.ordered).toHaveLength(1);
    expect(result.ordered[0]?.statementClass).toBe("ALTER_DEFAULT_PRIVILEGES");
    expect(result.ordered[0]?.privilege).toEqual({
      kind: "alter_default_privileges",
      isGrant: false,
      grantors: ["postgres"],
      schemas: ["public"],
      grantees: ["anon"],
      objectKind: "tables",
      privileges: ["select"],
    });
  });

  test("does not attach privilege to non-ACL statements", async () => {
    const result = await analyzeAndSort(["create table public.t(id int);"]);
    expect(result.ordered[0]?.privilege).toBeUndefined();
  });

  test("keeps graph requires separate from the privilege payload", async () => {
    const result = await analyzeAndSort([
      `ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT SELECT ON TABLES TO anon;`,
    ]);
    const node = result.ordered[0];
    expect(node?.privilege?.grantors).toEqual(["postgres"]);
    expect(
      node?.requires.some(
        (ref) => ref.kind === "role" && ref.name === "postgres",
      ),
    ).toBe(true);
    expect(
      node?.requires.some(
        (ref) => ref.kind === "schema" && ref.name === "public",
      ),
    ).toBe(true);
    expect(node?.provides).toEqual([]);
  });
});

describe("GRANT / REVOKE ON ALL … IN SCHEMA", () => {
  const inputIndex = (id: { filePath: string }) =>
    id.filePath.replace(/\D/g, "");
  const bulkGrant = {
    kind: "grant",
    isGrant: true,
    grantors: [],
    schemas: ["app"],
    grantees: ["anon"],
    objectKind: "tables",
    privileges: ["select"],
    allInSchema: true,
  };
  const cases = [
    {
      name: "grant listed before its schemas requires each of them",
      sql: [
        "grant select on all tables in schema app, other to authenticated;",
        "create schema app;",
        "create schema other;",
      ],
      requires: ["schema:app", "schema:other", "role:authenticated"],
      edges: ["1 -> 0", "2 -> 0"],
      privilege: {
        ...bulkGrant,
        schemas: ["app", "other"],
        grantees: ["authenticated"],
      },
    },
    {
      name: "revoke on all routines keeps a quoted schema name",
      sql: [
        'create schema "App";',
        'revoke all on all routines in schema "App" from anon;',
      ],
      requires: ["schema:App", "role:anon"],
      edges: ["0 -> 1"],
      privilege: {
        ...bulkGrant,
        kind: "revoke",
        isGrant: false,
        schemas: ["App"],
        objectKind: "routines",
        privileges: "all",
      },
    },
    {
      name: "in schema public needs no table named public",
      sql: ["grant select on all tables in schema public to anon;"],
      requires: ["schema:public", "role:anon"],
      edges: [],
      privilege: { ...bulkGrant, schemas: ["public"] },
    },
    {
      name: "a per-object grant on a schema keeps schemas empty",
      sql: ["create schema app;", "grant usage on schema app to anon;"],
      requires: ["schema:app", "role:anon"],
      edges: ["0 -> 1"],
      privilege: {
        kind: "grant",
        isGrant: true,
        grantors: [],
        schemas: [],
        grantees: ["anon"],
        objectKind: "schemas",
        privileges: ["usage"],
      },
    },
    ...["functions", "procedures", "routines", "sequences"].map(
      (objectKind) => ({
        name: `on all ${objectKind} warns when its schema is missing`,
        sql: [`grant all on all ${objectKind} in schema app to anon;`],
        requires: ["schema:app", "role:anon"],
        edges: [],
        diagnostics: [{ code: "UNRESOLVED_DEPENDENCY", key: "schema::app:" }],
        privilege: { ...bulkGrant, objectKind, privileges: "all" },
      }),
    ),
  ];

  for (const { name, sql, diagnostics = [], ...expected } of cases) {
    test(name, async () => {
      const result = await analyzeAndSort(sql);
      const node = result.ordered.find((n) => n.privilege);
      expect({
        diagnostics: result.diagnostics.map(({ code, details }) => ({
          code,
          key: details?.requiredObjectKey,
        })),
        requires: node?.requires.map((ref) => `${ref.kind}:${ref.name}`),
        edges: result.graph.edges.map(
          (edge) => `${inputIndex(edge.from)} -> ${inputIndex(edge.to)}`,
        ),
        privilege: node?.privilege,
      }).toEqual({ diagnostics, ...expected });
    });
  }
});

describe("privilege statements in the cycle fallback", () => {
  // sql functions that call each other: a cycle Postgres accepts only with
  // check_function_bodies off (as in a pg_dump script).
  const isEven =
    "create function app.is_even(n int) returns bool language sql as $$ select n = 0 or app.is_odd(n - 1) $$;";
  const isOdd =
    "create function app.is_odd(n int) returns bool language sql as $$ select n <> 0 and app.is_even(n - 1) $$;";
  const cycle = ["create schema app;", isEven, isOdd];
  const cases = [
    {
      name: "revoke and grant on all functions follow the cyclic functions",
      sql: [
        ...cycle,
        "revoke execute on all functions in schema app from public;",
        "grant execute on all functions in schema app to anon;",
      ],
      order: [0, 1, 2, 3, 4],
    },
    {
      name: "a bulk grant then a per-table revoke follow a view on the cycle",
      sql: [
        ...cycle,
        "create table app.t(id int);",
        "create view app.v as select app.is_even(2) as e;",
        "grant select on all tables in schema app to anon;",
        "revoke select on app.t from anon;",
      ],
      order: [0, 3, 1, 2, 4, 5, 6],
    },
    {
      name: "a bulk revoke then a per-function grant keep their order",
      sql: [
        ...cycle,
        "revoke execute on all functions in schema app from public;",
        "grant execute on function app.is_even(int) to public;",
      ],
      order: [0, 1, 2, 3, 4],
    },
    {
      name: "a per-function grant then a bulk revoke keep their order",
      sql: [
        ...cycle,
        "grant execute on function app.is_even(int) to authenticated;",
        "revoke execute on all functions in schema app from authenticated;",
      ],
      order: [0, 1, 2, 3, 4],
    },
    {
      name: "with ten or more inputs a revoke still follows its bulk grant",
      sql: [
        ...cycle,
        "grant execute on all functions in schema app to anon;",
        ...[1, 2, 3, 4, 5, 6].map((n) => `create table app.t${n}(id int);`),
        "revoke execute on function app.is_odd(int) from anon;",
      ],
      order: [0, 4, 5, 6, 7, 8, 9, 1, 2, 3, 10],
    },
    {
      name: "default privileges written after the functions stay after them",
      sql: [
        ...cycle,
        "alter default privileges in schema app grant execute on functions to anon;",
        "grant execute on all functions in schema app to anon;",
      ],
      order: [0, 1, 2, 3, 4],
    },
    {
      name: "default privileges written before the functions stay ahead of them",
      sql: [
        cycle[0],
        "alter default privileges in schema app grant execute on functions to anon;",
        cycle[1],
        cycle[2],
        "grant execute on all functions in schema app to anon;",
      ],
      order: [0, 1, 2, 3, 4],
    },
    {
      name: "a comment in the privileges phase is not moved",
      sql: [...cycle, "comment on schema app is 'x';"],
      order: [0, 3, 1, 2],
    },
    {
      name: "input without a cycle keeps its order",
      sql: [
        "create schema app;",
        "create table app.t(id int);",
        "grant select on app.t to anon;",
        "-- pg-topo:provides table:app.marker\ngrant select on app.t to authenticated;",
        "-- pg-topo:requires table:app.marker\ncomment on table app.t is 'x';",
      ],
      order: [0, 1, 2, 3, 4],
      cycle: false,
    },
    {
      name: "a bulk grant stays before a per-table revoke that cannot move",
      sql: [
        "create schema app;",
        "create table app.t(id int);",
        cycle[1],
        cycle[2],
        "grant select on all tables in schema app to anon;",
        "-- pg-topo:provides table:app.marker\nrevoke select on app.t from anon;",
        "-- pg-topo:requires table:app.marker\ncreate view app.v as select app.is_even(2) as e;",
      ],
      order: [0, 1, 4, 5, 2, 3, 6],
    },
    {
      name: "a revoke on all functions follows past a pinned per-table revoke",
      sql: [
        "create schema app;",
        "create table app.t(id int);",
        cycle[1],
        cycle[2],
        "revoke execute on all functions in schema app from public;",
        "-- pg-topo:provides table:app.marker\nrevoke select on app.t from anon;",
        "-- pg-topo:requires table:app.marker\ncreate view app.v as select app.is_even(2) as e;",
      ],
      order: [0, 1, 5, 2, 3, 6, 4],
    },
    {
      name: "a grant annotated into the bootstrap phase still follows the functions it reaches",
      sql: [
        ...cycle,
        "-- pg-topo:phase bootstrap\ngrant execute on all functions in schema app to anon;",
      ],
      order: [0, 1, 2, 3],
    },
    {
      name: "a grant that provides what a view requires stays before it",
      sql: [
        ...cycle,
        "-- pg-topo:provides table:app.marker\ngrant execute on all functions in schema app to anon;",
        "-- pg-topo:requires table:app.marker\ncreate view app.w as select 1 as x;",
      ],
      order: [0, 1, 2, 3, 4],
    },
    ...[
      [
        "sequence revoke holds a bulk table grant",
        "create sequence app.s;",
        "grant select on all tables in schema app to anon;",
        "revoke usage on sequence app.s from anon;",
      ],
      [
        "procedure revoke keeps its written order after a revoke on all functions",
        "create procedure app.p() language sql as $$ select 1 $$;",
        "revoke execute on all functions in schema app from public;",
        "revoke execute on procedure app.p() from anon;",
      ],
      [
        "domain revoke holds a type grant",
        "create domain app.d as int;",
        "grant usage on type app.d to anon;",
        "revoke usage on domain app.d from anon;",
      ],
      [
        "schema grant does not hold a revoke on all functions before the functions",
        "create table app.t(id int);",
        "revoke execute on all functions in schema app from public;",
        "grant usage on schema app to anon;",
      ],
    ].map(([name, object, movable, pinned]) => ({
      name: `a pinned ${name}`,
      sql: [
        "create schema app;",
        object,
        cycle[1],
        cycle[2],
        movable,
        `-- pg-topo:provides table:app.marker\n${pinned}`,
        "-- pg-topo:requires table:app.marker\ncreate view app.v as select app.is_even(2) as e;",
      ],
      order: pinned?.includes("on procedure")
        ? [0, 1, 2, 3, 4, 5, 6]
        : movable?.includes("on all functions")
          ? [0, 1, 5, 2, 3, 6, 4]
          : [0, 1, 4, 5, 2, 3, 6],
    })),
  ];

  for (const { name, sql, order, cycle = true } of cases) {
    test(name, async () => {
      const result = await analyzeAndSort(sql);
      expect({
        ordered: result.ordered.map((node) => node.sql),
        cycle: result.diagnostics.some(({ code }) => code === "CYCLE_DETECTED"),
      }).toEqual({ ordered: order.map((index) => sql[index]), cycle });
    });
  }
});

describe("plpgsql body references", () => {
  // Postgres resolves a plpgsql body only when the routine runs.
  const cases = [
    {
      name: "plpgsql functions that call each other are not a cycle",
      sql: [
        "create schema app;",
        "create function app.is_even(n int) returns bool language plpgsql as $$ begin return n = 0 or app.is_odd(n - 1); end $$;",
        "create function app.is_odd(n int) returns bool language plpgsql as $$ begin return n <> 0 and app.is_even(n - 1); end $$;",
        "revoke execute on all functions in schema app from public;",
      ],
      order: [0, 1, 2, 3],
    },
    {
      name: "a column default calls a plpgsql function that reads the table",
      sql: [
        "create schema app;",
        "create function app.next_code() returns int language plpgsql as $$ begin return (select count(*) + 1 from app.codes); end $$;",
        "create table app.codes(code int default app.next_code());",
        "grant select on all tables in schema app to public;",
      ],
      order: [0, 1, 2, 3],
    },
    {
      name: "a CHECK calls a plpgsql function that reads the table",
      sql: [
        "create schema app;",
        "create table app.items(id int check (app.ok(id)));",
        "create function app.ok(i int) returns bool language plpgsql as $$ begin return not exists (select 1 from app.items where id = i); end $$;",
        "grant select on all tables in schema app to public;",
      ],
      order: [0, 2, 1, 3],
    },
    {
      name: "a plpgsql body still orders a call after the table it reads",
      sql: [
        "create schema app;",
        "create function app.f() returns bigint language plpgsql as $$ begin return (select count(*) from app.t); end $$;",
        "select app.f();",
        "create table app.t(id int);",
      ],
      order: [0, 3, 1, 2],
    },
    {
      name: "an ambiguous overload call skips the edge a plpgsql overload closes",
      sql: [
        "create schema app;",
        "create table app.items(val int);",
        "create function app.process(a int) returns int language sql as $$ select a $$;",
        "create function app.process(a int, b text) returns int language plpgsql as $$ begin return (select result from app.summary limit 1); end $$;",
        "create view app.summary as select app.process(val) as result from app.items;",
      ],
      order: [0, 1, 2, 4, 3],
      diagnostics: ["CYCLE_EDGE_SKIPPED"],
    },
    {
      name: "an annotated body reference still forms a cycle",
      sql: [
        "create schema app;",
        "-- pg-topo:requires table:app.codes\ncreate function app.next_code() returns int language plpgsql as $$ begin return (select count(*) + 1 from app.codes); end $$;",
        "create table app.codes(code int default app.next_code());",
      ],
      order: [0, 2, 1],
      diagnostics: ["CYCLE_DETECTED"],
      loads: false,
    },
    {
      name: "a populated materialized view keeps the cycle through what it runs",
      sql: [
        "create schema app;",
        "create materialized view app.m as select app.f() as i;",
        "create function app.g(reuse bool) returns int language plpgsql as $$ begin if reuse then return (select i from app.m); end if; return 42; end $$;",
        "create function app.f() returns int language plpgsql as $$ begin return app.g(false); end $$;",
      ],
      order: [0, 2, 3, 1],
      diagnostics: ["CYCLE_DETECTED"],
    },
    {
      name: "a plpgsql cycle beside a populated materialized view cycle is not a cycle",
      sql: [
        "create schema app;",
        "create function app.is_even(n int) returns bool language plpgsql as $$ begin return n = 0 or app.is_odd(n - 1); end $$;",
        "create function app.is_odd(n int) returns bool language plpgsql as $$ begin return n <> 0 and app.is_even(n - 1); end $$;",
        "revoke execute on all functions in schema app from public;",
        "create materialized view app.m as select app.f() as i;",
        "create function app.g(reuse bool) returns int language plpgsql as $$ begin if reuse then return (select i from app.m); end if; return 42; end $$;",
        "create function app.f() returns int language plpgsql as $$ begin return app.g(false); end $$;",
      ],
      order: [0, 1, 2, 5, 6, 4, 3],
      diagnostics: ["CYCLE_DETECTED"],
    },
    {
      name: "a populated CREATE TABLE AS keeps the cycle of a plpgsql function it runs",
      sql: [
        "create schema app;",
        "create function app.f(n int) returns bigint language plpgsql as $$ begin if n = 0 then return 0; end if; return (select count(*) from app.v); end $$;",
        "create view app.v as select app.f(0) as x;",
        "create table app.snap as select app.f(1) as c;",
      ],
      order: [0, 1, 2, 3],
      diagnostics: ["CYCLE_DETECTED"],
    },
    {
      name: "a populated CREATE TABLE AS keeps a plpgsql cycle written f, g",
      sql: [
        "create schema app;",
        "create function app.f(n int) returns int language plpgsql as $$ begin if n = 0 then return 0; end if; return app.g(n - 1); end $$;",
        "create function app.g(n int) returns int language plpgsql as $$ begin if n = 0 then return 1; end if; return app.f(n - 1); end $$;",
        "create table app.snap as select app.f(3) as c;",
      ],
      order: [0, 1, 2, 3],
      diagnostics: ["CYCLE_DETECTED"],
    },
    {
      name: "a populated CREATE TABLE AS keeps a plpgsql cycle written g, f",
      sql: [
        "create schema app;",
        "create function app.g(n int) returns int language plpgsql as $$ begin if n = 0 then return 1; end if; return app.f(n - 1); end $$;",
        "create function app.f(n int) returns int language plpgsql as $$ begin if n = 0 then return 0; end if; return app.g(n - 1); end $$;",
        "create table app.snap as select app.f(3) as c;",
      ],
      order: [0, 1, 2, 3],
      diagnostics: ["CYCLE_DETECTED"],
    },
    {
      name: "an ALTER TABLE default keeps the cycle of a plpgsql function it runs",
      sql: [
        "create schema app;",
        "create function app.f(n int) returns int language plpgsql immutable as $$ begin if n <= 0 then return 0; end if; return app.g(n - 1); end $$;",
        "create function app.g(n int) returns int language plpgsql immutable as $$ begin if n <= 0 then return 1; end if; return app.f(n - 1); end $$;",
        "create table app.t(c int);",
        "alter table app.t add column d int default app.f(3);",
      ],
      order: [0, 3, 1, 2, 4],
      diagnostics: ["CYCLE_DETECTED"],
    },
    {
      name: "an ALTER TABLE foreign key does not keep the cycle of a column default",
      sql: [
        "create schema app;",
        "create function app.next_code() returns int language plpgsql as $$ begin return (select count(*) + 1 from app.codes); end $$;",
        "create table app.codes(code int primary key default app.next_code());",
        "create table app.refs(code int);",
        "alter table app.refs add constraint refs_code_fkey foreign key (code) references app.codes(code);",
      ],
      order: [0, 3, 1, 2, 4],
    },
    {
      name: "an ALTER TABLE that adds a primary key and sets a default does not keep the cycle of a column default",
      sql: [
        "create schema app;",
        "create function app.next_code() returns int language plpgsql as $$ begin return (select count(*) + 1 from app.codes); end $$;",
        "create table app.codes(code int default app.next_code(), other int);",
        "alter table app.codes add primary key (code), alter column other set default app.next_code();",
      ],
      order: [0, 1, 2, 3],
    },
    {
      name: "a SELECT keeps the cycle of a plpgsql function it runs",
      sql: [
        "create schema app;",
        "select app.f(3);",
        "create function app.g(n int) returns int language plpgsql as $$ begin if n = 0 then return 1; end if; return app.f(n - 1); end $$;",
        "create function app.f(n int) returns int language plpgsql as $$ begin if n = 0 then return 0; end if; return app.g(n - 1); end $$;",
      ],
      order: [0, 2, 3, 1],
      diagnostics: ["CYCLE_DETECTED"],
    },
    {
      name: "an UPDATE keeps the cycle of a plpgsql function it runs",
      sql: [
        "create schema app;",
        "create table app.t as select 1 as x;",
        "update app.t set x = app.f(3);",
        "create function app.g(n int) returns int language plpgsql as $$ begin if n = 0 then return 1; end if; return app.f(n - 1); end $$;",
        "create function app.f(n int) returns int language plpgsql as $$ begin if n = 0 then return 0; end if; return app.g(n - 1); end $$;",
      ],
      order: [0, 1, 3, 4, 2],
      diagnostics: ["CYCLE_DETECTED"],
    },
    {
      name: "an ALTER COLUMN TYPE keeps the cycle of a plpgsql function it runs",
      sql: [
        "create schema app;",
        "create table app.t as select 3 as x;",
        "alter table app.t alter column x type bigint using app.f(x)::bigint;",
        "create function app.g(n int) returns int language plpgsql immutable as $$ begin if n <= 0 then return 1; end if; return app.f(n - 1); end $$;",
        "create function app.f(n int) returns int language plpgsql immutable as $$ begin if n <= 0 then return 0; end if; return app.g(n - 1); end $$;",
      ],
      order: [0, 1, 3, 4, 2],
      diagnostics: ["CYCLE_DETECTED"],
    },
    {
      name: "a validated ALTER TABLE CHECK keeps the cycle of a plpgsql function it runs",
      sql: [
        "create schema app;",
        "create table app.t as select 3 as x;",
        "alter table app.t add constraint k check (app.f(x) >= 0);",
        "create function app.g(n int) returns int language plpgsql immutable as $$ begin if n <= 0 then return 1; end if; return app.f(n - 1); end $$;",
        "create function app.f(n int) returns int language plpgsql immutable as $$ begin if n <= 0 then return 0; end if; return app.g(n - 1); end $$;",
      ],
      order: [0, 1, 3, 4, 2],
      diagnostics: ["CYCLE_DETECTED"],
    },
    {
      name: "an ALTER TABLE EXCLUDE keeps the cycle of a plpgsql function it runs",
      sql: [
        "create schema app;",
        "create table app.t as select 3 as x;",
        "alter table app.t add constraint k exclude using btree ((app.f(x)) with =);",
        "create function app.g(n int) returns int language plpgsql immutable as $$ begin if n <= 0 then return 1; end if; return app.f(n - 1); end $$;",
        "create function app.f(n int) returns int language plpgsql immutable as $$ begin if n <= 0 then return 0; end if; return app.g(n - 1); end $$;",
      ],
      order: [0, 1, 3, 4, 2],
      diagnostics: ["CYCLE_DETECTED"],
    },
    {
      name: "a NOT VALID ALTER TABLE CHECK keeps the cycle of a plpgsql function it names",
      sql: [
        "create schema app;",
        "create table app.t as select 3 as x;",
        "alter table app.t add constraint k check (app.f(x) >= 0) not valid;",
        "create function app.g(n int) returns int language plpgsql immutable as $$ begin if n <= 0 then return 1; end if; return app.f(n - 1); end $$;",
        "create function app.f(n int) returns int language plpgsql immutable as $$ begin if n <= 0 then return 0; end if; return app.g(n - 1); end $$;",
      ],
      order: [0, 1, 3, 4, 2],
      diagnostics: ["CYCLE_DETECTED"],
    },
    {
      name: "a CREATE TABLE AS WITH NO DATA does not keep the cycle",
      sql: [
        "create schema app;",
        "create table app.t as select app.f(3) as x with no data;",
        "create function app.g(n int) returns int language plpgsql immutable as $$ begin if n <= 0 then return 1; end if; return app.f(n - 1); end $$;",
        "create function app.f(n int) returns int language plpgsql immutable as $$ begin if n <= 0 then return 0; end if; return app.g(n - 1); end $$;",
      ],
      order: [0, 2, 3, 1],
    },
    {
      name: "a stored generated column keeps the cycle of a plpgsql function it runs",
      sql: [
        "create schema app;",
        "create function app.is_even(n int) returns bool language plpgsql immutable as $$ begin if n <= 0 then return true; end if; return app.is_odd(n - 1); end $$;",
        "create function app.is_odd(n int) returns bool language plpgsql immutable as $$ begin if n <= 0 then return false; end if; return app.is_even(n - 1); end $$;",
        "create table app.t(n int, c int generated always as (case when app.is_even(2) then n * 2 else n end) stored);",
      ],
      order: [0, 1, 2, 3],
      diagnostics: ["CYCLE_DETECTED"],
    },
    {
      name: "a stored generated column that calls a plpgsql function reading its own table is not a cycle",
      sql: [
        "create schema app;",
        "create function app.f() returns int language plpgsql immutable as $$ begin return (select count(b) from app.t); end $$;",
        "create table app.t(id int, g int generated always as (app.f()) stored, b int);",
      ],
      order: [0, 1, 2],
    },
    {
      name: "an ALTER TABLE default keeps the cycle through a view its function reads",
      sql: [
        "create schema app;",
        "create function app.n() returns int language plpgsql stable as $$ begin return (select count(*) from app.v); end $$;",
        "create table app.t(id int default app.n());",
        "create view app.v as select id from app.t;",
        "alter table app.t add column d int default app.n();",
      ],
      order: [0, 2, 1, 3, 4],
      diagnostics: ["CYCLE_DETECTED"],
      loads: false,
    },
    {
      name: "an ALTER TABLE SET EXPRESSION keeps the cycle of a plpgsql function it runs",
      sql: [
        "create schema app;",
        "create function app.is_even(n int) returns bool language plpgsql immutable as $$ begin if n <= 0 then return true; end if; return app.is_odd(n - 1); end $$;",
        "create function app.is_odd(n int) returns bool language plpgsql immutable as $$ begin if n <= 0 then return false; end if; return app.is_even(n - 1); end $$;",
        "create table app.t(n int, c int generated always as (n * 2) stored);",
        "alter table app.t alter column n set default app.is_even(0)::int, alter column c set expression as (case when app.is_even(2) then n * 3 else n end);",
      ],
      order: [0, 3, 1, 2, 4],
      diagnostics: ["CYCLE_DETECTED"],
    },
    {
      name: "a CREATE TABLE EXCLUDE keeps the cycle of a plpgsql function it runs",
      sql: [
        "create schema app;",
        "create function app.is_even(n int) returns bool language plpgsql immutable as $$ begin if n <= 0 then return true; end if; return app.is_odd(n - 1); end $$;",
        "create function app.is_odd(n int) returns bool language plpgsql immutable as $$ begin if n <= 0 then return false; end if; return app.is_even(n - 1); end $$;",
        "create table app.t(n int default app.is_even(0)::int, exclude using btree ((app.is_even(2)) with =));",
      ],
      order: [0, 1, 2, 3],
      diagnostics: ["CYCLE_DETECTED"],
    },
  ];

  for (const { name, sql, order, diagnostics = [], loads = true } of cases) {
    test(
      name,
      async () => {
        const result = await analyzeAndSort(sql);
        expect({
          ordered: result.ordered.map((node) => node.sql),
          diagnostics: result.diagnostics.map(({ code }) => code),
        }).toEqual({ ordered: order.map((index) => sql[index]), diagnostics });
        if (loads) {
          const replay = await validateWithPostgres(result.ordered);
          expect(replay.diagnostics).toEqual([]);
        }
      },
      120000,
    );
  }

  test("input without a cycle keeps the reason the last requirement gives an edge", async () => {
    const result = await analyzeAndSort([
      "create schema app;",
      "create table app.t(id int);",
      "-- pg-topo:requires type:app.t\ncreate function app.f() returns int language plpgsql as $$ begin return (select count(*) from app.t); end $$;",
    ]);
    expect(
      result.graph.edges.map(({ reason, objectRef }) => [
        reason,
        objectRef?.kind,
      ]),
    ).toEqual([
      ["requires", "schema"],
      ["requires", "schema"],
      ["requires_compatible", "type"],
    ]);
  });
});
