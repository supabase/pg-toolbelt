import {
  parseSync as parsePlpgsqlScriptSync,
  parseSql as parseSqlScriptSync,
} from "plpgsql-parser";
import {
  createObjectRefFromAst,
  DEFAULT_SCHEMA,
  splitQualifiedName,
} from "../model/object-ref.ts";
import { type CallShape, metaOf, withMeta } from "../model/ref-meta.ts";
import type { ObjectRef } from "../model/types.ts";
import { asRecord } from "../utils/ast.ts";
import { type AstVisit, walkAst } from "./ast-walk.ts";
import {
  arraySuffixFromTypeNameNode,
  dependencyFromTypeNameNode,
  extractNameParts,
  extractStringValue,
  objectFromNameParts,
  objectKindFromObjType,
  relationFromRangeVarNode,
  roleNameFromRoleSpec,
  typeFromTypeNameNode,
  typeKeyFromTypeNameNode,
} from "./shared-refs.ts";

type ExpressionDependencyOptions = {
  qualifiedOnly: boolean;
  /** Harvesting a routine body: unqualified names bind only locally. */
  inBody: boolean;
  /** CTE names anywhere in the body: an unqualified match is not a table. */
  cteNames?: Set<string>;
};

const collectCteNames = (
  node: unknown,
  names = new Set<string>(),
): Set<string> => {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectCteNames(item, names);
    }
    return names;
  }
  const record = asRecord(node);
  if (!record) {
    return names;
  }
  const cte = asRecord(record.CommonTableExpr);
  if (typeof cte?.ctename === "string") {
    names.add(cte.ctename);
  }
  for (const value of Object.values(record)) {
    collectCteNames(value, names);
  }
  return names;
};

const signaturePartFromTypeRef = (typeRef: ObjectRef): string =>
  typeRef.schema ? `${typeRef.schema}.${typeRef.name}` : typeRef.name;

const typeCastNodeFromExpression = (
  expressionNode: unknown,
): Record<string, unknown> | undefined => {
  const expressionRecord = asRecord(expressionNode);
  if (!expressionRecord) {
    return undefined;
  }

  const wrappedTypeCast = asRecord(expressionRecord.TypeCast);
  if (wrappedTypeCast) {
    return wrappedTypeCast;
  }

  if (
    expressionRecord.arg !== undefined &&
    expressionRecord.typeName !== undefined
  ) {
    return expressionRecord;
  }

  return undefined;
};

const aConstNodeFromExpression = (
  expressionNode: unknown,
): Record<string, unknown> | undefined => {
  const expressionRecord = asRecord(expressionNode);
  if (!expressionRecord) {
    return undefined;
  }

  const wrappedConst = asRecord(expressionRecord.A_Const);
  if (wrappedConst) {
    return wrappedConst;
  }

  const hasAnyConstField =
    expressionRecord.isnull !== undefined ||
    expressionRecord.sval !== undefined ||
    expressionRecord.ival !== undefined ||
    expressionRecord.fval !== undefined ||
    expressionRecord.boolval !== undefined;
  return hasAnyConstField ? expressionRecord : undefined;
};

const unwrapNamedArgumentExpression = (expressionNode: unknown): unknown => {
  const expressionRecord = asRecord(expressionNode);
  if (!expressionRecord) {
    return expressionNode;
  }

  const namedArgument = asRecord(expressionRecord.NamedArgExpr);
  if (namedArgument?.arg !== undefined) {
    return namedArgument.arg;
  }

  return expressionNode;
};

