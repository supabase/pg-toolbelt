import {
  parseSync as parsePlpgsqlScriptSync,
  parseSql as parseSqlScriptSync,
} from "plpgsql-parser";
import {
  createObjectRefFromAst,
  DEFAULT_SCHEMA,
  splitQualifiedName,
} from "../model/object-ref.ts";
import {
  type CallShape,
  metaOf,
  type TypeKey,
  withMeta,
} from "../model/ref-meta.ts";
import type { ObjectRef } from "../model/types.ts";
import { asRecord } from "../utils/ast.ts";
import { type AstVisit, type AstVisitor, walkAst } from "./ast-walk.ts";
import {
  arraySuffixFromTypeNameNode,
  dependencyFromTypeNameNode,
  extractNameParts,
  extractStringValue,
  objectFromNameParts,
  objectKindFromObjType,
  relationFromRangeVarNode,
  roleNameFromRoleSpec,
  routineFromObjectWithArgs,
  typeFromTypeNameNode,
  typeKeyFromTypeNameNode,
} from "./shared-refs.ts";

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

const LITERAL_TYPE_KEYS: Record<string, TypeKey> = {
  int4: { schema: "pg_catalog", name: "int4", array: false },
  numeric: { schema: "pg_catalog", name: "numeric", array: false },
  bool: { schema: "pg_catalog", name: "bool", array: false },
};

