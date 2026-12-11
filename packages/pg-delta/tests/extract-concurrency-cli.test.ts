/**
 * `--extract-concurrency <n>` end to end: every CLI command that extracts a
 * catalog passes the flag to `ExtractOptions.concurrency` on EVERY extraction
 * it runs (both sides of a plan/diff, the shadow and the target of schema apply,
 * the fingerprint-gate re-extract of apply, the post-apply re-extract of prove),
 * and sizes the pool it extracts from so the streams fit. Without the flag
 * nothing changes: `concurrency` is not passed and the pool keeps `max: 5`.
 *
 * The commands run in-process against real databases; a pass-through spy on
 * `extract` records the options and pool each call received.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { cmdApply } from "../src/cli/commands/apply.ts";
import { cmdDiff } from "../src/cli/commands/diff.ts";
import { cmdDrift } from "../src/cli/commands/drift.ts";
import { cmdPlan } from "../src/cli/commands/plan.ts";
import { cmdProve } from "../src/cli/commands/prove.ts";
import { cmdSchemaApply, cmdSchemaExport } from "../src/cli/commands/schema.ts";
import { cmdSnapshot } from "../src/cli/commands/snapshot.ts";
import { serializeSnapshot } from "../src/core/snapshot.ts";
import * as extractModule from "../src/extract/extract.ts";
import { serializePlan } from "../src/plan/artifact.ts";
import { plan } from "../src/plan/plan.ts";
import { sharedCluster, type TestDb } from "./containers.ts";

interface ExtractCall {
  concurrency: number | undefined;
  poolMax: number | undefined;
}

/** Run a command in-process and record what each `extract` call received. */
async function recordExtracts(
  run: () => Promise<void>,
): Promise<ExtractCall[]> {
  const spy = spyOn(extractModule, "extract");
  const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
  const stdout = spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    await run();
    return spy.mock.calls.map(([pool, options]) => ({
      concurrency: options?.concurrency,
      poolMax: (pool as Pool).options.max,
    }));
  } finally {
    spy.mockRestore();
    stderr.mockRestore();
    stdout.mockRestore();
  }
}

/** Bound before any spy is installed, so test setup is never recorded. */
const extractForSetup = extractModule.extract;

const SERIAL: ExtractCall = { concurrency: undefined, poolMax: 5 };
const SEVEN: ExtractCall = { concurrency: 7, poolMax: 7 };

/** Run with and without the flag; every extraction must match each mode. */
async function expectFlagReachesEveryExtract(
  run: (extra: string[]) => Promise<void>,
  minCalls: number,
): Promise<void> {
  const serial = await recordExtracts(() => run([]));
  expect(serial.length).toBeGreaterThanOrEqual(minCalls);
  expect(serial).toEqual(serial.map(() => SERIAL));

  const parallel = await recordExtracts(() =>
    run(["--extract-concurrency", "7"]),
  );
  expect(parallel.length).toBeGreaterThanOrEqual(minCalls);
  expect(parallel).toEqual(parallel.map(() => SEVEN));
}

const SOURCE_SQL = `CREATE SCHEMA app;`;
const DESIRED_SQL = `
  CREATE SCHEMA app;
  CREATE TABLE app.items (id integer PRIMARY KEY, name text NOT NULL);
  CREATE INDEX items_name_idx ON app.items (name);
`;

async function db(prefix: string, sql: string): Promise<TestDb> {
  const cluster = await sharedCluster();
  const created = await cluster.createDb(prefix);
  await created.pool.query(sql);
  return created;
}

