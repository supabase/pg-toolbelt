import {
  classifyStatement,
  phaseForStatementClass,
  statementClassAstNode,
} from "./classify/classify-statement.ts";
import { extractDependencies } from "./extract/extract-dependencies.ts";
import {
  buildGraph,
  type EdgeMetadata,
  type LoadTimeCaller,
} from "./graph/build-graph.ts";
import { compareStatementIndices, topoSort } from "./graph/topo-sort.ts";
import { type ParsedStatement, parseSqlContent } from "./ingest/parse.ts";
import { objectRefKey } from "./model/object-ref.ts";
import type {
  AnalyzeOptions,
  AnalyzeResult,
  Diagnostic,
  GraphEdge,
  GraphReport,
  StatementNode,
} from "./model/types.ts";
import { asRecord } from "./utils/ast.ts";
import { compareFilePaths } from "./utils/compare-file-paths.ts";

const dedupeDiagnostics = (diagnostics: Diagnostic[]): Diagnostic[] => {
  const map = new Map<string, Diagnostic>();
  for (const diagnostic of diagnostics) {
    const statementKey = diagnostic.statementId
      ? `${diagnostic.statementId.filePath}:${diagnostic.statementId.statementIndex}`
      : "";
    const objectRefsKey = (diagnostic.objectRefs ?? [])
      .map(
        (objectRef) =>
          `${objectRef.kind}:${objectRef.schema ?? ""}:${objectRef.name}:${objectRef.signature ?? ""}`,
      )
      .join("|");
    const key = `${diagnostic.code}|${statementKey}|${diagnostic.message}|${objectRefsKey}`;
    map.set(key, diagnostic);
  }
  return [...map.values()];
};

const compareDiagnostics = (left: Diagnostic, right: Diagnostic): number => {
  const leftPath = left.statementId?.filePath ?? "";
  const rightPath = right.statementId?.filePath ?? "";
  const pathDelta = compareFilePaths(leftPath, rightPath);
  if (pathDelta !== 0) {
    return pathDelta;
  }

  const leftIndex = left.statementId?.statementIndex ?? -1;
  const rightIndex = right.statementId?.statementIndex ?? -1;
  if (leftIndex !== rightIndex) {
    return leftIndex - rightIndex;
  }

  const codeDelta = left.code.localeCompare(right.code);
  if (codeDelta !== 0) {
    return codeDelta;
  }

  return left.message.localeCompare(right.message);
};

const buildGraphReport = (
  nodes: StatementNode[],
  edges: Map<number, Set<number>>,
  edgeMetadata: Map<string, EdgeMetadata>,
  cycleGroups: number[][],
): GraphReport => {
  const sortedFromIndices = [...edges.keys()].sort((left, right) =>
    compareStatementIndices(left, right, nodes),
  );
  const graphEdges: GraphEdge[] = [];

  for (const fromIndex of sortedFromIndices) {
    const toIndices = [...(edges.get(fromIndex) ?? new Set<number>())].sort(
      (left, right) => compareStatementIndices(left, right, nodes),
    );
    for (const toIndex of toIndices) {
      const fromNode = nodes[fromIndex];
      const toNode = nodes[toIndex];
      if (!fromNode || !toNode) {
        continue;
      }
      const metadata = edgeMetadata.get(`${fromIndex}->${toIndex}`);
      if (!metadata) {
        continue;
      }
      graphEdges.push({
        from: fromNode.id,
        to: toNode.id,
        reason: metadata.reason,
        objectRef: metadata.objectRef,
      });
    }
  }

  return {
    nodeCount: nodes.length,
    edges: graphEdges,
    cycleGroups: cycleGroups.map((cycleGroup) =>
      cycleGroup
        .map((index) => nodes[index]?.id)
        .filter((statementId): statementId is StatementNode["id"] =>
          Boolean(statementId),
        ),
    ),
  };
};

