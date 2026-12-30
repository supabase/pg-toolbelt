/**
 * A partitionKey replace DROP+CREATEs the parent. Dependents that are not
 * childrenOf(table) — partitions (schema children + inherits depends), views
 * (depends on columns), publicationRel (child of the publication) — must
 * still be rebuilt. Without that, DROP TABLE cascades partitions away, fails
 * on a surviving view, and silently drops publication membership.
 */
import { describe, expect, test } from "bun:test";
import { buildFactBase, type Fact } from "../core/fact.ts";
import type { DependencyEdge } from "../core/fact.ts";
import type { StableId } from "../core/stable-id.ts";
import { plan } from "./plan.ts";

const s1: StableId = { kind: "schema", name: "s1" };
const s2: StableId = { kind: "schema", name: "s2" };
const parent: StableId = { kind: "table", schema: "s1", name: "parent" };
const part: StableId = { kind: "table", schema: "s2", name: "p1" };
const colId: StableId = {
  kind: "column",
  schema: "s1",
  table: "parent",
  name: "id",
};
const colCreated: StableId = {
  kind: "column",
  schema: "s1",
  table: "parent",
  name: "created_on",
};
const colPeriod: StableId = {
  kind: "column",
  schema: "s1",
  table: "parent",
  name: "period",
};
const viewId: StableId = { kind: "view", schema: "s1", name: "parent_ids" };
const pubId: StableId = { kind: "publication", name: "pub_warehouse" };
const pubRel: StableId = {
  kind: "publicationRel",
  publication: "pub_warehouse",
  schema: "s1",
  table: "parent",
};

const tablePayload = (
  partitionKey: string | null,
  extra: Fact["payload"] = {},
): Fact["payload"] => ({
  persistence: "p",
  rowSecurity: false,
  forceRowSecurity: false,
  replicaIdentity: "d",
  replicaIdentityIndex: null,
  partitionKey,
  partitionBound: null,
  parentTable: null,
  reloptions: null,
  ...extra,
});

const col = (id: StableId, type: string, position: number): Fact => ({
  id,
  parent: parent,
  payload: {
    _position: position,
    type,
    notNull: true,
    identity: null,
    collation: null,
    generatedExpr: null,
  },
});

const parentFact = (partitionKey: string): Fact => ({
  id: parent,
  parent: s1,
  payload: tablePayload(partitionKey),
});

const partFact = (): Fact => ({
  id: part,
  parent: s2,
  payload: {
    persistence: "p",
    rowSecurity: false,
    forceRowSecurity: false,
    replicaIdentity: "d",
    replicaIdentityIndex: null,
    partitionKey: null,
    partitionBound: "FOR VALUES FROM ('2024-01-01') TO ('2025-01-01')",
    parentTable: { schema: "s1", name: "parent" },
    reloptions: null,
  },
});

const viewFact: Fact = {
  id: viewId,
  parent: s1,
  payload: { def: "SELECT id FROM s1.parent", reloptions: null },
};

const pubFact: Fact = {
  id: pubId,
  payload: {
    allTables: false,
    viaRoot: true,
    publish: ["insert", "update", "delete", "truncate"],
  },
};

const pubRelFact: Fact = {
  id: pubRel,
  parent: pubId,
  payload: { columns: null, where: null },
};

const schemas: Fact[] = [
  { id: s1, payload: {} },
  { id: s2, payload: {} },
];

const columns: Fact[] = [
  col(colId, "integer", 1),
  col(colCreated, "date", 2),
  col(colPeriod, "date", 3),
];

const inherit: DependencyEdge = { from: part, to: parent, kind: "depends" };
const viewOnCol: DependencyEdge = {
  from: viewId,
  to: colId,
  kind: "depends",
};
const pubRelOnTable: DependencyEdge = {
  from: pubRel,
  to: parent,
  kind: "depends",
};

