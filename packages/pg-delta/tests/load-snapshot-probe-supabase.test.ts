// Prototype for #689: snapshot effective ACLs around files that contain a bulk
// GRANT/REVOKE ... ON ALL ... IN SCHEMA, in the loader's real execution order.
// Needs the temporary __aclProbe hook in src/frontends/load-sql-files.ts.
import { test } from "bun:test";
import type { PoolClient } from "pg";
import pg from "pg";
import { startStandaloneSupabase } from "./containers.ts";
import {
  __aclProbe,
  findMatchingStatements,
  loadSqlFiles,
} from "../src/frontends/load-sql-files.ts";

const WATCHED = ["PUBLIC", "anon", "authenticated"];
const BULK =
  /^(grant|revoke)\b[\s\S]*\bon\s+all\s+(tables|sequences|functions|procedures|routines)\s+in\s+schema\b/i;
const bulkKinds = (sql: string) =>
  findMatchingStatements(sql, (s) => BULK.test(s)).map((s) =>
    s.slice(0, 6).toLowerCase(),
  );

const SNAP_SQL = `
with objs as (
  select 'function' kind, p.oid, p.oid::regprocedure::text ident, p.proowner owner, p.pronamespace nsp,
         p.proacl acl, 'f'::"char" adt, 'f'::"char" dt, 'pg_proc'::regclass cls
  from pg_proc p
  union all
  select case when c.relkind = 'S' then 'sequence' else 'relation' end, c.oid, c.oid::regclass::text, c.relowner, c.relnamespace,
         c.relacl, case when c.relkind = 'S' then 's' else 'r' end::"char", case when c.relkind = 'S' then 'S' else 'r' end::"char", 'pg_class'::regclass
  from pg_class c where c.relkind in ('r','v','m','f','p','S')
), o as (
  select objs.*,
    coalesce(acl, acldefault(adt, owner)) cur,
    coalesce((select d.defaclacl from pg_default_acl d where d.defaclrole = owner and d.defaclnamespace = 0 and d.defaclobjtype = dt), acldefault(adt, owner))
      || coalesce((select d.defaclacl from pg_default_acl d where d.defaclrole = owner and d.defaclnamespace = nsp and d.defaclobjtype = dt), '{}'::aclitem[]) def
  from objs
  where nsp not in ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
    and nsp not in (select oid from pg_namespace where nspname like 'pg\\_%')
    and not exists (select 1 from pg_depend x where x.classid = cls and x.objid = objs.oid and x.deptype = 'e')
), ex as (
  select kind, ident, 'cur' side, (aclexplode(cur)).* from o
  union all
  select kind, ident, 'def', (aclexplode(def)).* from o
)
select 'obj' t, kind, ident, null w, null priv, null cur, null def from o
union all
select 'eff', ex.kind, ex.ident, w.w, ex.privilege_type, bool_or(ex.side = 'cur'), bool_or(ex.side = 'def')
from ex cross join unnest($1::text[]) w(w)
where ex.grantee = 0 or (w.w <> 'PUBLIC' and pg_has_role(w.w, ex.grantee, 'USAGE'))
group by 2, 3, 4, 5`;

type Snap = {
  objs: Set<string>;
  eff: Map<string, { cur: boolean; def: boolean }>;
  ms: number;
};
async function snap(client: PoolClient): Promise<Snap> {
  const t0 = performance.now();
  const r = await client.query(SNAP_SQL, [WATCHED]);
  const s: Snap = { objs: new Set(), eff: new Map(), ms: 0 };
  for (const row of r.rows) {
    if (row.t === "obj") s.objs.add(`${row.kind} ${row.ident}`);
    else
      s.eff.set(`${row.kind} ${row.ident}|${row.w}|${row.priv}`, {
        cur: row.cur,
        def: row.def,
      });
  }
  s.ms = performance.now() - t0;
  return s;
}

const FN = (n: string) =>
  `create function public.${n}() returns int language sql as 'select 1';`;
