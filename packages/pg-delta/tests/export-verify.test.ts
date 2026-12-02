/**
 * `verifyExportRoundTrip`: reload an export into a fresh shadow and plan it
 * against the source with the export's own profile. An empty plan means
 * `load(export(db)) == db` held for this database.
 *
 * Docker required.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import {
  renderExportRoundTripWarning,
  verifyExportRoundTrip,
} from "../src/frontends/export-verify.ts";
import { buildSchemaExport } from "../src/frontends/schema-export.ts";
import { extract } from "../src/extract/extract.ts";
import {
  type IntegrationProfile,
  rawProfile,
} from "../src/integrations/profile.ts";
import { saveSnapshot } from "../src/frontends/index.ts";
import { sharedCluster, type TestDb } from "./containers.ts";

const corpusSql = (scenario: string, side: "a" | "b"): string =>
  readFileSync(
    new URL(`../corpus/${scenario}/${side}.sql`, import.meta.url),
    "utf8",
  );

const dbs: TestDb[] = [];
afterAll(async () => {
  await Promise.all(dbs.map((d) => d.drop().catch(() => {})));
});

async function exportAndVerify(sql: string, prefix: string) {
  const cluster = await sharedCluster();
  const src = await cluster.createDb(`${prefix}_src`);
  const shadow = await cluster.createDb(`${prefix}_shd`);
  dbs.push(src, shadow);
  await src.pool.query(sql);
  const exported = await buildSchemaExport(src.pool, { profile: rawProfile });
  return verifyExportRoundTrip(src.pool, shadow.pool, exported);
}

describe("verifyExportRoundTrip", () => {
  test("a faithful export round-trips", async () => {
    const result = await exportAndVerify(
      corpusSql("partitioned-table-operations--partition-index-rename", "a"),
      "xv_clean",
    );
    expect(result.status).toBe("match");
    expect(result.ok).toBe(true);
    expect(result.differences).toEqual([]);
    expect(renderExportRoundTripWarning(result)).toBeUndefined();
  }, 120_000);

  // #638: the partition's custom index name is not exported.
  test("a lost partition index name is a mismatch", async () => {
    const result = await exportAndVerify(
      corpusSql("partitioned-table-operations--partition-index-rename", "b"),
      "xv_638",
    );
    expect(result.status).toBe("mismatch");
    expect(result.ok).toBe(false);
    expect(result.differences).toContainEqual(
      expect.objectContaining({
        id: { kind: "index", schema: "s", name: "t_a_k_idx_r" },
        kind: "index",
        verbs: ["drop"],
      }),
    );
    expect(renderExportRoundTripWarning(result)).toMatchInlineSnapshot(`
      "Warning: the exported schema does not reproduce your database (pg-delta export bug).
      Reloading the export directory into a fresh shadow produced 2 difference(s):
        index  s.t_a_k_idx_r  (missing after reload)
        index  s.t_a_k_idx    (added by reload)
      Your database was not changed, but the export directory may produce an unexpected migration on the next plan.

      Help us fix it: open an issue at
        https://github.com/supabase/pg-toolbelt/issues/new?labels=export-roundtrip
      with this output and your pg-delta version, and attach the files
      in the export directory that define these objects, after removing anything sensitive."
    `);
  }, 120_000);

  // #622: a child that redeclares an inherited column exports an ADD COLUMN
  // the reload cannot apply.
  test("an export the shadow cannot load is a load failure", async () => {
    const result = await exportAndVerify(
      corpusSql("table-ops--inherits-redeclared-column-retype", "a"),
      "xv_622",
    );
    expect(result.status).toBe("load_failure");
    expect(result.ok).toBe(false);
    expect(result.loadFailure?.message).toContain(
      'column "x" of relation "z_child" already exists',
    );
    expect(result.loadFailure?.file).toContain("z_child");
    expect(result.loadFailure?.statement).toMatch(/ADD COLUMN/i);
    expect(result.loadFailure?.sqlstate).toBe("42701");
    expect(renderExportRoundTripWarning(result)).toMatchInlineSnapshot(`
      "Warning: the exported schema could not be reloaded.
      Loading the export directory into a fresh shadow failed in s/tables/z_child.sql:3:
        ALTER TABLE "s"."z_child" ADD COLUMN "x" integer
        ERROR: column "x" of relation "z_child" already exists (SQLSTATE 42701)
      Your database was not changed, but the export directory may produce an unexpected migration on the next plan.

      Help us fix it: open an issue at
        https://github.com/supabase/pg-toolbelt/issues/new?labels=export-roundtrip
      with this output and your pg-delta version, and attach the files
      in the export directory that define the failing statement, after removing anything sensitive."
    `);
  }, 120_000);

  test("a shadow the check cannot use is skipped, not a mismatch", async () => {
    const cluster = await sharedCluster();
    const src = await cluster.createDb("xv_skip_src");
    dbs.push(src);
    await src.pool.query("CREATE TABLE public.t (id int)");
    const exported = await buildSchemaExport(src.pool, {
      profile: rawProfile,
    });
    // The source as its own shadow: planSchemaFiles refuses before loading.
    const result = await verifyExportRoundTrip(src.pool, src.pool, exported);
    expect(result.status).toBe("skipped");
    expect(result.ok).toBe(false);
    expect(result.skipped?.code).toBe("same_database");
    expect(result.skipped?.reason).toContain("same observed database");
  }, 120_000);

  test("a shadow role that cannot read pg_control_system() is skipped", async () => {
    const cluster = await sharedCluster();
    const src = await cluster.createDb("xv_ctl_src");
    const shadow = await cluster.createDb("xv_ctl_shd");
    dbs.push(src, shadow);
    await src.pool.query("CREATE TABLE public.t (id int)");
    await cluster.adminPool.query(
      `DO $$ BEGIN CREATE ROLE xv_noctl LOGIN PASSWORD 'xv_noctl'; EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
    );
    await shadow.pool.query(
      "REVOKE EXECUTE ON FUNCTION pg_catalog.pg_control_system() FROM PUBLIC",
    );
    const uri = new URL(shadow.uri);
    uri.username = "xv_noctl";
    uri.password = "xv_noctl";
    const limited = new pg.Pool({ connectionString: uri.toString(), max: 1 });
    try {
      const exported = await buildSchemaExport(src.pool, {
        profile: rawProfile,
      });
      const result = await verifyExportRoundTrip(src.pool, limited, exported);
      expect(result.status).toBe("skipped");
      expect(result.skipped?.code).toBe("identity_unavailable");
    } finally {
      await limited.end();
      await cluster.adminPool
        .query("DROP ROLE IF EXISTS xv_noctl")
        .catch(() => {});
    }
  }, 120_000);

  test("a shadow that lacks an extension the export creates is skipped", async () => {
    const cluster = await sharedCluster();
    const src = await cluster.createDb("xv_ext_src");
    const shadow = await cluster.createDb("xv_ext_shd");
    dbs.push(src, shadow);
    await src.pool.query("CREATE TABLE public.t (id int)");
    const exported = await buildSchemaExport(src.pool, { profile: rawProfile });
    // stands in for an extension the source server has and the shadow lacks;
    // the server file depends on it and loads first, so it fails first too
    exported.files.unshift(
      {
        name: "public/servers/xv_s.sql",
        sql: "CREATE SERVER xv_s FOREIGN DATA WRAPPER xv_absent_fdw;\n",
      },
      {
        name: "public/extensions/xv_absent.sql",
        sql: "CREATE EXTENSION xv_absent;\n",
      },
    );
    const result = await verifyExportRoundTrip(src.pool, shadow.pool, exported);
    expect(result.status).toBe("skipped");
    expect(result.skipped?.code).toBe("shadow_missing_extension");
  }, 120_000);

  // 0A000 also covers a wrong SCHEMA for an extension the shadow does ship
  test("a CREATE EXTENSION the shadow rejects for another reason is a load failure", async () => {
    const cluster = await sharedCluster();
    const src = await cluster.createDb("xv_exs_src");
    const shadow = await cluster.createDb("xv_exs_shd");
    dbs.push(src, shadow);
    await src.pool.query("CREATE TABLE public.t (id int)");
    const exported = await buildSchemaExport(src.pool, { profile: rawProfile });
    exported.files.unshift({
      name: "public/extensions/plperl.sql",
      sql: 'CREATE EXTENSION "plperl" SCHEMA "public";\n',
    });
    const result = await verifyExportRoundTrip(src.pool, shadow.pool, exported);
    expect(result.status).toBe("load_failure");
    expect(result.loadFailure?.sqlstate).toBe("0A000");
  }, 120_000);

  test("a database-scope export carrying cluster DDL is a load failure", async () => {
    const cluster = await sharedCluster();
    const src = await cluster.createDb("xv_cdl_src");
    const shadow = await cluster.createDb("xv_cdl_shd");
    dbs.push(src, shadow);
    await src.pool.query("CREATE TABLE public.t (id int)");
    const exported = await buildSchemaExport(src.pool, { profile: rawProfile });
    exported.files.push({ name: "roles.sql", sql: "CREATE ROLE xv_r;\n" });
    const result = await verifyExportRoundTrip(src.pool, shadow.pool, exported);
    expect(result.status).toBe("load_failure");
    expect(result.loadFailure?.message).toContain("cluster DDL");
  }, 120_000);

  describe("with a profile baseline", () => {
    const profile: IntegrationProfile = {
      id: "xv-baseline",
      handlers: [],
      policy: { id: "xv-baseline", baseline: "fresh" },
    };

    async function exportOverBaseline(prefix: string, sql: string) {
      const cluster = await sharedCluster();
      const src = await cluster.createDb(`${prefix}_src`);
      const shadow = await cluster.createDb(`${prefix}_shd`);
      dbs.push(src, shadow);
      const baselineDir = mkdtempSync(join(tmpdir(), "pgdn-xv-baseline-"));
      try {
        const { factBase, pgVersion } = await extract(src.pool);
        saveSnapshot(factBase, pgVersion, join(baselineDir, "fresh.json"));
        if (sql !== "") await src.pool.query(sql);
        const exported = await buildSchemaExport(src.pool, {
          profile,
          resolveOptions: { baselineDir },
        });
        // no profile inputs repeated: verification uses the export's own
        const result = await verifyExportRoundTrip(
          src.pool,
          shadow.pool,
          exported,
        );
        return { exported, result };
      } finally {
        rmSync(baselineDir, { recursive: true, force: true });
      }
    }

    test("verification resolves the export's baseline override", async () => {
      const { result } = await exportOverBaseline(
        "xv_bl",
        "CREATE TABLE public.t (id int)",
      );
      expect(result.status).toBe("match");
    }, 120_000);

    test("an export the baseline empties still verifies", async () => {
      const { exported, result } = await exportOverBaseline("xv_empty", "");
      expect(exported.files.map((f) => f.sql.trim()).join("")).toBe("");
      expect(result.status).toBe("match");
    }, 120_000);
  });
});