const EMPTY_RESULT: AnalyzeResult = {
  ordered: [],
  diagnostics: [],
  graph: {
    nodeCount: 0,
    edges: [],
    cycleGroups: [],
  },
};

// Adding a column, changing a column type or generation expression, or adding
// an EXCLUDE or CHECK constraint evaluates expressions (a NOT VALID CHECK once
// validated); setting a default does not.
const alterTableRunsExpressions = (ast: unknown): boolean => {
  const commands = asRecord(asRecord(ast)?.AlterTableStmt)?.cmds;
  return (
    Array.isArray(commands) &&
    commands.some((commandNode) => {
      const command = asRecord(asRecord(commandNode)?.AlterTableCmd);
      const constraint = asRecord(asRecord(command?.def)?.Constraint);
      return (
        command?.subtype === "AT_AddColumn" ||
        command?.subtype === "AT_AlterColumnType" ||
        command?.subtype === "AT_SetExpression" ||
        constraint?.contype === "CONSTR_CHECK" ||
        constraint?.contype === "CONSTR_EXCLUSION"
      );
    })
  );
};

// Postgres can compute a stored generated column or an EXCLUDE constraint's
// expressions when it creates the table.
const createTableRunsExpressions = (ast: unknown): boolean => {
  const elements = asRecord(asRecord(ast)?.CreateStmt)?.tableElts;
  return (
    Array.isArray(elements) &&
    elements.some((element) => {
      const constraints = asRecord(asRecord(element)?.ColumnDef)?.constraints;
      return (
        asRecord(asRecord(element)?.Constraint)?.contype ===
          "CONSTR_EXCLUSION" ||
        (Array.isArray(constraints) &&
          constraints.some(
            (constraint) =>
              asRecord(asRecord(constraint)?.Constraint)?.contype ===
              "CONSTR_GENERATED",
          ))
      );
    })
  );
};

