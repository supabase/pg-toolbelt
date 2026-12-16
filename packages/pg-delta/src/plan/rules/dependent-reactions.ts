/**
 * What happens to a SURVIVING fact when something it depends on changes shape.
 *
 * One table for every (dependent kind, edge kind, dependency kind, transition)
 * the replace walk (`phases/replacement-expansion.ts`) meets. The walk asks
 * `reactionFor` for every incoming edge of a destroyed, rebuilt-in-place, or
 * retyped fact; there is no other place that decides whether a dependent is
 * rebuilt, migrated, left to PostgreSQL, or refused.
 */
import type { DependencyEdge, Fact } from "../../core/fact.ts";
import { encodeId } from "../../core/stable-id.ts";
import type { FactView } from "../rules.ts";
import { p } from "./helpers.ts";

/** How the depended-on fact changes in this plan.
 *  - `replaced`: dropped and re-created (its own replace, or a pure drop)
 *  - `recreatedInPlace`: re-created by its own in-place alter, which also
 *    migrates its column users (an enum value-set rebuild)
 *  - `retyped`: an `ALTER COLUMN … TYPE`, which PostgreSQL refuses while some
 *    dependents exist and carries others across itself */
export type DependencyTransition = "replaced" | "recreatedInPlace" | "retyped";

/** - `rebuild`: drop + re-create the dependent from the desired state, with
 *    its satellites (stateless kinds, or a STORED generated column whose data
 *    is derived)
 *  - `migrate`: the dependent stays; an in-place statement moves it across.
 *    `renderedBy` says who renders it: the dependent's rule (`migrateAcross`),
 *    the dependency's own alter (the enum rebuild's ALTER COLUMN TYPE), or the
 *    same migration of the inheritance parent's column, which PostgreSQL
 *    recurses to the child. A migrated column is itself retyped, so its
 *    dependents are walked next.
 *  - `postgresHandles`: nothing to do
 *  - `refuse`: plan-time error naming both objects */
export type DependentReaction =
  | { kind: "rebuild" }
  | {
      kind: "migrate";
      renderedBy: "dependent" | "dependency" | "inheritanceParent";
    }
  | { kind: "postgresHandles" }
  | { kind: "refuse" };

export interface ReactionQuery {
  /** source-side dependent */
  dependent: Fact;
  /** source-side fact depended on */
  dependency: Fact;
  edge: DependencyEdge;
  transition: DependencyTransition;
  /** encoded ids retyped by this plan (seeds + migrated columns) */
  isRetyped: (key: string) => boolean;
  /** encoded ids of columns moved across a dependency by their own rule */
  isMigrated: (key: string) => boolean;
  source: FactView;
}

interface ReactionEntry {
  dependents: readonly string[];
  /** dependency kinds; absent = any */
  on?: readonly string[];
  transitions: readonly DependencyTransition[];
  /** absent = `depends` only */
  edges?: readonly DependencyEdge["kind"][] | "any";
  when?: (q: ReactionQuery) => boolean;
  reaction: DependentReaction;
}

const REBUILD: DependentReaction = { kind: "rebuild" };
const HANDLED: DependentReaction = { kind: "postgresHandles" };

// Stateless kinds: dropping and re-creating them from the desired state loses
// nothing. A table is here only for its partitions / INHERITS children, which
// DROP TABLE of the parent takes with it.
const STATELESS = [
  "table",
  "default",
  "constraint",
  "index",
  "function",
  "procedure",
  "aggregate",
  "view",
  "materializedView",
  "rule",
  "trigger",
  "eventTrigger",
  "policy",
  "publicationRel",
] as const;

const isGenerated = (q: ReactionQuery): boolean =>
  p(q.dependent, "generatedExpr") != null;

// A column redeclared by an inheritance child (or a partition) is the same
// column as its parent's: PostgreSQL rejects ALTER COLUMN … TYPE on the child
// ("cannot alter inherited column") and recurses the parent's to it.
const inheritsMigratedColumn = (q: ReactionQuery): boolean => {
  const col = q.dependent.id as { schema: string; table: string; name: string };
  const seen = new Set<string>();
  const parentsOf = (table: { schema: string; name: string }) => {
    const fact = q.source.get({ kind: "table", ...table });
    if (fact === undefined) return [];
    return [
      p(fact, "parentTable"),
      ...((p(fact, "inheritsAlso") as unknown[] | undefined) ?? []),
    ].filter((t) => t != null) as { schema: string; name: string }[];
  };
  const walk = (table: { schema: string; name: string }): boolean =>
    parentsOf(table).some((parent) => {
      const key = `${parent.schema}.${parent.name}`;
      if (seen.has(key)) return false;
      seen.add(key);
      const column = q.source.get({
        kind: "column",
        schema: parent.schema,
        table: parent.name,
        name: col.name,
      });
      if (column === undefined) return walk(parent);
      return q.source
        .outgoingEdges(column.id)
        .some(
          (e) =>
            e.kind === "depends" &&
            encodeId(e.to) === encodeId(q.dependency.id),
        );
    });
  return walk({ schema: col.schema, name: col.table });
};

