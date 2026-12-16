/**
 * Retyping a column away from an enum casts through `text` (`text[]` for an
 * array column): PostgreSQL has no enum-to-enum cast, so a direct
 * `col::other_enum` fails with 42846. Pure rule/diff level — no DB.
 */
import { describe, expect, test } from "bun:test";
import {
  buildFactBase,
  type DependencyEdge,
  type Fact,
} from "../../core/fact.ts";
import type { PayloadValue } from "../../core/hash.ts";
import type { StableId } from "../../core/stable-id.ts";
import { plan } from "../plan.ts";
import { tableRules } from "./tables.ts";

const schemaId: StableId = { kind: "schema", name: "app" };
const schemaFact: Fact = { id: schemaId, payload: { owner: "test" } };
const tableId: StableId = { kind: "table", schema: "app", name: "t" };
const tableFact: Fact = {
  id: tableId,
  parent: schemaId,
  payload: { owner: "test", persistence: "p" },
};
const colId: StableId = {
  kind: "column",
  schema: "app",
  table: "t",
  name: "c",
};
const enumId = (name: string): StableId => ({
  kind: "type",
  schema: "app",
  name,
});
const enumFact = (name: string): Fact => ({
  id: enumId(name),
  parent: schemaId,
  payload: { owner: "test", variant: "enum", values: ["a", "b"] },
});
const colFact = (type: string): Fact => ({
  id: colId,
  parent: tableId,
  payload: {
    type,
    notNull: false,
    collation: null,
    generatedExpr: null,
    identity: null,
  },
});
const state = (
  colType: string,
  enumName: string | null,
): ReturnType<typeof buildFactBase> => {
  const facts = [
    schemaFact,
    tableFact,
    enumFact("status"),
    enumFact("widget_status"),
    colFact(colType),
  ];
  const edges: DependencyEdge[] =
    enumName === null
      ? []
      : [{ from: colId, to: enumId(enumName), kind: "depends" }];
  return buildFactBase(facts, edges);
};
const retype = (
  from: ReturnType<typeof buildFactBase>,
  to: ReturnType<typeof buildFactBase>,
) =>
  plan(from, to)
    .actions.map((a) => a.sql)
    .filter((s) => s.includes(" TYPE "));

describe("column type change from an enum", () => {
  test("enum → differently named enum casts through text", () => {
    expect(
      retype(
        state("app.status", "status"),
        state("app.widget_status", "widget_status"),
      ),
    ).toMatchInlineSnapshot(`
        [
          "ALTER TABLE "app"."t" ALTER COLUMN "c" TYPE app.widget_status USING "c"::text::app.widget_status",
        ]
      `);
  });

  test("enum[] → differently named enum[] casts through text[]", () => {
    expect(
      retype(
        state("app.status[]", "status"),
        state("app.widget_status[]", "widget_status"),
      ),
    ).toMatchInlineSnapshot(`
      [
        "ALTER TABLE "app"."t" ALTER COLUMN "c" TYPE app.widget_status[] USING "c"::text[]::app.widget_status[]",
      ]
    `);
  });

  test("enum → non-enum keeps the direct cast (honours a user-defined cast)", () => {
    expect(retype(state("app.status", "status"), state("integer", null)))
      .toMatchInlineSnapshot(`
      [
        "ALTER TABLE "app"."t" ALTER COLUMN "c" TYPE integer USING "c"::integer",
      ]
    `);
  });

  test("text → enum keeps the direct cast", () => {
    expect(
      retype(state("text", null), state("app.widget_status", "widget_status")),
    ).toMatchInlineSnapshot(`
        [
          "ALTER TABLE "app"."t" ALTER COLUMN "c" TYPE app.widget_status USING "c"::app.widget_status",
        ]
      `);
  });
});

