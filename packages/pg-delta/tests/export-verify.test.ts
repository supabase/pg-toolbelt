/**
 * `verifyExportRoundTrip`: reload an export into a fresh shadow and plan it
 * against the source with the export's own profile. An empty plan means
 * `load(export(db)) == db` held for this database.
 *
 * Docker required.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  renderExportRoundTripWarning,
  verifyExportRoundTrip,
} from "../src/frontends/export-verify.ts";
import { buildSchemaExport } from "../src/frontends/schema-export.ts";
import { rawProfile } from "../src/integrations/profile.ts";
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
  return verifyExportRoundTrip(src.pool, shadow.pool, exported, {
    profile: rawProfile,
  });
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
  test("a lost partition index name is a mismatch with a pg_dump repro", async () => {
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
      Reloading the exported files into a fresh shadow produced 2 difference(s):
        index  s.t_a_k_idx_r  (missing after reload)
        index  s.t_a_k_idx    (added by reload)
      Your database was not changed, but the exported files may produce an unexpected migration on the next plan.

      Help us fix it:
        pg_dump --schema-only --no-owner -t '"s"."t"' -t '"s"."t_a"' "$DB_URL" > repro.sql
        Remove any sensitive names, comments, or defaults from repro.sql, then attach it to
        https://github.com/supabase/pg-toolbelt/issues/new?labels=export-roundtrip
        with this output and your pg-delta version."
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
      "Warning: the exported schema could not be reloaded (pg-delta export bug).
      Loading the exported files into a fresh shadow failed in s/tables/z_child.sql:3:
        ALTER TABLE "s"."z_child" ADD COLUMN "x" integer
        ERROR: column "x" of relation "z_child" already exists (SQLSTATE 42701)
      Your database was not changed, but the exported files may produce an unexpected migration on the next plan.

      Help us fix it:
        pg_dump --schema-only --no-owner "$DB_URL" > repro.sql
        Remove any sensitive names, comments, or defaults from repro.sql, then attach it to
        https://github.com/supabase/pg-toolbelt/issues/new?labels=export-roundtrip
        with this output and your pg-delta version."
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
    const result = await verifyExportRoundTrip(src.pool, src.pool, exported, {
      profile: rawProfile,
    });
    expect(result.status).toBe("skipped");
    expect(result.ok).toBe(false);
    expect(result.skipped?.reason).toContain("same observed database");
  }, 120_000);
});