const inferConstSignaturePart = (
  constNode: Record<string, unknown>,
): string => {
  if (constNode.isnull === true) {
    return "unknown";
  }

  const boolNode = asRecord(constNode.boolval);
  if (
    typeof boolNode?.boolval === "boolean" ||
    typeof constNode.boolval === "boolean"
  ) {
    return "bool";
  }

  const intNode = asRecord(constNode.ival);
  if (typeof intNode?.ival === "number" || typeof constNode.ival === "number") {
    return "int4";
  }

  const floatNode = asRecord(constNode.fval);
  if (
    typeof floatNode?.fval === "number" ||
    typeof floatNode?.fval === "string"
  ) {
    return "numeric";
  }
  if (
    typeof constNode.fval === "number" ||
    typeof constNode.fval === "string"
  ) {
    return "numeric";
  }

  // String literals are "unknown" until PostgreSQL resolves overloads.
  return "unknown";
};

const inferFunctionCallArgumentSignaturePart = (
  argumentNode: unknown,
): string => {
  const unwrappedNode = unwrapNamedArgumentExpression(argumentNode);

  const typeCastNode = typeCastNodeFromExpression(unwrappedNode);
  if (typeCastNode) {
    const typeRef = typeFromTypeNameNode(typeCastNode.typeName);
    if (typeRef) {
      return `${signaturePartFromTypeRef(typeRef)}${arraySuffixFromTypeNameNode(typeCastNode.typeName)}`;
    }
  }

  const constNode = aConstNodeFromExpression(unwrappedNode);
  if (constNode) {
    return inferConstSignaturePart(constNode);
  }

  return "unknown";
};

const inferFunctionCallSignature = (
  functionCallNode: Record<string, unknown>,
): string => {
  const args = Array.isArray(functionCallNode.args)
    ? functionCallNode.args
    : [];
  const signatureParts = args.map((argNode, index) => {
    const part = inferFunctionCallArgumentSignaturePart(argNode);
    if (functionCallNode.func_variadic !== true || index !== args.length - 1) {
      return part;
    }
    // `f(variadic arr)` hands the array to a variadic parameter or a plain
    // array parameter of that type; mark it so the matcher accepts both.
    return part.endsWith("[]") ? `variadic ${part}` : "unknown";
  });
  return `(${signatureParts.join(",")})`;
};

const callShape = (functionCallNode: Record<string, unknown>): CallShape => {
  const args = Array.isArray(functionCallNode.args)
    ? functionCallNode.args
    : [];
  let named = false;
  const castTypes = args.map((argNode) => {
    if (asRecord(asRecord(argNode)?.NamedArgExpr)) {
      named = true;
      return null;
    }
    const typeCastNode = typeCastNodeFromExpression(argNode);
    return typeCastNode ? typeKeyFromTypeNameNode(typeCastNode.typeName) : null;
  });
  return {
    argc: args.length,
    castTypes,
    named,
    variadic: functionCallNode.func_variadic === true,
  };
};

// Where the node tag alone gives the wrong object kind or scope. Everything
// else in a statement is harvested by tag.
const SKIPPED_STATEMENTS = new Set([
  // DROP may name objects outside the input set.
  "DropStmt",
]);
const SKIPPED_FIELDS = new Set([
  // Extracted per element with the new schema as default.
  "CreateSchemaStmt.schemaElts",
]);
const QUALIFIED_ONLY_FIELDS = new Set([
  // Routine expressions follow the string-body policy.
  "CreateFunctionStmt.sql_body",
  "FunctionParameter.defexpr",
]);
// An objtype-carrying statement names its target object in these fields.
const TARGET_FIELDS = new Set(["relation", "object", "objects", "func"]);
const OBJTYPE_FIELDS = ["objtype", "objectType", "renameType", "removeType"];
const RANGE_VAR_KINDS = new Set<ObjectRef["kind"]>([
  "table",
  "view",
  "materialized_view",
  "index",
  "sequence",
  "type",
]);
// A DefElem argument is an untyped grammar `def_arg`: any bare identifier
// parses as TypeName (`provider = libc`), so only the option name says what it
// names. Options not listed here name nothing.
const DEF_ELEM_ARG_KINDS: Record<string, ObjectRef["kind"]> = {
  // aggregate
  basetype: "type",
  stype: "type",
  mstype: "type",
  sfunc: "function",
  finalfunc: "function",
  combinefunc: "function",
  serialfunc: "function",
  deserialfunc: "function",
  msfunc: "function",
  minvfunc: "function",
  mfinalfunc: "function",
  // range
  subtype: "type",
  canonical: "function",
  subtype_diff: "function",
  collation: "collation",
  // base type
  like: "type",
  element: "type",
  input: "function",
  output: "function",
  receive: "function",
  send: "function",
  typmod_in: "function",
  typmod_out: "function",
  analyze: "function",
  subscript: "function",
  // operator
  leftarg: "type",
  rightarg: "type",
  function: "function",
  procedure: "function",
  restrict: "function",
  join: "function",
  // sequence
  as: "type",
  // foreign data wrapper
  handler: "function",
  validator: "function",
};

