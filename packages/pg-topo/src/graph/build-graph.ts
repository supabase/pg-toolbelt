import { isKindCompatible } from "../model/object-compat.ts";
import {
  isBuiltInObjectRef,
  isSchemalessKind,
  objectRefKey,
} from "../model/object-ref.ts";
import {
  type CallShape,
  literalAgreement,
  metaOf,
  type Params,
  paramsFromSignature,
  paramsIdentity,
  parseSignatureTypes,
  type TypeKey,
  typeKeysMatch,
} from "../model/ref-meta.ts";
import type {
  Diagnostic,
  GraphEdgeReason,
  ObjectRef,
  StatementNode,
} from "../model/types.ts";

export type EdgeMetadata = {
  reason: GraphEdgeReason;
  objectRef?: ObjectRef;
};

export type GraphState = {
  edges: Map<number, Set<number>>;
  edgeMetadata: Map<string, EdgeMetadata>;
  diagnostics: Diagnostic[];
};

/** Per-statement binding input; defaults to each node's provides/requires. */
export type BindingInput = {
  declarations: ObjectRef[][];
  references: ObjectRef[][];
};

type Declaration = { ref: ObjectRef; index: number };

const edgeKey = (fromIndex: number, toIndex: number): string =>
  `${fromIndex}->${toIndex}`;

const addEdge = (
  graphState: GraphState,
  fromIndex: number,
  toIndex: number,
  metadata: EdgeMetadata,
): void => {
  const adjacency = graphState.edges.get(fromIndex) ?? new Set<number>();
  adjacency.add(toIndex);
  graphState.edges.set(fromIndex, adjacency);
  graphState.edgeMetadata.set(edgeKey(fromIndex, toIndex), metadata);
};

const hasPathTo = (
  edges: Map<number, Set<number>>,
  source: number,
  target: number,
): boolean => {
  const visited = new Set<number>([source]);
  const stack = [source];
  while (stack.length > 0) {
    const current = stack.pop() as number;
    if (current === target) {
      return true;
    }
    for (const neighbor of edges.get(current) ?? []) {
      if (!visited.has(neighbor)) {
        visited.add(neighbor);
        stack.push(neighbor);
      }
    }
  }
  return false;
};

const sqlExcerpt = (sql: string, maxLength = 80): string => {
  const firstLine = sql.split("\n")[0] ?? sql;
  return firstLine.length > maxLength
    ? `${firstLine.slice(0, maxLength)}...`
    : firstLine;
};

const statementLabel = (node: StatementNode): string =>
  `${node.id.filePath}:${node.id.statementIndex}${node.id.sourceOffset != null ? `@${node.id.sourceOffset}` : ""} (${sqlExcerpt(node.sql)})`;

const ROUTINE_KINDS = new Set<ObjectRef["kind"]>([
  "function",
  "procedure",
  "aggregate",
]);

const paramsOf = (ref: ObjectRef): Params | undefined =>
  metaOf(ref).params ?? paramsFromSignature(ref.signature);

const paramTypeAt = (params: Params, position: number): TypeKey | null => {
  const last = params.types.length - 1;
  if (params.variadic && position >= last) {
    const element = params.types[last];
    return element ? { ...element, array: false } : null;
  }
  return params.types[position] ?? null;
};

const declarationIdentity = (ref: ObjectRef): string => {
  const params = ROUTINE_KINDS.has(ref.kind) ? paramsOf(ref) : undefined;
  const schema = isSchemalessKind(ref.kind) ? "" : (ref.schema ?? "");
  return `${ref.kind}:${schema}:${ref.name}:${params ? `(${paramsIdentity(params)})` : (ref.signature ?? "")}`;
};

/**
 * Pass 1: every declaration of every statement, indexed by name. Constraint
 * keys (unique column sets an FK can target) live in their own map so a
 * primary key and a unique index on the same columns are not two producers
 * of one object.
 */
class SymbolTable {
  readonly byName = new Map<string, Declaration[]>();
  readonly keys = new Map<string, Declaration[]>();
  readonly externalByName = new Map<string, ObjectRef[]>();

