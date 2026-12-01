import { describe, expect, test } from "bun:test";
import { isKindCompatible } from "../src/model/object-compat";

describe("isKindCompatible", () => {
  test("type is compatible with view, table, domain, materialized_view", () => {
    expect(isKindCompatible("type", "type")).toBe(true);
    expect(isKindCompatible("type", "view")).toBe(true);
    expect(isKindCompatible("type", "table")).toBe(true);
    expect(isKindCompatible("type", "domain")).toBe(true);
    expect(isKindCompatible("type", "materialized_view")).toBe(true);
    expect(isKindCompatible("type", "function")).toBe(false);
  });

  test("function is compatible with procedure and vice versa", () => {
    expect(isKindCompatible("function", "procedure")).toBe(true);
    expect(isKindCompatible("procedure", "function")).toBe(true);
    expect(isKindCompatible("function", "table")).toBe(false);
  });
});