const SECRET = `${FN("secret")}\nrevoke execute on function public.secret() from public, anon, authenticated;`;
type Case = { pre?: string; files: Record<string, string>; expect: string };
const cases: Record<string, Case> = {
  "01_689_repro": {
    files: {
      "functions/open.sql": FN("open_fn"),
      "functions/secret.sql": SECRET,
      "roles.sql":
        "grant execute on all functions in schema public to authenticated;",
    },
    expect: "flag secret()",
  },
  "02_689_bulk_file_sorted_first_but_retried": {
    files: {
      "00_roles.sql":
        "grant usage on schema app to authenticated;\ngrant execute on all functions in schema public to authenticated;",
      "functions/secret.sql": SECRET,
      "z_app.sql": "create schema app;",
    },
    expect:
      "flag secret() (file order says bulk grant runs first, the retry runs it last)",
  },
  "03_legit_revoke_all_then_grant_one_file": {
    files: {
      "functions/a.sql": FN("a"),
      "functions/b.sql": FN("b"),
      "roles.sql":
        "revoke all on all functions in schema public from public;\ngrant execute on all functions in schema public to authenticated;",
    },
    expect: "nothing",
  },
  "04_legit_revoke_all_then_grant_two_files": {
    files: {
      "functions/a.sql": FN("a"),
      "functions/b.sql": FN("b"),
      "roles/1_revoke.sql":
        "revoke all on all functions in schema public from public;",
      "roles/2_grant.sql":
        "grant execute on all functions in schema public to authenticated;",
    },
    expect: "nothing",
  },
  "05_legit_bulk_grant_on_tables_stock_defaults": {
    files: {
      "tables/a.sql": "create table public.a(id int);",
      "tables/b.sql": "create table public.b(id int);",
      "roles.sql": "grant select on all tables in schema public to anon;",
    },
    expect:
      "nothing (tables are closed by default, the bulk grant is the intent)",
  },
  "06_supabase_adp_table_reopened": {
    pre: "alter default privileges in schema public grant all on tables to anon, authenticated; alter default privileges in schema public grant all on functions to anon, authenticated; alter default privileges in schema public grant all on sequences to anon, authenticated;",
    files: {
      "tables/a.sql":
        "create table public.a(id int generated always as identity);",
      "tables/b.sql": "create table public.b(id int);",
      "tables/private.sql":
        "create table public.private(id int);\nrevoke all on public.private from anon, authenticated;",
      "functions/secret.sql": SECRET,
      "functions/open.sql": FN("open_fn"),
      "zz_roles.sql":
        "grant select on all tables in schema public to anon;\ngrant execute on all functions in schema public to authenticated;",
    },
    expect:
      "flag private SELECT for anon and secret() for authenticated, nothing on a, b, open_fn",
  },
  "07_supabase_adp_revoke_all_then_grant_select": {
    pre: "alter default privileges in schema public grant all on tables to anon, authenticated;",
    files: {
      "tables/a.sql": "create table public.a(id int);",
      "tables/b.sql": "create table public.b(id int);",
      "zz_roles.sql":
        "revoke all on all tables in schema public from anon;\ngrant select on all tables in schema public to anon;",
    },
    expect: "nothing (net narrowing)",
  },
  "08_adp_secure_by_default_then_bulk_grant": {
    files: {
      "00_defaults.sql":
        "alter default privileges revoke execute on functions from public;",
      "functions/a.sql": FN("a"),
      "functions/b.sql": FN("b"),
      "roles.sql":
        "grant execute on all functions in schema public to authenticated;",
    },
    expect: "nothing (functions are closed by default here)",
  },
  "09_revoke_inside_do_block": {
    files: {
      "functions/secret.sql": `${FN("secret")}\ndo $$ begin execute 'revoke execute on function public.secret() from public'; end $$;`,
      "roles.sql":
        "grant execute on all functions in schema public to authenticated;",
    },
    expect: "flag secret()",
  },
  "10_bulk_grant_inside_do_block": {
    files: {
      "functions/secret.sql": SECRET,
      "roles.sql":
        "do $$ begin execute 'grant execute on all functions in schema public to authenticated'; end $$;",
    },
    expect: "MISS in bulk mode (scanner cannot see it), flag in all-files mode",
  },
  "11_same_file_revoke_then_bulk_grant": {
    files: {
      "all.sql": `${SECRET}\ngrant execute on all functions in schema public to authenticated;`,
    },
    expect: "MISS (object does not exist before the file)",
  },
  "12_per_object_regrant_later_file": {
    files: {
      "functions/secret.sql": SECRET,
      "grants.sql":
        "grant execute on function public.secret() to authenticated;",
    },
    expect:
      "nothing in bulk mode; all-files mode flags an explicit grant (noise)",
  },
  "13_search_path_unqualified": {
    files: {
      "functions/secret.sql":
        "set search_path = public;\ncreate function secret() returns int language sql as 'select 1';\nrevoke execute on function secret() from public;",
      "roles.sql":
        "grant execute on all functions in schema public to authenticated;",
    },
    expect: "flag secret()",
  },
};

