import {
  isKindCompatible,
  signaturesCompatible,
} from "../model/object-compat.ts";
import { isBuiltInObjectRef, objectRefKey } from "../model/object-ref.ts";
import type {
  Diagnostic,
  GraphEdgeReason,
  ObjectKind,
  ObjectRef,
  StatementNode,
} from "../model/types.ts";
import {
  compareStatementIndices,
  stronglyConnectedComponents,
} from "./topo-sort.ts";

export type EdgeMetadata = {
  reason: GraphEdgeReason;
  objectRef?: ObjectRef;
};

type GraphState = {
  edges: Map<number, Set<number>>;
  edgeMetadata: Map<string, EdgeMetadata>;
  producersByKey: Map<string, number[]>;
  diagnostics: Diagnostic[];
};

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

// BFS reachability check: returns true if there is already a directed path
// from `source` to `target` through existing edges, visiting only nodes that
// `follows` accepts. Used to avoid adding an edge that would introduce a cycle.
const hasPathTo = (
  edges: Map<number, Set<number>>,
  source: number,
  target: number,
  follows: (neighbor: number) => boolean = () => true,
): boolean => {
  const visited = new Set<number>([source]);
  const queue = [source];
  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head] as number;
    if (current === target) {
      return true;
    }
    for (const neighbor of edges.get(current) ?? []) {
      if (!visited.has(neighbor) && follows(neighbor)) {
        visited.add(neighbor);
        queue.push(neighbor);
      }
    }
  }
  return false;
};

// Maps each node Kahn's algorithm cannot drain, which includes every node on
// a cycle, to its strongly connected component, as topoSort does.
const cycleComponents = (
  nodeCount: number,
  edges: Map<number, Set<number>>,
): Map<number, number> => {
  const indegree = Array.from({ length: nodeCount }, () => 0);
  for (const toIndices of edges.values()) {
    for (const toIndex of toIndices) {
      indegree[toIndex] = (indegree[toIndex] ?? 0) + 1;
    }
  }
  const ready = indegree.flatMap((count, index) =>
    count === 0 ? [index] : [],
  );
  for (let index = ready.pop(); index !== undefined; index = ready.pop()) {
    for (const toIndex of edges.get(index) ?? []) {
      indegree[toIndex] = (indegree[toIndex] ?? 0) - 1;
      if (indegree[toIndex] === 0) {
        ready.push(toIndex);
      }
    }
  }
  const undrained = indegree.flatMap((count, index) =>
    count > 0 ? [index] : [],
  );
  const componentOf = new Map<number, number>();
  stronglyConnectedComponents(edges, new Set(undrained)).forEach(
    (component, id) => {
      for (const index of component) {
        componentOf.set(index, id);
      }
    },
  );
  return componentOf;
};

const sqlExcerpt = (sql: string, maxLength = 80): string => {
  const firstLine = sql.split("\n")[0] ?? sql;
  return firstLine.length > maxLength
    ? `${firstLine.slice(0, maxLength)}...`
    : firstLine;
};

const statementLabel = (node: StatementNode): string =>
  `${node.id.filePath}:${node.id.statementIndex}${node.id.sourceOffset != null ? `@${node.id.sourceOffset}` : ""} (${sqlExcerpt(node.sql)})`;

const externalProviderSatisfies = (
  requiredRef: ObjectRef,
  externalByName: Map<string, ObjectRef[]>,
): boolean => {
  const candidates = externalByName.get(requiredRef.name.toLowerCase());
  if (!candidates?.length) {
    return false;
  }
  for (const provider of candidates) {
    if (!isKindCompatible(requiredRef.kind, provider.kind)) {
      continue;
    }
    if (
      requiredRef.schema != null &&
      requiredRef.schema !== "" &&
      provider.schema !== requiredRef.schema
    ) {
      continue;
    }
    if (
      !signaturesCompatible(requiredRef.signature, provider.signature, {
        allowVariadicProviderTail: true,
      })
    ) {
      continue;
    }
    return true;
  }
  return false;
};