/** A source + desired pair and a temp dir, dropped/removed afterwards. */
async function withPair(
  prefix: string,
  body: (source: TestDb, desired: TestDb, dir: string) => Promise<void>,
): Promise<void> {
  const [source, desired] = await Promise.all([
    db(`${prefix}_src`, SOURCE_SQL),
    db(`${prefix}_dst`, DESIRED_SQL),
  ]);
  const dir = mkdtempSync(join(tmpdir(), `pgdelta-${prefix}-`));
  try {
    await body(source, desired, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await Promise.all([source.drop(), desired.drop()]);
  }
}

/** Write a library-built plan (source → desired) and the desired snapshot. */
async function writePlanAndSnapshot(
  source: TestDb,
  desired: TestDb,
  dir: string,
): Promise<{ planFile: string; snapshotFile: string }> {
  const [sourceState, desiredState] = await Promise.all([
    extractForSetup(source.pool),
    extractForSetup(desired.pool),
  ]);
  const planFile = join(dir, "plan.json");
  const snapshotFile = join(dir, "desired.snapshot");
  writeFileSync(
    planFile,
    serializePlan(plan(sourceState.factBase, desiredState.factBase)),
  );
  writeFileSync(
    snapshotFile,
    serializeSnapshot(desiredState.factBase, {
      pgVersion: desiredState.pgVersion,
      redactSecrets: true,
    }),
  );
  return { planFile, snapshotFile };
}

describe("CLI: --extract-concurrency reaches ExtractOptions.concurrency", () => {
  test("snapshot", async () => {
    await withPair("xc_snapshot", async (source, _desired, dir) => {
      await expectFlagReachesEveryExtract(
        (extra) =>
          cmdSnapshot([
            "--source",
            source.uri,
            "--out",
            join(dir, "s.snapshot"),
            ...extra,
          ]),
        1,
      );
    });
  }, 60_000);

  test("diff (both sides)", async () => {
    await withPair("xc_diff", async (source, desired) => {
      await expectFlagReachesEveryExtract(
        (extra) =>
          cmdDiff(["--source", source.uri, "--desired", desired.uri, ...extra]),
        2,
      );
    });
  }, 60_000);

  test("plan (both sides)", async () => {
    await withPair("xc_plan", async (source, desired, dir) => {
      await expectFlagReachesEveryExtract(
        (extra) =>
          cmdPlan([
            "--source",
            source.uri,
            "--desired",
            desired.uri,
            "--out",
            join(dir, "plan.json"),
            ...extra,
          ]),
        2,
      );
    });
  }, 60_000);

  test("drift", async () => {
    await withPair("xc_drift", async (source, _desired, dir) => {
      const snapshotFile = join(dir, "env.snapshot");
      await recordExtracts(() =>
        cmdSnapshot(["--source", source.uri, "--out", snapshotFile]),
      );
      await expectFlagReachesEveryExtract(
        (extra) =>
          cmdDrift(["--env", source.uri, "--snapshot", snapshotFile, ...extra]),
        1,
      );
    });
  }, 60_000);

  test("schema export", async () => {
    await withPair("xc_export", async (_source, desired, dir) => {
      await expectFlagReachesEveryExtract(
        (extra) =>
          cmdSchemaExport([
            "--source",
            desired.uri,
            "--out-dir",
            join(dir, "schema"),
            ...extra,
          ]),
        1,
      );
    });
  }, 60_000);

  test("apply (fingerprint-gate re-extract)", async () => {
    // apply mutates its target, so each run gets a fresh source + desired pair
    const runOnFreshPair = (extra: string[]) =>
      withPair("xc_apply", async (source, desired, dir) => {
        const { planFile } = await writePlanAndSnapshot(source, desired, dir);
        await cmdApply(["--plan", planFile, "--target", source.uri, ...extra]);
      });
    await expectFlagReachesEveryExtract(runOnFreshPair, 1);
  }, 120_000);

  test("prove (post-apply clone re-extract)", async () => {
    const runOnFreshPair = (extra: string[]) =>
      withPair("xc_prove", async (clone, desired, dir) => {
        const { planFile, snapshotFile } = await writePlanAndSnapshot(
          clone,
          desired,
          dir,
        );
        await cmdProve([
          "--plan",
          planFile,
          "--clone",
          clone.uri,
          "--desired-snapshot",
          snapshotFile,
          "--allow-unverified-source-identity",
          ...extra,
        ]);
      });
    await expectFlagReachesEveryExtract(runOnFreshPair, 1);
  }, 120_000);

  test("schema apply (target, shadow and the apply re-extract)", async () => {
    const runOnFreshTarget = (extra: string[]) =>
      withPair("xc_schema_apply", async (target, _desired, dir) => {
        writeFileSync(join(dir, "01_app.sql"), DESIRED_SQL);
        await cmdSchemaApply([
          "--dir",
          dir,
          "--target",
          target.uri,
          "--renames",
          "off",
          ...extra,
        ]);
      });
    // target + loaded shadow + the fingerprint-gate re-extract of the target
    await expectFlagReachesEveryExtract(runOnFreshTarget, 3);
  }, 120_000);
});