export const analyzeAndSort = async (
  sql: string[],
  options?: AnalyzeOptions,
): Promise<AnalyzeResult> => {
  if (sql.length === 0) {
    return {
      ...EMPTY_RESULT,
      diagnostics: [
        {
          code: "DISCOVERY_ERROR",
          message: "No SQL input provided.",
        },
      ],
    };
  }

  const diagnostics: Diagnostic[] = [];
  const parsedStatements: ParsedStatement[] = [];

  for (let i = 0; i < sql.length; i += 1) {
    const parsed = await parseSqlContent(sql[i], `<input:${i}>`);
    parsedStatements.push(...parsed.statements);
    diagnostics.push(...parsed.diagnostics);
  }

  const statementNodes: StatementNode[] = [];
  const runtimeRequireKeys: Set<string>[] = [];
  const loadTimeCallers = new Map<number, LoadTimeCaller>();
  // statement index -> position-free AST and annotations of a `create … if not exists`
  const ifNotExistsStatements = new Map<number, string>();
  for (const parsedStatement of parsedStatements) {
    const root = asRecord(parsedStatement.ast);
    if (asRecord(root && Object.values(root)[0])?.if_not_exists === true) {
      ifNotExistsStatements.set(
        statementNodes.length,
        JSON.stringify(
          {
            ast: parsedStatement.ast,
            annotations: parsedStatement.annotations,
          },
          (key, value) => (key === "location" ? undefined : value),
        ),
      );
    }

    const statementClass = classifyStatement(parsedStatement.ast);
    const createAs = asRecord(asRecord(parsedStatement.ast)?.CreateTableAsStmt);
    if (
      createAs
        ? !asRecord(createAs.into)?.skipData
        : statementClass === "SELECT" ||
          statementClass === "UPDATE" ||
          statementClass === "DO"
    ) {
      loadTimeCallers.set(statementNodes.length, "statement");
    } else if (
      statementClass === "CREATE_INDEX" ||
      (statementClass === "CREATE_TABLE" &&
        createTableRunsExpressions(parsedStatement.ast)) ||
      (statementClass === "ALTER_TABLE" &&
        alterTableRunsExpressions(parsedStatement.ast))
    ) {
      loadTimeCallers.set(statementNodes.length, "calls");
    }
    if (statementClass === "UNKNOWN") {
      diagnostics.push({
        code: "UNKNOWN_STATEMENT_CLASS",
        message: `Unsupported statement AST root '${statementClassAstNode(parsedStatement.ast) ?? "unknown"}'.`,
        statementId: parsedStatement.id,
      });
    }

    const extraction = extractDependencies(
      statementClass,
      parsedStatement.ast,
      parsedStatement.annotations,
    );

    runtimeRequireKeys.push(
      new Set((extraction.runtimeRequires ?? []).map(objectRefKey)),
    );
    statementNodes.push({
      id: parsedStatement.id,
      sql: parsedStatement.sql,
      statementClass,
      provides: extraction.provides,
      requires: extraction.requires,
      phase:
        parsedStatement.annotations.phase ??
        phaseForStatementClass(statementClass),
      annotations: parsedStatement.annotations,
      ...(extraction.privilege === undefined
        ? {}
        : { privilege: extraction.privilege }),
    });
  }

  const graphState = buildGraph(
    statementNodes,
    options?.externalProviders,
    runtimeRequireKeys,
    loadTimeCallers,
    ifNotExistsStatements,
  );
  diagnostics.push(...graphState.diagnostics);

  const topoResult = topoSort(statementNodes, graphState.edges);
  if (topoResult.cycleGroups.length > 0) {
    for (const cycleGroup of topoResult.cycleGroups) {
      const firstCycleIndex = cycleGroup[0];
      const firstCycleNode =
        typeof firstCycleIndex === "number"
          ? statementNodes[firstCycleIndex]
          : undefined;
      const cycleSet = new Set(cycleGroup);
      const cycleStatements = cycleGroup
        .map((index) => statementNodes[index]?.id)
        .filter((statementId): statementId is StatementNode["id"] =>
          Boolean(statementId),
        )
        .map(
          (statementId) =>
            `${statementId.filePath}:${statementId.statementIndex}${statementId.sourceOffset != null ? `@${statementId.sourceOffset}` : ""}`,
        );
      const cycleObjectKeys = [...graphState.edgeMetadata.entries()]
        .filter(([edge]) => {
          const [fromText, toText] = edge.split("->");
          if (!fromText || !toText) {
            return false;
          }
          const fromIndex = Number.parseInt(fromText, 10);
          const toIndex = Number.parseInt(toText, 10);
          return cycleSet.has(fromIndex) && cycleSet.has(toIndex);
        })
        .map(([, metadata]) => metadata.objectRef)
        .filter((objectRef): objectRef is NonNullable<typeof objectRef> =>
          Boolean(objectRef),
        )
        .map((objectRef) => objectRefKey(objectRef))
        .sort((left, right) => left.localeCompare(right));

      diagnostics.push({
        code: "CYCLE_DETECTED",
        message: `Dependency cycle detected across ${cycleGroup.length} statements.`,
        statementId: firstCycleNode?.id,
        details: {
          cycleStatements,
          cycleObjectKeys,
        },
        suggestedFix:
          "Break the cycle by splitting DDL into separate statements or adding explicit pg-topo:depends_on annotations.",
      });
    }
  }

  // `orderedIndices` is a total order of every successfully parsed statement.
  const ordered = topoResult.orderedIndices
    .map((index) => statementNodes[index])
    .filter((statementNode): statementNode is StatementNode =>
      Boolean(statementNode),
    );
  const graph = buildGraphReport(
    statementNodes,
    graphState.edges,
    graphState.edgeMetadata,
    topoResult.cycleGroups,
  );

  const sortedDiagnostics =
    dedupeDiagnostics(diagnostics).sort(compareDiagnostics);
  return {
    ordered,
    diagnostics: sortedDiagnostics,
    graph,
  };
};
