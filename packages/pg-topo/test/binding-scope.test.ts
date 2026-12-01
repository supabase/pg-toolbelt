// Lexical scope (WITH queries, temporary relations, a statement's own names,
// CREATE SCHEMA's search path) and routine candidate selection (arity, casts,
// literals, builtin shadowing), plus the key and implicit-name rules that
// feed them. Each case is valid SQL given in an order the sort must fix.
import { describe, expect, test } from "bun:test";
import { analyzeAndSort } from "../src/analyze-and-sort";
import type { AnalyzeOptions } from "../src/model/types";

type Check =
  | { before: [string, string] }
  | { noEdge: [string, string] }
  | { without: string }
  | { with: string; mentioning: string };

type Case = {
  name: string;
  sql: string[];
  options?: AnalyzeOptions;
  checks: Check[];
};

const before = (a: string, b: string): Check => ({ before: [a, b] });
const without = (code: string): Check => ({ without: code });

const failures = async (
  sql: string[],
  checks: Check[],
  options?: AnalyzeOptions,
): Promise<string[]> => {
  const result = await analyzeAndSort(sql, options);
  const ordered = result.ordered.map((node) => node.sql);
  const at = (needle: string): number => {
    const index = ordered.findIndex((statement) => statement.includes(needle));
    if (index === -1) {
      throw new Error(`needle not found in ordered output: ${needle}`);
    }
    return index;
  };
  const found: string[] = [];
  for (const check of checks) {
    if ("before" in check) {
      const [a, b] = check.before;
      if (at(a) > at(b)) {
        found.push(`${a} after ${b}`);
      }
    } else if ("noEdge" in check) {
      const [a, b] = check.noEdge;
      const from = result.ordered[at(a)]?.id;
      const to = result.ordered[at(b)]?.id;
      if (
        result.graph.edges.some(
          (edge) =>
            JSON.stringify(edge.from) === JSON.stringify(from) &&
            JSON.stringify(edge.to) === JSON.stringify(to),
        )
      ) {
        found.push(`edge ${a} -> ${b}`);
      }
    } else if ("without" in check) {
      const hit = result.diagnostics.find((d) => d.code === check.without);
      if (hit) {
        found.push(`${hit.code}: ${hit.message}`);
      }
    } else if (
      !result.diagnostics.some(
        (d) =>
          d.code === check.with &&
          JSON.stringify(d.objectRefs).includes(check.mentioning),
      )
    ) {
      found.push(`missing ${check.with} for ${check.mentioning}`);
    }
  }
  return found;
};

const permutations = <T>(items: T[]): T[][] =>
  items.length <= 1
    ? [items]
    : items.flatMap((item, index) =>
        permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(
          (rest) => [item, ...rest],
        ),
      );

const run = (cases: Case[]): void => {
  for (const { name, sql, options, checks } of cases) {
    test(name, async () => {
      expect(await failures(sql, checks, options)).toEqual([]);
    });
  }
};

describe("lexical scope", () => {
  run([
    {
      name: "a temp table created in a plpgsql body is body-local",
      sql: [
        `create function public.temp_test() returns int language plpgsql as $$
begin
  create temp table t(id int);
  return (select id from t limit 1);
end; $$;`,
        "create table public.t(id int default public.temp_test());",
      ],
      checks: [
        before("create function public.temp_test", "create table public.t"),
        without("CYCLE_DETECTED"),
      ],
    },
    {
      name: "a temp table created in a DO body is not a declaration",
      sql: [
        "do $do$ begin create temp table t(id int); end; $do$;",
        "create table public.t(id int);",
      ],
      checks: [without("DUPLICATE_PRODUCER")],
    },
    {
      name: "a DO body's creates may be conditional",
      sql: [
        `do $do$ begin
  if current_setting('server_version_num')::int >= 150000 then
    create table public.x(id int);
  end if;
end $do$;`,
        "create table public.x(id int);",
      ],
      checks: [without("DUPLICATE_PRODUCER")],
    },
    {
      name: "a DO body keeps the requirements of the statements it runs",
      sql: [
        "do $$ begin create trigger tr before insert on public.t for each row execute function public.tf(); end $$;",
        "create table public.t (id int);",
        "create function public.tf() returns trigger language plpgsql as $$ begin return new; end $$;",
      ],
      checks: [before("create function public.tf", "do $$")],
    },
    {
      name: "a non-recursive WITH query does not see itself",
      sql: [
        "create view public.v as with t as (select * from t union all select 2 as id) select * from t;",
        "create view public.t as select 1 as id;",
      ],
      checks: [before("create view public.t", "create view public.v")],
    },
    {
      name: "a non-recursive WITH query does not see a later one",
      sql: [
        "create view public.v as with a as (select * from b), b as (select 1 as x) select * from a;",
        "create view public.b as select 1 as x;",
      ],
      checks: [before("create view public.b", "create view public.v")],
    },
    {
      name: "a function named like a view still depends on the view",
      sql: [
        "create function public.v() returns setof public.v language sql begin atomic select * from public.v; end;",
        "create view public.v as select 1 as id;",
      ],
      checks: [before("create view public.v", "create function public.v")],
    },
    {
      name: "a parameter of a same-named view's row type",
      sql: [
        "create function public.item(x public.item) returns int language sql as 'select 1';",
        "create view public.item as select 1 as id;",
      ],
      checks: [
        before("create view public.item", "create function public.item"),
      ],
    },
    {
      name: "a CREATE SCHEMA element keeps its WITH query local",
      sql: [
        "create schema app create view v as with cte as (select 1 as x) select x from cte;",
      ],
      checks: [without("UNRESOLVED_DEPENDENCY")],
    },
    {
      name: "a CREATE SCHEMA element falls back to public",
      sql: [
        "create schema app create view v as select id from users;",
        "create table public.users (id int);",
      ],
      checks: [
        before("create table public.users", "create schema app"),
        without("UNRESOLVED_DEPENDENCY"),
      ],
    },
  ]);
});

