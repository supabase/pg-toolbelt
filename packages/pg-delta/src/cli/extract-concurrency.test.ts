import { describe, expect, test } from "bun:test";
import { cmdApply } from "./commands/apply.ts";
import { cmdDiff } from "./commands/diff.ts";
import { cmdDrift } from "./commands/drift.ts";
import { cmdPlan } from "./commands/plan.ts";
import { cmdProve } from "./commands/prove.ts";
import { cmdSchemaApply, cmdSchemaExport } from "./commands/schema.ts";
import { cmdSnapshot } from "./commands/snapshot.ts";

describe("--extract-concurrency", () => {
  // Invalid values must fail before opening a connection or reading any file.
  const pair = ["--source", "src", "--desired", "dst"];
  for (const [command, args] of [
    [cmdPlan, pair],
    [cmdDiff, pair],
    [cmdDrift, ["--env", "db", "--snapshot", "snap"]],
    [cmdSnapshot, ["--source", "db", "--out", "snap"]],
    [cmdApply, ["--plan", "plan", "--target", "db"]],
    [
      cmdProve,
      ["--plan", "plan", "--clone", "db", "--desired-snapshot", "snap"],
    ],
    [cmdSchemaApply, ["--dir", "schema", "--target", "db"]],
    [cmdSchemaExport, ["--source", "db", "--out-dir", "schema"]],
  ] as const) {
    test(`${command.name} rejects invalid stream counts`, async () => {
      for (const value of ["0", "-1", "1.5", "NaN"]) {
        const error = await command([
          ...args,
          "--extract-concurrency",
          value,
        ]).catch((err: unknown) => err);
        expect(error).toMatchObject({
          exitCode: 2,
          message: expect.stringContaining(
            "--extract-concurrency must be a positive integer",
          ),
        });
      }
    });
  }
});
