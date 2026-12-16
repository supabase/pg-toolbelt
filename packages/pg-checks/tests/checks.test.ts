/**
 * RFC §9 on real supabase/postgres images, through a CLI-faithful executor.
 * Tests in one image run serially on one cluster: D1 checks every finding in the
 * exposed schemas, so each test owns a schema and passes it as the only exposed one.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type pg from "pg";
import {
  RULES,
  buildCheckBlock,
  buildInTransactionWarnRead,
  parseInTransactionWarnRead,
  resolvePolicy,
} from "../src/index.ts";
import { applyMigrationLikeCli, readFindings } from "./cli-executor.ts";
import {
  SUPABASE_IMAGES,
  type SupabasePostgres,
  startSupabasePostgres,
} from "./supabase-postgres.ts";

const majors = (process.env["PGCHECKS_PG"] ?? "17,15").split(
  ",",
) as (keyof typeof SUPABASE_IMAGES)[];

const errorOn = (rule: string, extra: Record<string, unknown> = {}) =>
  resolvePolicy({ [rule]: "error", ...extra });

describe.each(majors)("supabase/postgres %s", (major) => {
  let db: SupabasePostgres;
  let client: pg.Client;
  let seq = 0;

  beforeAll(async () => {
    db = await startSupabasePostgres(SUPABASE_IMAGES[major]);
    client = await db.connect("postgres");
  }, 240_000);

  afterAll(async () => {
    await client?.end();
    await db?.stop();
  });

  /** A schema exposed to anon/authenticated like `public`, plus a fresh version. */
  async function fixture(on: pg.Client = client) {
    seq += 1;
    const schema = `s${seq}`;
    await on.query(`create schema ${schema};
      grant usage on schema ${schema} to anon, authenticated;
      alter default privileges in schema ${schema} grant select on tables to anon, authenticated;`);
    return {
      schema,
      version: `${20260101000000 + seq}`,
      exposedSchemas: [schema],
    };
  }

  const exists = async (relation: string) =>
    (
      await client.query(
        "select pg_catalog.to_regclass($1) is not null as ok",
        [relation],
      )
    ).rows[0].ok as boolean;
  const historyRows = async (version: string) =>
    Number(
      (
        await client.query(
          "select count(*) from supabase_migrations.schema_migrations where version = $1",
          [version],
        )
      ).rows[0].count,
    );

  test("a blocked file leaves no object and no history row", async () => {
    const { schema, version, exposedSchemas } = await fixture();
    const result = await applyMigrationLikeCli(
      client,
      {
        version,
        name: "blocked",
        statements: [`create table ${schema}.t (id int primary key)`],
      },
      errorOn("rls_disabled_in_public"),
      { exposedSchemas },
    );
    expect(result.outcome).toBe("blocked");
    if (result.outcome !== "blocked" || result.check.kind !== "blocked") return;
    expect(
      result.check.errors.map((f) => [f.rule, f.schema, f.name, f.type]),
    ).toEqual([["rls_disabled_in_public", schema, "t", "table"]]);
    expect(await exists(`${schema}.t`)).toBe(false);
    expect(await historyRows(version)).toBe(0);
  });

  test("a blocked file carries no warnings: the check evaluates only rules at error", async () => {
    const { schema, version, exposedSchemas } = await fixture();
    const result = await applyMigrationLikeCli(
      client,
      {
        version,
        name: "warn_not_in_check",
        statements: [
          `create table ${schema}.t (id int primary key)`,
          `create table ${schema}.w (id int primary key)`,
          `alter table ${schema}.w enable row level security`,
        ],
      },
      errorOn("rls_disabled_in_public"),
      { exposedSchemas },
    );
    expect(result.outcome).toBe("blocked");
    if (result.outcome !== "blocked" || result.check.kind !== "blocked") return;
    expect(result.check.warnings).toEqual([]);
    expect(result.check.warningCount).toBe(0);
  });

  test("the same block through pg-meta's role and a one-string begin/commit batch", async () => {
    const admin = await db.connect("supabase_admin");
    try {
      const { schema, version, exposedSchemas } = await fixture(admin);
      const block = buildCheckBlock(errorOn("rls_disabled_in_public"), {
        exposedSchemas,
      });
      const error = await admin
        .query(
          `begin;
create table ${schema}.t (id int primary key);
${block}
insert into supabase_migrations.schema_migrations(version, name, statements) values ('${version}', 'mgmt', '{}');
commit;`,
        )
        .then(
          () => null,
          (e: unknown) => e as { code?: string; detail?: string },
        );
      expect(error?.code).toBe("SB001");
      expect(JSON.parse(error?.detail ?? "{}").errors[0].metadata).toEqual({
        schema,
        name: "t",
        type: "table",
      });
      await admin.query("rollback");
      expect(await exists(`${schema}.t`)).toBe(false);
      expect(await historyRows(version)).toBe(0);
    } finally {
      await admin.end();
    }
  });

  test("a passing check restores the file's own SET LOCALs before the history insert", async () => {
    const { schema, version, exposedSchemas } = await fixture();
    await client.query(`create schema if not exists obs;
      create table if not exists obs.seen (version text, statement_timeout text, search_path text, db_schemas text, quote_all text);
      create or replace function obs.record() returns trigger language plpgsql as $$
      begin
        insert into obs.seen values (new.version, pg_catalog.current_setting('statement_timeout'),
          pg_catalog.current_setting('search_path'), pg_catalog.current_setting('pgrst.db_schemas', true),
          pg_catalog.current_setting('quote_all_identifiers'));
        return new;
      end $$;
      create or replace trigger record before insert on supabase_migrations.schema_migrations
        for each row execute function obs.record();`);
    const result = await applyMigrationLikeCli(
      client,
      {
        version,
        name: "secure",
        statements: [
          "set local statement_timeout = '7min'",
          `set local search_path = ${schema}, public`,
          "select pg_catalog.set_config('pgrst.db_schemas', 'mine', true)",
          "set local quote_all_identifiers = on",
          "create table t (id int primary key)",
          "alter table t enable row level security",
          "create policy p on t for select to authenticated using (auth.uid() is not null)",
        ],
      },
      errorOn("rls_disabled_in_public", { rls_enabled_no_policy: "error" }),
      { exposedSchemas },
    );
    expect(result.outcome).toBe("applied");
    expect(await historyRows(version)).toBe(1);
    const seen = await client.query(
      "select * from obs.seen where version = $1",
      [version],
    );
    expect(seen.rows[0]).toEqual({
      version,
      statement_timeout: "7min",
      search_path: `${schema}, public`,
      db_schemas: "mine",
      quote_all: "on",
    });
    await client.query(
      "drop trigger record on supabase_migrations.schema_migrations",
    );
  });

  test("nothing the check sets leaks into the session after commit or rollback", async () => {
    const { schema, version, exposedSchemas } = await fixture();
    const settings = async () =>
      (
        await client.query(
          "select pg_catalog.current_setting('statement_timeout') as st, pg_catalog.current_setting('search_path') as sp, pg_catalog.current_setting('pgrst.db_schemas', true) as dbs",
        )
      ).rows[0];
    await client.query("set statement_timeout = '42s'");
    const before = await settings();
    const policy = errorOn("rls_disabled_in_public");
    const applied = await applyMigrationLikeCli(
      client,
      { version, name: "ok", statements: ["select 1"] },
      policy,
      { exposedSchemas },
    );
    expect(applied.outcome).toBe("applied");
    // applyMigrationLikeCli starts with RESET ALL, like the CLI.
    expect((await settings()).st).toBe("0");
    await client.query("set statement_timeout = '42s'");
    const blocked = await applyMigrationLikeCli(
      client,
      {
        version: `${version}1`,
        name: "no",
        statements: [`create table ${schema}.t (id int)`],
      },
      policy,
      { exposedSchemas },
    );
    expect(blocked.outcome).toBe("blocked");
    await client.query("set statement_timeout = '42s'");
    await readFindings(client, resolvePolicy({}), exposedSchemas);
    const after = await settings();
    expect(after.st).toBe(before.st);
    expect(after.sp).toBe(before.sp);
    // A placeholder set with is_local survives the transaction as '' (not NULL):
    // splinter then sees no exposed schema, so every read must set it (O23).
    expect(before.dbs === null || before.dbs === "").toBe(true);
    expect(after.dbs).toBe("");
  });

  test("warn applies the file and the after-commit read reports it", async () => {
    const { schema, version, exposedSchemas } = await fixture();
    const policy = resolvePolicy({});
    const result = await applyMigrationLikeCli(
      client,
      {
        version,
        name: "warn",
        statements: [`create table ${schema}.t (id int primary key)`],
      },
      policy,
      { exposedSchemas },
    );
    expect(result.outcome).toBe("applied");
    expect(await exists(`${schema}.t`)).toBe(true);
    expect(await historyRows(version)).toBe(1);
    const findings = await readFindings(client, policy, exposedSchemas);
    expect(
      findings
        .filter((f) => f.schema === schema)
        .map((f) => [f.rule, f.severity, f.name]),
    ).toEqual([["rls_disabled_in_public", "warn", "t"]]);
  });

  test("off skips the rule in the check and in the read", async () => {
    const { schema, version, exposedSchemas } = await fixture();
    const policy = resolvePolicy({
      rls_disabled_in_public: "off",
      rls_enabled_no_policy: "error",
    });
    const result = await applyMigrationLikeCli(
      client,
      {
        version,
        name: "off",
        statements: [`create table ${schema}.t (id int primary key)`],
      },
      policy,
      { exposedSchemas },
    );
    expect(result.outcome).toBe("applied");
    const findings = await readFindings(client, policy, exposedSchemas);
    expect(findings.filter((f) => f.schema === schema)).toEqual([]);
  });

  test("exclude skips only that relation", async () => {
    const { schema, version, exposedSchemas } = await fixture();
    const policy = errorOn("rls_disabled_in_public", {
      exclude: { rls_disabled_in_public: [`${schema}.legacy`] },
    });
    const both = await applyMigrationLikeCli(
      client,
      {
        version,
        name: "both",
        statements: [
          `create table ${schema}.legacy (id int)`,
          `create table ${schema}.fresh (id int)`,
        ],
      },
      policy,
      { exposedSchemas },
    );
    expect(both.outcome).toBe("blocked");
    if (both.outcome !== "blocked" || both.check.kind !== "blocked") return;
    expect(both.check.errors.map((f) => f.name)).toEqual(["fresh"]);
    const legacyOnly = await applyMigrationLikeCli(
      client,
      {
        version,
        name: "legacy",
        statements: [`create table ${schema}.legacy (id int)`],
      },
      policy,
      { exposedSchemas },
    );
    expect(legacyOnly.outcome).toBe("applied");
    expect(await exists(`${schema}.legacy`)).toBe(true);
  });

  test("an exclusion for one rule leaves the same object reported under another rule", async () => {
    const { schema, version, exposedSchemas } = await fixture();
    const policy = errorOn("rls_disabled_in_public", {
      policy_exists_rls_disabled: "error",
      exclude: { rls_disabled_in_public: [`${schema}.t`] },
    });
    const result = await applyMigrationLikeCli(
      client,
      {
        version,
        name: "per-rule",
        statements: [
          `create table ${schema}.t (id int primary key)`,
          `create policy p on ${schema}.t using (true)`,
        ],
      },
      policy,
      { exposedSchemas },
    );
    expect(result.outcome).toBe("blocked");
    if (result.outcome !== "blocked" || result.check.kind !== "blocked") return;
    expect(result.check.errors.map((f) => [f.rule, f.name])).toEqual([
      ["policy_exists_rls_disabled", "t"],
    ]);
    // The blocked file rolled back, so commit t under a warn-only policy to
    // give the read something to report or drop.
    const applied = await applyMigrationLikeCli(
      client,
      {
        version,
        name: "per-rule-applied",
        statements: [
          `create table ${schema}.t (id int primary key)`,
          `create policy p on ${schema}.t using (true)`,
        ],
      },
      resolvePolicy({}),
      { exposedSchemas },
    );
    expect(applied.outcome).toBe("applied");
    const rlsOnly = { policy_exists_rls_disabled: "off" };
    const unexcluded = await readFindings(
      client,
      errorOn("rls_disabled_in_public", rlsOnly),
      exposedSchemas,
    );
    expect(
      unexcluded
        .filter((f) => f.schema === schema)
        .map((f) => [f.rule, f.name]),
    ).toEqual([["rls_disabled_in_public", "t"]]);
    const excluded = await readFindings(
      client,
      errorOn("rls_disabled_in_public", {
        ...rlsOnly,
        exclude: { rls_disabled_in_public: [`${schema}.t`] },
      }),
      exposedSchemas,
    );
    expect(excluded.filter((f) => f.schema === schema)).toEqual([]);
  });

  test("a check over its timeout fails closed with SB002 and rolls back", async () => {
    const { schema, version, exposedSchemas } = await fixture();
    const result = await applyMigrationLikeCli(
      client,
      {
        version,
        name: "slow",
        statements: [`create table ${schema}.t (id int primary key)`],
      },
      // Every rule at error: the check only evaluates error rules, and one rule
      // can finish inside 1 ms.
      resolvePolicy(Object.fromEntries(RULES.map((rule) => [rule, "error"]))),
      { exposedSchemas, timeoutMs: 1 },
    );
    expect(result.outcome).toBe("timed_out");
    expect(await exists(`${schema}.t`)).toBe(false);
    expect(await historyRows(version)).toBe(0);
  });

  test("a cancel inside the DO handler surfaces as SB002 and rolls back", async () => {
    const { schema, version, exposedSchemas } = await fixture();
    // An access exclusive lock on pg_policy from a second connection blocks the
    // rule scan inside the DO's EXECUTE (after the handler exists), so the
    // timeout cancel lands there every time.
    const locker = await db.connect("supabase_admin");
    let result: Awaited<ReturnType<typeof applyMigrationLikeCli>>;
    try {
      // Drops the lock on its own if the check's timeout ever stops firing.
      await locker.query("set idle_in_transaction_session_timeout = '5s'");
      await locker.query("begin");
      await locker.query(
        "lock table pg_catalog.pg_policy in access exclusive mode",
      );
      result = await applyMigrationLikeCli(
        client,
        {
          version,
          name: "slow-scan",
          statements: [`create table ${schema}.t (id int primary key)`],
        },
        resolvePolicy(Object.fromEntries(RULES.map((rule) => [rule, "error"]))),
        { exposedSchemas, timeoutMs: 100 },
      );
    } finally {
      await locker.query("rollback").catch(() => undefined);
      await locker.end();
    }
    expect(result.outcome).toBe("timed_out");
    if (result.outcome !== "timed_out") return;
    expect(result.rawCode).toBe("SB002");
    expect(await exists(`${schema}.t`)).toBe(false);
    expect(await historyRows(version)).toBe(0);
  });

  test("quote_all_identifiers does not hide policy findings from the check or the read", async () => {
    const { schema, version, exposedSchemas } = await fixture();
    const policy = errorOn("rls_policy_always_true", {
      rls_references_user_metadata: "error",
    });
    const result = await applyMigrationLikeCli(
      client,
      {
        version,
        name: "quoted",
        statements: [
          "set quote_all_identifiers = on",
          `create table ${schema}.t (id int primary key)`,
          `alter table ${schema}.t enable row level security`,
          `create policy always on ${schema}.t for update to authenticated using (true)`,
          `create policy meta on ${schema}.t for select to authenticated using ((current_setting('request.jwt.claims', true)::jsonb -> 'user_metadata' ->> 'role') = 'admin')`,
        ],
      },
      policy,
      { exposedSchemas },
    );
    if (result.outcome === "apply_error") throw result.error;
    expect(result.outcome).toBe("blocked");
    if (result.outcome !== "blocked" || result.check.kind !== "blocked") return;
    expect(result.check.errors.map((f) => f.rule).sort()).toEqual([
      "rls_policy_always_true",
      "rls_references_user_metadata",
    ]);
    expect(await exists(`${schema}.t`)).toBe(false);

    // The after-commit read runs in a session that has the setting on too.
    await applyMigrationLikeCli(
      client,
      {
        version,
        name: "quoted-applied",
        statements: [
          `create table ${schema}.t (id int primary key)`,
          `alter table ${schema}.t enable row level security`,
          `create policy always on ${schema}.t for update to authenticated using (true)`,
          `create policy meta on ${schema}.t for select to authenticated using ((current_setting('request.jwt.claims', true)::jsonb -> 'user_metadata' ->> 'role') = 'admin')`,
        ],
      },
      resolvePolicy({}),
      { exposedSchemas },
    );
    await client.query("set quote_all_identifiers = on");
    try {
      const findings = await readFindings(client, policy, exposedSchemas);
      expect(
        findings
          .filter((f) => f.schema === schema)
          .map((f) => f.rule)
          .sort(),
      ).toEqual(["rls_policy_always_true", "rls_references_user_metadata"]);
      expect(
        (await client.query("show quote_all_identifiers")).rows[0]
          .quote_all_identifiers,
      ).toBe("on");
    } finally {
      await client.query("reset quote_all_identifiers");
    }
  });

  test("quote_all_identifiers does not hide policy findings from the in-transaction warn read", async () => {
    const admin = await db.connect("supabase_admin");
    try {
      const { schema, exposedSchemas } = await fixture(admin);
      const policy = resolvePolicy({});
      await admin.query("set quote_all_identifiers = on");
      const results = await admin.query(`begin;
create table ${schema}.t (id int primary key);
alter table ${schema}.t enable row level security;
create policy always on ${schema}.t for update to authenticated using (true);
create policy meta on ${schema}.t for select to authenticated using ((current_setting('request.jwt.claims', true)::jsonb -> 'user_metadata' ->> 'role') = 'admin');
${buildInTransactionWarnRead(policy, { exposedSchemas })}
commit;`);
      const rows = (Array.isArray(results) ? results : [results]).flatMap(
        (r) => r.rows,
      );
      const read = parseInTransactionWarnRead(rows, policy);
      expect("findings" in read).toBe(true);
      if (!("findings" in read)) return;
      expect(
        read.findings
          .filter((f) => f.schema === schema)
          .map((f) => f.rule)
          .sort(),
      ).toEqual(["rls_policy_always_true", "rls_references_user_metadata"]);
      expect(
        (await admin.query("show quote_all_identifiers")).rows[0]
          .quote_all_identifiers,
      ).toBe("on");
    } finally {
      await admin.end();
    }
  });

  test("the check timeout does not cut the file's own slow statement", async () => {
    const { schema, version, exposedSchemas } = await fixture();
    const result = await applyMigrationLikeCli(
      client,
      {
        version,
        name: "slow-file",
        statements: [
          "select pg_catalog.pg_sleep(0.6)",
          `create table ${schema}.t (id int primary key)`,
          `alter table ${schema}.t enable row level security`,
        ],
      },
      errorOn("rls_disabled_in_public"),
      { exposedSchemas, timeoutMs: 500 },
    );
    expect(result.outcome).toBe("applied");
  });

  test("only the exposed schemas passed in are checked by exposure-scoped rules", async () => {
    const { schema, version } = await fixture();
    const policy = errorOn("rls_disabled_in_public");
    const unexposed = await applyMigrationLikeCli(
      client,
      {
        version,
        name: "hidden",
        statements: [`create table ${schema}.t (id int)`],
      },
      policy,
      {},
    );
    expect(unexposed.outcome).toBe("applied");
    expect(
      (await readFindings(client, policy, ["public", schema])).map((f) => [
        f.schema,
        f.name,
      ]),
    ).toContainEqual([schema, "t"]);
  });

  test("rules that ignore pgrst.db_schemas see every user schema", async () => {
    const { schema, version } = await fixture();
    const policy = errorOn("rls_enabled_no_policy");
    const result = await applyMigrationLikeCli(
      client,
      {
        version,
        name: "rls-no-policy",
        statements: [
          `create table ${schema}.t (id int)`,
          `alter table ${schema}.t enable row level security`,
        ],
      },
      policy,
      { exposedSchemas: ["public"] },
    );
    expect(result.outcome).toBe("blocked");
    if (result.outcome !== "blocked" || result.check.kind !== "blocked") {
      throw new Error("expected a blocked check");
    }
    expect(
      result.check.errors.map((f) => [f.rule, f.schema, f.name]),
    ).toContainEqual(["rls_enabled_no_policy", schema, "t"]);
  });

  test("a file the CLI splits applies without the in-transaction check, then reports", async () => {
    const { schema, version, exposedSchemas } = await fixture();
    const policy = errorOn("rls_disabled_in_public");
    const concurrently = await applyMigrationLikeCli(
      client,
      {
        version,
        name: "concurrently",
        statements: [
          `create table ${schema}.t (id int)`,
          `create index concurrently t_id on ${schema}.t (id)`,
        ],
      },
      policy,
      { exposedSchemas },
    );
    expect(concurrently).toMatchObject({ outcome: "applied", split: true });
    const authored = await applyMigrationLikeCli(
      client,
      {
        version: `${version}1`,
        name: "authored",
        statements: ["begin", `create table ${schema}.u (id int)`, "commit"],
      },
      policy,
      { exposedSchemas },
    );
    expect(authored).toMatchObject({ outcome: "applied", split: true });
    expect(await historyRows(version)).toBe(1);
    const findings = await readFindings(client, policy, exposedSchemas);
    expect(
      findings
        .filter((f) => f.schema === schema)
        .map((f) => [f.severity, f.name])
        .sort(([, a], [, b]) => String(a).localeCompare(String(b))),
    ).toEqual([
      ["error", "t"],
      ["error", "u"],
    ]);
  });
});