type WalkScope = { qualifiedOnly: boolean; cteNames: Set<string> };

const scopeOf = (
  visit: AstVisit,
  options: ExpressionDependencyOptions,
): WalkScope => {
  let qualifiedOnly = options.qualifiedOnly;
  const cteNames = new Set<string>();
  for (let current: AstVisit | undefined = visit; current; ) {
    const parent: AstVisit | undefined = current.parent;
    if (parent && QUALIFIED_ONLY_FIELDS.has(`${parent.tag}.${current.field}`)) {
      qualifiedOnly = true;
    }
    const ctes = asRecord(current.node.withClause)?.ctes;
    for (const cte of Array.isArray(ctes) ? ctes : []) {
      const name = asRecord(asRecord(cte)?.CommonTableExpr)?.ctename;
      if (typeof name === "string") {
        cteNames.add(name);
      }
    }
    current = parent;
  }
  return { qualifiedOnly, cteNames };
};

const objtypeKind = (
  statementNode: Record<string, unknown> | undefined,
): ObjectRef["kind"] | null | undefined => {
  for (const field of OBJTYPE_FIELDS) {
    const objtype = statementNode?.[field];
    if (typeof objtype === "string") {
      return objectKindFromObjType(objtype);
    }
  }
  return undefined;
};

const targetKind = (visit: AstVisit): ObjectRef["kind"] | null | undefined =>
  visit.field && TARGET_FIELDS.has(visit.field)
    ? objtypeKind(visit.parent?.node)
    : undefined;

const rangeVarKind = (visit: AstVisit): ObjectRef["kind"] => {
  if (visit.field === "sequence") {
    return "sequence";
  }
  // ALTER INDEX ... ATTACH PARTITION names an index.
  const kind =
    visit.parent?.tag === "PartitionCmd"
      ? objtypeKind(visit.parent.parent?.parent?.node)
      : targetKind(visit);
  return kind && RANGE_VAR_KINDS.has(kind) ? kind : "table";
};

const defElemArgKind = (
  visit: AstVisit,
): ObjectRef["kind"] | null | undefined => {
  if (visit.parent?.tag !== "DefElem" || visit.field !== "arg") {
    return undefined;
  }
  const defname = visit.parent.node.defname;
  return typeof defname === "string"
    ? (DEF_ELEM_ARG_KINDS[defname.toLowerCase()] ?? null)
    : null;
};

const signatureFromTypeNames = (typeNames: unknown): string =>
  `(${(Array.isArray(typeNames) ? typeNames : [])
    .map((typeNameNode) => {
      const typeNameRecord = asRecord(asRecord(typeNameNode)?.TypeName);
      const typeRef = typeFromTypeNameNode(typeNameRecord);
      return typeRef
        ? `${signaturePartFromTypeRef(typeRef)}${arraySuffixFromTypeNameNode(typeNameRecord)}`
        : "unknown";
    })
    .join(",")})`;

