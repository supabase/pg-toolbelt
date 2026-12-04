import type { StatementClass } from "../classify/classify-statement.ts";
import type { PhaseTag, StatementNode } from "../model/types.ts";
import { compareFilePaths } from "../utils/compare-file-paths.ts";

type TopoSortResult = {
  orderedIndices: number[];
  cycleGroups: number[][];
};

const PHASE_WEIGHT: Record<PhaseTag, number> = {
  bootstrap: 0,
  pre_data: 1,
  data_structures: 2,
  routines: 3,
  post_data: 4,
  privileges: 5,
};

// Keep this pg_dump-inspired ordering as a deterministic tie-breaker
// only when dependency edges do not already force an order.
const STATEMENT_CLASS_WEIGHT: Partial<Record<StatementClass, number>> = {
  CREATE_ROLE: 0,
  CREATE_SCHEMA: 1,
  CREATE_EXTENSION: 2,
  CREATE_LANGUAGE: 3,
  CREATE_FOREIGN_DATA_WRAPPER: 4,
  CREATE_FOREIGN_SERVER: 5,
  VARIABLE_SET: 6,
  DO: 7,

  CREATE_TYPE: 10,
  CREATE_DOMAIN: 11,
  CREATE_COLLATION: 12,
  CREATE_SEQUENCE: 13,
  ALTER_SEQUENCE: 14,

  CREATE_TABLE: 20,
  ALTER_TABLE: 21,

  CREATE_FUNCTION: 30,
  CREATE_PROCEDURE: 31,
  CREATE_AGGREGATE: 32,

  CREATE_VIEW: 40,
  CREATE_MATERIALIZED_VIEW: 41,
  CREATE_INDEX: 42,
  CREATE_TRIGGER: 43,
  CREATE_RULE: 44,
  CREATE_EVENT_TRIGGER: 45,
  CREATE_POLICY: 46,
  CREATE_PUBLICATION: 47,
  ALTER_PUBLICATION: 48,
  CREATE_SUBSCRIPTION: 49,
  ALTER_SUBSCRIPTION: 50,
  SELECT: 51,
  UPDATE: 52,

  ALTER_OWNER: 53,
  COMMENT: 54,
  GRANT: 55,
  REVOKE: 56,
  ALTER_DEFAULT_PRIVILEGES: 57,
};

const statementClassWeight = (statementClass: StatementClass): number =>
  STATEMENT_CLASS_WEIGHT[statementClass] ?? Number.MAX_SAFE_INTEGER;

export const compareStatementIndices = (
  leftIndex: number,
  rightIndex: number,
  nodes: StatementNode[],
): number => {
  const left = nodes[leftIndex];
  const right = nodes[rightIndex];
  if (!left && !right) {
    return 0;
  }
  if (!left) {
    return 1;
  }
  if (!right) {
    return -1;
  }

  const phaseDelta = PHASE_WEIGHT[left.phase] - PHASE_WEIGHT[right.phase];
  if (phaseDelta !== 0) {
    return phaseDelta;
  }

  const classDelta =
    statementClassWeight(left.statementClass) -
    statementClassWeight(right.statementClass);
  if (classDelta !== 0) {
    return classDelta;
  }

  const pathDelta = compareFilePaths(left.id.filePath, right.id.filePath);
  if (pathDelta !== 0) {
    return pathDelta;
  }

  const statementDelta = left.id.statementIndex - right.id.statementIndex;
  if (statementDelta !== 0) {
    return statementDelta;
  }

  return left.statementClass.localeCompare(right.statementClass);
};

const insertSorted = (
  queue: number[],
  value: number,
  nodes: StatementNode[],
): void => {
  let insertIndex = queue.findIndex(
    (existingValue) => compareStatementIndices(value, existingValue, nodes) < 0,
  );
  if (insertIndex < 0) {
    insertIndex = queue.length;
  }
  queue.splice(insertIndex, 0, value);
};