test.skipIf(!process.env["PROBE_OUT"])(
  "load snapshot probe (Supabase image)",
  async () => {
    const out: string[] = [];
    const sb = await startStandaloneSupabase();
    const pool = new pg.Pool({
      connectionString: sb.postgresConnectionUri(),
      max: 2,
    });
    out.push(
      "server: " +
        (await pool.query("select current_user, version()")).rows.map(
          (r) => `${r.current_user} ${r.version.slice(0, 40)}`,
        )[0],
    );
    out.push(
      "pg_default_acl in public: " +
        JSON.stringify(
          (
            await pool.query(
              "select defaclrole::regrole::text r, defaclobjtype t, defaclacl::text a from pg_default_acl where defaclnamespace = 'public'::regnamespace order by 1,2",
            )
          ).rows,
        ),
    );
    const seededSchemas = (
      await pool.query(
        "select nspname from pg_namespace where nspname <> 'public'",
      )
    ).rows.map((r) => r.nspname as string);
    const cleanup = async () => {
      await pool.query(`do $$ declare r record; begin
      for r in select c.oid::regclass::text n, c.relkind k from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','v','m','p') loop
        execute 'drop ' || case r.k when 'v' then 'view' when 'm' then 'materialized view' else 'table' end || ' if exists ' || r.n || ' cascade'; end loop;
      for r in select p.oid::regprocedure::text n from pg_proc p where p.pronamespace = 'public'::regnamespace loop execute 'drop function ' || r.n || ' cascade'; end loop;
    end $$; drop schema if exists app cascade; alter default privileges grant execute on functions to public;`);
    };
    const run = async (name: string, c: Case, mode: "bulk" | "all") => {
      await cleanup();
      const bulkNarrowed = new Set<string>();
      const flags: string[] = [];
      const other: string[] = [];
      let snaps = 0;
      let snapMs = 0;
      __aclProbe.hook = {
        wants: (sql) => mode === "all" || bulkKinds(sql).length > 0,
        snap: (client) => snap(client),
        record: (sql, b, a) => {
          const before = b as Snap;
          const after = a as Snap;
          snaps += 2;
          snapMs += before.ms + after.ms;
          const kinds = bulkKinds(sql);
          const label = sql.replace(/\s+/g, " ").slice(0, 70);
          for (const [key, v] of after.eff) {
            if (!v.cur) continue;
            const obj = key.split("|")[0]!;
            if (!before.objs.has(obj)) continue;
            const prev = before.eff.get(key);
            if (prev?.cur) continue;
            const belowDefault = prev?.def === true || v.def;
            if (belowDefault && !bulkNarrowed.has(key))
              flags.push(`${key}  <- ${label}`);
            else other.push(key);
          }
          if (kinds.includes("revoke"))
            for (const [key, v] of before.eff)
              if (v.cur && !after.eff.get(key)?.cur) bulkNarrowed.add(key);
        },
      };
      const files = Object.entries(c.files).map(([n, sql]) => ({
        name: n,
        sql,
      }));
      const t0 = performance.now();
      try {
        const r = await loadSqlFiles(files, pool, { seededSchemas });
        out.push(
          `[${mode}] rounds=${r.rounds} split=${JSON.stringify(r.splitFiles)} snapshots=${snaps} snapMs=${snapMs.toFixed(0)} loadMs=${(performance.now() - t0).toFixed(0)}`,
        );
      } catch (e) {
        out.push(`[${mode}] ERROR ${(e as Error).message.slice(0, 300)}`);
      }
      __aclProbe.hook = undefined;
      out.push(
        `[${mode}] FLAGS (${flags.length}): ${flags.length ? "\n    " + flags.slice(0, 12).join("\n    ") : "none"}`,
      );
      out.push(
        `[${mode}] widened but not below default / bulk-narrowed (not flagged): ${other.length}${other.length ? "  e.g. " + other.slice(0, 3).join(" ; ") : ""}`,
      );
    };

    const only = process.env["PROBE_ONLY"];
    for (const [name, c] of Object.entries(cases)) {
      if (only && !name.includes(only)) continue;
      out.push(`\n=== ${name}\nexpect: ${c.expect}`);
      await run(name, c, "bulk");
      await run(name, c, "all");
    }

    // cost: 400 tables + 400 functions, Supabase-style defaults, one bulk file
    const big: Case = {
      files: {},
      expect: "cost only",
    };
    for (let i = 0; i < 400; i++)
      big.files[`o/${String(i).padStart(3, "0")}.sql`] =
        `create table public.t${i}(id int generated always as identity);\n${FN(`f${i}`)}`;
    big.files["zz_roles.sql"] =
      "grant select on all tables in schema public to anon;";
    if (!only || only === "cost") {
      out.push(`\n=== 99_cost_400_tables_400_functions_400_sequences`);
      await run("cost", big, "bulk");
      if (!only) await run("cost", big, "all");
    }
    await Bun.write(process.env["PROBE_OUT"]!, out.join("\n") + "\n");
    await pool.end();
    await sb.stop();
  },
  900000,
);