const candidateObjectKeysForRequirement = (
  requiredRef: ObjectRef,
  nodes: StatementNode[],
  mode: "compatible" | "similar_name",
): string[] => {
  const keys = new Set<string>();
  for (const node of nodes) {
    if (!node) {
      continue;
    }
    for (const providedRef of node.provides) {
      if (!isKindCompatible(requiredRef.kind, providedRef.kind)) {
        continue;
      }
      if (providedRef.name !== requiredRef.name) {
        continue;
      }
      if (
        mode === "compatible" &&
        requiredRef.schema &&
        providedRef.schema !== requiredRef.schema
      ) {
        continue;
      }
      keys.add(objectRefKey(providedRef));
    }
  }
  return [...keys].sort((left, right) => left.localeCompare(right));
};

const producerIndicesForRequirement = (
  requiredRef: ObjectRef,
  nodes: StatementNode[],
): number[] => {
  const indices: number[] = [];
  for (
    let producerIndex = 0;
    producerIndex < nodes.length;
    producerIndex += 1
  ) {
    const node = nodes[producerIndex];
    if (!node) {
      continue;
    }

    const hasMatchingProvide = node.provides.some((providedRef) => {
      if (!isKindCompatible(requiredRef.kind, providedRef.kind)) {
        return false;
      }
      if (providedRef.name !== requiredRef.name) {
        return false;
      }
      if (requiredRef.schema && providedRef.schema !== requiredRef.schema) {
        return false;
      }
      return signaturesCompatible(
        requiredRef.signature,
        providedRef.signature,
        { allowVariadicProviderTail: true },
      );
    });

    if (hasMatchingProvide) {
      indices.push(producerIndex);
    }
  }
  return indices;
};

// A statement that runs code at load: all of it ("statement"), or only the
// routines and types it requires outside its own component ("calls", as for a
// generated column that reads the table it belongs to).
export type LoadTimeCaller = "statement" | "calls";

const calledKinds: ReadonlySet<string> = new Set([
  "function",
  "procedure",
  "aggregate",
  "type",
  "domain",
]);

type PrivilegeFamily = "relations" | "routines";

const FAMILY_KINDS: Record<PrivilegeFamily, ObjectKind[]> = {
  relations: ["table", "view", "materialized_view", "sequence"],
  routines: ["function", "procedure", "aggregate"],
};

/** Object kinds each `ON ALL <objectKind> IN SCHEMA` form reaches in Postgres. */
const ALL_IN_SCHEMA_TARGETS: Record<
  string,
  { family: PrivilegeFamily; covers: ObjectKind[] }
> = {
  tables: {
    family: "relations",
    covers: ["table", "view", "materialized_view"],
  },
  // A table can own serial and identity sequences.
  sequences: { family: "relations", covers: ["sequence", "table"] },
  functions: { family: "routines", covers: ["function", "aggregate"] },
  procedures: { family: "routines", covers: ["procedure"] },
  routines: {
    family: "routines",
    covers: ["function", "procedure", "aggregate"],
  },
};

const isObjectPrivilege = (node: StatementNode): boolean =>
  node.privilege?.kind === "grant" || node.privilege?.kind === "revoke";

const reachableFrom = (
  start: number,
  adjacency: Map<number, Set<number>>,
): Set<number> => {
  const seen = new Set<number>([start]);
  const stack = [start];
  while (stack.length > 0) {
    const current = stack.pop() as number;
    for (const next of adjacency.get(current) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        stack.push(next);
      }
    }
  }
  return seen;
};

const reversedEdges = (
  edges: Map<number, Set<number>>,
): Map<number, Set<number>> => {
  const reversed = new Map<number, Set<number>>();
  for (const [fromIndex, toIndices] of edges) {
    for (const toIndex of toIndices) {
      const sources = reversed.get(toIndex) ?? new Set<number>();
      sources.add(fromIndex);
      reversed.set(toIndex, sources);
    }
  }
  return reversed;
};

const sqlBodyLabel = (node: StatementNode): string => {
  const body = node.sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
  return `${node.id.filePath}:${node.id.statementIndex} (${sqlExcerpt(body)})`;
};