describe("routine candidate selection", () => {
  run([
    {
      name: "builtin abs(integer literal) is not a local abs(text)",
      sql: [
        "create function public.abs(x text) returns int language sql as 'select public.f(1)';",
        "create function public.f(x int default abs(-1)) returns int language sql as 'select x';",
      ],
      checks: [
        before("create function public.f", "create function public.abs"),
        without("CYCLE_DETECTED"),
      ],
    },
    {
      name: "an unqualified call that may be builtin never closes a cycle",
      sql: [
        "create table public.t (name text check (lower(name) = name));",
        "create function public.lower(r public.t) returns text language sql as $$ select r.name $$;",
      ],
      checks: [
        before("create table public.t", "create function public.lower"),
        without("CYCLE_DETECTED"),
      ],
    },
    {
      name: "an old-style aggregate takes its BASETYPE argument",
      sql: [
        "create function public.caller() returns int language sql as $$ select myagg(1) $$;",
        "create aggregate public.myagg (basetype = int, sfunc = int4pl, stype = int);",
      ],
      checks: [
        before(
          "create aggregate public.myagg",
          "create function public.caller",
        ),
        without("UNRESOLVED_DEPENDENCY"),
      ],
    },
    {
      name: "a range type declares its multirange constructor",
      sql: [
        "create view public.v as select public.mymultirange() as x;",
        "create type public.myrange as range (subtype = int);",
      ],
      checks: [
        before("create type public.myrange", "create view public.v"),
        without("UNRESOLVED_DEPENDENCY"),
      ],
    },
    {
      name: "a procedure is named by its input parameters",
      sql: [
        "create procedure public.p(a integer, out b text) language plpgsql as 'begin b := a::text; end;';",
        "grant execute on procedure public.p(integer) to public;",
      ],
      checks: [
        before("create procedure public.p", "grant execute"),
        without("UNRESOLVED_DEPENDENCY"),
      ],
    },
    {
      name: "a COMMENT ON FUNCTION signature names one overload",
      sql: [
        "comment on function public.f(int) is 'x';",
        "create function public.f(int) returns int language sql as $$ select 1 $$;",
        "create function public.f(text) returns text language sql as $$ select 'a' $$;",
      ],
      checks: [
        { noEdge: ["create function public.f(text)", "comment on function"] },
      ],
    },
    {
      name: "a GRANT ON FUNCTION signature names one overload",
      sql: [
        "grant execute on function public.f(int) to postgres;",
        "create function public.f(int) returns int language sql as $$ select 1 $$;",
        "create function public.f(text) returns text language sql as $$ select 'a' $$;",
      ],
      checks: [{ noEdge: ["create function public.f(text)", "grant execute"] }],
    },
    {
      name: '"char" and character are different parameter types',
      sql: [
        `create function public.flag(a pg_catalog."char") returns int language sql as 'select 1';`,
        "create function public.flag(a character) returns int language sql as 'select 2';",
      ],
      checks: [without("DUPLICATE_PRODUCER")],
    },
    {
      name: "an annotation signature replaces a literal-typed call",
      sql: [
        "create function public.w(a bigint, b bigint) returns int language sql as $$ select 1 $$;",
        "create function public.w(a numeric, b numeric) returns int language sql as $$ select public.caller() $$;",
        `-- pg-topo:requires function:public.w(bigint,bigint)
create function public.caller() returns int language sql as $$ select public.w(1, 2) $$;`,
      ],
      checks: [
        before(
          "create function public.w(a bigint",
          "create function public.caller",
        ),
        without("CYCLE_EDGE_SKIPPED"),
        without("CYCLE_DETECTED"),
      ],
    },
  ]);

  test("a literal picks its overload in every input order", async () => {
    const sql = [
      "create function public.f(a int) returns int language sql as $$ select public.g(1) $$;",
      "create function public.f(a text) returns int language sql as $$ select 1 $$;",
      "create function public.g(a int) returns int language sql as $$ select 1 $$;",
      "create function public.g(a text) returns int language sql as $$ select public.f(1) $$;",
    ];
    for (const permutation of permutations(sql)) {
      expect(
        await failures(permutation, [
          before(
            "create function public.g(a int)",
            "create function public.f(a int)",
          ),
          before(
            "create function public.f(a int)",
            "create function public.g(a text)",
          ),
          without("CYCLE_DETECTED"),
        ]),
      ).toEqual([]);
    }
  });
});

