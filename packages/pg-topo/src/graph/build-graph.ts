import { isKindCompatible } from "../model/object-compat.ts";
import {
  isBuiltInObjectRef,
  isSchemalessKind,
  objectRefKey,
} from "../model/object-ref.ts";
import {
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
import { compareStatementIndices } from "./topo-sort.ts";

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
    return (this.byName.get(ref.name) ?? []).filter(
      (decl) =>
        isKindCompatible(ref.kind, decl.ref.kind) &&
        schemaMatches(ref, decl.ref),
    );
  }
}

const schemaMatches = (wanted: ObjectRef, declared: ObjectRef): boolean => {
  if (isSchemalessKind(wanted.kind)) {
    return true;
  }
  if (wanted.schema === undefined || wanted.schema === "") {
    return true;
  }
  return declared.schema === wanted.schema;
};

/** Arity, then explicit types. Calls narrow by casts but never to nothing. */
const routineCandidates = (
  wanted: ObjectRef,
  candidates: ObjectRef[],
): ObjectRef[] => {
  const meta = metaOf(wanted);
  if (meta.call) {
    const { argc, castTypes, named, variadic } = meta.call;
    const byArity = candidates.filter((candidate) => {
      const params = paramsOf(candidate);
      if (!params) {
        return true;
      }
      return argc <= params.maxArgs && (named || argc >= params.minArgs);
    });
    const byCast = byArity.filter((candidate) => {
      const params = paramsOf(candidate);
      if (!params) {
        return true;
      }
      return castTypes.every((type, position) =>
        typeKeysMatch(
          type,
          variadic && position === argc - 1
            ? (params.types[position] ?? null)
            : paramTypeAt(params, position),
        ),
      );
    });
    return byCast.length > 0 ? byCast : byArity;
  }

  const wantedTypes =
    meta.argTypes ?? parseSignatureTypes(wanted.signature)?.types;
  if (!wantedTypes) {
    return candidates;
  }
  return candidates.filter((candidate) => {
    const params = paramsOf(candidate);
    if (!params) {
      return true;
    }
    if (
      wantedTypes.length > params.maxArgs ||
      wantedTypes.length < Math.min(params.minArgs, params.types.length)
    ) {
      return false;
    }
    return wantedTypes.every((type, position) => {
      const declared = params.types[position] ?? null;
      return (
        typeKeysMatch(type, declared) ||
        typeKeysMatch(type, paramTypeAt(params, position))
      );
    });
  });
};

const matchingDeclarations = (
  table: SymbolTable,
  wanted: ObjectRef,
): Declaration[] => {
  let named = table.namedLike(wanted);
  // `_t` is the array type PostgreSQL creates beside every type `t`.
  if (
    named.length === 0 &&
    wanted.kind === "type" &&
    wanted.name.startsWith("_")
  ) {
    named = table.namedLike({ ...wanted, name: wanted.name.slice(1) });
  }
  if (ROUTINE_KINDS.has(wanted.kind)) {
    const kept = new Set(
      routineCandidates(
        wanted,
        named.map((decl) => decl.ref),
      ),
    );
    named = named.filter((decl) => kept.has(decl.ref));
  }
  // A guessed implicit name (`t_id_seq`) only counts when nothing explicit does.
  const explicit = named.filter((decl) => !metaOf(decl.ref).implicit);
  return explicit.length > 0 ? explicit : named;
};

const externalSatisfies = (table: SymbolTable, wanted: ObjectRef): boolean => {
  const candidates = (table.externalByName.get(wanted.name) ?? []).filter(
    (provider) =>
      isKindCompatible(wanted.kind, provider.kind) &&
      schemaMatches(wanted, provider),
  );
  if (!ROUTINE_KINDS.has(wanted.kind)) {
    return candidates.length > 0;
  }
  return routineCandidates(wanted, candidates).length > 0;
};

const isBuiltin = (wanted: ObjectRef): boolean => {
  if (isBuiltInObjectRef(wanted)) {
    return true;
  }
  // An unqualified call that no local or external routine answers to is a
  // pg_catalog function: there is no table of those to check against.
  const meta = metaOf(wanted);
  return (
    wanted.kind === "function" &&
    meta.call !== undefined &&
    meta.unqualified === true
  );
};

type PendingAmbiguous = {
  consumerIndex: number;
  ref: ObjectRef;
  producers: number[];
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

  reportDuplicateDeclarations(nodes, declarations, diagnostics);

  const pending: PendingAmbiguous[] = [];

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

      if (ref.kind === "constraint") {
        const providers = [
          ...new Set((table.keys.get(requiredKey) ?? []).map((d) => d.index)),
        ];
        if (providers.includes(consumerIndex)) {
          continue;
        }
        if (providers.length > 0) {
          // Any one unique key on the columns lets the FK be created.
          const [first] = [...providers].sort((left, right) =>
            compareStatementIndices(left, right, nodes),
          );
          addEdge(graphState, first as number, consumerIndex, {
            reason:
              providers.length > 1 ? "requires_constraint_key" : "requires",
            objectRef: ref,
          });
          continue;
        }
      } else {
        const matches = matchingDeclarations(table, ref);
        const producers = [...new Set(matches.map((decl) => decl.index))];

        // (1) the statement's own declarations: self-reference.
        if (producers.includes(consumerIndex)) {
          continue;
        }
        // Unqualified names in routine bodies bind only to local objects.
        if (meta.inBody && meta.unqualified && producers.length === 0) {
          continue;
        }
        // (2) local declarations.
        if (producers.length === 1) {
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
        if (producers.length > 1) {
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
          pending.push({ consumerIndex, ref, producers });
          continue;
        }
      }

      // (3) external providers.
      if (externalSatisfies(table, ref)) {
        continue;
      }
      // (4) builtins.
      if (isBuiltin(ref)) {
        continue;
      }
      // (5) unresolved.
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

  // Several candidates (overloads, IF NOT EXISTS copies) are bound after every
  // definite edge exists, and an edge that would close a cycle is skipped.
  for (const { consumerIndex, ref, producers } of pending) {
    const consumer = nodes[consumerIndex] as StatementNode;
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
