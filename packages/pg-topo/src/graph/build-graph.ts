import {
  isKindCompatible,
  signaturesCompatible,
} from "../model/object-compat.ts";
import { isBuiltInObjectRef, objectRefKey } from "../model/object-ref.ts";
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
// from `source` to `target` through existing edges. Used to avoid adding an
// edge that would introduce a cycle.
const hasPathTo = (
  edges: Map<number, Set<number>>,
  source: number,
  target: number,
): boolean => {
  const visited = new Set<number>();
  const queue = [source];
  while (queue.length > 0) {
    const current = queue.shift() as number;
    if (current === target) {
      return true;
    }
    if (visited.has(current)) {
      continue;
    }
    visited.add(current);
    for (const neighbor of edges.get(current) ?? []) {
      if (!visited.has(neighbor)) {
        queue.push(neighbor);
      }
    }
  }
  return false;
};

// Nodes Kahn's algorithm leaves undrained in both directions: every node on
// a cycle is among them, so a node outside cannot close one.
const cycleCandidates = (
  nodeCount: number,
  edges: Map<number, Set<number>>,
): Set<number> => {
  const reversed = new Map<number, Set<number>>();
  for (const [fromIndex, toIndices] of edges) {
    for (const toIndex of toIndices) {
      reversed.set(
        toIndex,
        (reversed.get(toIndex) ?? new Set()).add(fromIndex),
      );
    }
  }
  const undrained = (targets: Map<number, Set<number>>): number[] => {
    const indegree = Array.from({ length: nodeCount }, () => 0);
    for (const toIndices of targets.values()) {
      for (const toIndex of toIndices) {
        indegree[toIndex] = (indegree[toIndex] ?? 0) + 1;
      }
    }
    const ready = indegree.flatMap((count, index) =>
      count === 0 ? [index] : [],
    );
    for (let index = ready.pop(); index !== undefined; index = ready.pop()) {
      for (const toIndex of targets.get(index) ?? []) {
        indegree[toIndex] = (indegree[toIndex] ?? 0) - 1;
        if (indegree[toIndex] === 0) {
          ready.push(toIndex);
        }
      }
    }
    return indegree.flatMap((count, index) => (count > 0 ? [index] : []));
  };
  const backward = new Set(undrained(reversed));
  return new Set(undrained(edges).filter((index) => backward.has(index)));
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

export const buildGraph = (
  nodes: StatementNode[],
  externalProviders?: ObjectRef[],
  runtimeRequireKeys: Set<string>[] = [],
  populatedIndices: ReadonlySet<number> = new Set(),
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

  // Postgres resolves a plpgsql body only when the routine runs, so an edge
  // the body needs is added last, and only when it closes no cycle; edges
  // that follow source order go first.
  const runtimeEdges: Array<[number, number, EdgeMetadata]> = [];
  // Every edge, runtime ones included, for the overload and cycle checks.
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
        if (runtimeRequireKeys[consumerIndex]?.has(requiredKey)) {
          runtimeEdges.push([producerIndex, consumerIndex, metadata]);
        } else {
          addEdge(graphState, producerIndex, consumerIndex, metadata);
        }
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

  // A populated CREATE TABLE AS or materialized view runs its query, and
  // the routines it calls, at CREATE: a cycle through one keeps every edge.
  const onCycle = cycleCandidates(nodes.length, allEdges);
  const keepAll = [...populatedIndices].some(
    (index) =>
      onCycle.has(index) &&
      [...(allEdges.get(index) ?? [])].some((next) =>
        hasPathTo(allEdges, next, index),
      ),
  );
  const closesCycle = (producerIndex: number, consumerIndex: number) =>
    !keepAll &&
    onCycle.has(producerIndex) &&
    onCycle.has(consumerIndex) &&
    hasPathTo(edges, consumerIndex, producerIndex);
  runtimeEdges.sort(
    ([leftFrom, leftTo], [rightFrom, rightTo]) =>
      Number(leftFrom > leftTo) - Number(rightFrom > rightTo),
  );
  for (const [producerIndex, consumerIndex, metadata] of runtimeEdges) {
    if (!closesCycle(producerIndex, consumerIndex)) {
      addEdge(graphState, producerIndex, consumerIndex, metadata);
    }
  }

  return graphState;
};
