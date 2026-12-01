/**
 * The corpus auto-seed safety/coverage contract, extracted so it is unit-testable
 * and so the harness can tell an autoSeed audit failure apart from a scenario's
 * ordinary proof failure.
 *
 * `enforceSeedCoverage` throws a `SeedCoverageError`, which is a test-harness
 * `CorpusContractError`, on any violation. That matters because the EXPECTED_RED
 * pinned path swallows ordinary planner/proof errors as "red as pinned". The
 * pinned catch re-throws every corpus-contract failure, so neither seed coverage
 * nor action-shape regressions can hide inside a pinned scenario.
 */
import { writeSync } from "node:fs";
import { rel } from "../src/plan/render.ts";
import type { ProofVerdict } from "../src/proof/prove.ts";
import { CorpusContractError } from "./corpus-contract.ts";
import {
  isSeedSkipAllowed,
  seedSkipAllowlistFor,
} from "./autoseed-allowlist.ts";

/** A seed-coverage contract violation. Never a legitimate "red as pinned": the
 *  EXPECTED_RED pinned catch re-throws this so it always fails the corpus. */
export class SeedCoverageError extends CorpusContractError {
  constructor(message: string) {
    super(message);
    this.name = "SeedCoverageError";
  }
}

/**
 * Enforce the corpus auto-seed coverage contract on a proof verdict.
 *  - any pre-plan `seedSideEffects` fail the scenario; they are never a
 *    legitimate EXPECTED_RED migration failure.
 *  - a `failed` seed outcome (anything NOT a tolerated skip — a raised
 *    exception, connection/permission error, …) fails the scenario loudly; it
 *    is never allowlistable.
 *  - a `skipped` outcome (class-23 SQLSTATE, or the synthetic `no_row` sentinel
 *    for a trigger/rule-suppressed zero-row insert) is tolerated ONLY when its
 *    precise { scenario, direction, table, reasonCode } key is in the
 *    checked-in allowlist (tests/autoseed-allowlist.ts); an unlisted skip fails
 *    the scenario so newly-lost data-preservation coverage can't slip in
 *    silently. Every declared skip for this scenario/direction must also be
 *    observed; a dormant exemption is rejected as stale.
 * A `SEED_AUDIT {json}` line is written to fd 2 before failing so a full corpus
 * run yields ready-to-paste allowlist keys.
 */