const sequenceFromNextvalCall = (
  functionCallRecord: Record<string, unknown> | undefined,
): ObjectRef | null => {
  const args = Array.isArray(functionCallRecord?.args)
    ? functionCallRecord.args
    : [];
  const firstArg = asRecord(args[0]);
  const constNode = asRecord(
    asRecord(asRecord(firstArg?.TypeCast)?.arg)?.A_Const ?? firstArg?.A_Const,
  );
  const constValue = asRecord(constNode?.sval)?.sval;
  if (typeof constValue !== "string") {
    return null;
  }
  // splitQualifiedName already applied identifier folding; folding again
  // would lowercase a quoted name.
  const { schema, name } = splitQualifiedName(constValue, "raw");
  return createObjectRefFromAst("sequence", name, schema ?? DEFAULT_SCHEMA);
};

const harvestReference = (
  visit: AstVisit,
  sink: ObjectRef[],
  options: ExpressionDependencyOptions,
): boolean | void => {
  const requires = {
    push: (ref: ObjectRef) =>
      sink.push(options.inBody ? withMeta(ref, { inBody: true }) : ref),
  };
  if (!visit.parent && SKIPPED_STATEMENTS.has(visit.tag)) {
    return false;
  }
  if (
    visit.parent &&
    SKIPPED_FIELDS.has(`${visit.parent.tag}.${visit.field}`)
  ) {
    return false;
  }

  const node = visit.node;
  switch (visit.tag) {
    case "RangeVar": {
      if (typeof node.schemaname !== "string") {
        const scope = scopeOf(visit, options);
        if (
          scope.qualifiedOnly ||
          (typeof node.relname === "string" &&
            (scope.cteNames.has(node.relname) ||
              options.cteNames?.has(node.relname)))
        ) {
          return;
        }
      }
      const relationRef = relationFromRangeVarNode(node, rangeVarKind(visit));
      if (relationRef) {
        requires.push(relationRef);
      }
      return;
    }
    case "TypeName": {
      const nameParts = extractNameParts(node.names);
      const argKind = defElemArgKind(visit);
      if (argKind === null) {
        return;
      }
      const qualifiedParts = node.pct_type === true ? 3 : 2;
      if (
        nameParts.length < qualifiedParts &&
        scopeOf(visit, options).qualifiedOnly
      ) {
        return;
      }
      const ref =
        argKind && argKind !== "type"
          ? objectFromNameParts(argKind, nameParts)
          : dependencyFromTypeNameNode(node);
      if (ref) {
        requires.push(ref);
      }
      return;
    }
    case "FuncCall": {
      const nameParts = extractNameParts(node.funcname);
      const qualifiedOnly = scopeOf(visit, options).qualifiedOnly;
      if (qualifiedOnly && nameParts.length < 2) {
        return;
      }
      const functionRefBase = objectFromNameParts("function", nameParts);
      if (functionRefBase) {
        requires.push(
          withMeta(
            createObjectRefFromAst(
              "function",
              functionRefBase.name,
              functionRefBase.schema,
              inferFunctionCallSignature(node),
            ),
            {
              unqualified: metaOf(functionRefBase).unqualified,
              call: callShape(node),
            },
          ),
        );
      }
      if (!qualifiedOnly && !options.inBody && nameParts.at(-1) === "nextval") {
        const sequenceRef = sequenceFromNextvalCall(node);
        if (sequenceRef) {
          requires.push(sequenceRef);
        }
      }
      return;
    }
    case "RoleSpec": {
      const roleName = roleNameFromRoleSpec(node);
      if (roleName) {
        requires.push(createObjectRefFromAst("role", roleName));
      }
      return;
    }
    case "CollateClause": {
      // Unqualified collation names are almost always pg_catalog ones.
      const nameParts = extractNameParts(node.collname);
      if (nameParts.length >= 2) {
        const collationRef = objectFromNameParts("collation", nameParts);
        if (collationRef) {
          requires.push(collationRef);
        }
      }
      return;
    }
    case "ObjectWithArgs": {
      const kind = targetKind(visit) ?? "function";
      const nameParts = extractNameParts(node.objname);
      const name = nameParts.at(-1) ?? "";
      if (
        (kind !== "function" && kind !== "procedure" && kind !== "aggregate") ||
        !/^[\p{L}_]/u.test(name) ||
        (nameParts.length < 2 && scopeOf(visit, options).qualifiedOnly)
      ) {
        return;
      }
      const baseRef = objectFromNameParts(kind, nameParts);
      if (baseRef) {
        requires.push(
          createObjectRefFromAst(
            kind,
            baseRef.name,
            baseRef.schema,
            node.args_unspecified === true
              ? undefined
              : signatureFromTypeNames(node.objargs),
          ),
        );
      }
      return;
    }
    case "DefElem": {
      // `handler public.h`: a function named by a plain string list.
      const defname =
        typeof node.defname === "string" ? node.defname.toLowerCase() : "";
      const items = asRecord(asRecord(node.arg)?.List)?.items;
      if (DEF_ELEM_ARG_KINDS[defname] === "function" && Array.isArray(items)) {
        const functionRef = objectFromNameParts(
          "function",
          extractNameParts(items),
        );
        if (functionRef) {
          requires.push(functionRef);
        }
      }
      return;
    }
  }
};

