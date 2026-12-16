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
import { stronglyConnectedComponents } from "./topo-sort.ts";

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

export const buildGraph = (
  nodes: StatementNode[],
  externalProviders?: ObjectRef[],
  runtimeRequireKeys: Set<string>[] = [],
  loadTimeCallers: ReadonlyMap<number, LoadTimeCaller> = new Map(),
  ifNotExistsStatements: ReadonlyMap<number, string> = new Map(),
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

  // Every edge in the order found, flagged when only a plpgsql body needs it,
  // and the graph of all of them for the overload and cycle checks.
  const links: Array<[number, number, EdgeMetadata, boolean]> = [];
  const allEdges = new Map<number, Set<number>>();

  // The same `create … if not exists` repeated is one object, not a conflict:
  // the copies are chained in input order and consumers order after the last
  // one, so they run after every copy, and no duplicate is reported.
  // Statements that differ keep the diagnostics.
  const areCopies = (producerIndices: number[]): boolean => {
    const fingerprint = ifNotExistsStatements.get(producerIndices[0] ?? -1);
    return (
      producerIndices.length > 1 &&
      fingerprint !== undefined &&
      producerIndices.every(
        (index) => ifNotExistsStatements.get(index) === fingerprint,
      )
    );
  };
  const repeatedKeys = new Set<string>();
  const copies = new Set<number>();
  const earlierCopies = new Set<number>();
  for (const [producerKey, producerIndices] of producersByKey.entries()) {
    if (areCopies(producerIndices)) {
      repeatedKeys.add(producerKey);
      const objectRef = nodes[producerIndices[0] ?? -1]?.provides.find(
        (providedRef) => objectRefKey(providedRef) === producerKey,
      );
      // Consumers need an edge from the last copy only.
      let previousIndex: number | undefined;
      for (const copyIndex of producerIndices) {
        copies.add(copyIndex);
        if (previousIndex !== undefined) {
          earlierCopies.add(previousIndex);
          allEdges.set(
            previousIndex,
            (allEdges.get(previousIndex) ?? new Set()).add(copyIndex),
          );
          links.push([
            previousIndex,
            copyIndex,
            { reason: "requires", objectRef },
            false,
          ]);
        }
        previousIndex = copyIndex;
      }
    }
  }

  for (const [producerKey, producerIndices] of producersByIdentity.entries()) {
    if (producerIndices.length < 2 || areCopies(producerIndices)) {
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
        // A copy that needs its own object (a self-referencing table) needs
        // nothing from its sibling copies.
        if (
          repeatedKeys.has(requiredKey) &&
          producerIndices.includes(consumerIndex)
        ) {
          continue;
        }
        if (
          requiredRef.kind === "constraint" ||
          repeatedKeys.has(requiredKey)
        ) {
          const uniqueProducerIndices = [...new Set(producerIndices)].filter(
            (producerIndex) =>
              producerIndex !== consumerIndex &&
              !earlierCopies.has(producerIndex),
          );
          for (const producerIndex of uniqueProducerIndices) {
            link(producerIndex, {
              reason:
                requiredRef.kind === "constraint"
                  ? "requires_constraint_key"
                  : "requires",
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

      const compatibleIndices = producerIndicesForRequirement(
        requiredRef,
        nodes,
      );
      // Likewise a copy matching its own object only by compatibility needs
      // nothing from its sibling copies.
      const consumerFingerprint = copies.has(consumerIndex)
        ? ifNotExistsStatements.get(consumerIndex)
        : undefined;
      const compatibleProducerIndices = compatibleIndices.filter(
        (index) =>
          index !== consumerIndex &&
          !earlierCopies.has(index) &&
          (consumerFingerprint === undefined ||
            ifNotExistsStatements.get(index) !== consumerFingerprint),
      );
      // A function calling itself is its own sole compatible match: like an
      // exact self-match, it needs no edge. An explicit `pg-topo:requires`
      // keeps the normal path.
      if (
        requiredRef.kind === "function" &&
        consumer.statementClass === "CREATE_FUNCTION" &&
        !consumer.annotations.requires.some(
          (ref) => objectRefKey(ref) === requiredKey,
        ) &&
        compatibleIndices.length === 1 &&
        compatibleIndices[0] === consumerIndex
      ) {
        continue;
      }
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

  return graphState;
};
