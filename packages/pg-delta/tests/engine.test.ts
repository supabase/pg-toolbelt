/**
 * The engine suite (stage 0 + stage 3): every corpus scenario through the
 * proof loop, in BOTH directions. Cluster-level scenarios (meta.isolatedCluster)
 * place state A and state B on separate clusters with role cleanup.
 * EXPECTED_RED pins scenarios whose engine support hasn't landed: a pinned
 * test must fail; a pinned test that passes fails the suite.
 */
import { writeSync } from "node:fs";
import os from "node:os";
import { describe, test } from "bun:test";
import pg from "pg";
import { apply } from "../src/apply/apply.ts";
import { encodeId } from "../src/core/stable-id.ts";
import { extract } from "../src/extract/extract.ts";
import { plan, type Plan } from "../src/plan/plan.ts";
import { probeApplierCapability } from "../src/policy/capability.ts";
import { rel } from "../src/plan/render.ts";
import { planSettled } from "../src/frontends/settle-desired.ts";
import { provePlan } from "../src/proof/prove.ts";
import { enforceActionShapeBudgetForMode } from "./action-shape-budgets.ts";
import { enforceActionStamps } from "./action-stamps.ts";
import { enforceSeedCoverage, runPinnedDirection } from "./seed-coverage.ts";
import { loadCorpus, type Scenario } from "./corpus.ts";
import { mustRunSerially } from "./corpus-scheduling.ts";
import {
  isolatedClusterPair,
  sharedCluster,
  type Cluster,
  type TestDb,
} from "./containers.ts";
import {
  ensureCreateroleApplier,
  grantDatabaseToCreateroleApplier,
  poolAsCreateroleApplier,
} from "./createrole-applier.ts";
import { EXPECTED_RED } from "./expected-red.ts";

const COMPACT_MODES = [true, false] as const;
type ModeRunner = (key: string, run: () => Promise<void>) => Promise<void>;

/**
 * TEST-ONLY knob (the library default is unchanged): force the opt-in
 * bounded-parallel extraction path (`ExtractOptions.concurrency`) for every
 * corpus extraction, so the proof loop — the only thing that proves each
 * scenario still applies AND converges — gates the parallel scheduler exactly
 * like it gates the serial one. Unset / 1 is the production default (serial), so
 * a normal corpus run and CI are byte-identically unaffected.
 *
 *   PGDELTA_TEST_EXTRACT_CONCURRENCY=4 bun test tests/engine.test.ts
 */
const EXTRACT_CONCURRENCY = Math.max(
  1,
  Math.floor(Number(process.env["PGDELTA_TEST_EXTRACT_CONCURRENCY"] ?? "1")) ||
    1,
);

/** `extract` with the corpus-wide concurrency knob applied. */
function extractState(
  pool: Parameters<typeof extract>[0],
): ReturnType<typeof extract> {
  return extract(pool, { concurrency: EXTRACT_CONCURRENCY });
}

function compactLabel(compact: boolean): string {
  return compact ? "compact" : "uncompact";
}

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function withModeContext(
  key: string,
  run: () => Promise<void>,
): Promise<void> {
  try {
    await run();
  } catch (error) {
    if (error instanceof Error) {
      if (!error.message.includes(`[${key}]`)) {
        error.message = `[${key}] ${error.message}`;
      }
      throw error;
    }
    throw new Error(`[${key}] ${String(error)}`);
  }
}