const addExpressionDependenciesWithOptions = (
  expressionNode: unknown,
  requires: ObjectRef[],
  options: ExpressionDependencyOptions,
): void => {
  try {
    walkAst(expressionNode, (visit) =>
      harvestReference(visit, requires, options),
    );
  } catch {
    // Ignore traversal errors so extraction remains best-effort.
  }
};

export const addExpressionDependencies = (
  expressionNode: unknown,
  requires: ObjectRef[],
): void => {
  addExpressionDependenciesWithOptions(expressionNode, requires, {
    qualifiedOnly: false,
    inBody: false,
  });
};

const addBodyExpressionDependencies = (
  expressionNode: unknown,
  requires: ObjectRef[],
  cteNames: Set<string>,
): void => {
  addExpressionDependenciesWithOptions(expressionNode, requires, {
    qualifiedOnly: false,
    inBody: true,
    cteNames,
  });
};

const functionOptionElements = (
  statementNode: Record<string, unknown>,
): Record<string, unknown>[] => {
  const options = Array.isArray(statementNode.options)
    ? statementNode.options
    : [];
  const items: Record<string, unknown>[] = [];
  for (const optionNode of options) {
    const defElem = asRecord(asRecord(optionNode)?.DefElem);
    if (defElem) {
      items.push(defElem);
    }
  }
  return items;
};

const extractRoutineLanguage = (
  statementNode: Record<string, unknown>,
): string | null => {
  for (const defElem of functionOptionElements(statementNode)) {
    if (defElem.defname !== "language") {
      continue;
    }
    const languageName = extractStringValue(defElem.arg);
    if (languageName) {
      return languageName.toLowerCase();
    }
  }
  return null;
};

const extractRoutineBodySqlBlocks = (
  statementNode: Record<string, unknown>,
): string[] => {
  const blocks: string[] = [];
  for (const defElem of functionOptionElements(statementNode)) {
    if (defElem.defname !== "as") {
      continue;
    }

    const argRecord = asRecord(defElem.arg);
    const listItems = asRecord(argRecord?.List)?.items;
    if (Array.isArray(listItems)) {
      for (const item of listItems) {
        const itemValue = extractStringValue(item);
        if (itemValue && itemValue.trim().length > 0) {
          blocks.push(itemValue);
        }
      }
      continue;
    }

    const singleValue = extractStringValue(defElem.arg);
    if (singleValue && singleValue.trim().length > 0) {
      blocks.push(singleValue);
    }
  }
  return blocks;
};