describe("partitionKey replace rebuilds non-child dependents", () => {
  test("recreates a partition that only depends via inheritance", () => {
    const source = buildFactBase(
      [...schemas, parentFact("RANGE (created_on)"), ...columns, partFact()],
      [inherit],
    );
    const desired = buildFactBase(
      [...schemas, parentFact("RANGE (period)"), ...columns, partFact()],
      [inherit],
    );
    const sqls = plan(source, desired).actions.map((a) => a.sql);
    expect(sqls.some((s) => s.includes(`PARTITION OF`))).toBe(true);
  });

  test("drops a column-dependent view before DROP TABLE", () => {
    const source = buildFactBase(
      [...schemas, parentFact("RANGE (created_on)"), ...columns, viewFact],
      [viewOnCol],
    );
    const desired = buildFactBase(
      [...schemas, parentFact("RANGE (period)"), ...columns, viewFact],
      [viewOnCol],
    );
    const sqls = plan(source, desired).actions.map((a) => a.sql);
    const dropView = sqls.findIndex((s) => s.startsWith(`DROP VIEW`));
    const dropTable = sqls.findIndex((s) =>
      s.startsWith(`DROP TABLE "s1"."parent"`),
    );
    expect(dropView).toBeGreaterThanOrEqual(0);
    expect(dropTable).toBeGreaterThanOrEqual(0);
    expect(dropView).toBeLessThan(dropTable);
    expect(sqls.some((s) => s.startsWith(`CREATE VIEW`))).toBe(true);
  });

  test("re-ADDs surviving publication membership after the table replace", () => {
    const source = buildFactBase(
      [
        ...schemas,
        parentFact("RANGE (created_on)"),
        ...columns,
        pubFact,
        pubRelFact,
      ],
      [pubRelOnTable],
    );
    const desired = buildFactBase(
      [
        ...schemas,
        parentFact("RANGE (period)"),
        ...columns,
        pubFact,
        pubRelFact,
      ],
      [pubRelOnTable],
    );
    const sqls = plan(source, desired).actions.map((a) => a.sql);
    expect(
      sqls.some((s) => s.includes(`ALTER PUBLICATION`) && s.includes(`ADD`)),
    ).toBe(true);
  });
});