export function enforceSeedCoverage(
  scenarioName: string,
  direction: "forward" | "reverse",
  label: string,
  verdict: ProofVerdict,
): void {
  const outcomes = verdict.seedOutcomes ?? [];
  const coverageMode = (t: { schema: string; name: string }): string =>
    verdict.coverage.perTable.find(
      (p) => p.table.schema === t.schema && p.table.name === t.name,
    )?.contentMode ?? "none";
  const violations: string[] = [];
  const observedSkips = new Set<string>();
  const skipKey = (
    table: { schema: string; name: string },
    reasonCode: string,
  ): string => JSON.stringify([table.schema, table.name, reasonCode]);
  if (verdict.seedStateViolation !== undefined) {
    const state = verdict.seedStateViolation;
    writeSync(
      2,
      `SEED_AUDIT ${JSON.stringify({ status: "state_side_effect", scenario: scenarioName, direction, expectedFingerprint: state.expectedFingerprint, actualFingerprint: state.actualFingerprint })}\n`,
    );
    violations.push(
      `  STATE SIDE EFFECT managed fingerprint ` +
        `${state.expectedFingerprint.slice(0, 12)} -> ${state.actualFingerprint.slice(0, 12)}`,
    );
  }
  for (const sideEffect of verdict.seedSideEffects ?? []) {
    writeSync(
      2,
      `SEED_AUDIT ${JSON.stringify({ status: "side_effect", scenario: scenarioName, direction, table: sideEffect.table, before: sideEffect.before, after: sideEffect.after, schemaChanged: sideEffect.schemaChanged === true, contentChanged: sideEffect.contentChanged === true })}\n`,
    );
    violations.push(
      `  SIDE EFFECT ${rel(sideEffect.table.schema, sideEffect.table.name)} ` +
        `(${sideEffect.before} -> ${sideEffect.after} rows` +
        `${sideEffect.schemaChanged === true ? ", schema changed" : ""}` +
        `${sideEffect.contentChanged === true ? ", content changed" : ""})`,
    );
  }
  for (const o of outcomes) {
    if (o.status === "seeded") continue;
    if (o.status === "failed") {
      writeSync(
        2,
        `SEED_AUDIT ${JSON.stringify({ status: "failed", scenario: scenarioName, direction, table: o.table, reasonCode: o.reasonCode ?? null })}\n`,
      );
      violations.push(
        `  FAILED seed ${rel(o.table.schema, o.table.name)} ` +
          `(coverage=${coverageMode(o.table)}, reason=${o.reasonCode ?? "none"}): ${o.message}`,
      );
      continue;
    }
    // skip (class-23 SQLSTATE or no_row): tolerated only if allowlisted
    observedSkips.add(skipKey(o.table, o.reasonCode));
    if (isSeedSkipAllowed(scenarioName, direction, o.table, o.reasonCode)) {
      continue;
    }
    writeSync(
      2,
      `SEED_AUDIT ${JSON.stringify({ status: "skipped", scenario: scenarioName, direction, table: o.table, reasonCode: o.reasonCode })}\n`,
    );
    violations.push(
      `  UNLISTED skip ${rel(o.table.schema, o.table.name)} ` +
        `(coverage=${coverageMode(o.table)}, reason=${o.reasonCode}) — ` +
        `add to tests/autoseed-allowlist.ts if genuinely unseedable`,
    );
  }
  for (const expected of seedSkipAllowlistFor(scenarioName, direction)) {
    if (observedSkips.has(skipKey(expected.table, expected.reasonCode))) {
      continue;
    }
    writeSync(
      2,
      `SEED_AUDIT ${JSON.stringify({ status: "stale", scenario: scenarioName, direction, table: expected.table, reasonCode: expected.reasonCode })}\n`,
    );
    violations.push(
      `  STALE skip ${rel(expected.table.schema, expected.table.name)} ` +
        `(reason=${expected.reasonCode}) — remove from tests/autoseed-allowlist.ts`,
    );
  }
  if (violations.length > 0) {
    throw new SeedCoverageError(
      `[${label}] autoSeed coverage contract violated ` +
        `(scenario=${scenarioName}, direction=${direction}):\n${violations.join("\n")}`,
    );
  }
}

/**
 * Run one EXPECTED_RED-pinned corpus direction and interpret the outcome:
 *  - the run throws `CorpusContractError` → RE-THROW it (a harness-contract
 *    violation is never a legitimate "red as pinned"; it must fail even here);
 *  - the run throws anything else → resolve quietly (red as pinned — fine),
 *    unless the pin names an `expectedFailure` the error message lacks: a pin
 *    that now fails for another reason hides whatever broke it;
 *  - the run passes → throw the "pinned but now PASSES" error so a stale pin is
 *    removed.
 * The harness's pinned path CALLS this, so the rethrow guard is exercised by
 * seed-coverage.test.ts and can't be silently deleted.
 */
export async function runPinnedDirection(
  key: string,
  run: () => Promise<void>,
  expectedFailure?: string | RegExp,
): Promise<void> {
  try {
    await run();
  } catch (error) {
    if (error instanceof CorpusContractError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    const matches =
      expectedFailure === undefined ||
      (typeof expectedFailure === "string"
        ? message.includes(expectedFailure)
        : message.search(expectedFailure) !== -1);
    if (matches) return; // red as pinned — fine
    throw new Error(
      `${key} is pinned in EXPECTED_RED to fail with ${typeof expectedFailure === "string" ? `"${expectedFailure}"` : String(expectedFailure)} but failed with:\n${message}\nUpdate the pin (tests/expected-red.ts) if the new failure is expected.`,
      { cause: error },
    );
  }
  throw new Error(
    `${key} is pinned in EXPECTED_RED but now PASSES — remove the pin (tests/expected-red.ts)`,
  );
}