describe("builtin names", () => {
  run([
    {
      name: "a builtin function named in an aggregate option",
      sql: [
        "create aggregate public.myagg (basetype = int, sfunc = int4pl, stype = int);",
      ],
      checks: [without("UNRESOLVED_DEPENDENCY")],
    },
    {
      name: "a builtin collation named in a range type",
      sql: [
        `create type public.tr as range (subtype = text, collation = "C");`,
      ],
      checks: [without("UNRESOLVED_DEPENDENCY")],
    },
    {
      name: "CREATE COLLATION FROM depends on its source",
      sql: [
        "create collation public.c2 from public.c1;",
        `create collation public.c1 from "C";`,
      ],
      checks: [
        before("create collation public.c1", "create collation public.c2"),
        without("UNRESOLVED_DEPENDENCY"),
      ],
    },
    {
      name: "serial pseudo-types and builtin array names",
      sql: [
        "create table public.t (id serial primary key, b bigserial, s smallserial, tags _text);",
        "alter table public.t add column id8 serial8;",
      ],
      checks: [without("UNRESOLVED_DEPENDENCY")],
    },
    {
      name: "a quoted or qualified builtin type name is not the builtin",
      sql: [
        "create schema app;",
        `create table public.t (a public."Text", b app.text);`,
      ],
      checks: [
        { with: "UNRESOLVED_DEPENDENCY", mentioning: '"Text"' },
        { with: "UNRESOLVED_DEPENDENCY", mentioning: '"app"' },
      ],
    },
  ]);
});

describe("keys and implicit names", () => {
  run([
    {
      name: "a foreign key never targets a deferrable unique constraint",
      sql: [
        "create table public.parent(id int);",
        "create table public.child(id int);",
        "alter table public.parent add constraint u unique (id) deferrable;",
        "create unique index parent_id on public.parent(id);",
        "alter table public.child add foreign key (id) references public.parent(id);",
      ],
      checks: [before("create unique index parent_id", "add foreign key")],
    },
    {
      name: "a foreign key picks a key provider that closes no cycle",
      sql: [
        "create table public.p (id int);",
        "alter table public.p add constraint p_pk primary key (id), add constraint p_chk check (public.fn(id));",
        "create unique index p_ux on public.p (id);",
        "create table public.c (p_id int references public.p(id));",
        "create function public.fn(x int) returns bool language sql as $$ select exists (select 1 from public.c where p_id = x) $$;",
      ],
      checks: [without("CYCLE_DETECTED")],
    },
    {
      name: "an identity SEQUENCE NAME replaces the default name",
      sql: [
        `create table public.t(
  id int generated always as identity (sequence name public.my_t_seq),
  val int default public.next_id()
);`,
        "create function public.next_id() returns int language sql as 'select nextval(''public.t_id_seq'')::int';",
      ],
      options: {
        externalProviders: [
          { kind: "sequence", schema: "public", name: "t_id_seq" },
        ],
      },
      checks: [
        before("create function public.next_id", "create table public.t"),
        without("CYCLE_DETECTED"),
      ],
    },
  ]);
});