describe("column type change data loss", () => {
  /** numeric(p,s) as pg_attribute.atttypmod stores it. */
  const numeric = (p: number, s: number) => ((p << 16) | (s & 0x7ff)) + 4;
  const col = (type: string, meta: Record<string, PayloadValue>) =>
    buildFactBase(
      [
        schemaFact,
        tableFact,
        { ...colFact(type), payload: { ...colFact(type).payload, ...meta } },
      ],
      [],
    );
  const typed = (type: string, name: string, typmod = -1) =>
    col(type, { _typeName: name, _typmod: typmod });
  const stored = { generatedExpr: "1" };
  const virtual = { generatedExpr: "1", generatedVirtual: true };
  const dataLoss = (
    from: ReturnType<typeof buildFactBase>,
    to: ReturnType<typeof buildFactBase>,
  ) => plan(from, to).actions.find((a) => a.sql.includes(" TYPE "))?.dataLoss;

  test.each([
    [
      "numeric(10,2) → numeric(10,0)",
      typed("numeric(10,2)", "numeric", numeric(10, 2)),
      typed("numeric(10,0)", "numeric", numeric(10, 0)),
    ],
    [
      "timestamp → timestamp(0)",
      typed("timestamp without time zone", "timestamp"),
      typed("timestamp(0) without time zone", "timestamp", 0),
    ],
    [
      "double precision → real",
      typed("double precision", "float8"),
      typed("real", "float4"),
    ],
    [
      "timestamptz → date",
      typed("timestamp with time zone", "timestamptz"),
      typed("date", "date"),
    ],
    [
      "numeric(10,2) → numeric(9,2)",
      typed("numeric(10,2)", "numeric", numeric(10, 2)),
      typed("numeric(9,2)", "numeric", numeric(9, 2)),
    ],
    [
      "numeric → numeric(10,2)",
      typed("numeric", "numeric"),
      typed("numeric(10,2)", "numeric", numeric(10, 2)),
    ],
    [
      "user type, no metadata → text",
      col("app.status", {}),
      typed("text", "text"),
    ],
    [
      "stored generated narrowing",
      col("numeric(10,2)", {
        ...stored,
        _typeName: "numeric",
        _typmod: numeric(10, 2),
      }),
      col("numeric(10,0)", {
        ...stored,
        _typeName: "numeric",
        _typmod: numeric(10, 0),
      }),
    ],
  ])("%s is destructive", (_, from, to) => {
    expect(dataLoss(from, to)).toBe("destructive");
  });

  test.each([
    ["integer → bigint", typed("integer", "int4"), typed("bigint", "int8")],
    [
      "numeric(10,2) → numeric(12,2)",
      typed("numeric(10,2)", "numeric", numeric(10, 2)),
      typed("numeric(12,2)", "numeric", numeric(12, 2)),
    ],
    [
      "numeric(4,-2) → numeric(6,0)",
      typed("numeric(4,-2)", "numeric", numeric(4, -2)),
      typed("numeric(6,0)", "numeric", numeric(6, 0)),
    ],
    [
      "varchar(10) → text",
      typed("character varying(10)", "varchar", 14),
      typed("text", "text"),
    ],
    [
      "timestamp(0) → timestamp",
      typed("timestamp(0) without time zone", "timestamp", 0),
      typed("timestamp without time zone", "timestamp"),
    ],
    [
      "integer → numeric(12,0)",
      typed("integer", "int4"),
      typed("numeric(12,0)", "numeric", numeric(12, 0)),
    ],
    [
      "extension type moved to another schema",
      typed("public.citext", "citext.citext"),
      typed("extensions.citext", "citext.citext"),
    ],
    [
      "virtual generated narrowing",
      col("numeric(10,2)", {
        ...virtual,
        _typeName: "numeric",
        _typmod: numeric(10, 2),
      }),
      col("numeric(10,0)", {
        ...virtual,
        _typeName: "numeric",
        _typmod: numeric(10, 0),
      }),
    ],
  ])("%s is not destructive", (_, from, to) => {
    expect(dataLoss(from, to)).toBe("none");
  });

  test.each([
    ["stored", {}],
    ["virtual", virtual],
  ])("a %s column missing from the source view is destructive", (_, meta) => {
    const rule = tableRules["column"]!.attributes["type"];
    if (typeof rule !== "object") throw new Error("type must be an alter rule");
    const view = col("bigint", { ...meta, _typeName: "int8", _typmod: -1 });
    const fact = view.get(colId)!;
    const source = buildFactBase([schemaFact, tableFact], []);
    const specs = [rule.alter(fact, "integer", "bigint", view, source)].flat();
    expect(specs.find((s) => s.sql.includes(" TYPE "))?.dataLoss).toBe(
      "destructive",
    );
  });

  // A local table can inherit a foreign table's column, and the retype
  // recurses into its rows.
  test.each([
    ["narrowing", numeric(10, 0), "destructive"],
    ["widening", numeric(12, 2), undefined],
  ] as const)("a foreign table column %s", (_, toMod, expected) => {
    const rule = tableRules["column"]!.attributes["type"];
    if (typeof rule !== "object") throw new Error("type must be an alter rule");
    const foreign: StableId = {
      kind: "foreignTable",
      schema: "app",
      name: "t",
    };
    const at = (typmod: number) => {
      const fact: Fact = {
        ...colFact("numeric"),
        parent: foreign,
        payload: {
          ...colFact("numeric").payload,
          _typeName: "numeric",
          _typmod: typmod,
        },
      };
      const table: Fact = { id: foreign, parent: schemaId, payload: {} };
      return { fact, view: buildFactBase([schemaFact, table, fact], []) };
    };
    const source = at(numeric(10, 2));
    const desired = at(toMod);
    const specs = [
      rule.alter(desired.fact, "a", "b", desired.view, source.view),
    ].flat();
    const spec = specs.find((s) => s.sql.includes(" TYPE "));
    expect(spec).toBeDefined();
    expect(spec?.dataLoss).toBe(expected);
  });
});