const orderingPass = (
  nodes: StatementNode[],
  graphState: GraphState,
  reason: GraphEdgeReason,
) => {
  const skip = (
    fromIndex: number,
    toIndex: number,
    objectRef: ObjectRef,
    consequence: string,
  ): void => {
    const fromNode = nodes[fromIndex];
    const toNode = nodes[toIndex];
    if (!fromNode || !toNode) {
      return;
    }
    graphState.diagnostics.push({
      code: "CYCLE_EDGE_SKIPPED",
      message:
        `Skipped ordering ${sqlBodyLabel(toNode)} after ${sqlBodyLabel(fromNode)}: ` +
        `it already has to run first, so ${consequence}`,
      statementId: toNode.id,
      objectRefs: [objectRef],
      suggestedFix:
        "Check pg-topo annotations that make a privilege statement provide an object other statements depend on.",
      details: { producerStatementId: fromNode.id },
    });
  };

  const reversed = reversedEdges(graphState.edges);
  const addOrderEdge = (
    fromIndex: number,
    toIndex: number,
    objectRef: ObjectRef,
  ): void => {
    if (graphState.edges.get(fromIndex)?.has(toIndex)) {
      return;
    }
    addEdge(graphState, fromIndex, toIndex, {
      reason,
      objectRef,
    });
    const sources = reversed.get(toIndex) ?? new Set<number>();
    sources.add(fromIndex);
    reversed.set(toIndex, sources);
  };
  return { reversed, skip, addOrderEdge };
};

const DEFAULT_PRIVILEGE_COVERS: Record<string, ObjectKind[]> = {
  tables: ["table", "view", "materialized_view"],
  sequences: ["sequence", "table"],
  functions: ["function", "procedure", "aggregate"],
  types: ["type", "domain"],
  schemas: ["schema"],
};

const writtenOrder = (
  leftIndex: number,
  rightIndex: number,
  nodes: StatementNode[],
): number => {
  const left = nodes[leftIndex]?.id;
  const right = nodes[rightIndex]?.id;
  if (!left || !right) {
    return 0;
  }
  return (
    left.filePath.localeCompare(right.filePath) ||
    left.statementIndex - right.statementIndex
  );
};

/**
 * Keeps each `ALTER DEFAULT PRIVILEGES` in written order against the creates it
 * covers, since it only applies to objects created after it. Edges that would
 * close a cycle are skipped.
 */
const addDefaultPrivilegeOrderEdges = (
  nodes: StatementNode[],
  graphState: GraphState,
): void => {
  const defaults = nodes.flatMap((node, index) => {
    const privilege = node.privilege;
    const covers =
      privilege?.kind === "alter_default_privileges"
        ? DEFAULT_PRIVILEGE_COVERS[privilege.objectKind]
        : undefined;
    return privilege && covers
      ? [{ index, covers, schemas: new Set(privilege.schemas) }]
      : [];
  });
  if (defaults.length === 0) {
    return;
  }
  const { reversed, skip, addOrderEdge } = orderingPass(
    nodes,
    graphState,
    "default_privileges_order",
  );

  for (const defaultPrivilege of defaults) {
    const descendants = reachableFrom(defaultPrivilege.index, graphState.edges);
    const writtenAfter: [number, ObjectRef][] = [];
    for (let index = 0; index < nodes.length; index += 1) {
      const node = nodes[index];
      if (!node || node.privilege) {
        continue;
      }
      const createdRef = node.provides.find(
        (ref) =>
          defaultPrivilege.covers.includes(ref.kind) &&
          (defaultPrivilege.schemas.size === 0 ||
            (ref.schema != null && defaultPrivilege.schemas.has(ref.schema))),
      );
      if (!createdRef) {
        continue;
      }
      if (writtenOrder(index, defaultPrivilege.index, nodes) > 0) {
        writtenAfter.push([index, createdRef]);
        continue;
      }
      if (descendants.has(index)) {
        skip(
          index,
          defaultPrivilege.index,
          createdRef,
          `the default privileges may apply to ${objectRefKey(createdRef)}.`,
        );
        continue;
      }
      addOrderEdge(index, defaultPrivilege.index, createdRef);
    }
    const ancestors = reachableFrom(defaultPrivilege.index, reversed);
    for (const [index, createdRef] of writtenAfter) {
      if (ancestors.has(index)) {
        skip(
          defaultPrivilege.index,
          index,
          createdRef,
          `the default privileges may not apply to ${objectRefKey(createdRef)}.`,
        );
        continue;
      }
      addOrderEdge(defaultPrivilege.index, index, createdRef);
    }
  }
};

/**
 * Orders each `ON ALL … IN SCHEMA` statement after the creates it reaches. A bulk
 * GRANT goes before every per-object grant and revoke on its family; a bulk REVOKE
 * keeps its written order against them. Edges that would close a cycle are skipped.
 */
