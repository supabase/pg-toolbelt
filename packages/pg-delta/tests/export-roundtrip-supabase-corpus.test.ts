/**
 * Runs every corpus side through the Supabase CLI's declarative setup (Supabase
 * image, supabase profile, grouped + formatted export, non-superuser
 * `postgres`) and requires the CLI's criterion: `sync` right after `generate`
 * finds no changes. Docker required; honours PGDELTA_NEXT_SHARD / _ONLY /
 * _CONCURRENCY.
 */
import { writeSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import pg from "pg";
import { buildSchemaExport } from "../src/frontends/schema-export.ts";
import { planSchemaFiles } from "../src/frontends/schema-plan.ts";
import { ShadowLoadError } from "../src/frontends/load-sql-files.ts";
import type { SqlFormatOptions } from "../src/frontends/sql-format/index.ts";
import { supabaseProfile } from "../src/integrations/supabase.ts";
import {
  type Cluster,
  runSupabaseBareTests,
  startDistinctLineagePair,
  startSupabaseCluster,
  type TestDb,
} from "./containers.ts";
import { loadCorpus, type Scenario } from "./corpus.ts";
import { applySupabaseBaseInit } from "./supabase-base-init.ts";

const TEMPLATE_DB = "sb_template";

/** The CLI's default `format_options` (`pgDeltaNextDefaultFormatOptions` in
 *  supabase/cli `pgdelta-next-adapter.layer.ts`). */
const CLI_FORMAT: SqlFormatOptions = {
  keywordCase: "upper",
  indent: 2,
  maxWidth: 180,
  commaStyle: "trailing",
  alignColumns: true,
  alignKeyValues: true,
};

/** Error raised by a side's own SQL when run as the non-superuser `postgres`
 *  role on the Supabase image → the `<scenario>/<a|b>` sides that raise it. Not
 *  a pg-delta bug: a CLI user could not have built that database. A listed side
 *  must still fail to apply with this error, so a platform change that allows
 *  it forces the entry's removal. */
const UNSUPPORTED_BY_ERROR: Record<string, string[]> = {
  "must be able to SET ROLE": [
    "aggregate-operations--owner-change/b",
    "complex-dependency-ordering--ecommerce-schema/b",
    "default-privileges-edge-case--new-table-for-other-owner/b",
    "default-privileges-owner-self-entry/b",
    "foreign-data-wrapper-operations--alter-server-owner/b",
    "foreign-table-operations--owner-change/b",
    "function-ops--replace-preserves-owner/a",
    "function-ops--replace-preserves-owner/b",
    "ordering-validation--multi-table-multi-role-owners/b",
    "ordering-validation--schema-owner-change/b",
    "ordering-validation--table-owner-change/b",
    "ordering-validation--type-owner-change/b",
    "ownership--grant-to-previous-owner/a",
    "publication-operations--owner-and-comment/b",
    "rename--role-owning-dropped-foreign-server/a",
    "rename--table-with-schema-owner-change/b",
    "role-option--role-owned-table/b",
    "view-operations--owner-change/a",
    "view-operations--owner-change/b",
  ],
  "permission denied to change default privileges": [
    "default-privileges-edge-case--global-revoke-from-self/b",
    "default-privileges-edge-case--grant-option-addition/a",
    "default-privileges-edge-case--grant-option-addition/b",
    "default-privileges-edge-case--grant-option-downgrade/a",
    "default-privileges-edge-case--grant-option-downgrade/b",
    "default-privileges-edge-case--schema-grant-to-self/b",
    "default-privileges-ordering--new-role-and-default-privs/b",
    "default-privileges-ordering--new-role-schema-and-default-privs/b",
    "default-privileges-owner-self-revoke-global/a",
    "default-privileges-owner-self-revoke-global/b",
    "privilege-operations--default-privileges-for-role-in-schema/b",
  ],
  "password is required": [
    "subscription-operations--add-comment/a",
    "subscription-operations--add-comment/b",
    "subscription-operations--comment-dependency-ordering/b",
    "subscription-operations--create/b",
    "subscription-operations--drop/a",
    "subscription-operations--remove-comment/a",
    "subscription-operations--remove-comment/b",
    "subscription-operations--replication-options/a",
    "subscription-operations--replication-options/b",
  ],
  "permission denied to create role": [
    "event-trigger-operations--owner-and-comment/a",
    "event-trigger-operations--owner-and-comment/b",
    "subscription-operations--alter-configuration/a",
    "subscription-operations--alter-configuration/b",
  ],
  'publication "supabase_realtime" already exists': [
    "dependencies-cycles--drop-publication-fk-chain-partial-membership/a",
    "dependencies-cycles--drop-publication-fk-chain-tables/a",
    "dependencies-cycles--drop-publication-fk-chain-tables/b",
  ],
  "permission denied for language internal": [
    "function-ops--window-function-view-dependency/a",
    "function-ops--window-function-view-dependency/b",
  ],
  'permission denied to create extension "xml2"': [
    "alter-extension--set-schema-non-relocatable/a",
    "alter-extension--set-schema-non-relocatable/b",
  ],
  'permission denied to set role "admin_grantor"': [
    "role-membership-dedup--multi-grantor/b",
    "role-membership-dedup--same-membership-different-grantors/b",
  ],
  'role "authenticator" already exists': [
    "role-config--set-custom-guc/a",
    "role-config--set-custom-guc/b",
  ],
  'role "test" does not exist': [
    "default-privileges-ordering--new-schema-and-default-privs/b",
  ],
};
const SUPABASE_UNSUPPORTED = new Map(
  Object.entries(UNSUPPORTED_BY_ERROR).flatMap(([error, keys]) =>
    keys.map((key) => [key, error] as const),
  ),
);

/** Sides that apply on the Supabase image but do not round-trip. Each must
 *  still fail the same way: a `load` error containing `error`, or a non-empty
 *  plan with exactly `plan` as its actions. */
type KnownGap =
  | { ref: string; error: string; plan?: never }
  | { ref: string; plan: string[]; error?: never };
const FOLLOW_UPS =
  "docs/roadmap/pg-delta-next-follow-ups.md#pr-550--export-round-trip-gate-known-gaps";
const REDECLARED =
  "docs/roadmap/pg-delta-next-follow-ups.md#redeclared-inherited-columns";
const ISSUE_622 = "https://github.com/supabase/pg-toolbelt/issues/622";
const ISSUE_638 = "https://github.com/supabase/pg-toolbelt/issues/638";
// Draft, not filed yet: membership INHERIT/SET options are not extracted.
const ISSUE_MEMBERSHIP_OPTIONS = "TODO: membership options issue";
const ALREADY_EXISTS = (column: string, table: string) =>
  `column "${column}" of relation "${table}" already exists`;
const SUBPARTITION_OWN_OPTIONS_PLAN = [
  `DROP INDEX "s"."c_b_idx"`,
  `CREATE INDEX c_b_idx ON ONLY s.c USING btree (b) WITH (fillfactor='70')`,
  `ALTER INDEX "s"."p_b_idx" ATTACH PARTITION "s"."c_b_idx"`,
];
/** #638: a renamed partition index is recreated under its default name. */
const recreatePartitionIndex = (renamed: string) => [
  `DROP INDEX "s"."${renamed}"`,
  `CREATE INDEX t_a_k_idx ON s.t_a USING btree (k)`,
  `ALTER INDEX "s"."t_ix" ATTACH PARTITION "s"."t_a_k_idx"`,
];
const KNOWN_GAPS = new Map<string, KnownGap>([
  [
    "partitioned-table-operations--subpartition-index-own-options/a",
    { ref: FOLLOW_UPS, plan: SUBPARTITION_OWN_OPTIONS_PLAN },
  ],
  [
    "partitioned-table-operations--subpartition-index-own-options/b",
    { ref: FOLLOW_UPS, plan: SUBPARTITION_OWN_OPTIONS_PLAN },
  ],
  [
    "partitioned-table-operations--partition-index-rename/b",
    { ref: ISSUE_638, plan: recreatePartitionIndex("t_a_k_idx_r") },
  ],
  [
    "partitioned-table-operations--new-partition-custom-index-name/b",
    { ref: ISSUE_638, plan: recreatePartitionIndex("t_a_custom") },
  ],
  [
    "table-ops--inherits-redeclared-column/a",
    { ref: REDECLARED, error: ALREADY_EXISTS("x", "z_child") },
  ],
  [
    "table-ops--inherits-redeclared-column-parent-default/a",
    { ref: REDECLARED, error: ALREADY_EXISTS("x", "z_child") },
  ],
  [
    "table-ops--inherits-redeclared-column-multi-parent/a",
    {
      ref: REDECLARED,
      error: 'column "x" inherits conflicting default values',
    },
  ],
  [
    "table-ops--inherits-redeclared-column-add-with-parent/b",
    { ref: REDECLARED, error: ALREADY_EXISTS("x", "z_child") },
  ],
  [
    "table-ops--inherits-redeclared-column-drop-with-parent/a",
    { ref: REDECLARED, error: ALREADY_EXISTS("x", "a_child") },
  ],
  [
    "table-ops--inherits-redeclared-column-on-existing-child/b",
    { ref: REDECLARED, error: ALREADY_EXISTS("x", "z_child") },
  ],
  [
    "table-ops--inherits-redeclared-column-retype/a",
    { ref: ISSUE_622, error: ALREADY_EXISTS("x", "z_child") },
  ],
  [
    "table-ops--inherits-redeclared-column-retype/b",
    { ref: ISSUE_622, error: ALREADY_EXISTS("x", "z_child") },
  ],
  [
    "table-ops--inherits-parent-drop-not-null/a",
    { ref: ISSUE_622, error: ALREADY_EXISTS("a", "c") },
  ],
  [
    "table-ops--inherits-parent-drop-not-null/b",
    { ref: ISSUE_622, error: ALREADY_EXISTS("a", "c") },
  ],
  // The cluster-scope roles file (the stand-in for supabase/roles.sql) drops
  // the scenario's `GRANT id_owner TO CURRENT_USER WITH SET TRUE`: the
  // extractor keeps one admin-only membership per role pair. Without it the
  // shadow load, as `postgres`, cannot OWNER TO id_owner. Replaying the grant
  // makes both sides pass, so this is a cluster-export gap, not a declarative
  // one.
  [
    "ownership--identity-add-before-owner-to-noinherit-member/b",
    {
      ref: ISSUE_MEMBERSHIP_OPTIONS,
      error: 'must be able to SET ROLE "id_owner"',
    },
  ],
  [
    "ownership--identity-drop-before-owner-to-noinherit-member/b",
    {
      ref: ISSUE_MEMBERSHIP_OPTIONS,
      error: 'must be able to SET ROLE "id_owner"',
    },
  ],
]);

interface Case {
  scenario: Scenario;
  side: "a" | "b";
}

const CASES: Case[] = loadCorpus().flatMap((scenario) => [
  { scenario, side: "a" as const },
  { scenario, side: "b" as const },
]);

const CONCURRENCY = Math.max(
  1,
  Math.floor(Number(process.env["PGDELTA_NEXT_CONCURRENCY"] ?? "1")) || 1,
);

const firstLine = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "";

/** Bring a fresh Supabase container to the post-`supabase start` state and
 *  freeze its `postgres` database into a template. pg_cron and pg_net keep
 *  background workers connected to `postgres`, which TEMPLATE refuses, so the
 *  database is closed to connections while it is copied. */
async function prepareTemplate(cluster: Cluster): Promise<string> {
  await applySupabaseBaseInit(cluster.adminPool);
  const owner = (
    await cluster.adminPool.query<{ owner: string }>(
      `SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = 'postgres'`,
    )
  ).rows[0]?.owner as string;
  const admin = new pg.Pool({
    connectionString: cluster.uriFor("template1"),
    max: 1,
  });
  admin.on("error", () => {});
  try {
    await admin.query(`ALTER DATABASE postgres WITH ALLOW_CONNECTIONS false`);
    // Autovacuum and background workers still attach after the switch, so
    // terminate before every attempt.
    for (let attempt = 0; ; attempt++) {
      await admin.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
         WHERE datname = 'postgres' AND pid <> pg_backend_pid()`,
      );
      try {
        await admin.query(
          `CREATE DATABASE "${TEMPLATE_DB}" TEMPLATE postgres OWNER "${owner}"`,
        );
        break;
      } catch (error) {
        const busy = (error as { code?: string }).code === "55006";
        if (!busy || attempt >= 20) throw error;
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  } finally {
    try {
      await admin.query(`ALTER DATABASE postgres WITH ALLOW_CONNECTIONS true`);
    } finally {
      await admin.end().catch(() => {});
    }
  }
  return owner;
}

async function asPostgres<T>(
  db: TestDb,
  fn: (pool: pg.Pool) => Promise<T>,
): Promise<T> {
  const pool = new pg.Pool({ connectionString: db.postgresUri, max: 3 });
  pool.on("error", () => {});
  try {
    return await fn(pool);
  } finally {
    await pool.end();
  }
}

interface Worker {
  target: Cluster;
  shadow: Cluster;
  owner: string;
  major: number;
}

/** The CLI's declarative shadow prep (supabase/cli
 *  `pgdelta-declarative-shadow-prep.ts`): drop an image-default extension only
 *  when the files declare it, and put back pgjwt if dropping pgcrypto took it. */
const IMAGE_DEFAULT_EXTENSIONS = new Set(["pgjwt", "pgcrypto", "uuid-ossp"]);
const CREATE_EXTENSION_RE =
  /\bCREATE\s+EXTENSION\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"([^"]+)"|([a-zA-Z_][\w$-]*))/gi;
async function prepareShadow(
  pool: pg.Pool,
  files: { name: string; sql: string }[],
  major: number,
): Promise<{ name: string; sql: string }[]> {
  const declared = new Set<string>();
  for (const file of files) {
    const masked = file.sql.replaceAll(
      /--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'/g,
      (m) => m.replaceAll(/[^\r\n]/g, " "),
    );
    for (const match of masked.matchAll(CREATE_EXTENSION_RE)) {
      const name = (match[1] ?? match[2] ?? "").toLowerCase();
      if (IMAGE_DEFAULT_EXTENSIONS.has(name)) declared.add(name);
    }
  }
  if (declared.size === 0) return files;
  const restorePgjwt =
    declared.has("pgcrypto") &&
    !declared.has("pgjwt") &&
    (await pool.query(`SELECT 1 FROM pg_extension WHERE extname = 'pgjwt'`))
      .rowCount !== 0;
  if (major === 14 && declared.has("uuid-ossp")) {
    await pool.query(
      `ALTER TABLE storage.objects ALTER COLUMN id DROP DEFAULT`,
    );
  }
  if (declared.has("pgjwt") || declared.has("pgcrypto")) {
    await pool.query(`DROP EXTENSION IF EXISTS pgjwt`);
  }
  if (declared.has("pgcrypto")) {
    await pool.query(`DROP EXTENSION IF EXISTS pgcrypto`);
  }
  if (declared.has("uuid-ossp")) {
    await pool.query(`DROP EXTENSION IF EXISTS "uuid-ossp"`);
  }
  return restorePgjwt
    ? [
        ...files,
        {
          name: "_cli/restore-pgjwt.sql",
          sql: "CREATE EXTENSION IF NOT EXISTS pgjwt WITH SCHEMA extensions;\n",
        },
      ]
    : files;
}

type Failure =
  | { stage: "setup" | "export" | "roles"; error: string }
  | { stage: "load"; error: string; errorCount: number }
  | { stage: "plan"; actions: string[] };

const describeFailure = (f: Failure): string =>
  f.stage === "plan"
    ? `plan not empty (${f.actions.length}):\n    ${f.actions.join("\n    ")}`
    : `${f.stage}: ${f.error}`;

async function roundTrip(w: Worker, c: Case): Promise<Failure | undefined> {
  const opts = { template: TEMPLATE_DB, owner: w.owner };
  const target = await w.target.createDb("target", opts);
  try {
    try {
      await asPostgres(target, (p) => p.query(c.scenario[c.side]));
    } catch (error) {
      return { stage: "setup", error: firstLine(error) };
    }
    const shadow = await w.shadow.createDb("shadow", opts);
    try {
      return await asPostgres(target, (targetPool) =>
        asPostgres(shadow, async (shadowPool): Promise<Failure | undefined> => {
          let exported;
          try {
            exported = await buildSchemaExport(targetPool, {
              profile: supabaseProfile,
              layout: "grouped",
              format: CLI_FORMAT,
            });
          } catch (error) {
            return { stage: "export", error: firstLine(error) };
          }
          // The CLI's declarative export is database-scoped: custom roles live in
          // the user's supabase/roles.sql, which the CLI replays into the shadow
          // baseline. The cluster-scope export's roles file stands in for it.
          try {
            const cluster = await buildSchemaExport(targetPool, {
              profile: supabaseProfile,
              layout: "grouped",
              scope: "cluster",
            });
            const rolesSql = cluster.files
              .filter((f) => f.name === "_cluster/roles.sql")
              .map((f) => f.sql)
              .join("\n");
            if (rolesSql.trim() !== "") await shadowPool.query(rolesSql);
          } catch (error) {
            return { stage: "roles", error: firstLine(error) };
          }
          try {
            const files = await prepareShadow(
              shadowPool,
              exported.files,
              w.major,
            );
            // The CLI's planSchemaFiles options (pgdelta-next-adapter.layer.ts).
            const planned = await planSchemaFiles(
              targetPool,
              shadowPool,
              files,
              {
                profile: supabaseProfile,
                manifest: {
                  ...exported.manifest,
                  files: files.map((f) => f.name).sort(),
                },
                isolatedShadow: true,
                seedAssumedSchemas: false,
                strictDataStatements: true,
                reorder: true,
                connectionReuse: "reconnect-on-stuck",
              },
            );
            const actions = planned.plan.actions.map((a) => a.sql);
            return actions.length === 0
              ? undefined
              : { stage: "plan", actions };
          } catch (error) {
            const details =
              error instanceof ShadowLoadError
                ? error.details.filter((d) => d.severity === "error")
                : [];
            const causes = details
              .map((d) => ` | ${d.message.split("\n")[0]}`)
              .join("");
            return {
              stage: "load",
              error: `${firstLine(error)}${causes}`,
              errorCount: details.length,
            };
          }
        }),
      );
    } finally {
      await shadow.drop();
    }
  } finally {
    await target.drop();
  }
}

/** Whether `failure` is the pinned one for this side. */
function isPinned(
  failure: Failure,
  unsupported: string | undefined,
  gap: KnownGap | undefined,
): boolean {
  if (unsupported !== undefined) {
    return failure.stage === "setup" && failure.error.includes(unsupported);
  }
  if (gap?.plan !== undefined) {
    return (
      failure.stage === "plan" &&
      JSON.stringify(failure.actions) === JSON.stringify(gap.plan)
    );
  }
  if (gap?.error !== undefined) {
    // One error only: a second, unrelated load error must not hide behind it.
    return (
      failure.stage === "load" &&
      failure.errorCount <= 1 &&
      failure.error.includes(gap.error)
    );
  }
  return false;
}

describe.skipIf(!runSupabaseBareTests)(
  "export: corpus round-trip fidelity (Supabase CLI setup)",
  () => {
    test(`${CASES.length} scenario sides, grouped layout, supabase profile`, async () => {
      const report: string[] = [];
      const unexpectedPass: string[] = [];
      let cursor = 0;
      const worker = async (): Promise<void> => {
        // planSchemaFiles' isolated shadow refuses a pair that shares a
        // system_identifier, which concurrent initdb can produce.
        const [target, shadow] =
          await startDistinctLineagePair(startSupabaseCluster);
        try {
          const [owner] = await Promise.all([
            prepareTemplate(target),
            prepareTemplate(shadow),
          ]);
          const major = await target.pgMajor();
          const w: Worker = { target, shadow, owner, major };
          const [targetRoles, shadowRoles] = await Promise.all([
            target.listRoles(),
            shadow.listRoles(),
          ]);
          for (let i = cursor++; i < CASES.length; i = cursor++) {
            const c = CASES[i] as Case;
            const minVersion = c.scenario.meta.minVersion;
            if (minVersion !== undefined && major < minVersion) continue;
            const key = `${c.scenario.name}/${c.side}`;
            let failure: Failure | undefined;
            try {
              failure = await roundTrip(w, c);
            } finally {
              await Promise.all([
                target.dropRolesExcept(targetRoles, { strict: true }),
                shadow.dropRolesExcept(shadowRoles, { strict: true }),
              ]);
            }
            const unsupported = SUPABASE_UNSUPPORTED.get(key);
            const gap = KNOWN_GAPS.get(key);
            if (failure === undefined) {
              if (unsupported !== undefined || gap !== undefined) {
                unexpectedPass.push(`${key} (${gap?.ref ?? "unsupported"})`);
              }
            } else if (!isPinned(failure, unsupported, gap)) {
              const detail = `${key}\n  ${describeFailure(failure)}`;
              report.push(detail);
              writeSync(2, `\nFAIL ${detail}\n`);
            }
            if (process.env["PGDELTA_NEXT_PROGRESS"] === "1") {
              writeSync(
                2,
                `supabase-roundtrip [${i + 1}/${CASES.length}] ${failure === undefined ? "PASS" : "FAIL"} ${key}\n`,
              );
            }
          }
        } finally {
          await Promise.all([target.stop(), shadow.stop()]);
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, CASES.length) }, worker),
      );
      expect(unexpectedPass).toEqual([]);
      expect(report).toEqual([]);
    }, 3_600_000);
  },
);