  constructor(declarations: ObjectRef[][], externalProviders: ObjectRef[]) {
    declarations.forEach((refs, index) => {
      for (const ref of refs) {
        const map = ref.kind === "constraint" ? this.keys : this.byName;
        const key = ref.kind === "constraint" ? objectRefKey(ref) : ref.name;
        const list = map.get(key) ?? [];
        list.push({ ref, index });
        map.set(key, list);
      }
    });
    for (const ref of externalProviders) {
      const list = this.externalByName.get(ref.name) ?? [];
      list.push(ref);
      this.externalByName.set(ref.name, list);
    }
  }

  namedLike(ref: ObjectRef): Declaration[] {
    return inSearchOrder(
      ref,
      (this.byName.get(ref.name) ?? []).filter((decl) =>
        isKindCompatible(ref.kind, decl.ref.kind),
      ),
      (decl) => decl.ref.schema,
    );
  }

  keyProviders(ref: ObjectRef): Declaration[] {
    for (const schema of searchSchemas(ref)) {
      const providers = this.keys.get(objectRefKey({ ...ref, schema }));
      if (providers) {
        return providers;
      }
    }
    return [];
  }
}

/** The schemas an unqualified name is looked up in, first match wins. */
const searchSchemas = (ref: ObjectRef): (string | undefined)[] => {
  const searchPath = metaOf(ref).searchPath;
  return searchPath ? [...searchPath, ref.schema] : [ref.schema];
};

const inSearchOrder = <T>(
  wanted: ObjectRef,
  items: T[],
  schemaOf: (item: T) => string | undefined,
): T[] => {
  if (
    isSchemalessKind(wanted.kind) ||
    wanted.schema === undefined ||
    wanted.schema === ""
  ) {
    return items;
  }
  for (const schema of searchSchemas(wanted)) {
    const found = items.filter((item) => schemaOf(item) === schema);
    if (found.length > 0) {
      return found;
    }
  }
  return [];
};

/**
 * Which of a routine reference's candidates it reaches. `firm` means one
 * candidate and nothing else plausible (an edge that may close a cycle);
 * otherwise the edges are bound after every firm one and never close a
 * cycle. `shadowed`: an unqualified call that no candidate can take, which
 * leaves the pg_catalog function of that name.
 */
type Selection = { best: Declaration[]; firm: boolean; shadowed: boolean };

/** An identity (GRANT, COMMENT, annotation) names the exact parameter types. */
const identityMatches = (
  wantedTypes: (TypeKey | null)[],
  params: Params | undefined,
): boolean =>
  params === undefined ||
  [params.types, params.inputTypes].some(
    (types) =>
      types !== undefined &&
      types.length === wantedTypes.length &&
      wantedTypes.every((type, position) =>
        typeKeysMatch(type, types[position] ?? null),
      ),
  );

/**
 * A call: arity filters, an explicit cast filters when some candidate takes
 * it (it may also reach another type by an implicit cast), and literals only
 * rank. A candidate a literal cannot reach ranks last.
 */
const selectForCall = (
  wanted: ObjectRef,
  call: CallShape,
  candidates: Declaration[],
): Selection => {
  const { argc, castTypes, literalTypes, named, variadic } = call;
  const typeAt = (params: Params, position: number): TypeKey | null =>
    variadic && position === argc - 1
      ? (params.types[position] ?? null)
      : paramTypeAt(params, position);
  const byArity = candidates.filter((decl) => {
    const params = paramsOf(decl.ref);
    return (
      !params || (argc <= params.maxArgs && (named || argc >= params.minArgs))
    );
  });
  const byCast = byArity.filter((decl) => {
    const params = paramsOf(decl.ref);
    return (
      !params ||
      castTypes.every((type, position) =>
        typeKeysMatch(type, typeAt(params, position)),
      )
    );
  });
  const castConfirmed =
    byCast.length > 0 && castTypes.some((type) => type !== null);
  const ranked = (byCast.length > 0 ? byCast : byArity).map((decl) => {
    const params = paramsOf(decl.ref);
    let score = 0;
    let exact = castConfirmed;
    let unreachable = false;
    literalTypes.forEach((literal, position) => {
      const agreement = params
        ? literalAgreement(literal, typeAt(params, position))
        : 0;
      if (agreement < 0) {
        unreachable = true;
      } else {
        score += agreement;
        exact ||= agreement === 2;
      }
    });
    return { decl, score, exact, unreachable };
  });
  ranked.sort(
    (left, right) =>
      Number(left.unreachable) - Number(right.unreachable) ||
      right.score - left.score,
  );
  const top = ranked[0];
  if (!top) {
    return { best: [], firm: false, shadowed: false };
  }
  const unqualified = metaOf(wanted).unqualified === true;
  if (top.unreachable && unqualified) {
    return { best: [], firm: false, shadowed: true };
  }
  const best = ranked.filter(
    (entry) =>
      entry.unreachable === top.unreachable && entry.score === top.score,
  );
  // pg_catalog is searched first: an unqualified call is only certainly
  // local when a typed argument fits the local candidate exactly.
  return {
    best: best.map((entry) => entry.decl),
    firm: best.length === 1 && !top.unreachable && (!unqualified || top.exact),
    shadowed: false,
  };
};

