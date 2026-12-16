import { describe, expect, test } from "bun:test";
import { analyzeAndSort } from "../src/analyze-and-sort";
import { validateAnalyzeResultWithPostgres } from "./support/postgres-validation";

describe("analyzeAndSort", () => {
  test("orders table before dependent view deterministically", async () => {
    const result = await analyzeAndSort([
      "create view public.user_emails as select email from public.users;",
      "create table public.users(id int primary key, email text not null);",
    ]);
    const orderedClasses = result.ordered.map(
      (statement) => statement.statementClass,
    );

    expect(orderedClasses).toEqual(["CREATE_TABLE", "CREATE_VIEW"]);
    expect(
      result.diagnostics.filter(
        (diagnostic) => diagnostic.code === "CYCLE_DETECTED",
      ),
    ).toHaveLength(0);
  });

  test("statically orders SQL functions by body dependencies", async () => {
    const result = await analyzeAndSort([
      "create function public.fn_a() returns int language sql as $$ select public.fn_b() $$;",
      "create function public.fn_b() returns int language sql as $$ select 1 $$;",
    ]);
    const orderedSql = result.ordered.map((statement) =>
      statement.sql.toLowerCase(),
    );

    expect(orderedSql[0]).toContain("fn_b");
    expect(orderedSql[1]).toContain("fn_a");
  });

  test("statically orders PLpgSQL functions by qualified body dependencies", async () => {
    const result = await analyzeAndSort([
      "create function public.fn_a() returns int language plpgsql as $$ begin return public.fn_b(); end; $$;",
      "create function public.fn_b() returns int language sql as $$ select 1 $$;",
    ]);
    const orderedSql = result.ordered.map((statement) =>
      statement.sql.toLowerCase(),
    );
    const hasUnknownClass = result.diagnostics.some(
      (diagnostic) => diagnostic.code === "UNKNOWN_STATEMENT_CLASS",
    );

    expect(orderedSql[0]).toContain("fn_b");
    expect(orderedSql[1]).toContain("fn_a");
    expect(hasUnknownClass).toBe(false);
  });

  test("returns stable order across repeated runs", async () => {
    const sql = [
      "create schema app;",
      "create table app.accounts(id int primary key);",
      "create view app.account_ids as select id from app.accounts;",
    ];

    const first = await analyzeAndSort(sql);
    const second = await analyzeAndSort(sql);

    const firstIds = first.ordered.map(
      (statement) => `${statement.id.filePath}:${statement.id.statementIndex}`,
    );
    const secondIds = second.ordered.map(
      (statement) => `${statement.id.filePath}:${statement.id.statementIndex}`,
    );
    expect(firstIds).toEqual(secondIds);
  });

  test("orders domain with CHECK function call after the referenced function", async () => {
    const result = await analyzeAndSort([
      "create domain app.semver as app.semver_struct check (app.is_valid(VALUE));",
      "create type app.semver_struct as (major smallint, minor smallint, patch smallint);",
      "create function app.is_valid(app.semver_struct) returns boolean language sql immutable as $$ select ($1).major is not null $$;",
      "create schema app;",
    ]);
    const orderedClasses = result.ordered.map(
      (statement) => statement.statementClass,
    );

    expect(orderedClasses).toEqual([
      "CREATE_SCHEMA",
      "CREATE_TYPE",
      "CREATE_FUNCTION",
      "CREATE_DOMAIN",
    ]);
    expect(
      result.diagnostics.filter(
        (diagnostic) => diagnostic.code === "CYCLE_DETECTED",
      ),
    ).toHaveLength(0);
  });

  test("orders ALTER PUBLICATION ADD TABLE after referenced publication and table", async () => {
    const result = await analyzeAndSort([
      "alter publication pub_orders add table public.orders;",
      "create table public.orders(id int primary key);",
      "create publication pub_orders;",
    ]);
    const orderedClasses = result.ordered.map(
      (statement) => statement.statementClass,
    );
    const hasUnknownClass = result.diagnostics.some(
      (diagnostic) => diagnostic.code === "UNKNOWN_STATEMENT_CLASS",
    );

    expect(orderedClasses).toEqual([
      "CREATE_TABLE",
      "CREATE_PUBLICATION",
      "ALTER_PUBLICATION",
    ]);
    expect(hasUnknownClass).toBe(false);
    const validation = await validateAnalyzeResultWithPostgres(result);
    expect(validation.diagnostics).toHaveLength(0);
  }, 120000);

  test("orders ALTER PUBLICATION SET TABLES IN SCHEMA after referenced publication and schema", async () => {
    const result = await analyzeAndSort([
      "alter publication pub_sales set tables in schema sales;",
      "create publication pub_sales;",
      "create schema sales;",
    ]);
    const orderedClasses = result.ordered.map(
      (statement) => statement.statementClass,
    );
    const hasUnknownClass = result.diagnostics.some(
      (diagnostic) => diagnostic.code === "UNKNOWN_STATEMENT_CLASS",
    );

    expect(orderedClasses).toEqual([
      "CREATE_SCHEMA",
      "CREATE_PUBLICATION",
      "ALTER_PUBLICATION",
    ]);
    expect(hasUnknownClass).toBe(false);
  });

  test("orders ALTER PUBLICATION DROP TABLE after referenced publication and table", async () => {
    const result = await analyzeAndSort([
      "alter publication pub_orders drop table public.orders;",
      "create publication pub_orders;",
      "create table public.orders(id int primary key);",
    ]);
    const orderedClasses = result.ordered.map(
      (statement) => statement.statementClass,
    );
    const hasUnknownClass = result.diagnostics.some(
      (diagnostic) => diagnostic.code === "UNKNOWN_STATEMENT_CLASS",
    );

    expect(orderedClasses).toEqual([
      "CREATE_TABLE",
      "CREATE_PUBLICATION",
      "ALTER_PUBLICATION",
    ]);
    expect(
      result.graph.edges.some(
        (edge) =>
          edge.reason === "requires" &&
          edge.objectRef?.kind === "table" &&
          edge.objectRef.schema === "public" &&
          edge.objectRef.name === "orders",
      ),
    ).toBe(true);
    expect(hasUnknownClass).toBe(false);
  });

  test("orders ALTER PUBLICATION DROP TABLES IN SCHEMA after referenced publication and schema", async () => {
    const result = await analyzeAndSort([
      "alter publication pub_sales drop tables in schema sales;",
      "create publication pub_sales;",
      "create schema sales;",
    ]);
    const orderedClasses = result.ordered.map(
      (statement) => statement.statementClass,
    );
    const hasUnknownClass = result.diagnostics.some(
      (diagnostic) => diagnostic.code === "UNKNOWN_STATEMENT_CLASS",
    );

    expect(orderedClasses).toEqual([
      "CREATE_SCHEMA",
      "CREATE_PUBLICATION",
      "ALTER_PUBLICATION",
    ]);
    expect(
      result.graph.edges.some(
        (edge) =>
          edge.reason === "requires" &&
          edge.objectRef?.kind === "schema" &&
          edge.objectRef.name === "sales",
      ),
    ).toBe(true);
    expect(hasUnknownClass).toBe(false);
  });

  test("orders ALTER SUBSCRIPTION SET PUBLICATION after referenced subscription and publications", async () => {
    const result = await analyzeAndSort([
      "alter subscription sub_orders set publication pub_events;",
      "create publication pub_events;",
      "create subscription sub_orders connection 'host=localhost port=5432 dbname=postgres' publication pub_orders with (connect = false);",
      "create publication pub_orders;",
    ]);
    const orderedClasses = result.ordered.map(
      (statement) => statement.statementClass,
    );
    const hasUnknownClass = result.diagnostics.some(
      (diagnostic) => diagnostic.code === "UNKNOWN_STATEMENT_CLASS",
    );

    expect(orderedClasses).toEqual([
      "CREATE_PUBLICATION",
      "CREATE_PUBLICATION",
      "CREATE_SUBSCRIPTION",
      "ALTER_SUBSCRIPTION",
    ]);
    expect(result.ordered[0]?.sql.toLowerCase()).toContain("pub_events");
    expect(result.ordered[1]?.sql.toLowerCase()).toContain("pub_orders");
    expect(hasUnknownClass).toBe(false);
  });

  test("orders ALTER SUBSCRIPTION ADD PUBLICATION after referenced subscription and publications", async () => {
    const result = await analyzeAndSort([
      "alter subscription sub_orders add publication pub_events;",
      "create subscription sub_orders connection 'host=localhost port=5432 dbname=postgres' publication pub_orders with (connect = false);",
      "create publication pub_orders;",
      "create publication pub_events;",
    ]);
    const orderedClasses = result.ordered.map(
      (statement) => statement.statementClass,
    );
    const hasUnknownClass = result.diagnostics.some(
      (diagnostic) => diagnostic.code === "UNKNOWN_STATEMENT_CLASS",
    );

    expect(orderedClasses).toEqual([
      "CREATE_PUBLICATION",
      "CREATE_PUBLICATION",
      "CREATE_SUBSCRIPTION",
      "ALTER_SUBSCRIPTION",
    ]);
    expect(result.ordered[0]?.sql.toLowerCase()).toContain("pub_orders");
    expect(result.ordered[1]?.sql.toLowerCase()).toContain("pub_events");
    expect(
      result.graph.edges.some(
        (edge) =>
          edge.reason === "requires" &&
          edge.objectRef.kind === "publication" &&
          edge.objectRef.name === "pub_events",
      ),
    ).toBe(true);
    expect(hasUnknownClass).toBe(false);
  });

  test("statement ids include sourceOffset when parser provides location", async () => {
    const result = await analyzeAndSort([
      "create table public.t1(id int);",
      "create table public.t2(id int);",
    ]);
    expect(result.ordered.length).toBeGreaterThanOrEqual(1);
    const first = result.ordered[0];
    expect(first?.id).toBeDefined();
    expect(typeof first?.id.sourceOffset).toBe("number");
  });

  test("ordered is a total order: cycle members are kept, not dropped", async () => {
    // Two views referencing each other form a dependency cycle. Kahn's
    // algorithm can drain neither, but `ordered` must still be a complete
    // permutation of the input — downstream consumers such as pg-delta's
    // declarative-apply engine feed `ordered` into a defer-and-retry loader and
    // must receive every statement exactly once.
    const result = await analyzeAndSort([
      "create view public.v1 as select * from public.v2;",
      "create view public.v2 as select * from public.v1;",
    ]);

    // The cycle is still reported.
    expect(
      result.diagnostics.filter(
        (diagnostic) => diagnostic.code === "CYCLE_DETECTED",
      ).length,
    ).toBeGreaterThan(0);
    expect(result.graph.cycleGroups.length).toBeGreaterThan(0);

    // But no statement is dropped from the output.
    expect(result.ordered.length).toBe(2);
    const orderedKeys = result.ordered
      .map((statement) => statement.sql.toLowerCase())
      .sort();
    expect(orderedKeys).toEqual([
      "create view public.v1 as select * from public.v2;",
      "create view public.v2 as select * from public.v1;",
    ]);

    // Determinism: the same input yields the same ordered IDs.
    const again = await analyzeAndSort([
      "create view public.v1 as select * from public.v2;",
      "create view public.v2 as select * from public.v1;",
    ]);
    expect(
      again.ordered.map(
        (statement) =>
          `${statement.id.filePath}:${statement.id.statementIndex}`,
      ),
    ).toEqual(
      result.ordered.map(
        (statement) =>
          `${statement.id.filePath}:${statement.id.statementIndex}`,
      ),
    );
  });

  test("keeps a cyclic component before its downstream consumer", async () => {
    const sql = [
      "create view public.v_downstream as select * from public.v1;",
      "create view public.v1 as select * from public.v2;",
      "create view public.v2 as select * from public.v1;",
    ];

    const result = await analyzeAndSort(sql);
    const orderedIds = result.ordered.map(
      (statement) => `${statement.id.filePath}:${statement.id.statementIndex}`,
    );

    expect(result.ordered).toHaveLength(3);
    expect(new Set(orderedIds).size).toBe(3);
    expect(result.graph.cycleGroups).toEqual([
      [
        { filePath: "<input:1>", statementIndex: 0, sourceOffset: 0 },
        { filePath: "<input:2>", statementIndex: 0, sourceOffset: 0 },
      ],
    ]);

    const orderedSql = result.ordered.map((statement) =>
      statement.sql.toLowerCase(),
    );
    const downstreamIndex = orderedSql.findIndex((statement) =>
      statement.includes("v_downstream"),
    );
    expect(
      orderedSql.findIndex((statement) => statement.includes("view public.v1")),
    ).toBeLessThan(downstreamIndex);
    expect(
      orderedSql.findIndex((statement) => statement.includes("view public.v2")),
    ).toBeLessThan(downstreamIndex);

    const again = await analyzeAndSort(sql);
    expect(
      again.ordered.map(
        (statement) =>
          `${statement.id.filePath}:${statement.id.statementIndex}`,
      ),
    ).toEqual(orderedIds);
  });

  // Regression for supabase/pg-toolbelt#369: ordered output must carry the
  // authored statement text verbatim even when it contains non-ASCII content
  // (byte-offset slicing previously fell back to a deparse that renders
  // COMMENT ON TRIGGER/POLICY in an invalid dotted form).
  test("carries non-ASCII statements verbatim through ordering", async () => {
    const table = "create table public.t(id int primary key);";
    const trigger = "COMMENT ON TRIGGER tr ON public.t IS '→→→';";
    const policy = "COMMENT ON POLICY p ON public.t IS '→→→';";
    const result = await analyzeAndSort([trigger, policy, table]);

    expect(result.ordered.length).toBe(3);
    const orderedSql = result.ordered.map((statement) => statement.sql);
    expect(orderedSql).toContain(trigger);
    expect(orderedSql).toContain(policy);
  });

  test.each([
    "create table if not exists public.log (id int)",
    "create table public.log as select 1 as id",
    "select 1 as id into public.log",
  ])("a SQL body does not depend on the table it creates: %s", async (body) => {
    const result = await analyzeAndSort([
      `create function public.ensure_log() returns int language sql as $$ ${body}; select 1 $$;`,
      "create table public.log (id int default public.ensure_log());",
    ]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([]);
  });
  describe("PL/pgSQL body dependencies", () => {
    const fnB =
      "create function public.fn_b() returns int language sql as $$ select 1 $$;";
    const requiresFunction = (
      result: Awaited<ReturnType<typeof analyzeAndSort>>,
      name: string,
    ): boolean =>
      result.graph.edges.some(
        (edge) =>
          edge.reason === "requires" &&
          edge.objectRef?.kind === "function" &&
          edge.objectRef.schema === "public" &&
          edge.objectRef.name === name,
      );

    test("set-returning function with RETURN QUERY", async () => {
      const result = await analyzeAndSort([
        "create function public.fn_a() returns setof int language plpgsql as $$ begin return query select public.fn_b(); end; $$;",
        fnB,
      ]);
      expect(requiresFunction(result, "fn_b")).toBe(true);
    });

    test("trigger function with RETURN NEW", async () => {
      const result = await analyzeAndSort([
        "create function public.trg() returns trigger language plpgsql as $$ begin perform public.fn_b(); return new; end; $$;",
        fnB,
      ]);
      expect(requiresFunction(result, "fn_b")).toBe(true);
    });

    test("%TYPE parameter with a value-returning body", async () => {
      const result = await analyzeAndSort([
        "create table public.items(id int);",
        "create function public.fn_a(x public.items.id%type) returns int language plpgsql as $$ begin return public.fn_b(); end; $$;",
        fnB,
      ]);
      expect(requiresFunction(result, "fn_b")).toBe(true);
    });

    test("RETURNS TABLE with a %TYPE column and RETURN QUERY", async () => {
      const result = await analyzeAndSort([
        "create table public.items(id int);",
        "create function public.fn_a(x public.items.id%type) returns table(id public.items.id%type) language plpgsql as $$ begin return query select public.fn_b(); end; $$;",
        fnB,
      ]);
      expect(requiresFunction(result, "fn_b")).toBe(true);
    });

    test("a body that fails to compile does not shift its neighbours' edges", async () => {
      const result = await analyzeAndSort([
        [
          // Assigning to a parameter only compiles with the real header, so
          // this edge proves the hydrated body reached its own statement.
          "create function public.fn_c(x int) returns int language plpgsql as $$ begin x := public.fn_b(); return x; end; $$;",
          "create function public.bad() returns void language plpgsql as $$ begin return 1; end; $$;",
          "create function public.fn_d() returns int language plpgsql as $$ begin return public.fn_e(); end; $$;",
          "create function public.fn_e() returns int language sql as $$ select 2 $$;",
          fnB,
        ].join("\n"),
      ]);
      expect(requiresFunction(result, "fn_b")).toBe(true);
      expect(requiresFunction(result, "fn_e")).toBe(true);
      const edgeTargets = result.graph.edges
        .filter((edge) => edge.objectRef?.kind === "function")
        .map((edge) => `${edge.to.statementIndex}->${edge.objectRef?.name}`)
        .sort();
      expect(edgeTargets).toEqual(["0->fn_b", "2->fn_e"]);
    });
  });
});