export const stronglyConnectedComponents = (
  edges: Map<number, Set<number>>,
  activeNodeIndices: Set<number>,
): number[][] => {
  const indexByNode = new Map<number, number>();
  const lowLinkByNode = new Map<number, number>();
  const stack: number[] = [];
  const onStack = new Set<number>();
  const components: number[][] = [];
  let currentIndex = 0;

  // Tarjan's algorithm on an explicit stack of frames, so a long dependency
  // chain cannot overflow the call stack.
  type Frame = { node: number; neighbors: Iterator<number> };
  const frames: Frame[] = [];
  const enter = (nodeIndex: number): void => {
    indexByNode.set(nodeIndex, currentIndex);
    lowLinkByNode.set(nodeIndex, currentIndex);
    currentIndex += 1;

    stack.push(nodeIndex);
    onStack.add(nodeIndex);
    frames.push({
      node: nodeIndex,
      neighbors: (edges.get(nodeIndex) ?? new Set<number>()).values(),
    });
  };
  const lowerLowLink = (nodeIndex: number, value: number | undefined): void => {
    lowLinkByNode.set(
      nodeIndex,
      Math.min(
        lowLinkByNode.get(nodeIndex) ?? Number.POSITIVE_INFINITY,
        value ?? Number.POSITIVE_INFINITY,
      ),
    );
  };

  const nodes = [...activeNodeIndices].sort((left, right) => left - right);
  for (const rootIndex of nodes) {
    if (indexByNode.has(rootIndex)) {
      continue;
    }
    enter(rootIndex);
    while (frames.length > 0) {
      const { node: nodeIndex, neighbors } = frames[frames.length - 1] as Frame;
      const next = neighbors.next();
      if (!next.done) {
        const neighbor = next.value;
        if (!activeNodeIndices.has(neighbor)) {
          continue;
        }
        if (!indexByNode.has(neighbor)) {
          enter(neighbor);
        } else if (onStack.has(neighbor)) {
          lowerLowLink(nodeIndex, indexByNode.get(neighbor));
        }
        continue;
      }

      // Every neighbor is done: hand the low link to the caller's frame.
      frames.pop();
      const parent = frames[frames.length - 1];
      if (parent) {
        lowerLowLink(parent.node, lowLinkByNode.get(nodeIndex));
      }
      if (lowLinkByNode.get(nodeIndex) !== indexByNode.get(nodeIndex)) {
        continue;
      }

      const component: number[] = [];
      while (stack.length > 0) {
        const stackNode = stack.pop() as number;
        onStack.delete(stackNode);
        component.push(stackNode);
        if (stackNode === nodeIndex) {
          break;
        }
      }
      components.push(component);
    }
  }

  return components;
};