describe("enum rebuild retypes surviving columns", () => {
  const mood: StableId = { kind: "type", schema: "s1", name: "mood" };
  const flagType: StableId = { kind: "type", schema: "s1", name: "zflag" };
  const fn: Fact = {
    id: { kind: "function", schema: "s1", name: "f", args: [] },
    parent: s1,
    payload: {
      def: "CREATE FUNCTION s1.f() RETURNS text LANGUAGE sql BEGIN ATOMIC SELECT id::text FROM s1.parent; END",
    },
  };
  const state = (
    values: string[],
    generatedExpr: string | null,
    reader = false,
    flags = ["n", "m"],
  ) => {
    const id = col(colId, "s1.mood", 1);
    const facts: Fact[] = [
      ...schemas,
      { id: parent, parent: s1, payload: tablePayload(null) },
      { id: mood, parent: s1, payload: { variant: "enum", values } },
      { id: flagType, parent: s1, payload: { variant: "enum", values: flags } },
      { ...id, payload: { ...id.payload, generatedExpr } },
      { ...viewFact, payload: { def: "SELECT id::text FROM s1.parent" } },
      fn,
    ];
    const edges: DependencyEdge[] = [
      viewOnCol,
      { from: colId, to: mood, kind: "depends" },
      { from: fn.id, to: colId, kind: "depends" },
    ];
    if (reader) {
      const flag = col(colCreated, "s1.zflag", 2);
      flag.payload["generatedExpr"] = "'n'::s1.zflag";
      facts.push(flag);
      edges.push(
        { from: colCreated, to: colId, kind: "depends" },
        { from: colCreated, to: flagType, kind: "depends" },
      );
    }
    return buildFactBase(facts, edges);
  };

  for (const expr of [null, "'a'::s1.mood"]) {
    test(`rebuilds an unchanged view and SQL-body function around the retype (expression: ${expr})`, () => {
      const before = state(["a", "b", "c"], expr);
      const after = state(["a", "b"], null);
      const sql = plan(before, after).actions.map((a) => a.sql);
      const cast = sql.findIndex((s) => s.includes(" USING "));
      for (const kind of ["VIEW", "FUNCTION"]) {
        const drop = sql.findIndex((s) => s.startsWith(`DROP ${kind}`));
        expect(drop).toBeGreaterThanOrEqual(0);
        expect(cast).toBeGreaterThan(drop);
        expect(
          sql.findIndex((s) => s.startsWith(`CREATE ${kind}`)),
        ).toBeGreaterThan(cast);
      }
      expect(sql.some((s) => s.includes("DROP COLUMN"))).toBe(false);
      if (expr)
        expect(
          sql.slice(0, cast).some((s) => s.includes("DROP EXPRESSION")),
        ).toBe(true);
      else
        expect(plan(after, before).actions.map((a) => a.subject.kind)).toEqual([
          "type",
        ]);
    });
  }

  test("keeps a generated reader that becomes plain", () => {
    const before = state(["a", "b"], null, true);
    // the reader's own enum gains a value, which delays its DROP EXPRESSION
    const after = state(["a"], null, false, ["n", "m", "o"]);
    const plain = col(colCreated, "s1.zflag", 2);
    const desired = buildFactBase(
      [...after.facts(), plain],
      [...after.edges, { from: colCreated, to: flagType, kind: "depends" }],
    );
    const sql = plan(before, desired).actions.map((a) => a.sql);
    expect(sql.some((s) => s.includes("DROP COLUMN"))).toBe(false);
    const cast = sql.findIndex((s) => s.includes(" USING "));
    expect(sql.slice(0, cast).some((s) => s.includes("DROP EXPRESSION"))).toBe(
      true,
    );
  });

  test("drops a literal-only reader's expression before DROP TYPE", () => {
    const withLiteral = (values: string[], flags: string[], plain: boolean) => {
      const base = state(values, null, false, flags);
      const g = col(colCreated, "s1.zflag", 2);
      if (!plain)
        g.payload["generatedExpr"] =
          "CASE WHEN 'a'::s1.mood = 'a'::s1.mood THEN 'n'::s1.zflag END";
      const edges: DependencyEdge[] = [
        { from: colCreated, to: flagType, kind: "depends" },
      ];
      if (!plain) edges.push({ from: colCreated, to: mood, kind: "depends" });
      return buildFactBase([...base.facts(), g], [...base.edges, ...edges]);
    };
    const sql = plan(
      withLiteral(["a", "b"], ["n", "m"], false),
      withLiteral(["a"], ["n", "m", "o"], true),
    ).actions.map((a) => a.sql);
    const dropExpression = sql.findIndex((s) => s.includes("DROP EXPRESSION"));
    expect(dropExpression).toBeGreaterThanOrEqual(0);
    expect(dropExpression).toBeLessThan(
      sql.findIndex((s) => s.startsWith("DROP TYPE")),
    );
  });

  test("adds a new generated reader after the cast", () => {
    const sql = plan(
      state(["a", "b"], null),
      state(["a"], null, true),
    ).actions.map((a) => a.sql);
    const cast = sql.findIndex((s) => s.includes(" USING "));
    expect(cast).toBeGreaterThanOrEqual(0);
    expect(sql.findIndex((s) => s.includes("ADD COLUMN"))).toBeGreaterThan(
      cast,
    );
  });

  test("plans a renamed CHECK on the cast column without a cycle", () => {
    const withCheck = (values: string[], name: string) => {
      const base = state(values, null);
      const check: Fact = {
        id: { kind: "constraint", schema: "s1", table: "parent", name },
        parent,
        payload: {
          def: "CHECK ((id IS NOT NULL))",
          type: "c",
          validated: true,
        },
      };
      return buildFactBase(
        [...base.facts(), check],
        [...base.edges, { from: check.id, to: colId, kind: "depends" }],
      );
    };
    const sql = plan(
      withCheck(["a", "b", "c"], "old_ck"),
      withCheck(["a", "b"], "new_ck"),
      {
        renames: "auto",
      },
    ).actions.map((a) => a.sql);
    expect(sql.some((s) => s.includes("RENAME CONSTRAINT"))).toBe(true);
    expect(sql.some((s) => s.includes(" USING "))).toBe(true);
  });

  test("rebuilds every dependent of a column whose table is recreated", () => {
    const dflt: Fact = {
      id: { kind: "default", schema: "s1", table: "parent", name: "id" },
      parent: colId,
      payload: { expr: "'a'::s1.mood" },
    };
    const state = (values: string[], partitionKey: string | null) =>
      buildFactBase(
        [
          ...schemas,
          { id: parent, parent: s1, payload: tablePayload(partitionKey) },
          { id: mood, parent: s1, payload: { variant: "enum", values } },
          col(colId, "s1.mood", 1),
          dflt,
          fn,
        ],
        [
          { from: colId, to: mood, kind: "depends" },
          { from: dflt.id, to: colId, kind: "depends" },
          { from: fn.id, to: colId, kind: "depends" },
        ],
      );
    const sql = plan(
      state(["a", "b", "c"], "RANGE (id)"),
      state(["a", "b"], null),
    ).actions.map((a) => a.sql);
    const drop = sql.findIndex((s) => s.startsWith("DROP TABLE"));
    expect(sql.findIndex((s) => s.startsWith("DROP FUNCTION"))).toBeLessThan(
      drop,
    );
    expect(
      sql.findIndex((s) => s.startsWith("DROP FUNCTION")),
    ).toBeGreaterThanOrEqual(0);
  });
});