// PostgreSQL rebuilds a foreign key itself when ONE end is retyped, but checks
// the pair at that moment: retyping both ends fails on the first ALTER
// ("foreign key constraint … cannot be implemented"). Two or more retyped key
// columns means both ends move (a retype on one end alone must stay
// compatible with the unchanged other end).
const fkSpansRetypes = (q: ReactionQuery): boolean => {
  if (p(q.dependent, "type") !== "f") return false;
  const retyped = new Set<string>();
  for (const e of q.source.outgoingEdges(q.dependent.id)) {
    if (e.to.kind !== "column") continue;
    const key = encodeId(e.to);
    if (q.isRetyped(key)) retyped.add(key);
  }
  return retyped.size >= 2;
};

const REACTIONS: readonly ReactionEntry[] = [
  // ── a destroyed or rebuilt-in-place dependency ────────────────────────
  {
    dependents: STATELESS,
    transitions: ["replaced", "recreatedInPlace"],
    edges: "any",
    reaction: REBUILD,
  },
  // A STORED generated column's data is derived: it is rebuilt across any
  // change to what its expression reads (a function, a collation, a column).
  {
    dependents: ["column"],
    on: ["function", "collation", "column"],
    transitions: ["replaced"],
    when: isGenerated,
    reaction: REBUILD,
  },
  {
    dependents: ["column"],
    on: ["collation"],
    transitions: ["replaced"],
    when: inheritsMigratedColumn,
    reaction: { kind: "migrate", renderedBy: "inheritanceParent" },
  },
  {
    dependents: ["column"],
    on: ["collation"],
    transitions: ["replaced"],
    reaction: { kind: "migrate", renderedBy: "dependent" },
  },
  {
    dependents: ["column"],
    on: ["type"],
    transitions: ["recreatedInPlace"],
    reaction: { kind: "migrate", renderedBy: "dependency" },
  },
  // ── a retyped column (ALTER COLUMN … TYPE) ────────────────────────────
  // PostgreSQL refuses the retype while one of these references the column
  // (a publication membership through its column list or row filter).
  {
    dependents: [
      "view",
      "materializedView",
      "rule",
      "policy",
      "trigger",
      "publicationRel",
    ],
    transitions: ["retyped"],
    reaction: REBUILD,
  },
  {
    dependents: ["column"],
    on: ["column"],
    transitions: ["retyped"],
    when: isGenerated,
    reaction: REBUILD,
  },
  // A column migrated across its collation passes through the default
  // collation, under which a CHECK that relies on the collation (a
  // case-insensitive IN list) can fail; it is re-added after the move back.
  {
    dependents: ["constraint"],
    transitions: ["retyped"],
    when: (q) =>
      p(q.dependent, "type") === "c" && q.isMigrated(encodeId(q.dependency.id)),
    reaction: REBUILD,
  },
  {
    dependents: ["constraint"],
    transitions: ["retyped"],
    when: fkSpansRetypes,
    reaction: REBUILD,
  },
  // rebuilt or re-cooked by ALTER COLUMN … TYPE itself
  {
    dependents: ["constraint", "index", "default", "sequence"],
    transitions: ["retyped"],
    reaction: HANDLED,
  },
  // Intent facts are re-materialized by their extension's intent rules; the
  // walk never touched them before this table existed.
  {
    dependents: ["extensionIntent"],
    transitions: ["replaced", "recreatedInPlace", "retyped"],
    edges: "any",
    reaction: HANDLED,
  },
];

export interface Refusal {
  dependent: string;
  dependency: string;
  transition: DependencyTransition;
}

/** Surviving facts the plan cannot carry across a change they depend on. */
export class DependentRefusedError extends Error {
  constructor(readonly refusals: readonly Refusal[]) {
    super(
      `plan: cannot carry surviving objects across a change they depend on, and PostgreSQL refuses to drop or retype an object while other objects depend on it:\n` +
        refusals
          .map(
            (r) =>
              `  - ${r.dependent} depends on ${r.dependency}, which this plan ${r.transition === "retyped" ? "retypes" : "re-creates"}`,
          )
          .join("\n") +
        `\nChange or drop the dependent object first, then re-run.`,
    );
    this.name = "DependentRefusedError";
  }
}

export function reactionFor(q: ReactionQuery): DependentReaction {
  for (const entry of REACTIONS) {
    if (!entry.dependents.includes(q.dependent.id.kind)) continue;
    if (entry.on !== undefined && !entry.on.includes(q.dependency.id.kind)) {
      continue;
    }
    if (!entry.transitions.includes(q.transition)) continue;
    const edges = entry.edges ?? ["depends"];
    if (edges !== "any" && !edges.includes(q.edge.kind)) continue;
    if (entry.when !== undefined && !entry.when(q)) continue;
    return entry.reaction;
  }
  // Only a `depends` edge pins the dependent to the dependency in the
  // catalog; the other edge kinds never block a DROP.
  return q.edge.kind === "depends" ? { kind: "refuse" } : HANDLED;
}