const addAllInSchemaOrderEdges = (
  nodes: StatementNode[],
  graphState: GraphState,
): void => {
  const bulks: {
    index: number;
    isGrant: boolean;
    familyKinds: ObjectKind[];
    covers: ObjectKind[];
    schemas: Set<string>;
    targetKey: string;
  }[] = [];
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    const target = node?.privilege?.allInSchema
      ? ALL_IN_SCHEMA_TARGETS[node.privilege.objectKind]
      : undefined;
    if (node?.privilege && target && isObjectPrivilege(node)) {
      bulks.push({
        index,
        isGrant: node.privilege.kind === "grant",
        familyKinds: FAMILY_KINDS[target.family],
        covers: target.covers,
        schemas: new Set(node.privilege.schemas),
        targetKey: `${node.privilege.objectKind}:${[...node.privilege.schemas].sort().join(",")}`,
      });
    }
  }
  if (bulks.length === 0) {
    return;
  }

  const { reversed, skip, addOrderEdge } = orderingPass(
    nodes,
    graphState,
    "all_in_schema_order",
  );

  // Any schema: unqualified names resolve through search_path, which is unknown here.
  const perObjectRef = (
    index: number,
    familyKinds: ObjectKind[],
  ): ObjectRef | undefined => {
    const node = nodes[index];
    if (!node || node.privilege?.allInSchema || !isObjectPrivilege(node)) {
      return undefined;
    }
    return node.requires.find((ref) => familyKinds.includes(ref.kind));
  };

  for (const bulk of bulks) {
    if (!bulk.isGrant) {
      continue;
    }
    const ancestors = reachableFrom(bulk.index, reversed);
    for (let index = 0; index < nodes.length; index += 1) {
      const targetRef = perObjectRef(index, bulk.familyKinds);
      if (!targetRef) {
        continue;
      }
      if (ancestors.has(index)) {
        skip(
          bulk.index,
          index,
          targetRef,
          `the bulk GRANT may re-open ${objectRefKey(targetRef)}.`,
        );
        continue;
      }
      addOrderEdge(bulk.index, index, targetRef);
    }
  }

  for (const bulk of bulks) {
    if (bulk.isGrant) {
      continue;
    }
    const descendants = reachableFrom(bulk.index, graphState.edges);
    const writtenAfter: [number, ObjectRef][] = [];
    for (let index = 0; index < nodes.length; index += 1) {
      const targetRef = perObjectRef(index, bulk.familyKinds);
      if (!targetRef) {
        continue;
      }
      if (compareStatementIndices(index, bulk.index, nodes) > 0) {
        writtenAfter.push([index, targetRef]);
        continue;
      }
      if (descendants.has(index)) {
        skip(
          index,
          bulk.index,
          targetRef,
          `the bulk REVOKE may not cover ${objectRefKey(targetRef)}.`,
        );
        continue;
      }
      addOrderEdge(index, bulk.index, targetRef);
    }
    const ancestors = reachableFrom(bulk.index, reversed);
    for (const [index, targetRef] of writtenAfter) {
      if (ancestors.has(index)) {
        skip(
          bulk.index,
          index,
          targetRef,
          `the bulk REVOKE may override ${objectRefKey(targetRef)}.`,
        );
        continue;
      }
      addOrderEdge(bulk.index, index, targetRef);
    }
  }

  type Bulk = (typeof bulks)[number];
  const coveredCreates = (bulk: Bulk): [number, ObjectRef][] => {
    const creates: [number, ObjectRef][] = [];
    for (let index = 0; index < nodes.length; index += 1) {
      const node = nodes[index];
      if (!node || node.privilege) {
        continue;
      }
      const createdRef = node.provides.find(
        (ref) =>
          ref.schema != null &&
          bulk.covers.includes(ref.kind) &&
          bulk.schemas.has(ref.schema),
      );
      if (createdRef) {
        creates.push([index, createdRef]);
      }
    }
    return creates;
  };

  const followCreates = (
    bulkIndex: number,
    creates: [number, ObjectRef][],
  ): [number, ObjectRef][] => {
    const descendants = reachableFrom(bulkIndex, graphState.edges);
    const skipped: [number, ObjectRef][] = [];
    for (const [index, createdRef] of creates) {
      if (descendants.has(index)) {
        skip(
          index,
          bulkIndex,
          createdRef,
          `the bulk statement may miss ${objectRefKey(createdRef)}.`,
        );
        skipped.push([index, createdRef]);
        continue;
      }
      addOrderEdge(index, bulkIndex, createdRef);
    }
    return skipped;
  };

  // Bulk statements with the same target follow the first one rather than every create.
  const byTarget = new Map<string, Bulk[]>();
  for (const bulk of bulks) {
    byTarget.set(bulk.targetKey, [
      ...(byTarget.get(bulk.targetKey) ?? []),
      bulk,
    ]);
  }
  for (const group of byTarget.values()) {
    const [anchor, ...rest] = group.sort((left, right) =>
      compareStatementIndices(left.index, right.index, nodes),
    );
    const creates = anchor ? coveredCreates(anchor) : [];
    const [firstCreate] = creates;
    if (!anchor || !firstCreate) {
      continue;
    }
    const missed = followCreates(anchor.index, creates);
    const anchorAncestors = reachableFrom(anchor.index, reversed);
    for (const bulk of rest) {
      if (anchorAncestors.has(bulk.index)) {
        followCreates(bulk.index, creates);
        continue;
      }
      addOrderEdge(anchor.index, bulk.index, firstCreate[1]);
      followCreates(bulk.index, missed);
    }
  }
};

