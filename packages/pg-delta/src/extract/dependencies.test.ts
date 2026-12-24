import { describe, expect, test } from "bun:test";
import { applyDependencyRows } from "./dependencies.ts";
import { createCollectorContext } from "./scope.ts";

describe("applyDependencyRows", () => {
  test("deduplicates generated-column shadow edges when the default row is the only carrier", () => {
    const ctx = createCollectorContext(
      async () => {
        throw new Error("applyDependencyRows must not query the catalog");
      },
      { serverVersion: "17", serverVersionNum: 170000, pgMajor: 17 },
      true,
    );
    const generated = {
      kind: "column",
      schema: "app",
      table: "t",
      name: "g",
    } as const;
    const source = {
      kind: "column",
      schema: "app",
      table: "t",
      name: "a",
    } as const;
    const dep = { ...generated, kind: "default" } as const;
    ctx.facts.push(
      { id: generated, payload: { generatedExpr: "(a + 1)" } },
      { id: source, payload: {} },
    );

    applyDependencyRows(ctx, [
      { dependent: dep, referenced: source },
      { dependent: dep, referenced: source },
      { dependent: dep, referenced: generated },
    ]);

    expect(ctx.edges).toEqual([
      { from: generated, to: source, kind: "depends" },
    ]);
    expect(ctx.diagnostics).toEqual([]);
  });
});
