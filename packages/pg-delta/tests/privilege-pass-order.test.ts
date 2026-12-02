/**
 * End-to-end: a bulk grant in a later file must not re-open an object a
 * per-object revoke closed, because privileges are applied in pg-topo order.
 */
import { describe, expect, test } from "bun:test";
import { ShadowLoadError } from "../src/frontends/load-sql-files.ts";
import { planSchemaFiles } from "../src/frontends/schema-plan.ts";
import { rawProfile } from "../src/integrations/profile.ts";
import { createTestDb } from "./containers.ts";

const suffix = () => Math.random().toString(36).slice(2, 8);

async function planFor(files: { name: string; sql: string }[], role: string) {
  const target = await createTestDb("ppo_target");
  const shadow = await createTestDb("ppo_shadow");
  try {
    for (const db of [target, shadow]) {
      await db.pool.query(
        `DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role}; END IF; END $$;`,
      );
    }
    const planned = await planSchemaFiles(target.pool, shadow.pool, files, {
      profile: rawProfile,
    });
    return planned.plan.actions.map((a) => a.sql);
  } finally {
    await Promise.all([target.drop(), shadow.drop()]);
  }
}

describe("planSchemaFiles — privilege pass order", () => {
  test("bulk grant in a later file does not re-open a per-object revoke", async () => {
    const role = `ppo_auth_${suffix()}`;
    const sql = await planFor(
      [
        {
          name: "public/secret.sql",
          sql:
            "create function public.secret() returns int language sql as 'select 1';\n" +
            `revoke all on function public.secret() from public, ${role};`,
        },
        {
          name: "roles.sql",
          sql: `grant execute on all functions in schema public to ${role};`,
        },
      ],
      role,
    );

    expect(sql.filter((s) => /GRANT EXECUTE ON FUNCTION/i.test(s))).toEqual([]);
    expect(
      sql.some((s) => /CREATE OR REPLACE FUNCTION public\.secret/i.test(s)),
    ).toBe(true);
  }, 60_000);

  test("file names that already order the revoke last still plan no grant", async () => {
    const role = `ppo_auth_${suffix()}`;
    const sql = await planFor(
      [
        {
          name: "00_roles.sql",
          sql: `grant execute on all functions in schema public to ${role};`,
        },
        {
          name: "01_secret.sql",
          sql:
            "create function public.secret() returns int language sql as 'select 1';\n" +
            `revoke all on function public.secret() from public, ${role};`,
        },
      ],
      role,
    );

    expect(sql.filter((s) => /GRANT EXECUTE ON FUNCTION/i.test(s))).toEqual([]);
  }, 60_000);
});

describe("planSchemaFiles — privileges in files kept whole", () => {
  test("a revoke in a SET LOCAL file is not re-opened by a deferred bulk grant", async () => {
    const role = `ppo_auth_${suffix()}`;
    const sql = await planFor(
      [
        {
          name: "00_bulk.sql",
          sql: `grant execute on all functions in schema public to ${role};`,
        },
        {
          name: "01_secret.sql",
          sql:
            "set local search_path = public;\n" +
            "create function public.secret() returns int language sql as 'select 1';\n" +
            `revoke all on function public.secret() from public, ${role};`,
        },
      ],
      role,
    );

    expect(sql.filter((s) => /GRANT EXECUTE ON FUNCTION/i.test(s))).toEqual([]);
  }, 60_000);
});

describe("planSchemaFiles — failure locations after deferring privileges", () => {
  test("a stuck statement cites its authored line when grants were lifted out", async () => {
    const role = `ppo_auth_${suffix()}`;
    const target = await createTestDb("ppo_loc_target");
    const shadow = await createTestDb("ppo_loc_shadow");
    try {
      for (const db of [target, shadow]) {
        await db.pool.query(
          `DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role}; END IF; END $$;`,
        );
      }
      const error = await planSchemaFiles(
        target.pool,
        shadow.pool,
        [
          {
            name: "broken.sql",
            sql: `grant usage on schema public to ${role};\n\ncreate table public.t (c no_such_type);`,
          },
        ],
        { profile: rawProfile },
      ).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ShadowLoadError);
      const messages = (error as ShadowLoadError).details.map((d) => d.message);
      expect(messages.join("\n")).toMatch(/broken\.sql(#\d+)?: .*at line 3:/s);
    } finally {
      await Promise.all([target.drop(), shadow.drop()]);
    }
  }, 60_000);
});
