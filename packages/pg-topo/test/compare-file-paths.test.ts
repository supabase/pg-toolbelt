import { describe, expect, test } from "bun:test";
import { compareFilePaths } from "../src/utils/compare-file-paths.ts";

describe("compareFilePaths", () => {
  test("orders <input:N> labels by number", () => {
    expect(compareFilePaths("<input:2>", "<input:10>")).toBeLessThan(0);
    expect(compareFilePaths("<input:10>", "<input:2>")).toBeGreaterThan(0);
    expect(compareFilePaths("<input:3>", "<input:3>")).toBe(0);
  });

  test("keeps string comparison for real paths", () => {
    for (const [left, right] of [
      ["file10.sql", "file2.sql"],
      ["a.sql", "b.sql"],
      ["<input:2>", "file.sql"],
      ["<input:x>", "<input:10>"],
    ] as const) {
      expect(Math.sign(compareFilePaths(left, right))).toBe(
        Math.sign(left.localeCompare(right)),
      );
    }
  });
});