export const buildGraph = (
  nodes: StatementNode[],
  externalProviders?: ObjectRef[],
  runtimeRequireKeys: Set<string>[] = [],
  loadTimeCallers: ReadonlyMap<number, LoadTimeCaller> = new Map(),
): GraphState => {
  const diagnostics: Diagnostic[] = [];
  const producersByKey = new Map<string, number[]>();
  const edges = new Map<number, Set<number>>();
  const edgeMetadata = new Map<string, EdgeMetadata>();
  const graphState: GraphState = {
    edges,
    edgeMetadata,
    producersByKey,
    diagnostics,
  };

  const externalByName = new Map<string, ObjectRef[]>();
  if (externalProviders) {
    for (const ref of externalProviders) {
      const key = ref.name.toLowerCase();
      const list = externalByName.get(key) ?? [];
      list.push(ref);
      externalByName.set(key, list);
    }
  }

  // Postgres identifies a routine by its argument types, so a variadic
  // declaration is the same routine as a plain one of its array type.
  const identityKey = (ref: ObjectRef): string =>
    objectRefKey({
      ...ref,
      signature: ref.signature?.replace(/([(,])variadic /g, "$1"),
    });
  const producersByIdentity = new Map<string, number[]>();
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    if (!node) {
      continue;
    }
    for (const providedRef of node.provides) {
      const key = objectRefKey(providedRef);
      const producerIndices = producersByKey.get(key) ?? [];
      producerIndices.push(index);
      producersByKey.set(key, producerIndices);
      const identity = identityKey(providedRef);
      const identityIndices = producersByIdentity.get(identity) ?? [];
      if (!identityIndices.includes(index)) {
        identityIndices.push(index);
      }
      producersByIdentity.set(identity, identityIndices);
    }
  }

  for (const [producerKey, producerIndices] of producersByIdentity.entries()) {
    if (producerIndices.length < 2) {
      continue;
    }
    const firstProducerIndex = producerIndices[0];
    const firstProducer =
      typeof firstProducerIndex === "number"
        ? nodes[firstProducerIndex]
        : undefined;
    const sampleRef = firstProducer?.provides.find(
      (providedRef: ObjectRef) => identityKey(providedRef) === producerKey,
    );
    for (const duplicateIndex of producerIndices) {
      const duplicateNode = nodes[duplicateIndex];
      if (!duplicateNode) {
        continue;
      }
      diagnostics.push({
        code: "DUPLICATE_PRODUCER",
        message: `Multiple statements provide '${producerKey}'. This statement: ${sqlExcerpt(duplicateNode.sql)}`,
        objectRefs: sampleRef ? [sampleRef] : undefined,
        statementId: duplicateNode.id,
      });
    }
  }

  // Every edge in the order found, flagged when only a plpgsql body needs it,
  // and the graph of all of them for the overload and cycle checks.
  const links: Array<[number, number, EdgeMetadata, boolean]> = [];
  const allEdges = new Map<number, Set<number>>();
  for (
    let consumerIndex = 0;
    consumerIndex < nodes.length;
    consumerIndex += 1
  ) {
    const consumer = nodes[consumerIndex];
    if (!consumer) {
      continue;
    }
    for (const requiredRef of consumer.requires) {
      if (isBuiltInObjectRef(requiredRef)) {
        continue;
      }

      const requiredKey = objectRefKey(requiredRef);
      const link = (producerIndex: number, metadata: EdgeMetadata): void => {
        allEdges.set(
          producerIndex,
          (allEdges.get(producerIndex) ?? new Set()).add(consumerIndex),
        );
        links.push([
          producerIndex,
          consumerIndex,
          metadata,
          runtimeRequireKeys[consumerIndex]?.has(requiredKey) ?? false,
        ]);
      };
      const producerIndices = producersByKey.get(requiredKey) ?? [];

      if (producerIndices.length === 1) {
        const producerIndex = producerIndices[0];
        if (
          typeof producerIndex === "number" &&
          producerIndex !== consumerIndex
        ) {
          link(producerIndex, {
            reason: "requires",
            objectRef: requiredRef,
          });
        }
        continue;
      }

      if (producerIndices.length > 1) {
        if (requiredRef.kind === "constraint") {
          const uniqueProducerIndices = [...new Set(producerIndices)].filter(
            (producerIndex) => producerIndex !== consumerIndex,
          );
          for (const producerIndex of uniqueProducerIndices) {
            link(producerIndex, {
              reason: "requires_constraint_key",
              objectRef: requiredRef,
            });
          }
          continue;
        }

        const candidateObjectKeys = candidateObjectKeysForRequirement(
          requiredRef,
          nodes,
          "compatible",
        );
        diagnostics.push({
          code: "DUPLICATE_PRODUCER",
          message: `Ambiguous dependency '${requiredKey}' has multiple producers.`,
          statementId: consumer.id,
          objectRefs: [requiredRef],
          suggestedFix:
            "Use pg-topo:requires with an explicit signature or schema-qualified object to disambiguate.",
          details: {
            requiredObjectKey: requiredKey,
            candidateObjectKeys,
          },
        });
        continue;
      }

      const compatibleProducerIndices = producerIndicesForRequirement(
        requiredRef,
        nodes,
      ).filter((index) => index !== consumerIndex);
      if (compatibleProducerIndices.length === 1) {
        const producerIndex = compatibleProducerIndices[0];
        if (typeof producerIndex !== "number") {
          continue;
        }
        link(producerIndex, {
          reason: "requires_compatible",
          objectRef: requiredRef,
        });
        continue;
      }

      // When prefix-based signature matching (for default params) finds multiple
      // compatible overloads, create edges to ALL of them. For topological
      // ordering this is correct: the consumer must come after every potential
      // provider. A missing edge would cause runtime failures; an extra edge
      // only adds a (harmless) ordering constraint.
      //
      // However, since prefix matching is more lenient than exact matching, a
      // false-positive match could introduce a cycle. A cycle is strictly worse
      // than a missing edge because it can obscure the intended dependency
      // order. So we check reachability before adding each edge: if the consumer
      // already has a path to the candidate producer, adding the reverse edge
      // would create a cycle and we skip it, emitting a diagnostic that suggests
      // an explicit annotation to resolve the ambiguity.
      if (compatibleProducerIndices.length > 1) {
        for (const producerIndex of compatibleProducerIndices) {
          if (typeof producerIndex !== "number") {
            continue;
          }
          if (hasPathTo(allEdges, consumerIndex, producerIndex)) {
            const producerNode = nodes[producerIndex];
            const producerLabel = producerNode
              ? statementLabel(producerNode)
              : `<unknown statement ${producerIndex}>`;
            const consumerLabel = statementLabel(consumer);
            const refKey = objectRefKey(requiredRef);
            const producerSignatures = (producerNode?.provides ?? [])
              .map(objectRefKey)
              .join(", ");
            diagnostics.push({
              code: "CYCLE_EDGE_SKIPPED",
              message:
                `Skipped dependency on '${refKey}' ` +
                `from producer ${producerLabel} ` +
                `to consumer ${consumerLabel}: ` +
                `adding this edge would create a cycle because the consumer already depends on the producer.`,
              statementId: consumer.id,
              objectRefs: [requiredRef],
              suggestedFix: `Add an explicit annotation to the consumer, e.g.: -- pg-topo:requires ${refKey.replace(":(unknown", ":(exact_type")}`,
              details: {
                producerStatementId: producerNode?.id,
                producerProvides: producerSignatures,
                consumerRequires: refKey,
              },
            });
            continue;
          }
          link(producerIndex, {
            reason: "requires_compatible",
            objectRef: requiredRef,
          });
        }
        continue;
      }

      if (externalProviderSatisfies(requiredRef, externalByName)) {
        continue;
      }

      const candidateObjectKeys = candidateObjectKeysForRequirement(
        requiredRef,
        nodes,
        "similar_name",
      );
      const suggestedFix =
        candidateObjectKeys.length > 0
          ? "A similarly named object exists in a different schema or signature; qualify it explicitly or add a pg-topo:requires annotation."
          : "Add the missing statement to your SQL set or declare an explicit pg-topo annotation.";

      diagnostics.push({
        code: "UNRESOLVED_DEPENDENCY",
        message: `No producer found for '${requiredKey}'.`,
        statementId: consumer.id,
        objectRefs: [requiredRef],
        suggestedFix,
        details: {
          requiredObjectKey: requiredKey,
          candidateObjectKeys,
        },
      });
    }
  }

  // Only an edge inside a strongly connected component can close a cycle.
  // Postgres resolves a plpgsql body only when the routine runs, so such an
  // edge the body needs is added last, and only when it closes no cycle.
  // A statement that runs code at load needs every edge of the components it
  // reaches, so those keep them. All other edges go in as found, so input
  // without a cycle gets the same graph.
  const componentOf = cycleComponents(nodes.length, allEdges);
  const sameComponent = (fromIndex: number, toIndex: number): boolean =>
    componentOf.has(fromIndex) &&
    componentOf.get(fromIndex) === componentOf.get(toIndex);
  const keptComponents = new Set<number | undefined>();
  if (componentOf.size > 0) {
    const producersOf = new Map<number, number[]>();
    const reached = new Set<number>();
    for (const [producerIndex, consumerIndex, metadata] of links) {
      const producers = producersOf.get(consumerIndex) ?? [];
      producersOf.set(consumerIndex, producers);
      producers.push(producerIndex);
      const caller = loadTimeCallers.get(consumerIndex);
      if (caller === "statement") {
        reached.add(consumerIndex);
      } else if (
        caller === "calls" &&
        calledKinds.has(metadata.objectRef?.kind ?? "") &&
        !sameComponent(producerIndex, consumerIndex)
      ) {
        reached.add(producerIndex);
      }
    }
    for (const index of reached) {
      keptComponents.add(componentOf.get(index));
      for (const producerIndex of producersOf.get(index) ?? []) {
        reached.add(producerIndex);
      }
    }
  }
  const deferred: typeof links = [];
  for (const link of links) {
    const [producerIndex, consumerIndex, metadata, runtime] = link;
    if (
      runtime &&
      sameComponent(producerIndex, consumerIndex) &&
      !keptComponents.has(componentOf.get(consumerIndex))
    ) {
      deferred.push(link);
    } else {
      addEdge(graphState, producerIndex, consumerIndex, metadata);
    }
  }
  // Edges that follow source order go first.
  deferred.sort(
    ([leftFrom, leftTo], [rightFrom, rightTo]) =>
      Number(leftFrom > leftTo) - Number(rightFrom > rightTo),
  );
  // A path back from the consumer can only run inside its component.
  const componentIds = Int32Array.from(
    { length: nodes.length },
    (_, index) => componentOf.get(index) ?? -1,
  );
  for (const [producerIndex, consumerIndex, metadata] of deferred) {
    const component = componentIds[consumerIndex];
    if (
      !hasPathTo(
        edges,
        consumerIndex,
        producerIndex,
        (next) => componentIds[next] === component,
      )
    ) {
      addEdge(graphState, producerIndex, consumerIndex, metadata);
    }
  }

  addAllInSchemaOrderEdges(nodes, graphState);
  addDefaultPrivilegeOrderEdges(nodes, graphState);

  return graphState;
};
