import { describe, expect, test } from "bun:test";
import { MAX_EXTRACT_CONCURRENCY } from "../extract/parallel.ts";
import { makePool } from "./pool.ts";

const URL = "postgres://unused.invalid:5432/none";

async function poolMax(
  extractConcurrency: number | undefined,
): Promise<number | undefined> {
  const managed = makePool(
    URL,
    extractConcurrency !== undefined ? { extractConcurrency } : {},
  );
  try {
    return managed.pool.options.max;
  } finally {
    await managed.end();
  }
}

describe("makePool: sized from --extract-concurrency", () => {
  test("without the flag the pool keeps its historical max of 5", async () => {
    expect(await poolMax(undefined)).toBe(5);
  });

  test("a concurrency the default pool already fits does not change it", async () => {
    expect(await poolMax(1)).toBe(5);
    expect(await poolMax(5)).toBe(5);
  });

  test("a larger concurrency grows the pool to fit every stream", async () => {
    expect(await poolMax(7)).toBe(7);
  });

  test("the pool never grows past the extractor's own stream cap", async () => {
    expect(await poolMax(MAX_EXTRACT_CONCURRENCY)).toBe(
      MAX_EXTRACT_CONCURRENCY,
    );
    expect(await poolMax(100)).toBe(MAX_EXTRACT_CONCURRENCY);
  });
});