const selectRoutines = (
  wanted: ObjectRef,
  candidates: Declaration[],
): Selection => {
  const meta = metaOf(wanted);
  if (meta.call) {
    return selectForCall(wanted, meta.call, candidates);
  }
  const wantedTypes =
    meta.argTypes ?? parseSignatureTypes(wanted.signature)?.types;
  const best = wantedTypes
    ? candidates.filter((decl) =>
        identityMatches(wantedTypes, paramsOf(decl.ref)),
      )
    : candidates;
  return { best, firm: true, shadowed: false };
};

const select = (
  table: SymbolTable,
  wanted: ObjectRef,
): Selection & { named: boolean } => {
  let named = table.namedLike(wanted);
  // `_t` is the array type PostgreSQL creates beside every type `t`.
  if (
    named.length === 0 &&
    wanted.kind === "type" &&
    wanted.name.startsWith("_")
  ) {
    named = table.namedLike({ ...wanted, name: wanted.name.slice(1) });
  }
  const selection = ROUTINE_KINDS.has(wanted.kind)
    ? selectRoutines(wanted, named)
    : { best: named, firm: true, shadowed: false };
  // A guessed implicit name (`t_id_seq`) only counts when nothing explicit does.
  const explicit = selection.best.filter((decl) => !metaOf(decl.ref).implicit);
  return {
    ...selection,
    best: explicit.length > 0 ? explicit : selection.best,
    named: named.length > 0,
  };
};

const externalSatisfies = (table: SymbolTable, wanted: ObjectRef): boolean => {
  const candidates = inSearchOrder(
    wanted,
    (table.externalByName.get(wanted.name) ?? []).filter((provider) =>
      isKindCompatible(wanted.kind, provider.kind),
    ),
    (provider) => provider.schema,
  ).map((ref) => ({ ref, index: -1 }));
  if (!ROUTINE_KINDS.has(wanted.kind)) {
    return candidates.length > 0;
  }
  const selection = selectRoutines(wanted, candidates);
  return selection.best.length > 0 || selection.shadowed;
};

// pg_catalog is searched first and there is no list of its routines or
// collations here: an unqualified one that nothing local or external is
// named like is taken to be a pg_catalog one.
const CATALOG_SEARCHED_KINDS = new Set<ObjectRef["kind"]>([
  "function",
  "procedure",
  "aggregate",
  "collation",
]);

const isBuiltin = (wanted: ObjectRef, namedLocally: boolean): boolean =>
  isBuiltInObjectRef(wanted) ||
  (!namedLocally &&
    metaOf(wanted).unqualified === true &&
    CATALOG_SEARCHED_KINDS.has(wanted.kind));

type PendingBinding = {
  consumerIndex: number;
  ref: ObjectRef;
  producers: number[];
  /** A foreign key needs one of its key providers; an overload set, all. */
  pickOne: boolean;
};