async function runCompactModes(
  run: (compact: boolean) => Promise<void>,
): Promise<void> {
  const failures: unknown[] = [];
  for (const compact of COMPACT_MODES) {
    try {
      await run(compact);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(failures, failures.map(failureMessage).join("\n"));
  }
}

/** Partitioned parent indexes (relkind 'I') that are not valid: some
 *  partition has no attached child index. */
async function invalidPartitionedIndexes(pool: pg.Pool): Promise<string[]> {
  const { rows } = await pool.query<{ name: string }>(
    `SELECT format('%I.%I', n.nspname, c.relname) AS name
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'I' AND NOT i.indisvalid
      ORDER BY 1`,
  );
  return rows.map((r) => r.name);
}

async function proveOn(
  name: string,
  scenarioName: string,
  direction: "forward" | "reverse",
  actionShapeBudget: Scenario["actionShapeBudget"],
  renames: Scenario["meta"]["renames"],
  compact: boolean,
  clusterA: Cluster,
  clusterB: Cluster,
  fromSql: string,
  toSql: string,
  seed: string | undefined,
  createroleApplier: boolean,
  settle: boolean,
  policy: Scenario["meta"]["policy"],
): Promise<void> {
  if (createroleApplier) {
    await ensureCreateroleApplier(clusterA);
    if (clusterB !== clusterA) await ensureCreateroleApplier(clusterB);
  }

  const source = await clusterA.createDb("src");
  const desired = await clusterB.createDb("dst");
  const extraPools: pg.Pool[] = [];
  const work = async (db: TestDb): Promise<pg.Pool> => {
    if (!createroleApplier) return db.pool;
    await grantDatabaseToCreateroleApplier(db);
    const pool = poolAsCreateroleApplier(db);
    extraPools.push(pool);
    return pool;
  };
  const endPool = async (pool: pg.Pool, dbPool: pg.Pool): Promise<void> => {
    if (pool === dbPool) return;
    await pool.end().catch(() => {});
    const i = extraPools.indexOf(pool);
    if (i >= 0) extraPools.splice(i, 1);
  };
  try {
    const sourceWork = await work(source);
    const desiredWork = await work(desired);
    await sourceWork.query(fromSql);
    await desiredWork.query(toSql);
    if (seed) await sourceWork.query(seed);

    const sourceState = await extractState(sourceWork);
    let desiredState = await extractState(desiredWork);
    // Probe the connection that will apply (superuser `test`, or the
    // CREATEROLE login when `createroleApplier` is set) so capability-gated
    // compaction sees the same role as extract/prove.
    const capability = await probeApplierCapability(sourceWork);
    const planOptions = {
      capability,
      compact,
      renames: renames ?? "off",
      ...(policy !== undefined ? { policy } : {}),
    };
    let thePlan: Plan;
    if (settle) {
      const settled = await planSettled(
        desiredWork,
        sourceState.factBase,
        desiredState.factBase,
        planOptions,
      );
      const settleFailures = settled.diagnostics.filter(
        (d) => d.code === "deparse_settle_failed",
      );
      if (settleFailures.length > 0) {
        throw new Error(
          `[${name}] ${settleFailures.map((d) => d.message).join("\n")}`,
        );
      }
      desiredState = { ...desiredState, factBase: settled.desired };
      thePlan = settled.plan;
    } else {
      thePlan = plan(sourceState.factBase, desiredState.factBase, planOptions);
    }
    enforceActionShapeBudgetForMode(
      compact,
      thePlan.actions,
      actionShapeBudget,
      scenarioName,
      direction,
    );
    enforceActionStamps(
      name,
      thePlan,
      sourceState.factBase,
      desiredState.factBase,
    );

    // TEMPLATE clone requires zero extra connections on the source.
    await endPool(sourceWork, source.pool);
    const clone = await source.clone();
    // the original source DB would block cluster-wide DROP ROLE actions
    // (the role still owns its objects there); the clone is the proof target
    await source.drop();
    try {
      const cloneWork = await work(clone);
      // TEMPLATE cloning skips shared-catalog state (subscriptions): presync
      // the clone to the source's fact base before proving the real plan
      const cloneState = await extractState(cloneWork);
      if (cloneState.factBase.rootHash !== sourceState.factBase.rootHash) {
        const presync = plan(cloneState.factBase, sourceState.factBase, {
          capability,
        });
        const presyncReport = await apply(presync, cloneWork, {
          fingerprintGate: false,
        });
        if (presyncReport.status !== "applied") {
          throw new Error(
            `[${name}] clone presync failed: ${presyncReport.error?.message}`,
          );
        }
      }
      const verdict = await provePlan(
        thePlan,
        cloneWork,
        desiredState.factBase,
        {
          // corpus-only flip (P3): the library default stays opt-in. Seeding every
          // empty kept table gives the data-preservation proof teeth even for
          // scenarios that ship no seed.sql; the coverage contract below then
          // requires every non-seed to be an EXPECTED class-23 skip.
          autoSeed: true,
          ...(createroleApplier ? { capability } : {}),
        },
      );
      enforceSeedCoverage(scenarioName, direction, name, verdict);
      if (!verdict.ok) {
        const planText = thePlan.actions
          .map((a, i) => `  ${i}: ${a.sql}`)
          .join("\n");
        if (verdict.applyError) {
          throw new Error(
            `[${name}] apply failed at action ${verdict.applyError.actionIndex}: ${verdict.applyError.message}\n${planText}`,
          );
        }
        const drift = verdict.driftDeltas
          .map((d) =>
            d.verb === "set"
              ? `  set ${encodeId(d.id)}.${d.attr}: ${JSON.stringify(d.from)} -> ${JSON.stringify(d.to)}`
              : d.verb === "add" || d.verb === "remove"
                ? `  ${d.verb} ${encodeId(d.fact.id)}`
                : `  ${d.verb} ${encodeId(d.edge.from)} -> ${encodeId(d.edge.to)}`,
          )
          .join("\n");
        const data = verdict.dataViolations
          .map(
            (v) =>
              `  ${rel(v.table.schema, v.table.name)}: ${v.before} -> ${v.after} rows`,
          )
          .join("\n");
        const rewrites = verdict.rewriteViolations
          .map(
            (v) =>
              `  ${rel(v.table.schema, v.table.name)}: relfilenode changed, no rewriteRisk declared`,
          )
          .join("\n");
        throw new Error(
          `[${name}] proof failed\ndrift:\n${drift}\ndata:\n${data}\nrewrites:\n${rewrites}\nplan:\n${planText}`,
        );
      }
      // A partitioned parent index's indisvalid is attach state, which the
      // fact base deliberately does not hash (extract/relations.ts forces it
      // valid). When a policy hides some partitions, the state proof cannot
      // see a parent left invalid because those partitions never got a child
      // index. Check the catalog directly: the clone must have no invalid
      // parent index that the desired database does not also have.
      const invalidAfter = await invalidPartitionedIndexes(cloneWork);
      const invalidDesired = new Set(
        await invalidPartitionedIndexes(desiredWork),
      );
      const leftInvalid = invalidAfter.filter((i) => !invalidDesired.has(i));
      if (leftInvalid.length > 0) {
        const planText = thePlan.actions
          .map((a, i) => `  ${i}: ${a.sql}`)
          .join("\n");
        throw new Error(
          `[${name}] plan left partitioned index(es) invalid: ${leftInvalid.join(", ")}\nplan:\n${planText}`,
        );
      }
    } finally {
      // Close the clone applier pool before DROP DATABASE.
      await Promise.all(
        extraPools
          .filter((p) => p !== desiredWork)
          .map((p) => p.end().catch(() => {})),
      );
      await clone.drop();
    }
  } finally {
    await Promise.all(extraPools.map((p) => p.end().catch(() => {})));
    await Promise.all([source.drop(), desired.drop()]);
  }
}

async function runDirection(
  scenario: Scenario,
  direction: "forward" | "reverse",
  modeRunner: ModeRunner = async (_key, run) => run(),
): Promise<void> {
  const [fromSql, toSql, seed] =
    direction === "forward"
      ? [scenario.a, scenario.b, scenario.seed]
      : [scenario.b, scenario.a, scenario.seedB];
  const label = `${scenario.name}:${direction}`;

  const proveMode = async (
    compact: boolean,
    clusterA: Cluster,
    clusterB: Cluster,
    cleanup: () => Promise<unknown> = async () => {},
  ): Promise<void> => {
    const key = `${label} [${compactLabel(compact)}]`;
    let modeFailed = false;
    let modeError: unknown;
    try {
      await modeRunner(key, () =>
        withModeContext(key, () =>
          proveOn(
            key,
            scenario.name,
            direction,
            scenario.actionShapeBudget,
            scenario.meta.renames,
            compact,
            clusterA,
            clusterB,
            fromSql,
            toSql,
            seed,
            scenario.meta.createroleApplier === true,
            scenario.meta.settleDesired === true,
            scenario.meta.policy,
          ),
        ),
      );
    } catch (error) {
      modeFailed = true;
      modeError = error;
    }

    // Cleanup is intentionally outside modeRunner: EXPECTED_RED classifies
    // planner/proof failures only and must never swallow a broken teardown.
    let cleanupFailed = false;
    let cleanupError: unknown;
    try {
      await withModeContext(key, async () => {
        await cleanup();
      });
    } catch (error) {
      cleanupFailed = true;
      cleanupError = error;
    }

    if (modeFailed && cleanupFailed) {
      // Preserve the mode error's concrete type: SeedCoverageError must remain
      // distinguishable so EXPECTED_RED can never swallow it.
      if (modeError instanceof Error) {
        modeError.message += `\ncleanup also failed: ${failureMessage(cleanupError)}`;
        throw modeError;
      }
      throw new AggregateError(
        [modeError, cleanupError],
        `proof failed: ${failureMessage(modeError)}\ncleanup also failed: ${failureMessage(cleanupError)}`,
      );
    }
    if (modeFailed) throw modeError;
    if (cleanupFailed) throw cleanupError;
  };

  if (scenario.meta.isolatedCluster || scenario.meta.createroleApplier) {
    const [clusterA, clusterB] = await isolatedClusterPair();
    if (scenario.meta.minVersion !== undefined) {
      if ((await clusterA.pgMajor()) < scenario.meta.minVersion) return;
    }
    const [baseA, baseB] = await Promise.all([
      clusterA.listRoles(),
      clusterB.listRoles(),
    ]);
    await runCompactModes((compact) =>
      proveMode(compact, clusterA, clusterB, async () => {
        // proveOn drops every scenario database before returning. Only then is
        // it safe to reset cluster-global roles for the next mode's replay.
        await Promise.all([
          clusterA.dropRolesExcept(baseA, { strict: true }),
          clusterB.dropRolesExcept(baseB, { strict: true }),
        ]);
      }),
    );
    return;
  }

  const cluster = await sharedCluster();
  if (scenario.meta.minVersion !== undefined) {
    if ((await cluster.pgMajor()) < scenario.meta.minVersion) return;
  }

  if (mustRunSerially(scenario)) {
    const baselineRoles = await cluster.listRoles();
    await runCompactModes((compact) =>
      proveMode(compact, cluster, cluster, async () => {
        // Database teardown lives inside proveOn and therefore completes before
        // role cleanup. This ordering avoids DROP ROLE ownership/grant errors.
        await cluster.dropRolesExcept(baselineRoles, { strict: true });
      }),
    );
    return;
  }

  await runCompactModes((compact) => proveMode(compact, cluster, cluster));
}

async function runPinnedOrProve(
  scenario: Scenario,
  direction: "forward" | "reverse",
): Promise<void> {
  // Pin granularity: bare `<name>` pins BOTH directions; `<name>:forward` /
  // `<name>:reverse` pin only that direction (so the other may legitimately pass).
  const key =
    direction === "forward"
      ? `${scenario.name}:forward`
      : `${scenario.name}:reverse`;
  const pin = EXPECTED_RED.get(key) ?? EXPECTED_RED.get(scenario.name);
  let pinned = pin !== undefined;
  if (pinned && (pin?.minMajor !== undefined || pin?.maxMajor !== undefined)) {
    // Version-gated pin: outside the range the server behavior that makes the
    // scenario red doesn't exist, so it runs normally and must pass.
    const major = await (await sharedCluster()).pgMajor();
    if (pin?.minMajor !== undefined && major < pin.minMajor) pinned = false;
    if (pin?.maxMajor !== undefined && major > pin.maxMajor) pinned = false;
  }
  const modeRunner = pinned
    ? (modeKey: string, run: () => Promise<void>) =>
        // runPinnedDirection owns the pinned semantics (incl. the seed-coverage
        // rethrow), so the guard is bound by seed-coverage.test.ts. Applying it
        // per mode ensures both artifacts run and each stale pin is detected.
        runPinnedDirection(modeKey, run, pin?.failure)
    : undefined;
  await runDirection(scenario, direction, modeRunner);
}

// Live progress (opt-in via PGDELTA_NEXT_PROGRESS=1). `bun test` buffers its
// own reporter when stdout is a pipe (background / CI), so a piped corpus run
// shows nothing until it finishes. A raw write to fd 2 bypasses that capture and
// streams a `[done/total]` line per scenario as it completes. Off by default so
// an interactive TTY run keeps bun's native reporter clean.
const CORPUS = loadCorpus();
const CORPUS_TOTAL = CORPUS.length * 2;
const SHOW_PROGRESS = /^(1|true)$/i.test(
  process.env["PGDELTA_NEXT_PROGRESS"] ?? "",
);
let corpusDone = 0;
function corpusProgress(label: string, ok: boolean): void {
  corpusDone++;
  if (!SHOW_PROGRESS) return;
  const pct = Math.round((corpusDone / CORPUS_TOTAL) * 100);
  const img = process.env["PGDELTA_TEST_IMAGE"] ?? "default";
  writeSync(
    2,
    `corpus ${img} [${corpusDone}/${CORPUS_TOTAL} ${pct}%] ${ok ? "PASS" : "FAIL"} ${label}\n`,
  );
}

// Bounded-concurrency fast path (opt-in via PGDELTA_NEXT_CONCURRENCY=K). Default
// (unset / 1) keeps the per-case serial tests below — unchanged for CI, clean
// reporting, and EXPECTED_RED granularity. With K>1, a single driver runs the
// SHARED-cluster cases through a pool of K (they use independent databases on
// one cluster, so they're safe to run concurrently — `max_connections=300` is
// provisioned for exactly this), while `isolatedCluster` cases run SERIALLY
// (they mutate cluster-level role state and would corrupt each other's role
// snapshots). K is capped to CPU cores so the host / PostgreSQL container is not
// oversubscribed — the failure mode that inflates wall-time. The corpus is
// I/O-bound on Postgres, so this trades the runner's serial dispatch for the
// container's real concurrency ceiling.
const CONCURRENCY = Math.min(
  Math.max(
    1,
    Math.floor(Number(process.env["PGDELTA_NEXT_CONCURRENCY"] ?? "1")) || 1,
  ),
  os.availableParallelism?.() ?? os.cpus().length,
);

interface Case {
  scenario: Scenario;
  direction: "forward" | "reverse";
  label: string;
}

const ALL_CASES: Case[] = CORPUS.flatMap((scenario) => [
  { scenario, direction: "forward", label: `${scenario.name} (a->b)` },
  ...(scenario.meta.forwardOnly === true
    ? []
    : [
        {
          scenario,
          direction: "reverse" as const,
          label: `${scenario.name} (b->a)`,
        },
      ]),
]);

// Roles, role memberships, and other cluster-level objects are GLOBAL on the
// shared cluster — they are NOT confined to a scenario's per-case databases.
// Scenarios that touch them (CREATE/DROP/ALTER ROLE/USER/GROUP) reuse role
// names across cases and rely on serial execution; running two concurrently
// collides ("role already exists", "duplicate key pg_authid", "cannot be
// dropped"). Such cases (plus the explicitly cluster-level isolatedCluster ones)
// run SERIALLY; only genuinely DB-local scenarios go in the concurrent pool.
if (CONCURRENCY > 1) {
  describe("engine: corpus proof loop (concurrent)", () => {
    test(`all ${CORPUS_TOTAL} cases (concurrency=${CONCURRENCY})`, async () => {
      const failures: string[] = [];
      const runOne = async (c: Case): Promise<void> => {
        let ok = false;
        try {
          await runPinnedOrProve(c.scenario, c.direction);
          ok = true;
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          failures.push(c.label);
          // full detail to stderr so a concurrent failure isn't lost in the
          // single driver test's aggregated output
          writeSync(2, `\nFAIL ${c.label}: ${msg}\n`);
        } finally {
          corpusProgress(c.label, ok);
        }
      };

      // DB-local cases: bounded pool of K workers pulling from a shared
      // cursor (single-threaded JS → `index++` needs no lock)
      const concurrent = ALL_CASES.filter((c) => !mustRunSerially(c.scenario));
      let cursor = 0;
      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, concurrent.length) }, () =>
          (async () => {
            for (let i = cursor++; i < concurrent.length; i = cursor++) {
              await runOne(concurrent[i] as Case);
            }
          })(),
        ),
      );

      // cluster-level cases (roles/memberships, isolatedCluster): serial
      for (const c of ALL_CASES.filter((c) => mustRunSerially(c.scenario))) {
        await runOne(c);
      }

      if (failures.length > 0) {
        throw new Error(
          `${failures.length}/${CORPUS_TOTAL} corpus cases failed (details above):\n` +
            failures.map((l) => `  ${l}`).join("\n"),
        );
      }
    }, 1_800_000);
  });
} else {
  describe("engine: corpus proof loop", () => {
    for (const c of ALL_CASES) {
      test(
        c.direction === "forward"
          ? `${c.scenario.name} (a -> b)`
          : `${c.scenario.name} (b -> a, teardown direction)`,
        async () => {
          let ok = false;
          try {
            await runPinnedOrProve(c.scenario, c.direction);
            ok = true;
          } finally {
            corpusProgress(c.label, ok);
          }
        },
        360_000,
      );
    }
  });
}
