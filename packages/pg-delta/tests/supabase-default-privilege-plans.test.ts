/**
 * Supabase-profile default-privilege plans against a full-stack database
 * (bare image + the committed base-init fixture), applied as `postgres`.
 * Gated on `runSupabaseBareTests`.
 *
 * - #629: a new table in a user schema must not keep a grant that postgres's
 *   default privileges give it at creation when the desired table lacks it.
 * - #630: `schema apply` on an unchanged database must plan nothing; the
 *   base-init `{postgres=X/postgres}` default-privilege entry in `public` used
 *   to be read as "PUBLIC lost EXECUTE".
 */
import { afterAll, describe, expect, test } from "bun:test";
import pg from "pg";
import { apply } from "../src/apply/apply.ts";
import { buildSchemaExport } from "../src/frontends/schema-export.ts";
import { planSchemaFiles } from "../src/frontends/schema-plan.ts";
import { provisionCoLocatedShadow } from "../src/frontends/shadow.ts";
import { resolveProfile } from "../src/integrations/profile.ts";
import { supabaseProfile } from "../src/integrations/supabase.ts";
import { plan } from "../src/plan/plan.ts";
import {
  runSupabaseBareTests,
  startStandaloneSupabase,
  type StartedStandaloneSupabase,
} from "./containers.ts";
import { applySupabaseBaseInit } from "./supabase-base-init.ts";

const stacks: StartedStandaloneSupabase[] = [];
const pools: pg.Pool[] = [];
afterAll(async () => {
  await Promise.all(pools.map((p) => p.end().catch(() => {})));
  await Promise.all(stacks.map((s) => s.stop().catch(() => {})));
});

/** A full-stack Supabase database: base-init replayed, `postgres` connection. */
async function fullStack(): Promise<pg.Pool> {
  const stack = await startStandaloneSupabase();
  stacks.push(stack);
  const admin = new pg.Pool({ connectionString: stack.connectionUri() });
  await applySupabaseBaseInit(admin).finally(() => admin.end());
  const pool = new pg.Pool({
    connectionString: stack.postgresConnectionUri(),
    max: 3,
  });
  pool.on("error", () => {});
  pools.push(pool);
  return pool;
}

describe.skipIf(!runSupabaseBareTests)(
  "supabase profile: default privileges on a full-stack database",
  () => {
    // https://github.com/supabase/pg-toolbelt/issues/629
    // The default privilege is set after the desired table exists, so the
    // desired table has no service_role grant; the plan's CREATE (as postgres)
    // picks one up and must revoke it.
    test("a new user-schema table drops the default-privilege grant it should not have", async () => {
      const [source, desired] = await Promise.all([fullStack(), fullStack()]);
      await source.query(`
        CREATE SCHEMA app;
        ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO service_role;
      `);
      await desired.query(`
        CREATE SCHEMA app;
        CREATE TABLE app.t (id bigint);
        ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO service_role;
      `);

      const profile = await resolveProfile(source, supabaseProfile);
      const [src, dst] = await Promise.all([
        profile.extract(source),
        profile.extract(desired),
      ]);
      const migration = plan(src.factBase, dst.factBase, {
        ...profile.planOptions,
        renames: "off",
        compact: true,
      });
      const report = await apply(migration, source, {
        ...profile.applyOptions,
      });
      expect(report.status).toBe("applied");

      const canSelect = `SELECT has_table_privilege('service_role', 'app.t', 'SELECT') AS can`;
      const [applied, wanted] = await Promise.all([
        source.query<{ can: boolean }>(canSelect),
        desired.query<{ can: boolean }>(canSelect),
      ]);
      expect(wanted.rows[0]!.can).toBe(false);
      expect(applied.rows[0]!.can).toBe(false);
    }, 300_000);

    // https://github.com/supabase/pg-toolbelt/issues/630
    test("schema apply on an unchanged database plans no default-privilege change", async () => {
      const target = await startStandaloneSupabase();
      stacks.push(target);
      const admin = new pg.Pool({ connectionString: target.connectionUri() });
      await applySupabaseBaseInit(admin).finally(() => admin.end());
      const targetPg = new pg.Pool({
        connectionString: target.postgresConnectionUri(),
        max: 3,
      });
      targetPg.on("error", () => {});
      pools.push(targetPg);

      const exported = await buildSchemaExport(targetPg, {
        profile: supabaseProfile,
        layout: "grouped",
      });
      const shadow = await provisionCoLocatedShadow(
        target.postgresConnectionUri(),
      );
      const shadowPg = new pg.Pool({ connectionString: shadow.url, max: 3 });
      shadowPg.on("error", () => {});
      try {
        const planned = await planSchemaFiles(
          targetPg,
          shadowPg,
          exported.files,
          {
            profile: supabaseProfile,
            manifest: exported.manifest,
            seedAssumedSchemas: true,
          },
        );
        expect(planned.plan.actions.map((a) => a.sql)).toEqual([]);
      } finally {
        await shadowPg.end();
        await shadow.cleanup();
      }
    }, 300_000);
  },
);
