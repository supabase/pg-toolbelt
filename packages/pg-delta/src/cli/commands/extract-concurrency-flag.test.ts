/**
 * `--extract-concurrency <n>` is validated by every command that extracts a
 * catalog, before any file is read or any connection is opened. The URLs and
 * paths below are never touched: a bad value must fail as a usage error first.
 */
import { describe, expect, test } from "bun:test";
import { UsageError } from "../flags.ts";
import { cmdApply } from "./apply.ts";
import { cmdDiff } from "./diff.ts";
import { cmdDrift } from "./drift.ts";
import { cmdPlan } from "./plan.ts";
import { cmdProve } from "./prove.ts";
import { cmdSchemaApply, cmdSchemaExport } from "./schema.ts";
import { cmdSnapshot } from "./snapshot.ts";

const DB = "postgres://unused.invalid:5432/none";
const MISSING = "/no-such-pgdelta-file";

const COMMANDS: ReadonlyArray<
  readonly [string, (args: string[]) => Promise<void>, string[]]
> = [
  ["plan", cmdPlan, ["--source", DB, "--desired", DB]],
  ["diff", cmdDiff, ["--source", DB, "--desired", DB]],
  ["drift", cmdDrift, ["--env", DB, "--snapshot", MISSING]],
  ["snapshot", cmdSnapshot, ["--source", DB, "--out", MISSING]],
  ["apply", cmdApply, ["--plan", MISSING, "--target", DB]],
  [
    "prove",
    cmdProve,
    ["--plan", MISSING, "--clone", DB, "--desired-snapshot", MISSING],
  ],
  ["schema export", cmdSchemaExport, ["--source", DB, "--out-dir", MISSING]],
  ["schema apply", cmdSchemaApply, ["--dir", MISSING, "--target", DB]],
];

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the command to reject");
}

describe("--extract-concurrency validation", () => {
  for (const [name, run, args] of COMMANDS) {
    for (const bad of ["0", "-1", "1.5", "abc"]) {
      test(`${name} rejects --extract-concurrency ${bad} as a usage error`, async () => {
        const error = await captureError(
          run([...args, "--extract-concurrency", bad]),
        );
        expect(error).toBeInstanceOf(UsageError);
        expect((error as UsageError).exitCode).toBe(2);
        expect((error as Error).message).toBe(
          `--extract-concurrency must be a positive integer, got ${bad}`,
        );
      });
    }
  }
});