export const buildGraph = (
  nodes: StatementNode[],
  externalProviders?: ObjectRef[],
  binding?: BindingInput,
): GraphState => {
  const diagnostics: Diagnostic[] = [];
  const graphState: GraphState = {
    edges: new Map(),
    edgeMetadata: new Map(),
    diagnostics,
  };
  const declarations =
    binding?.declarations ?? nodes.map((node) => node?.provides ?? []);
  const references =
    binding?.references ?? nodes.map((node) => node?.requires ?? []);
  const table = new SymbolTable(declarations, externalProviders ?? []);
  // Ties are broken by statement text, never by input position.
  const bySql = (left: number, right: number): number =>
    (nodes[left]?.sql ?? "").localeCompare(nodes[right]?.sql ?? "") ||
    left - right;

  reportDuplicateDeclarations(nodes, declarations, diagnostics);

  const pending: PendingBinding[] = [];

  for (
    let consumerIndex = 0;
    consumerIndex < nodes.length;
    consumerIndex += 1
  ) {
    const consumer = nodes[consumerIndex];
    if (!consumer) {
      continue;
    }
    for (const ref of references[consumerIndex] ?? []) {
      const requiredKey = objectRefKey(ref);
      const meta = metaOf(ref);
      let namedLocally = false;

      if (ref.kind === "constraint") {
        const providers = table.keyProviders(ref);
        if (providers.some((decl) => decl.index === consumerIndex)) {
          continue;
        }
        if (providers.length > 0) {
          // PostgreSQL needs a non-deferrable unique key; any one will do,
          // a primary key first.
          const eligible = providers.filter(
            (decl) => !metaOf(decl.ref).deferrable,
          );
          const ranked = [
            ...new Set(
              (eligible.length > 0 ? eligible : providers)
                .sort(
                  (left, right) =>
                    Number(Boolean(metaOf(right.ref).primaryKey)) -
                      Number(Boolean(metaOf(left.ref).primaryKey)) ||
                    bySql(left.index, right.index),
                )
                .map((decl) => decl.index),
            ),
          ];
          if (ranked.length === 1) {
            addEdge(graphState, ranked[0] as number, consumerIndex, {
              reason:
                providers.length > 1 ? "requires_constraint_key" : "requires",
              objectRef: ref,
            });
          } else {
            pending.push({
              consumerIndex,
              ref,
              producers: ranked,
              pickOne: true,
            });
          }
          continue;
        }
      } else {
        const selection = select(table, ref);
        namedLocally = selection.named;
        const matches = selection.best;
        const producers = [...new Set(matches.map((decl) => decl.index))];

        // The statement's own declarations: self-reference.
        if (producers.includes(consumerIndex)) {
          continue;
        }
        if (selection.shadowed) {
          continue;
        }
        // Unqualified names in routine bodies bind only to local objects.
        if (meta.inBody && meta.unqualified && producers.length === 0) {
          continue;
        }
        if (producers.length === 1 && selection.firm) {
          const [producer] = producers as [number];
          const exact = matches.some(
            (decl) => objectRefKey(decl.ref) === requiredKey,
          );
          addEdge(graphState, producer, consumerIndex, {
            reason: exact ? "requires" : "requires_compatible",
            objectRef: ref,
          });
          continue;
        }
        if (producers.length > 0) {
          const identities = new Set(
            matches.map((decl) => declarationIdentity(decl.ref)),
          );
          const unguarded = new Set(
            matches
              .filter((decl) => !metaOf(decl.ref).ifNotExists)
              .map((decl) => decl.index),
          );
          if (identities.size === 1 && unguarded.size > 1) {
            diagnostics.push({
              code: "DUPLICATE_PRODUCER",
              message: `Ambiguous dependency '${requiredKey}' has multiple producers.`,
              statementId: consumer.id,
              objectRefs: [ref],
              suggestedFix:
                "Use pg-topo:requires with an explicit signature or schema-qualified object to disambiguate.",
              details: {
                requiredObjectKey: requiredKey,
                candidateObjectKeys: [
                  ...new Set(matches.map((decl) => objectRefKey(decl.ref))),
                ].sort((left, right) => left.localeCompare(right)),
              },
            });
            continue;
          }
          pending.push({
            consumerIndex,
            ref,
            producers: producers.sort(bySql),
            pickOne: false,
          });
          continue;
        }
      }

      if (externalSatisfies(table, ref)) {
        continue;
      }
      if (isBuiltin(ref, namedLocally)) {
        continue;
      }
      const similar = [
        ...new Set(
          (table.byName.get(ref.name) ?? [])
            .filter((decl) => isKindCompatible(ref.kind, decl.ref.kind))
            .map((decl) => objectRefKey(decl.ref)),
        ),
      ].sort((left, right) => left.localeCompare(right));
      diagnostics.push({
        code: "UNRESOLVED_DEPENDENCY",
        message: `No producer found for '${requiredKey}'.`,
        statementId: consumer.id,
        objectRefs: [ref],
        suggestedFix:
          similar.length > 0
            ? "A similarly named object exists in a different schema or signature; qualify it explicitly or add a pg-topo:requires annotation."
            : "Add the missing statement to your SQL set or declare an explicit pg-topo annotation.",
        details: {
          requiredObjectKey: requiredKey,
          candidateObjectKeys: similar,
        },
      });
    }
  }

  // Bound after every firm edge exists, in an order that does not depend on
  // input position; an edge that would close a cycle is skipped.
  pending.sort(
    (left, right) =>
      bySql(left.consumerIndex, right.consumerIndex) ||
      objectRefKey(left.ref).localeCompare(objectRefKey(right.ref)),
  );
  for (const { consumerIndex, ref, producers, pickOne } of pending) {
    const consumer = nodes[consumerIndex] as StatementNode;
    if (pickOne) {
      const producer =
        producers.find(
          (index) => !hasPathTo(graphState.edges, consumerIndex, index),
        ) ?? (producers[0] as number);
      addEdge(graphState, producer, consumerIndex, {
        reason: "requires_constraint_key",
        objectRef: ref,
      });
      continue;
    }
    for (const producerIndex of producers) {
      if (hasPathTo(graphState.edges, consumerIndex, producerIndex)) {
        const producerNode = nodes[producerIndex];
        const refKey = objectRefKey(ref);
        diagnostics.push({
          code: "CYCLE_EDGE_SKIPPED",
          message:
            `Skipped dependency on '${refKey}' ` +
            `from producer ${producerNode ? statementLabel(producerNode) : `<unknown statement ${producerIndex}>`} ` +
            `to consumer ${statementLabel(consumer)}: ` +
            `adding this edge would create a cycle because the consumer already depends on the producer.`,
          statementId: consumer.id,
          objectRefs: [ref],
          suggestedFix: `Add an explicit annotation to the consumer, e.g.: -- pg-topo:requires ${refKey.replace(":(unknown", ":(exact_type")}`,
          details: {
            producerStatementId: producerNode?.id,
            producerProvides: (producerNode?.provides ?? [])
              .map(objectRefKey)
              .join(", "),
            consumerRequires: refKey,
          },
        });
        continue;
      }
      addEdge(graphState, producerIndex, consumerIndex, {
        reason: "requires_compatible",
        objectRef: ref,
      });
    }
  }

  return graphState;
};