const pickPlpgsqlDelimiter = (bodyBlock: string): string => {
  for (let index = 0; index < 10; index += 1) {
    const candidate = `$pg_declare_body_${index}$`;
    if (!bodyBlock.includes(candidate)) {
      return candidate;
    }
  }
  return "$pg_declare_body$";
};

// Hydrated plpgsql keeps each embedded statement or expression as a parsed
// SQL AST under a `query` record tagged by `kind`.
const addHydratedPlpgsqlDependencies = (
  hydratedNode: unknown,
  requires: ObjectRef[],
  cteNames: Set<string>,
): void => {
  if (Array.isArray(hydratedNode)) {
    for (const item of hydratedNode) {
      addHydratedPlpgsqlDependencies(item, requires, cteNames);
    }
    return;
  }
  const record = asRecord(hydratedNode);
  if (!record) {
    return;
  }
  if (
    record.kind === "sql-stmt" ||
    record.kind === "sql-expr" ||
    record.kind === "assign"
  ) {
    for (const sqlAst of [
      record.parseResult,
      record.expr,
      record.targetExpr,
      record.valueExpr,
    ]) {
      if (sqlAst) {
        addBodyExpressionDependencies(sqlAst, requires, cteNames);
      }
    }
    return;
  }
  for (const child of Object.values(record)) {
    addHydratedPlpgsqlDependencies(child, requires, cteNames);
  }
};

const addSqlRoutineBodyDependencies = (
  bodyBlock: string,
  requires: ObjectRef[],
): void => {
  const parsedBody = parseSqlScriptSync(bodyBlock) as {
    stmts?: Array<{ stmt?: unknown }>;
  };
  const statements = Array.isArray(parsedBody?.stmts) ? parsedBody.stmts : [];
  for (const parsedStatement of statements) {
    const statementAst = asRecord(parsedStatement)?.stmt;
    if (statementAst) {
      addBodyExpressionDependencies(
        statementAst,
        requires,
        collectCteNames(statementAst),
      );
    }
  }
};

const addPlpgsqlRoutineBodyDependencies = (
  bodyBlock: string,
  requires: ObjectRef[],
): void => {
  const delimiter = pickPlpgsqlDelimiter(bodyBlock);
  const syntheticFunctionSql = [
    "create function pg_temp.__pg_declare_probe__() returns void",
    "language plpgsql",
    `as ${delimiter}`,
    bodyBlock,
    `${delimiter};`,
  ].join("\n");

  const parsedFunctionScript = parsePlpgsqlScriptSync(syntheticFunctionSql, {
    hydrate: true,
  }) as {
    functions?: Array<{ plpgsql?: { hydrated?: unknown } }>;
  };

  const parsedFunction =
    Array.isArray(parsedFunctionScript?.functions) &&
    parsedFunctionScript.functions.length > 0
      ? parsedFunctionScript.functions[0]
      : undefined;
  const hydratedPlpgsqlAst = asRecord(
    asRecord(parsedFunction)?.plpgsql,
  )?.hydrated;
  if (hydratedPlpgsqlAst) {
    addHydratedPlpgsqlDependencies(
      hydratedPlpgsqlAst,
      requires,
      collectCteNames(hydratedPlpgsqlAst),
    );
  }
};

export const addRoutineBodyDependencies = (
  statementNode: Record<string, unknown>,
  requires: ObjectRef[],
): void => {
  const languageName = extractRoutineLanguage(statementNode);
  if (languageName !== "sql" && languageName !== "plpgsql") {
    return;
  }

  const bodyBlocks = extractRoutineBodySqlBlocks(statementNode);
  for (const bodyBlock of bodyBlocks) {
    try {
      if (languageName === "sql") {
        addSqlRoutineBodyDependencies(bodyBlock, requires);
      } else {
        addPlpgsqlRoutineBodyDependencies(bodyBlock, requires);
      }
    } catch {
      // Keep extraction resilient for bodies that are not parseable as SQL snippets.
    }
  }
};
