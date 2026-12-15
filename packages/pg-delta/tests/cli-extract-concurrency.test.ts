import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { cmdSnapshot } from "../src/cli/commands/snapshot.ts";
import { loadSnapshot } from "../src/frontends/snapshot-file.ts";
import { createTestDb } from "./containers.ts";

test("snapshot bounds actual connections and preserves the serial root hash", async () => {
  const db = await createTestDb("cli_streams");
  const dir = mkdtempSync(join(tmpdir(), "pgdelta-streams-"));
  const out = join(dir, "snapshot.json");
  try {
    await db.pool.query(`
      CREATE TABLE items (id integer PRIMARY KEY, name text NOT NULL);
      CREATE INDEX items_name ON items (name);
      CREATE VIEW item_names AS SELECT name FROM items;
    `);

    // Count real connections on each fresh CLI pool. Hash equality alone
    // would still pass if the CLI accepted the flag but ignored it.
    async function capture(expected: number, ...args: string[]) {
      const connections = spyOn(pg.Client.prototype, "connect");
      try {
        await cmdSnapshot(["--source", db.uri, "--out", out, ...args]);
        expect(connections).toHaveBeenCalledTimes(expected);
        return loadSnapshot(out).factBase.rootHash;
      } finally {
        connections.mockRestore();
      }
    }

    const serial = await capture(1);
    expect(await capture(1, "--extract-concurrency", "1")).toBe(serial);
    expect(await capture(3, "--extract-concurrency", "3")).toBe(serial);
    expect(await capture(5, "--extract-concurrency", "99")).toBe(serial);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await db.drop();
  }
}, 60_000);