const callShape = (functionCallNode: Record<string, unknown>): CallShape => {
  const args = Array.isArray(functionCallNode.args)
    ? functionCallNode.args
    : [];
  // `agg(direct) WITHIN GROUP (ORDER BY ...)` passes the ordered ones too.
  const orderedArgs =
    functionCallNode.agg_within_group === true &&
    Array.isArray(functionCallNode.agg_order)
      ? functionCallNode.agg_order
      : [];
  let named = false;
  const castTypes: (TypeKey | null)[] = [];
  const literalTypes: (TypeKey | null)[] = [];
  for (const argNode of args) {
    if (asRecord(asRecord(argNode)?.NamedArgExpr)) {
      named = true;
      castTypes.push(null);
      literalTypes.push(null);
      continue;
    }
    const typeCastNode = typeCastNodeFromExpression(argNode);
    castTypes.push(
      typeCastNode ? typeKeyFromTypeNameNode(typeCastNode.typeName) : null,
    );
    const constNode = typeCastNode
      ? undefined
      : asRecord(asRecord(argNode)?.A_Const);
    literalTypes.push(
      constNode
        ? (LITERAL_TYPE_KEYS[inferConstSignaturePart(constNode)] ?? null)
        : null,
    );
  }
  for (const _ of orderedArgs) {
    castTypes.push(null);
    literalTypes.push(null);
  }
  return {
    argc: castTypes.length,
    castTypes,
    literalTypes,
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
// The one switch for top-level data statements: INSERT / DELETE / MERGE
// targets are harvested like any other reference. UPDATE always was.
const HARVEST_DATA_STATEMENTS = true;
const DATA_STATEMENTS = new Set(["InsertStmt", "DeleteStmt", "MergeStmt"]);
const SKIPPED_FIELDS = new Set([
  // Extracted per element with the new schema as default.
  "CreateSchemaStmt.schemaElts",
]);
const BODY_FIELDS = new Set([
  // Routine expressions follow the routine-body binding policy.
  "CreateFunctionStmt.sql_body",
  "FunctionParameter.defexpr",
]);
const BODY_FIELD_PARENTS = new Set(
  [...BODY_FIELDS].map((field) => field.split(".")[0]),
);
const DML_STATEMENTS = new Set([
  "InsertStmt",
  "UpdateStmt",
  "DeleteStmt",
  "MergeStmt",
]);
const WITH_STATEMENTS = new Set(["SelectStmt", ...DML_STATEMENTS]);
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
  // collation
  from: "collation",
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

/**
 * A name the enclosing SQL binds, so a reference to it is not a reference
 * to a catalog object: a WITH query, a temporary relation a body creates, or
 * an object the statement itself declares.
 */
type Binding =
  | { kind: "cte"; name: string }
  | { kind: "temp"; name: string }
  | { kind: "declared"; ref: ObjectRef };

/** Lexical scope of one harvest walk. */
type Scope = {
  bindings: readonly Binding[];
  /** Inside a routine body or DO: unqualified names bind only locally. */
  inBody: boolean;
  /** Schemas an unqualified name is looked up in before the default one. */
  searchPath?: readonly string[];
};

const extendScope = (scope: Scope, bindings: Binding[]): Scope =>
  bindings.length === 0
    ? scope
    : { ...scope, bindings: [...bindings, ...scope.bindings] };

// Relations, types and their row types share one namespace (pg_class and
// pg_type); routines, collations and the rest each have their own.
const CLASS_KINDS = new Set<ObjectRef["kind"]>([
  "table",
  "view",
  "materialized_view",
  "sequence",
  "index",
  "type",
  "domain",
]);
const namespaceOf = (kind: ObjectRef["kind"]): string =>
  CLASS_KINDS.has(kind) ? "class" : kind;
const RELATION_KINDS = new Set<ObjectRef["kind"]>([
  "table",
  "view",
  "materialized_view",
  "sequence",
]);
const ROUTINE_KINDS = new Set<ObjectRef["kind"]>([
  "function",
  "procedure",
  "aggregate",
]);

/**
 * Whether the scope binds the reference. A WITH query only binds an
 * unqualified relation name where it is visible (`cteVisible`), never a
 * data-modifying statement's target. Routines are never bound here: the
 * resolver picks among overloads, including the statement's own.
 */
export const isBound = (
  scope: Scope,
  ref: ObjectRef,
  cteVisible: boolean,
): boolean => {
  const unqualified = metaOf(ref).unqualified === true;
  return scope.bindings.some((binding) => {
    if (binding.kind === "declared") {
      const declared = binding.ref;
      if (
        ROUTINE_KINDS.has(declared.kind) ||
        namespaceOf(declared.kind) !== namespaceOf(ref.kind) ||
        declared.name !== ref.name
      ) {
        return false;
      }
      return unqualified
        ? [...(scope.searchPath ?? []), DEFAULT_SCHEMA].includes(
            declared.schema ?? DEFAULT_SCHEMA,
          )
        : declared.schema === ref.schema;
    }
    if (!RELATION_KINDS.has(ref.kind) || binding.name !== ref.name) {
      return false;
    }
    if (binding.kind === "cte") {
      return cteVisible && unqualified;
    }
    return unqualified || ref.schema === "pg_temp";
  });
};

/** The scope of a top-level statement: its own declarations are bound. */
export const statementScope = (
  declarations: ObjectRef[],
  searchPath?: readonly string[],
): Scope => ({
  bindings: declarations.map((ref) => ({ kind: "declared", ref })),
  inBody: false,
  ...(searchPath ? { searchPath } : {}),
});

const TEMP_TARGETS: Record<
  string,
  (statement: Record<string, unknown>) => unknown
> = {
  CreateStmt: (statement) => statement.relation,
  CreateTableAsStmt: (statement) => asRecord(statement.into)?.rel,
  ViewStmt: (statement) => statement.view,
  CreateSeqStmt: (statement) => statement.sequence,
};

/** The relation a `CREATE TEMP ...` statement creates. */
export const tempRelationName = (statementAst: unknown): string | undefined => {
  const root = asRecord(statementAst);
  const [tag] = Object.keys(root ?? {});
  const statement = tag ? asRecord(root?.[tag]) : undefined;
  const target =
    tag && statement ? asRecord(TEMP_TARGETS[tag]?.(statement)) : undefined;
  return target?.relpersistence === "t" && typeof target.relname === "string"
    ? target.relname
    : undefined;
};

/**
 * The scope of a routine or DO body: a temporary relation it creates is
 * body-local everywhere in the body (loops can reach it before its CREATE).
 */
export const bodyScope = (
  statements: unknown[],
  declarations: ObjectRef[],
): Scope => ({
  bindings: [
    ...statements
      .map(tempRelationName)
      .filter((name): name is string => name !== undefined)
      .map((name): Binding => ({ kind: "temp", name })),
    ...statementScope(declarations).bindings,
  ],
  inBody: true,
});

const cteBindings = (withClause: Record<string, unknown>): Binding[] =>
  (Array.isArray(withClause.ctes) ? withClause.ctes : [])
    .map((cte) => asRecord(asRecord(cte)?.CommonTableExpr)?.ctename)
    .filter((name): name is string => typeof name === "string")
    .map((name) => ({ kind: "cte", name }));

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

const targetKind = (
  visit: AstVisit<Scope>,
): ObjectRef["kind"] | null | undefined =>
  visit.field && TARGET_FIELDS.has(visit.field)
    ? objtypeKind(visit.parent?.node)
    : undefined;

const rangeVarKind = (visit: AstVisit<Scope>): ObjectRef["kind"] => {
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
  visit: AstVisit<Scope>,
): ObjectRef["kind"] | null | undefined => {
  if (visit.parent?.tag !== "DefElem" || visit.field !== "arg") {
    return undefined;
  }
  const defname = visit.parent.node.defname;
  return typeof defname === "string"
    ? (DEF_ELEM_ARG_KINDS[defname.toLowerCase()] ?? null)
    : null;
};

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
  const sequenceRef = createObjectRefFromAst(
    "sequence",
    name,
    schema ?? DEFAULT_SCHEMA,
  );
  return schema ? sequenceRef : withMeta(sequenceRef, { unqualified: true });
};

const harvestReference = (
  visit: AstVisit<Scope>,
  sink: ObjectRef[],
): ReturnType<AstVisitor<Scope>> => {
  const { tag, node, parent, field, context: scope } = visit;
  if (!parent && SKIPPED_STATEMENTS.has(tag)) {
    return false;
  }
  if (
    !parent &&
    !scope.inBody &&
    !HARVEST_DATA_STATEMENTS &&
    DATA_STATEMENTS.has(tag)
  ) {
    return false;
  }
  if (parent && SKIPPED_FIELDS.has(`${parent.tag}.${field}`)) {
    return false;
  }

  // Scope changes: a WITH list is visible to the statement that owns it, and
  // a non-recursive WITH query sees only the queries listed before it.
  const withClause = WITH_STATEMENTS.has(tag)
    ? asRecord(node.withClause)
    : undefined;
  if (withClause) {
    const inner = extendScope(scope, cteBindings(withClause));
    return (childField) => (childField === "withClause" ? scope : inner);
  }
  if (tag === "WithClause") {
    const bindings = cteBindings(node);
    const recursive = node.recursive === true;
    return (childField, index) =>
      childField === "ctes" && index !== undefined
        ? extendScope(scope, recursive ? bindings : bindings.slice(0, index))
        : scope;
  }
  if (BODY_FIELD_PARENTS.has(tag)) {
    return (childField) =>
      BODY_FIELDS.has(`${tag}.${childField}`)
        ? { ...scope, inBody: true }
        : scope;
  }

  const push = (ref: ObjectRef, cteVisible = false) => {
    if (!isBound(scope, ref, cteVisible)) {
      sink.push(scope.inBody ? withMeta(ref, { inBody: true }) : ref);
    }
  };
  switch (tag) {
    case "RangeVar": {
      const relationRef = relationFromRangeVarNode(node, rangeVarKind(visit));
      const dmlTarget =
        parent !== undefined &&
        DML_STATEMENTS.has(parent.tag) &&
        field === "relation";
      if (relationRef) {
        push(relationRef, !dmlTarget);
      }
      return;
    }
    case "TypeName": {
      const nameParts = extractNameParts(node.names);
      const argKind = defElemArgKind(visit);
      if (argKind === null) {
        return;
      }
      const ref =
        argKind && argKind !== "type"
          ? objectFromNameParts(argKind, nameParts)
          : dependencyFromTypeNameNode(node);
      if (ref) {
        push(ref);
      }
      return;
    }
    case "FuncCall": {
      const nameParts = extractNameParts(node.funcname);
      const functionRefBase = objectFromNameParts("function", nameParts);
      if (functionRefBase) {
        push(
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
      if (nameParts.at(-1) === "nextval") {
        const sequenceRef = sequenceFromNextvalCall(node);
        if (sequenceRef) {
          push(sequenceRef);
        }
      }
      return;
    }
    case "RoleSpec": {
      const roleName = roleNameFromRoleSpec(node);
      if (roleName) {
        push(createObjectRefFromAst("role", roleName));
      }
      return;
    }
    case "CollateClause": {
      const collationRef = objectFromNameParts(
        "collation",
        extractNameParts(node.collname),
      );
      if (collationRef) {
        push(collationRef);
      }
      return;
    }
    case "ObjectWithArgs": {
      const kind = targetKind(visit) ?? "function";
      const name = extractNameParts(node.objname).at(-1) ?? "";
      if (!ROUTINE_KINDS.has(kind) || !/^[\p{L}_]/u.test(name)) {
        return;
      }
      const ref = routineFromObjectWithArgs(node, kind);
      if (ref) {
        push(ref);
      }
      return;
    }
    case "DefElem": {
      // `handler public.h`, `FROM c1`: an object named by a plain string list.
      const defname =
        typeof node.defname === "string" ? node.defname.toLowerCase() : "";
      const kind = DEF_ELEM_ARG_KINDS[defname];
      const items = asRecord(asRecord(node.arg)?.List)?.items;
      if (kind && kind !== "type" && Array.isArray(items)) {
        const ref = objectFromNameParts(kind, extractNameParts(items));
        if (ref) {
          push(ref);
        }
      }
      return;
    }
  }
};

export const addExpressionDependencies = (
  expressionNode: unknown,
  requires: ObjectRef[],
  scope: Scope = statementScope([]),
): void => {
  try {
    walkAst(expressionNode, scope, (visit) =>
      harvestReference(visit, requires),
    );
  } catch {
    // Ignore traversal errors so extraction remains best-effort.
  }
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

/** The SQL a body embeds: every parsed tree, and its statements. */
type ParsedBody = { trees: unknown[]; statements: unknown[] };

// Hydrated plpgsql keeps each embedded statement or expression as a parsed
// SQL AST under a `query` record tagged by `kind`.
const collectHydratedPlpgsql = (
  hydratedNode: unknown,
  body: ParsedBody,
): void => {
  if (Array.isArray(hydratedNode)) {
    for (const item of hydratedNode) {
      collectHydratedPlpgsql(item, body);
    }
    return;
  }
  const record = asRecord(hydratedNode);
  if (!record) {
    return;
  }
  if (record.kind === "sql-stmt") {
    const stmts = asRecord(record.parseResult)?.stmts;
    for (const parsedStatement of Array.isArray(stmts) ? stmts : []) {
      body.statements.push(asRecord(parsedStatement)?.stmt);
    }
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
        body.trees.push(sqlAst);
      }
    }
    return;
  }
  for (const child of Object.values(record)) {
    collectHydratedPlpgsql(child, body);
  }
};

const parseSqlBody = (bodyBlock: string): ParsedBody => {
  const parsedBody = parseSqlScriptSync(bodyBlock) as {
    stmts?: Array<{ stmt?: unknown }>;
  };
  const statements = (Array.isArray(parsedBody?.stmts) ? parsedBody.stmts : [])
    .map((parsedStatement) => asRecord(parsedStatement)?.stmt)
    .filter(Boolean);
  return { trees: statements, statements };
};

/** Parse a plpgsql body (routine or DO) into the SQL it embeds. */
export const parsePlpgsqlBody = (bodyBlock: string): ParsedBody => {
  const body: ParsedBody = { trees: [], statements: [] };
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
    collectHydratedPlpgsql(hydratedPlpgsqlAst, body);
  }
  body.statements = body.statements.filter(Boolean);
  return body;
};

/** Harvest every tree of a body under the body's scope. */
export const addBodyDependencies = (
  body: ParsedBody,
  requires: ObjectRef[],
  scope: Scope,
): void => {
  for (const tree of body.trees) {
    addExpressionDependencies(tree, requires, scope);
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
      const body =
        languageName === "sql"
          ? parseSqlBody(bodyBlock)
          : parsePlpgsqlBody(bodyBlock);
      addBodyDependencies(body, requires, bodyScope(body.statements, []));
    } catch {
      // Keep extraction resilient for bodies that are not parseable as SQL snippets.
    }
  }
};