export const topoSort = (
  nodes: StatementNode[],
  edges: Map<number, Set<number>>,
): TopoSortResult => {
  const indegree: number[] = Array.from({ length: nodes.length }, () => 0);
  for (const toIndices of edges.values()) {
    for (const toIndex of toIndices) {
      if (toIndex < 0 || toIndex >= indegree.length) {
        continue;
      }
      indegree[toIndex] = (indegree[toIndex] ?? 0) + 1;
    }
  }

  const queue: number[] = [];
  for (let nodeIndex = 0; nodeIndex < nodes.length; nodeIndex += 1) {
    if ((indegree[nodeIndex] ?? 0) === 0) {
      queue.push(nodeIndex);
    }
  }
  queue.sort((left, right) => compareStatementIndices(left, right, nodes));

  const orderedIndices: number[] = [];
  while (queue.length > 0) {
    const current = queue.shift() as number;
    orderedIndices.push(current);

    const neighbors = [...(edges.get(current) ?? new Set<number>())];
    neighbors.sort((left, right) =>
      compareStatementIndices(left, right, nodes),
    );
    for (const next of neighbors) {
      if (next < 0 || next >= indegree.length) {
        continue;
      }
      indegree[next] = (indegree[next] ?? 0) - 1;
      if ((indegree[next] ?? 0) === 0) {
        insertSorted(queue, next, nodes);
      }
    }
  }

  if (orderedIndices.length === nodes.length) {
    return { orderedIndices, cycleGroups: [] };
  }

  // Cycles-last policy: keep the maximal Kahn-drainable prefix, then order the
  // residual SCC condensation so cycles and everything they block stay after it.
  const residualNodeIndices = new Set<number>();
  for (let nodeIndex = 0; nodeIndex < nodes.length; nodeIndex += 1) {
    if ((indegree[nodeIndex] ?? 0) > 0) {
      residualNodeIndices.add(nodeIndex);
    }
  }

  const components = stronglyConnectedComponents(
    edges,
    residualNodeIndices,
  ).map((component) =>
    [...component].sort((left, right) =>
      compareStatementIndices(left, right, nodes),
    ),
  );
  const cycleGroups = components
    .filter((component) => {
      if (component.length > 1) {
        return true;
      }
      const only = component[0];
      if (typeof only !== "number") {
        return false;
      }
      return (edges.get(only) ?? new Set<number>()).has(only);
    })
    .map((component) => [...component]);

  cycleGroups.sort((left, right) => {
    if (left.length === 0 || right.length === 0) {
      return left.length - right.length;
    }
    const leftHead = left[0];
    const rightHead = right[0];
    if (typeof leftHead !== "number" || typeof rightHead !== "number") {
      return left.length - right.length;
    }
    return compareStatementIndices(leftHead, rightHead, nodes);
  });

  const componentByNode = new Map<number, number>();
  for (
    let componentIndex = 0;
    componentIndex < components.length;
    componentIndex += 1
  ) {
    for (const nodeIndex of components[componentIndex] ?? []) {
      componentByNode.set(nodeIndex, componentIndex);
    }
  }

  const componentEdges = new Map<number, Set<number>>();
  const componentIndegree: number[] = Array.from(
    { length: components.length },
    () => 0,
  );
  for (const fromNode of residualNodeIndices) {
    const fromComponent = componentByNode.get(fromNode);
    if (fromComponent == null) {
      continue;
    }
    for (const toNode of edges.get(fromNode) ?? []) {
      const toComponent = componentByNode.get(toNode);
      if (toComponent == null || toComponent === fromComponent) {
        continue;
      }
      const neighbors = componentEdges.get(fromComponent) ?? new Set<number>();
      if (!neighbors.has(toComponent)) {
        neighbors.add(toComponent);
        componentEdges.set(fromComponent, neighbors);
        componentIndegree[toComponent] =
          (componentIndegree[toComponent] ?? 0) + 1;
      }
    }
  }

  const compareComponentIndices = (
    leftComponentIndex: number,
    rightComponentIndex: number,
  ): number => {
    const leftRepresentative = components[leftComponentIndex]?.[0];
    const rightRepresentative = components[rightComponentIndex]?.[0];
    if (leftRepresentative == null || rightRepresentative == null) {
      return leftComponentIndex - rightComponentIndex;
    }
    return compareStatementIndices(
      leftRepresentative,
      rightRepresentative,
      nodes,
    );
  };

  const readyComponents: number[] = [];
  for (
    let componentIndex = 0;
    componentIndex < components.length;
    componentIndex += 1
  ) {
    if ((componentIndegree[componentIndex] ?? 0) === 0) {
      readyComponents.push(componentIndex);
    }
  }
  readyComponents.sort(compareComponentIndices);

  while (readyComponents.length > 0) {
    const componentIndex = readyComponents.shift() as number;
    orderedIndices.push(...(components[componentIndex] ?? []));

    const neighbors = [...(componentEdges.get(componentIndex) ?? [])].sort(
      compareComponentIndices,
    );
    for (const nextComponent of neighbors) {
      componentIndegree[nextComponent] =
        (componentIndegree[nextComponent] ?? 0) - 1;
      if ((componentIndegree[nextComponent] ?? 0) === 0) {
        let insertIndex = readyComponents.findIndex(
          (existingComponent) =>
            compareComponentIndices(nextComponent, existingComponent) < 0,
        );
        if (insertIndex < 0) {
          insertIndex = readyComponents.length;
        }
        readyComponents.splice(insertIndex, 0, nextComponent);
      }
    }
  }

  // The Kahn prefix can emit an object GRANT / REVOKE before the objects in
  // the cyclic tail. Move the ones in the privileges phase that nothing
  // depends on to the end, in source order. One that cannot move also pins
  // every object grant and revoke on the same family of objects placed before
  // it, so their relative order holds. ALTER DEFAULT PRIVILEGES stays put: it
  // covers later objects only.
  const isGrantOrRevoke = (index: number): boolean => {
    const kind = nodes[index]?.privilege?.kind;
    return kind === "grant" || kind === "revoke";
  };
  const canMove = (index: number): boolean =>
    isGrantOrRevoke(index) &&
    nodes[index]?.phase === "privileges" &&
    !edges.get(index)?.size;
  // ON TABLE can name a sequence, ON ROUTINE a function or procedure, and
  // ON TYPE a domain; any other kind is treated as touching every family.
  const family = (index: number): string => {
    switch (nodes[index]?.privilege?.objectKind) {
      case "tables":
      case "sequences":
        return "relations";
      case "functions":
      case "procedures":
      case "routines":
        return "routines";
      case "types":
      case "domain":
        return "types";
      default:
        return "";
    }
  };
  const movableFrom = new Map<string, number>();
  orderedIndices.forEach((index, position) => {
    if (isGrantOrRevoke(index) && !canMove(index)) {
      movableFrom.set(family(index), position + 1);
    }
  });
  const pinnedUntil = (index: number): number =>
    family(index) === ""
      ? Math.max(0, ...movableFrom.values())
      : Math.max(movableFrom.get(family(index)) ?? 0, movableFrom.get("") ?? 0);
  const moves = (index: number, position: number): boolean =>
    canMove(index) && position >= pinnedUntil(index);
  return {
    orderedIndices: [
      ...orderedIndices.filter((index, position) => !moves(index, position)),
      ...orderedIndices.filter(moves).sort((left, right) => left - right),
    ],
    cycleGroups,
  };
};
