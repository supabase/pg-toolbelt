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

describe("validating a domain rebuilds the SQL-standard routines that block it", () => {
  const domain: StableId = { kind: "domain", schema: "s1", name: "age" };
  const check: StableId = {
    kind: "constraint",
    schema: "s1",
    table: "age",
    name: "age_check",
  };
  const fn = (name: string): StableId => ({
    kind: "function",
    schema: "s1",
    name,
    args: ["s1.parent"],
  });
  const fnFact = (name: string, sqlBody: boolean): Fact => ({
    id: fn(name),
    parent: s1,
    payload: { def: `CREATE FUNCTION ${name}`, _sqlBody: sqlBody },
  });
  const onParent = (name: string): DependencyEdge => ({
    from: fn(name),
    to: parent,
    kind: "depends",
  });
  const base: Fact[] = [
    ...schemas,
    {
      id: domain,
      parent: s1,
      payload: { baseType: "integer", notNull: false, default: null },
    },
    parentFact("RANGE (id)"),
    col(colId, "s1.age", 1),
  ];
  const holds: DependencyEdge = { from: colId, to: domain, kind: "depends" };
  const checkFact: Fact = {
    id: check,
    parent: domain,
    payload: { def: "CHECK (VALUE > 0)", type: "c", validated: true },
  };

  test("drops before the CHECK, then creates them and new ones after it", () => {
    const facts = [
      ...base,
      fnFact("blocks", true),
      fnFact("quoted", false),
      fnFact("direct", true),
    ];
    const edges: DependencyEdge[] = [
      holds,
      onParent("blocks"),
      onParent("quoted"),
      { from: fn("direct"), to: domain, kind: "depends" },
      onParent("edited"),
    ];
    const edited = (def: string): Fact => ({
      ...fnFact("edited", true),
      payload: { def, _sqlBody: true },
    });
    const removed: StableId = { kind: "view", schema: "s1", name: "removed" };
    const { actions } = plan(
      buildFactBase(
        [
          ...facts,
          edited("CREATE OR REPLACE FUNCTION edited 1"),
          { id: removed, parent: s1, payload: { def: "SELECT 1" } },
        ],
        [...edges, { from: removed, to: fn("blocks"), kind: "depends" }],
      ),
      buildFactBase(
        [
          ...facts,
          edited("CREATE OR REPLACE FUNCTION edited 2"),
          checkFact,
          fnFact("added", true),
        ],
        [...edges, onParent("added")],
      ),
    );
    expect(actions.map((a) => a.sql)).toEqual([
      'DROP VIEW "s1"."removed"',
      'DROP FUNCTION "s1"."blocks"(s1.parent)',
      'DROP FUNCTION "s1"."edited"(s1.parent)',
      'ALTER DOMAIN "s1"."age" ADD CONSTRAINT "age_check" CHECK (VALUE > 0)',
      "CREATE FUNCTION added",
      "CREATE FUNCTION blocks",
      "CREATE OR REPLACE FUNCTION edited 2",
    ]);
  });

  const notNull = base.map((f) =>
    f.id === domain ? { ...f, payload: { ...f.payload, notNull: true } } : f,
  );
  test("leaves one that stops using the domain alone", () => {
    const fns = [fnFact("blocks", true)];
    const { actions } = plan(
      buildFactBase([...base, ...fns], [holds, onParent("blocks")]),
      buildFactBase(
        [...notNull.filter((f) => f.id !== colId), ...fns],
        [onParent("blocks")],
      ),
    );
    expect(actions.map((a) => a.sql)).toEqual([
      'ALTER TABLE "s1"."parent" DROP COLUMN "id"',
      'ALTER DOMAIN "s1"."age" SET NOT NULL',
    ]);
  });

  test.each([
    {
      to: true,
      after: [...base, checkFact],
      order: ["ALTER DOMAIN", "CREATE"],
    },
    {
      to: false,
      after: [...base, checkFact],
      order: ["CREATE", "ALTER DOMAIN"],
    },
    { to: false, after: notNull, order: ["CREATE", "ALTER DOMAIN"] },
  ])("a body that becomes SQL-standard: $to is replaced in place", (c) => {
    const side = (sqlBody: boolean, facts: readonly Fact[]) => {
      const fact = fnFact("f", sqlBody);
      fact.payload["def"] = `CREATE OR REPLACE FUNCTION f ${sqlBody}`;
      const mv: StableId = {
        kind: "materializedView",
        schema: "s1",
        name: "m",
      };
      return buildFactBase(
        [...facts, fact, { id: mv, parent: s1, payload: { def: "" } }],
        [holds, onParent("f"), { from: mv, to: fn("f"), kind: "depends" }],
      );
    };
    const { actions } = plan(side(!c.to, base), side(c.to, c.after));
    expect(actions.map((a) => a.sql.match(/^(ALTER DOMAIN|\w+)/)?.[0])).toEqual(
      [...c.order],
    );
  });

  test.each([base, notNull])(
    "leaves them alone for a new default",
    (...all) => {
      const facts = [...all, fnFact("blocks", true)];
      const edges = [holds, onParent("blocks")];
      const { actions } = plan(
        buildFactBase(facts, edges),
        buildFactBase(
          facts.map((f) =>
            f.id === domain
              ? { ...f, payload: { ...f.payload, default: "1" } }
              : f,
          ),
          edges,
        ),
      );
      expect(actions.map((a) => a.sql)).toEqual([
        'ALTER DOMAIN "s1"."age" SET DEFAULT 1',
      ]);
    },
  );

  test("replaces one first when the CHECK calls it through another", () => {
    const side = (sqlBody: boolean, extra: Fact[]) => {
      const fact = fnFact("f", sqlBody);
      fact.payload["def"] = `CREATE OR REPLACE FUNCTION f ${sqlBody}`;
      return buildFactBase(
        [...base, fact, fnFact("g", true), ...extra],
        [
          holds,
          onParent("f"),
          { from: fn("g"), to: fn("f"), kind: "depends" },
          ...extra.map(
            (f) => ({ from: f.id, to: fn("g"), kind: "depends" }) as const,
          ),
        ],
      );
    };
    const { actions } = plan(side(false, []), side(true, [checkFact]));
    expect(actions.map((a) => a.sql)).toEqual([
      "CREATE OR REPLACE FUNCTION f true",
      'ALTER DOMAIN "s1"."age" ADD CONSTRAINT "age_check" CHECK (VALUE > 0)',
    ]);
  });

  test("creates them before a new domain default that calls them", () => {
    const facts = [...base, fnFact("blocks", true)];
    const edges = [holds, onParent("blocks")];
    const { actions } = plan(
      buildFactBase(facts, edges),
      buildFactBase(
        facts.map((f) =>
          f.id === domain
            ? {
                ...f,
                payload: {
                  ...f.payload,
                  default: "s1.blocks(NULL)",
                  notNull: true,
                },
              }
            : f,
        ),
        [...edges, { from: domain, to: fn("blocks"), kind: "depends" }],
      ),
    );
    expect(actions.map((a) => a.sql)).toEqual([
      'DROP FUNCTION "s1"."blocks"(s1.parent)',
      'ALTER DOMAIN "s1"."age" SET NOT NULL',
      "CREATE FUNCTION blocks",
      'ALTER DOMAIN "s1"."age" SET DEFAULT s1.blocks(NULL)',
    ]);
  });

  const notValid: Fact = {
    ...checkFact,
    payload: { ...checkFact.payload, validated: false },
  };
  const onTable: Fact = {
    ...checkFact,
    id: { kind: "constraint", schema: "s1", table: "parent", name: "c" },
    parent,
  };
  test.each([
    { why: "adds a NOT VALID one", from: [], to: [notValid], rebuilds: false },
    { why: "adds a table one", from: [], to: [onTable], rebuilds: false },
    { why: "validates one", from: [notValid], to: [checkFact], rebuilds: true },
  ])("a plan that $why rebuilds them: $rebuilds", ({ from, to, rebuilds }) => {
    const facts = [...base, fnFact("blocks", true)];
    const edges = [holds, onParent("blocks")];
    const { actions } = plan(
      buildFactBase([...facts, ...from], edges),
      buildFactBase([...facts, ...to], edges),
    );
    expect(
      actions.filter((a) => a.sql.includes("blocks")).map((a) => a.verb),
    ).toEqual(rebuilds ? ["drop", "create"] : []);
  });

  const app: StableId = { kind: "role", name: "app" };
  const other: StableId = { kind: "role", name: "other" };
  const ext: StableId = { kind: "extension", name: "ext" };
  const view: StableId = { kind: "view", schema: "s1", name: "v" };
  const keeps: Array<{ why: string; id: StableId; edge?: DependencyEdge }> = [
    {
      why: "its drop would lose data",
      id: { kind: "materializedView", schema: "s1", name: "mv" },
    },
    {
      why: "the plan can't recreate it",
      id: { kind: "domain", schema: "s1", name: "positive" },
    },
    {
      why: "another role owns it",
      id: view,
      edge: { from: view, to: other, kind: "owner" },
    },
    {
      why: "another role owns its table",
      id: { kind: "trigger", schema: "s2", table: "p1", name: "t" },
    },
    {
      why: "an extension owns it",
      id: view,
      edge: { from: view, to: ext, kind: "memberOfExtension" },
    },
    {
      why: "the policy hides it",
      id: { kind: "view", schema: "hidden", name: "v" },
    },
    {
      why: "the policy hides its comment",
      id: { kind: "comment", target: fn("blocks") },
    },
  ];
  test.each(keeps)("leaves one alone when $why", ({ id, edge }) => {
    const facts: Fact[] = [
      ...base,
      fnFact("blocks", true),
      { id: app, payload: {} },
      { id: other, payload: {} },
      { id: ext, payload: { _relocatable: false } },
      { id: part, parent: s2, payload: tablePayload(null) },
      {
        id,
        parent:
          id.kind === "trigger"
            ? part
            : id.kind === "comment"
              ? fn("blocks")
              : s1,
        payload: { def: "SELECT 1" },
      },
    ];
    const edges: DependencyEdge[] = [
      holds,
      onParent("blocks"),
      { from: fn("blocks"), to: app, kind: "owner" },
      { from: part, to: other, kind: "owner" },
      ...(id.kind === "comment"
        ? []
        : [{ from: id, to: fn("blocks"), kind: "depends" } as const]),
      ...(edge ? [edge] : []),
    ];
    const { actions } = plan(
      buildFactBase(facts, edges),
      buildFactBase([...facts, checkFact], edges),
      {
        capability: {
          role: "app",
          isSuperuser: false,
          memberOf: ["app", "other"],
        },
        policy: {
          id: "hides",
          filter: [
            { match: { schema: "hidden" }, action: "exclude" },
            { match: { kind: "comment" }, action: "exclude" },
          ],
        },
      },
    );
    expect(actions.map((a) => a.sql)).toEqual([
      'ALTER DOMAIN "s1"."age" ADD CONSTRAINT "age_check" CHECK (VALUE > 0)',
    ]);
  });

  test.each([
    { why: "hides", assumedSchemas: [] as string[] },
    { why: "only assumes", assumedSchemas: ["s1"] as string[] },
  ])("leaves one alone when the policy $why its old dependent", (c) => {
    const facts = [...base, fnFact("blocks", true)];
    const edges = [holds, onParent("blocks")];
    const side = (def: string, extra: Fact[], uses: DependencyEdge[]) =>
      buildFactBase(
        [...facts, { id: view, parent: s1, payload: { def } }, ...extra],
        [...edges, ...uses],
      );
    const { actions } = plan(
      side(
        "SELECT blocks()",
        [],
        [{ from: view, to: fn("blocks"), kind: "depends" }],
      ),
      side("SELECT 1", [checkFact], []),
      {
        policy: {
          id: "assumes",
          assumedSchemas: c.assumedSchemas,
          filter: [
            {
              match: { edgeTo: { kind: "function", name: "blocks" } },
              action: "exclude",
            },
          ],
        },
      },
    );
    expect(actions.some((a) => a.verb === "drop")).toBe(false);
  });

  test("leaves them all alone when one can't be rebuilt", () => {
    const mv: StableId = { kind: "materializedView", schema: "s1", name: "mv" };
    const facts: Fact[] = [
      ...base,
      fnFact("blocks", true),
      fnFact("other", true),
      { id: mv, parent: s1, payload: { def: "SELECT 1" } },
    ];
    const edges: DependencyEdge[] = [
      holds,
      onParent("blocks"),
      onParent("other"),
      { from: mv, to: fn("other"), kind: "depends" },
    ];
    const { actions } = plan(
      buildFactBase(facts, edges),
      buildFactBase([...facts, checkFact], edges),
    );
    expect(actions.map((a) => a.verb)).toEqual(["create"]);
  });

  test("leaves one alone when a dependent is renamed", () => {
    const facts = [...base, fnFact("blocks", true)];
    const side = (name: string, extra: Fact[]) => {
      const id: StableId = { kind: "view", schema: "s1", name };
      return buildFactBase(
        [...facts, { id, parent: s1, payload: { def: "SELECT 1" } }, ...extra],
        [
          holds,
          onParent("blocks"),
          { from: id, to: fn("blocks"), kind: "depends" },
        ],
      );
    };
    const { actions } = plan(side("v", []), side("v2", [checkFact]), {
      renames: "auto",
    });
    expect(actions.map((a) => a.sql).sort()).toEqual([
      'ALTER DOMAIN "s1"."age" ADD CONSTRAINT "age_check" CHECK (VALUE > 0)',
      'ALTER VIEW "s1"."v" RENAME TO "v2"',
    ]);
  });
});