const reportDuplicateDeclarations = (
  nodes: StatementNode[],
  declarations: ObjectRef[][],
  diagnostics: Diagnostic[],
): void => {
  const byIdentity = new Map<
    string,
    { indices: number[]; guarded: number; sample: ObjectRef }
  >();
  declarations.forEach((refs, index) => {
    for (const ref of refs) {
      const meta = metaOf(ref);
      if (ref.kind === "constraint" || meta.implicit) {
        continue;
      }
      const identity = declarationIdentity(ref);
      const entry = byIdentity.get(identity) ?? {
        indices: [],
        guarded: 0,
        sample: ref,
      };
      if (!entry.indices.includes(index)) {
        entry.indices.push(index);
        if (meta.ifNotExists) {
          entry.guarded += 1;
        }
      }
      byIdentity.set(identity, entry);
    }
  });

  for (const { indices, guarded, sample } of byIdentity.values()) {
    // IF NOT EXISTS copies are one declaration; one unguarded copy is fine.
    if (indices.length - guarded <= 1) {
      continue;
    }
    for (const index of indices) {
      const node = nodes[index];
      if (!node) {
        continue;
      }
      diagnostics.push({
        code: "DUPLICATE_PRODUCER",
        message: `Multiple statements provide '${objectRefKey({ ...sample, signature: sample.signature?.replace(/([(,])variadic /g, "$1") })}'. This statement: ${sqlExcerpt(node.sql)}`,
        objectRefs: [sample],
        statementId: node.id,
      });
    }
  }
};
