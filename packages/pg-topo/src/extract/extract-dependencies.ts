import {
  classifyStatement,
  type StatementClass,
} from "../classify/classify-statement.ts";
import {
  createObjectRefFromAst,
  DEFAULT_SCHEMA,
  dedupeObjectRefs,
} from "../model/object-ref.ts";
import { metaOf, type Params, withMeta } from "../model/ref-meta.ts";
import type {
  AnnotationHints,
  ObjectRef,
  PrivilegeTarget,
} from "../model/types.ts";
import { asRecord } from "../utils/ast.ts";
import { walkAst } from "./ast-walk.ts";
import {
  addExpressionDependencies,
  addPlpgsqlBodyDependencies,
  addRoutineBodyDependencies,
} from "./expression-dependencies.ts";
import {
  addForeignConstraintDependencies,
  arraySuffixFromTypeNameNode,
  constraintKeyColumns,
  extractNameParts,
  extractStringValue,
  keyRefForTableColumns,
  objectFromNameParts,
  objectKindFromObjType,
  parseNamedObjectRef,
  relationFromRangeVarNode,
  roleNameFromRoleSpec,
  typeFromTypeNameNode,
  typeKeyFromTypeNameNode,
} from "./shared-refs.ts";

type ExtractDependenciesResult = {
  provides: ObjectRef[];
  requires: ObjectRef[];
  privilege?: PrivilegeTarget;
};

const SERIAL_TYPES = new Set([
  "serial",
  "serial4",
  "bigserial",
  "serial8",
  "smallserial",
  "serial2",
]);

/** Objects PostgreSQL creates beside a column: identity/serial sequences. */
const addImplicitColumnDeclarations = (
  tableRef: ObjectRef,
  columnDefinition: Record<string, unknown>,
  provides: ObjectRef[],
): void => {
  const columnName = columnDefinition.colname;
  if (typeof columnName !== "string") {
    return;
  }
  const typeNames = extractNameParts(
    asRecord(columnDefinition.typeName)?.names,
  );
  const isSerial =
    typeNames.length === 1 && SERIAL_TYPES.has(typeNames[0] ?? "");
  const constraints = Array.isArray(columnDefinition.constraints)
    ? columnDefinition.constraints
    : [];
  const isIdentity =
    (typeof columnDefinition.identity === "string" &&
      columnDefinition.identity.length > 0) ||
    constraints.some(
      (item) =>
        asRecord(asRecord(item)?.Constraint)?.contype === "CONSTR_IDENTITY",
    );
  if (isSerial || isIdentity) {
    provides.push(
      withMeta(
        createObjectRefFromAst(
          "sequence",
          `${tableRef.name}_${columnName}_seq`,
          tableRef.schema,
        ),
        { implicit: true },
      ),
    );
  }
};

/** The index behind a PRIMARY KEY / UNIQUE constraint. */
const addImplicitKeyIndex = (
  tableRef: ObjectRef,
  constraint: Record<string, unknown>,
  columns: string[],
  provides: ObjectRef[],
): void => {
  const explicitName =
    typeof constraint.conname === "string" ? constraint.conname : undefined;
  const name =
    explicitName ??
    (constraint.contype === "CONSTR_PRIMARY"
      ? `${tableRef.name}_pkey`
      : `${tableRef.name}_${columns.join("_")}_key`);
  provides.push(
    withMeta(createObjectRefFromAst("index", name, tableRef.schema), {
      implicit: true,
    }),
  );
};

const privilegeObjectKindFromObjType = (objtype: unknown): string => {
  switch (objtype) {
    case "OBJECT_TABLE":
      return "tables";
    case "OBJECT_SEQUENCE":
      return "sequences";
    case "OBJECT_FUNCTION":
      return "functions";
    case "OBJECT_PROCEDURE":
      return "procedures";
    case "OBJECT_ROUTINE":
      return "routines";
    case "OBJECT_TYPE":
      return "types";
    case "OBJECT_SCHEMA":
      return "schemas";
    default:
      return objectKindFromObjType(objtype) ?? "";
  }
};

const privilegesFromAccessPrivList = (
  privileges: unknown,
): string[] | "all" => {
  if (!Array.isArray(privileges) || privileges.length === 0) {
    return "all";
  }
  const names: string[] = [];
  for (const item of privileges) {
    const accessPriv = asRecord(asRecord(item)?.AccessPriv);
    const privName = accessPriv?.priv_name;
    if (typeof privName !== "string" || privName.length === 0) {
      return "all";
    }
    names.push(privName.toLowerCase());
  }
  return names;
};

const normalizedRoleName = (roleSpecNode: unknown): string | null => {
  const roleName = roleNameFromRoleSpec(roleSpecNode);
  if (!roleName) {
    return null;
  }
  return createObjectRefFromAst("role", roleName).name;
};

const roleNamesFromNodes = (nodes: unknown): string[] => {
  if (!Array.isArray(nodes)) {
    return [];
  }
  const names: string[] = [];
  for (const node of nodes) {
    const name = normalizedRoleName(asRecord(node)?.RoleSpec);
    if (name) {
      names.push(name);
    }
  }
  return names;
};

const privilegeFromGrantAction = (
  kind: PrivilegeTarget["kind"],
  action: Record<string, unknown> | undefined,
  grantors: string[],
  schemas: string[],
): PrivilegeTarget => {
  const isGrant = action?.is_grant === true;
  return {
    kind,
    isGrant,
    grantors,
    schemas,
    grantees: roleNamesFromNodes(action?.grantees),
    objectKind: privilegeObjectKindFromObjType(action?.objtype),
    privileges: privilegesFromAccessPrivList(action?.privileges),
  };
};

const addKeyDependencies = (
  constraint: Record<string, unknown> | undefined,
  tableRef: ObjectRef | null,
  columnName: unknown,
  provides: ObjectRef[],
  requires: ObjectRef[],
): void => {
  if (!constraint) {
    return;
  }
  if (constraint.contype === "CONSTR_FOREIGN") {
    addForeignConstraintDependencies(constraint, requires);
  }
  if (
    tableRef &&
    (constraint.contype === "CONSTR_PRIMARY" ||
      constraint.contype === "CONSTR_UNIQUE")
  ) {
    const keyColumns = constraintKeyColumns(
      constraint,
      typeof columnName === "string" ? columnName : undefined,
    );
    const providedKey = keyRefForTableColumns(tableRef, keyColumns);
    if (providedKey) {
      provides.push(providedKey);
    }
    addImplicitKeyIndex(tableRef, constraint, keyColumns, provides);
  }
};

const addTableElementKeys = (
  elementNode: Record<string, unknown> | undefined,
  tableRef: ObjectRef | null,
  provides: ObjectRef[],
  requires: ObjectRef[],
): void => {
  const columnDefinition = asRecord(elementNode?.ColumnDef);
  const constraints = Array.isArray(columnDefinition?.constraints)
    ? columnDefinition.constraints
    : [];
  for (const constraintItem of constraints) {
    addKeyDependencies(
      asRecord(asRecord(constraintItem)?.Constraint),
      tableRef,
      columnDefinition?.colname,
      provides,
      requires,
    );
  }
  addKeyDependencies(
    asRecord(elementNode?.Constraint),
    tableRef,
    undefined,
    provides,
    requires,
  );
  if (tableRef && columnDefinition) {
    addImplicitColumnDeclarations(tableRef, columnDefinition, provides);
  }
};

const extractCreateTableDependencies = (
  statementNode: Record<string, unknown>,
): ExtractDependenciesResult => {
  const provides: ObjectRef[] = [];
  const requires: ObjectRef[] = [];
  const tableRef = relationFromRangeVarNode(statementNode.relation, "table");
  if (tableRef) {
    provides.push(tableRef);
  }
  const tableElements = Array.isArray(statementNode.tableElts)
    ? statementNode.tableElts
    : [];
  for (const tableElement of tableElements) {
    addTableElementKeys(asRecord(tableElement), tableRef, provides, requires);
  }
  return { provides, requires };
};

const extractCreateTableAsDependencies = (
  statementNode: Record<string, unknown>,
  kind: "table" | "materialized_view",
): ExtractDependenciesResult => {
  const provides: ObjectRef[] = [];
  const requires: ObjectRef[] = [];

  const intoClause = asRecord(statementNode.into);
  const relationRef = relationFromRangeVarNode(intoClause?.rel, "table");
  if (relationRef) {
    provides.push(
      createObjectRefFromAst(kind, relationRef.name, relationRef.schema),
    );
  }
  return { provides, requires };
};

const extractAlterTableDependencies = (
  statementNode: Record<string, unknown>,
): ExtractDependenciesResult => {
  const provides: ObjectRef[] = [];
  const requires: ObjectRef[] = [];
  const relationTableRef = relationFromRangeVarNode(
    statementNode.relation,
    "table",
  );

  const commands = Array.isArray(statementNode.cmds) ? statementNode.cmds : [];
  for (const commandNode of commands) {
    const command = asRecord(asRecord(commandNode)?.AlterTableCmd);
    addTableElementKeys(
      asRecord(command?.def),
      relationTableRef,
      provides,
      requires,
    );

    // CLUSTER ON, REPLICA IDENTITY USING INDEX and ADD ... USING INDEX name
    // an index of this table by a plain string.
    const def = asRecord(command?.def);
    const indexName =
      command?.subtype === "AT_ClusterOn"
        ? command.name
        : (asRecord(def?.ReplicaIdentityStmt)?.name ??
          asRecord(def?.Constraint)?.indexname);
    if (typeof indexName === "string" && relationTableRef) {
      requires.push(
        createObjectRefFromAst("index", indexName, relationTableRef.schema),
      );
    }
  }

  return { provides, requires };
};

// An array parameter is its own argument type (`uuid[]`, not `uuid`). A
// variadic one is marked, so callers can pass it elements.
const parameterSignaturePart = (
  argType: ObjectRef,
  functionParameter: Record<string, unknown> | undefined,
): string => {
  const name = argType.schema
    ? `${argType.schema}.${argType.name}`
    : argType.name;
  const part = `${name}${arraySuffixFromTypeNameNode(functionParameter?.argType)}`;
  return functionParameter?.mode === "FUNC_PARAM_VARIADIC"
    ? `variadic ${part}`
    : part;
};

const extractCreateFunctionDependencies = (
  statementNode: Record<string, unknown>,
  kind: "function" | "procedure",
): ExtractDependenciesResult => {
  const provides: ObjectRef[] = [];
  const requires: ObjectRef[] = [];

  const functionNameParts = extractNameParts(statementNode.funcname);
  const parameters = Array.isArray(statementNode.parameters)
    ? statementNode.parameters
    : [];
  const signatureParts: string[] = [];
  const params: Params = {
    types: [],
    minArgs: 0,
    maxArgs: 0,
    variadic: false,
  };
  let sawDefault = false;

  for (const parameterNode of parameters) {
    const functionParameter = asRecord(
      asRecord(parameterNode)?.FunctionParameter,
    );
    const argType = typeFromTypeNameNode(functionParameter?.argType);
    // Callers name a function by its input arguments only. A procedure can
    // also be named with its output ones, so it keeps them.
    const mode = functionParameter?.mode;
    if (
      kind === "function" &&
      (mode === "FUNC_PARAM_OUT" || mode === "FUNC_PARAM_TABLE")
    ) {
      continue;
    }
    signatureParts.push(
      argType ? parameterSignaturePart(argType, functionParameter) : "unknown",
    );
    params.types.push(typeKeyFromTypeNameNode(functionParameter?.argType));
    params.maxArgs += 1;
    if (mode === "FUNC_PARAM_VARIADIC") {
      params.variadic = true;
      params.maxArgs = Number.POSITIVE_INFINITY;
    } else if (functionParameter?.defexpr !== undefined) {
      sawDefault = true;
    } else if (!sawDefault) {
      params.minArgs += 1;
    }
  }

  const functionRef = objectFromNameParts(kind, functionNameParts);
  if (functionRef) {
    provides.push(
      withMeta(
        createObjectRefFromAst(
          kind,
          functionRef.name,
          functionRef.schema,
          `(${signatureParts.join(",")})`,
        ),
        { params },
      ),
    );
  }

  addRoutineBodyDependencies(statementNode, requires);

  return { provides, requires };
};

const extractViewDependencies = (
  statementNode: Record<string, unknown>,
  kind: "view" | "materialized_view",
): ExtractDependenciesResult => {
  const provides: ObjectRef[] = [];
  const requires: ObjectRef[] = [];

  const viewRelation = asRecord(statementNode.view);
  const tableRef = relationFromRangeVarNode(viewRelation, "table");
  if (tableRef) {
    provides.push(createObjectRefFromAst(kind, tableRef.name, tableRef.schema));
    // A plain view implicitly owns an "_RETURN" ON SELECT rewrite rule. Expose it
    // so `COMMENT ON RULE "_RETURN" ON <view>` resolves to the view instead of
    // reporting an unresolved dependency. Materialized views have no such rule.
    if (kind === "view") {
      provides.push(
        createObjectRefFromAst(
          "rule",
          `${tableRef.name}._RETURN`,
          tableRef.schema ?? DEFAULT_SCHEMA,
        ),
      );
    }
  }
  return { provides, requires };
};

const extractTriggerDependencies = (
  statementNode: Record<string, unknown>,
): ExtractDependenciesResult => {
  const provides: ObjectRef[] = [];
  const requires: ObjectRef[] = [];

  const relation = asRecord(statementNode.relation);
  const relationRef = relationFromRangeVarNode(relation, "table");
  if (relationRef) {
    const triggerName =
      typeof statementNode.trigname === "string"
        ? statementNode.trigname
        : "trigger";
    provides.push(
      createObjectRefFromAst(
        "trigger",
        `${relationRef.name}.${triggerName}`,
        relationRef.schema ?? DEFAULT_SCHEMA,
      ),
    );
  }

  const functionRef = objectFromNameParts(
    "function",
    extractNameParts(statementNode.funcname),
  );
  if (functionRef) {
    requires.push(functionRef);
  }

  return { provides, requires };
};

const extractRuleDependencies = (
  statementNode: Record<string, unknown>,
): ExtractDependenciesResult => {
  const provides: ObjectRef[] = [];
  const requires: ObjectRef[] = [];

  const relation = asRecord(statementNode.relation);
  const relationRef = relationFromRangeVarNode(relation, "table");
  if (relationRef) {
    const ruleName =
      typeof statementNode.rulename === "string"
        ? statementNode.rulename
        : "rule";
    provides.push(
      createObjectRefFromAst(
        "rule",
        `${relationRef.name}.${ruleName}`,
        relationRef.schema ?? DEFAULT_SCHEMA,
      ),
    );
  }
  return { provides, requires };
};

const extractPolicyDependencies = (
  statementNode: Record<string, unknown>,
): ExtractDependenciesResult => {
  const provides: ObjectRef[] = [];
  const requires: ObjectRef[] = [];

  const relationRef = relationFromRangeVarNode(statementNode.table, "table");
  const policyName =
    typeof statementNode.policy_name === "string"
      ? statementNode.policy_name
      : "policy";
  if (relationRef) {
    provides.push(
      createObjectRefFromAst(
        "policy",
        `${relationRef.name}.${policyName}`,
        relationRef.schema ?? DEFAULT_SCHEMA,
      ),
    );
  }
  return { provides, requires };
};

/** Each IN SCHEMA name is a required schema and is listed on the privilege. */
const addSchemaRefs = (
  names: string[],
  requires: ObjectRef[],
  schemas: string[],
): void => {
  for (const schemaName of names) {
    const ref = createObjectRefFromAst("schema", schemaName);
    requires.push(ref);
    schemas.push(ref.name);
  }
};

const extractGrantDependencies = (
  statementNode: Record<string, unknown>,
): ExtractDependenciesResult => {
  const provides: ObjectRef[] = [];
  const requires: ObjectRef[] = [];
  const privilege = privilegeFromGrantAction(
    statementNode.is_grant === true ? "grant" : "revoke",
    statementNode,
    [],
    [],
  );

  if (statementNode.targtype === "ACL_TARGET_ALL_IN_SCHEMA") {
    // ON ALL … IN SCHEMA: `objects` holds schema names, not objects.
    privilege.allInSchema = true;
    addSchemaRefs(
      extractNameParts(statementNode.objects),
      requires,
      privilege.schemas,
    );
  } else {
    const objectKind = objectKindFromObjType(statementNode.objtype);
    const objects = Array.isArray(statementNode.objects)
      ? statementNode.objects
      : [];
    for (const objectNode of objects) {
      if (!objectKind) {
        continue;
      }
      const objectRef = parseNamedObjectRef(objectNode, objectKind);
      if (objectRef) {
        requires.push(objectRef);
      }
    }
  }

  for (const roleName of roleNamesFromNodes(statementNode.grantees)) {
    requires.push(createObjectRefFromAst("role", roleName));
  }

  return { provides, requires, privilege };
};

const extractCommentDependencies = (
  statementNode: Record<string, unknown>,
): ExtractDependenciesResult => {
  if (statementNode.objtype === "OBJECT_COLUMN") {
    const columnParts = extractNameParts(
      asRecord(asRecord(statementNode.object)?.List)?.items,
    );
    const tableRef = objectFromNameParts("table", columnParts.slice(0, -1));
    return { provides: [], requires: tableRef ? [tableRef] : [] };
  }
  const objectKind = objectKindFromObjType(statementNode.objtype);
  if (!objectKind) {
    return { provides: [], requires: [] };
  }
  const objectRef = parseNamedObjectRef(statementNode.object, objectKind);
  return {
    provides: [],
    requires: objectRef ? [objectRef] : [],
  };
};

const extractAlterOwnerDependencies = (
  statementNode: Record<string, unknown>,
): ExtractDependenciesResult => {
  const requires: ObjectRef[] = [];
  const objectKind = objectKindFromObjType(statementNode.objectType);
  if (objectKind) {
    const objectRef = parseNamedObjectRef(statementNode.object, objectKind);
    if (objectRef) {
      requires.push(objectRef);
    }
  }

  const roleName = roleNameFromRoleSpec(statementNode.newowner);
  if (roleName) {
    requires.push(createObjectRefFromAst("role", roleName));
  }

  return { provides: [], requires };
};

const extractCreatePublicationDependencies = (
  statementNode: Record<string, unknown>,
): ExtractDependenciesResult => {
  const provides: ObjectRef[] = [];
  const requires: ObjectRef[] = [];

  if (typeof statementNode.pubname === "string") {
    provides.push(createObjectRefFromAst("publication", statementNode.pubname));
  }

  addPublicationObjectDependencies(statementNode.pubobjects, requires);

  return { provides, requires };
};

const addPublicationObjectDependencies = (
  objects: unknown,
  requires: ObjectRef[],
): void => {
  const publicationObjects = Array.isArray(objects) ? objects : [];
  for (const objectNode of publicationObjects) {
    const publicationObjSpec = asRecord(
      asRecord(objectNode)?.PublicationObjSpec,
    );
    if (!publicationObjSpec) {
      continue;
    }
    if (
      publicationObjSpec.pubobjtype === "PUBLICATIONOBJ_TABLES_IN_SCHEMA" &&
      typeof publicationObjSpec.name === "string"
    ) {
      requires.push(createObjectRefFromAst("schema", publicationObjSpec.name));
    }
  }
};

const extractAlterPublicationDependencies = (
  statementNode: Record<string, unknown>,
): ExtractDependenciesResult => {
  const requires: ObjectRef[] = [];

  if (typeof statementNode.pubname === "string") {
    requires.push(createObjectRefFromAst("publication", statementNode.pubname));
  }

  if (
    statementNode.action === "AP_AddObjects" ||
    statementNode.action === "AP_DropObjects" ||
    statementNode.action === "AP_SetObjects"
  ) {
    addPublicationObjectDependencies(statementNode.pubobjects, requires);
  }

  return { provides: [], requires };
};

const extractCreateLanguageDependencies = (
  statementNode: Record<string, unknown>,
): ExtractDependenciesResult => {
  const provides: ObjectRef[] = [];
  const requires: ObjectRef[] = [];
  if (typeof statementNode.plname === "string") {
    provides.push(createObjectRefFromAst("language", statementNode.plname));
  }
  return { provides, requires };
};

const extractCreateForeignDataWrapperDependencies = (
  statementNode: Record<string, unknown>,
): ExtractDependenciesResult => {
  const provides: ObjectRef[] = [];
  const requires: ObjectRef[] = [];
  if (typeof statementNode.fdwname === "string") {
    provides.push(
      createObjectRefFromAst("foreign_data_wrapper", statementNode.fdwname),
    );
  }
  return { provides, requires };
};

const extractCreateForeignServerDependencies = (
  statementNode: Record<string, unknown>,
): ExtractDependenciesResult => {
  const provides: ObjectRef[] = [];
  const requires: ObjectRef[] = [];

  if (typeof statementNode.servername === "string") {
    provides.push(
      createObjectRefFromAst("foreign_server", statementNode.servername),
    );
  }
  if (typeof statementNode.fdwname === "string") {
    requires.push(
      createObjectRefFromAst("foreign_data_wrapper", statementNode.fdwname),
    );
  }

  return { provides, requires };
};

const extractCreateSubscriptionDependencies = (
  statementNode: Record<string, unknown>,
): ExtractDependenciesResult => {
  const provides: ObjectRef[] = [];
  const requires: ObjectRef[] = [];

  if (typeof statementNode.subname === "string") {
    provides.push(
      createObjectRefFromAst("subscription", statementNode.subname),
    );
  }

  const publications = Array.isArray(statementNode.publication)
    ? statementNode.publication
    : [];
  for (const publicationNode of publications) {
    const publicationName = extractStringValue(publicationNode);
    if (publicationName) {
      requires.push(createObjectRefFromAst("publication", publicationName));
    }
  }

  return { provides, requires };
};

const extractAlterSubscriptionDependencies = (
  statementNode: Record<string, unknown>,
): ExtractDependenciesResult => {
  const requires: ObjectRef[] = [];

  if (typeof statementNode.subname === "string") {
    requires.push(
      createObjectRefFromAst("subscription", statementNode.subname),
    );
  }

  if (
    statementNode.kind === "ALTER_SUBSCRIPTION_SET_PUBLICATION" ||
    statementNode.kind === "ALTER_SUBSCRIPTION_ADD_PUBLICATION"
  ) {
    const publications = Array.isArray(statementNode.publication)
      ? statementNode.publication
      : [];
    for (const publicationNode of publications) {
      const publicationName = extractStringValue(publicationNode);
      if (publicationName) {
        requires.push(createObjectRefFromAst("publication", publicationName));
      }
    }
  }

  return { provides: [], requires };
};

const extractCreateEventTriggerDependencies = (
  statementNode: Record<string, unknown>,
): ExtractDependenciesResult => {
  const provides: ObjectRef[] = [];
  const requires: ObjectRef[] = [];

  if (typeof statementNode.trigname === "string") {
    provides.push(
      createObjectRefFromAst("event_trigger", statementNode.trigname),
    );
  }

  const functionRef = objectFromNameParts(
    "function",
    extractNameParts(statementNode.funcname),
  );
  if (functionRef) {
    requires.push(functionRef);
  }

  return { provides, requires };
};

const extractCreateCollationDependencies = (
  statementNode: Record<string, unknown>,
): ExtractDependenciesResult => {
  const provides: ObjectRef[] = [];
  const requires: ObjectRef[] = [];

  const collationRef = objectFromNameParts(
    "collation",
    extractNameParts(statementNode.defnames),
  );
  if (collationRef) {
    provides.push(collationRef);
  }

  return { provides, requires };
};

const extractCreateRangeDependencies = (
  statementNode: Record<string, unknown>,
): ExtractDependenciesResult => {
  const provides: ObjectRef[] = [];
  const requires: ObjectRef[] = [];

  const rangeRef = objectFromNameParts(
    "type",
    extractNameParts(statementNode.typeName),
  );
  if (rangeRef) {
    provides.push(
      createObjectRefFromAst("type", rangeRef.name, rangeRef.schema),
    );
  }

  const params = Array.isArray(statementNode.params)
    ? statementNode.params
    : [];
  let subtypeSignature = "unknown";
  let subtypeKey: ReturnType<typeof typeKeyFromTypeNameNode> = null;
  for (const paramNode of params) {
    const defElem = asRecord(asRecord(paramNode)?.DefElem);
    if (!defElem || typeof defElem.defname !== "string") {
      continue;
    }
    const typeName = asRecord(asRecord(defElem.arg)?.TypeName);
    const typeRef = typeFromTypeNameNode(typeName);
    if (defElem.defname.toLowerCase() === "subtype" && typeRef) {
      const subtypeName = typeRef.schema
        ? `${typeRef.schema}.${typeRef.name}`
        : typeRef.name;
      subtypeSignature = `${subtypeName}${arraySuffixFromTypeNameNode(typeName)}`;
      subtypeKey = typeKeyFromTypeNameNode(typeName);
    }
  }

  // PostgreSQL also creates range(lower, upper) and range(lower, upper, bounds)
  // constructor functions named after the range type.
  if (rangeRef) {
    for (const [signature, types] of [
      [`(${subtypeSignature},${subtypeSignature})`, [subtypeKey, subtypeKey]],
      [
        `(${subtypeSignature},${subtypeSignature},text)`,
        [
          subtypeKey,
          subtypeKey,
          { schema: "pg_catalog", name: "text", array: false },
        ],
      ],
    ] as const) {
      provides.push(
        withMeta(
          createObjectRefFromAst(
            "function",
            rangeRef.name,
            rangeRef.schema,
            signature,
          ),
          {
            params: {
              types: [...types],
              minArgs: types.length,
              maxArgs: types.length,
              variadic: false,
            },
          },
        ),
      );
    }
  }

  return { provides, requires };
};

const extractCreateAggregateDependencies = (
  statementNode: Record<string, unknown>,
): ExtractDependenciesResult => {
  const provides: ObjectRef[] = [];
  const requires: ObjectRef[] = [];

  const aggregateRef = objectFromNameParts(
    "aggregate",
    extractNameParts(statementNode.defnames),
  );
  const args = Array.isArray(statementNode.args) ? statementNode.args : [];
  const argList = asRecord(asRecord(args[0])?.List);
  const argItems = Array.isArray(argList?.items) ? argList.items : [];
  const signatureParts: string[] = [];
  for (const argNode of argItems) {
    const functionParameter = asRecord(asRecord(argNode)?.FunctionParameter);
    const argType = typeFromTypeNameNode(functionParameter?.argType);
    if (argType) {
      signatureParts.push(parameterSignaturePart(argType, functionParameter));
    }
  }

  if (aggregateRef) {
    const aggregateArgTypes = argItems.map((argNode) =>
      typeKeyFromTypeNameNode(
        asRecord(asRecord(argNode)?.FunctionParameter)?.argType,
      ),
    );
    provides.push(
      withMeta(
        createObjectRefFromAst(
          "aggregate",
          aggregateRef.name,
          aggregateRef.schema,
          signatureParts.length > 0 ? `(${signatureParts.join(",")})` : "()",
        ),
        {
          params: {
            types: aggregateArgTypes,
            minArgs: aggregateArgTypes.length,
            maxArgs: aggregateArgTypes.length,
            variadic: false,
          },
        },
      ),
    );
  }

  return { provides, requires };
};

const extractAlterSequenceDependencies = (
  statementNode: Record<string, unknown>,
): ExtractDependenciesResult => {
  const provides: ObjectRef[] = [];
  const requires: ObjectRef[] = [];

  const options = Array.isArray(statementNode.options)
    ? statementNode.options
    : [];
  for (const optionNode of options) {
    const defElem = asRecord(asRecord(optionNode)?.DefElem);
    if (defElem?.defname !== "owned_by") {
      continue;
    }

    const listItems = asRecord(defElem.arg)?.List;
    // OWNED BY [schema.]table.column: the last part is the column.
    const nameParts = extractNameParts(asRecord(listItems)?.items);
    if (nameParts.length >= 2) {
      const tableRef = objectFromNameParts("table", nameParts.slice(0, -1));
      if (tableRef) {
        requires.push(tableRef);
      }
    }
  }

  return { provides, requires };
};

// SELECT ... INTO creates a table.
const extractSelectDependencies = (
  statementNode: Record<string, unknown>,
): ExtractDependenciesResult => {
  const intoRef = relationFromRangeVarNode(
    asRecord(statementNode.intoClause)?.rel,
    "table",
  );
  return { provides: intoRef ? [intoRef] : [], requires: [] };
};

const extractAlterDefaultPrivilegesDependencies = (
  statementNode: Record<string, unknown>,
): ExtractDependenciesResult => {
  const provides: ObjectRef[] = [];
  const requires: ObjectRef[] = [];
  const grantors: string[] = [];
  const schemas: string[] = [];

  const options = Array.isArray(statementNode.options)
    ? statementNode.options
    : [];
  for (const optionNode of options) {
    const defElem = asRecord(asRecord(optionNode)?.DefElem);
    if (!defElem) {
      continue;
    }

    if (defElem.defname === "roles") {
      const roleItems = asRecord(asRecord(defElem.arg)?.List)?.items;
      const roles = Array.isArray(roleItems) ? roleItems : [];
      for (const roleNode of roles) {
        const roleName = roleNameFromRoleSpec(asRecord(roleNode)?.RoleSpec);
        if (roleName) {
          const ref = createObjectRefFromAst("role", roleName);
          requires.push(ref);
          grantors.push(ref.name);
        }
      }
    }

    if (defElem.defname === "schemas") {
      const schemaItems = asRecord(asRecord(defElem.arg)?.List)?.items;
      addSchemaRefs(extractNameParts(schemaItems), requires, schemas);
    }
  }

  const action = asRecord(statementNode.action);
  const granteeItems = Array.isArray(action?.grantees) ? action.grantees : [];
  for (const granteeNode of granteeItems) {
    const roleName = roleNameFromRoleSpec(asRecord(granteeNode)?.RoleSpec);
    if (roleName) {
      requires.push(createObjectRefFromAst("role", roleName));
    }
  }

  return {
    provides,
    requires,
    privilege: privilegeFromGrantAction(
      "alter_default_privileges",
      action,
      grantors,
      schemas,
    ),
  };
};

// A DO body runs once, here: the statements it embeds provide what they
// create, and its references follow the routine-body binding rule.
const extractDoDependencies = (
  statementNode: Record<string, unknown>,
): ExtractDependenciesResult => {
  const provides: ObjectRef[] = [];
  const requires: ObjectRef[] = [];
  let body = "";
  let language = "plpgsql";
  const args = Array.isArray(statementNode.args) ? statementNode.args : [];
  for (const argNode of args) {
    const defElem = asRecord(asRecord(argNode)?.DefElem);
    const text = extractStringValue(defElem?.arg);
    if (defElem?.defname === "as" && text) {
      body = text;
    } else if (defElem?.defname === "language" && text) {
      language = text.toLowerCase();
    }
  }
  if (body.length === 0 || language !== "plpgsql") {
    return { provides, requires };
  }
  try {
    for (const statement of addPlpgsqlBodyDependencies(body, requires)) {
      provides.push(
        ...extractDependencyRefs(classifyStatement(statement), statement)
          .provides,
      );
    }
  } catch {
    // An unparseable body contributes nothing.
  }
  return {
    provides,
    requires: requires.filter((required) => !isOwnName(required, provides)),
  };
};

// CREATE SCHEMA elements are created in, and resolve names against, the new
// schema first.
const extractCreateSchemaDependencies = (
  statementNode: Record<string, unknown>,
): ExtractDependenciesResult => {
  const name =
    typeof statementNode.schemaname === "string"
      ? statementNode.schemaname
      : undefined;
  const provides = name ? [createObjectRefFromAst("schema", name)] : [];
  const requires: ObjectRef[] = [];
  const elements = Array.isArray(statementNode.schemaElts)
    ? statementNode.schemaElts
    : [];
  for (const element of elements) {
    const qualified = structuredClone(element);
    walkAst(qualified, (visit) => {
      if (visit.tag === "RangeVar" && visit.node.schemaname === undefined) {
        visit.node.schemaname = name;
      }
    });
    const extracted = extractStatementRefs(
      classifyStatement(qualified),
      qualified,
    );
    provides.push(...extracted.provides);
    requires.push(...extracted.requires);
  }
  return { provides, requires };
};

const extractDependencyRefs = (
  statementClass: StatementClass,
  ast: unknown,
): ExtractDependenciesResult => {
  const astNode = asRecord(ast);
  if (!astNode) {
    return { provides: [], requires: [] };
  }

  switch (statementClass) {
    case "CREATE_SCHEMA":
      return extractCreateSchemaDependencies(
        asRecord(astNode.CreateSchemaStmt) ?? {},
      );
    case "CREATE_LANGUAGE":
      return extractCreateLanguageDependencies(
        asRecord(astNode.CreatePLangStmt) ?? {},
      );
    case "CREATE_EXTENSION": {
      const createExtension = asRecord(astNode.CreateExtensionStmt);
      const extensionName =
        typeof createExtension?.extname === "string"
          ? createExtension.extname
          : undefined;
      let schemaName: string | undefined;
      const options = Array.isArray(createExtension?.options)
        ? createExtension.options
        : [];
      for (const optionNode of options) {
        const defElem = asRecord(asRecord(optionNode)?.DefElem);
        if (defElem?.defname !== "schema") {
          continue;
        }
        const optionValue = extractStringValue(defElem.arg);
        if (optionValue) {
          schemaName = optionValue;
        }
      }
      return {
        provides: extensionName
          ? [createObjectRefFromAst("extension", extensionName, schemaName)]
          : [],
        requires: schemaName
          ? [createObjectRefFromAst("schema", schemaName)]
          : [],
      };
    }
    case "CREATE_FOREIGN_DATA_WRAPPER":
      return extractCreateForeignDataWrapperDependencies(
        asRecord(astNode.CreateFdwStmt) ?? {},
      );
    case "CREATE_FOREIGN_SERVER":
      return extractCreateForeignServerDependencies(
        asRecord(astNode.CreateForeignServerStmt) ?? {},
      );
    case "CREATE_TYPE": {
      const rangeStmt = asRecord(astNode.CreateRangeStmt);
      if (rangeStmt) {
        return extractCreateRangeDependencies(rangeStmt);
      }
      const compositeType = asRecord(astNode.CompositeTypeStmt);
      const compositeRef = relationFromRangeVarNode(
        compositeType?.typevar,
        "type",
      );
      const enumStmt = asRecord(astNode.CreateEnumStmt);
      const enumRef = objectFromNameParts(
        "type",
        extractNameParts(enumStmt?.typeName),
      );
      const typeRef = compositeRef ?? enumRef;
      return {
        provides: typeRef
          ? [createObjectRefFromAst("type", typeRef.name, typeRef.schema)]
          : [],
        requires: [],
      };
    }
    case "CREATE_ROLE": {
      const createRole = asRecord(astNode.CreateRoleStmt);
      const roleName =
        typeof createRole?.role === "string" ? createRole.role : undefined;
      return {
        provides: roleName ? [createObjectRefFromAst("role", roleName)] : [],
        requires: [],
      };
    }
    case "CREATE_PUBLICATION":
      return extractCreatePublicationDependencies(
        asRecord(astNode.CreatePublicationStmt) ?? {},
      );
    case "ALTER_PUBLICATION":
      return extractAlterPublicationDependencies(
        asRecord(astNode.AlterPublicationStmt) ?? {},
      );
    case "CREATE_SUBSCRIPTION":
      return extractCreateSubscriptionDependencies(
        asRecord(astNode.CreateSubscriptionStmt) ?? {},
      );
    case "ALTER_SUBSCRIPTION":
      return extractAlterSubscriptionDependencies(
        asRecord(astNode.AlterSubscriptionStmt) ?? {},
      );
    case "CREATE_DOMAIN": {
      const createDomain = asRecord(astNode.CreateDomainStmt);
      const nameParts = extractNameParts(createDomain?.domainname);
      const domainRef = objectFromNameParts("domain", nameParts);
      return { provides: domainRef ? [domainRef] : [], requires: [] };
    }
    case "CREATE_SEQUENCE": {
      const createSequence = asRecord(astNode.CreateSeqStmt);
      const sequenceRangeVar = asRecord(createSequence?.sequence);
      const sequenceRef = relationFromRangeVarNode(
        sequenceRangeVar,
        "sequence",
      );
      return {
        provides: sequenceRef
          ? [
              createObjectRefFromAst(
                "sequence",
                sequenceRef.name,
                sequenceRef.schema,
              ),
            ]
          : [],
        requires: [],
      };
    }
    case "ALTER_SEQUENCE":
      return extractAlterSequenceDependencies(
        asRecord(astNode.AlterSeqStmt) ?? {},
      );
    case "CREATE_TABLE":
      if (asRecord(astNode.CreateStmt)) {
        return extractCreateTableDependencies(
          asRecord(astNode.CreateStmt) ?? {},
        );
      }
      if (asRecord(astNode.CreateTableAsStmt)) {
        return extractCreateTableAsDependencies(
          asRecord(astNode.CreateTableAsStmt) ?? {},
          "table",
        );
      }
      return { provides: [], requires: [] };
    case "ALTER_TABLE":
      return extractAlterTableDependencies(
        asRecord(astNode.AlterTableStmt) ?? {},
      );
    case "CREATE_INDEX": {
      const indexStmt = asRecord(astNode.IndexStmt);
      const relationRef = relationFromRangeVarNode(
        indexStmt?.relation,
        "table",
      );
      const indexRef =
        typeof indexStmt?.idxname === "string"
          ? createObjectRefFromAst(
              "index",
              indexStmt.idxname,
              relationRef?.schema,
            )
          : null;
      const uniqueKeyProvides: ObjectRef[] = [];

      const isUnique = indexStmt?.unique === true;
      const hasPredicate = Boolean(indexStmt?.whereClause);
      if (isUnique && relationRef && !hasPredicate) {
        const indexParams = Array.isArray(indexStmt?.indexParams)
          ? indexStmt.indexParams
          : [];
        const indexColumns: string[] = [];
        let allColumnsNamed = true;
        for (const paramNode of indexParams) {
          const indexElem = asRecord(asRecord(paramNode)?.IndexElem);
          if (!indexElem) {
            allColumnsNamed = false;
            break;
          }
          if (typeof indexElem.name !== "string") {
            allColumnsNamed = false;
            break;
          }
          indexColumns.push(indexElem.name);
        }

        if (allColumnsNamed && indexColumns.length > 0) {
          const providedKey = keyRefForTableColumns(relationRef, indexColumns);
          if (providedKey) {
            uniqueKeyProvides.push(providedKey);
          }
        }
      }

      return {
        provides: dedupeObjectRefs([
          ...(indexRef ? [indexRef] : []),
          ...uniqueKeyProvides,
        ]),
        requires: [],
      };
    }
    case "CREATE_FUNCTION":
      return extractCreateFunctionDependencies(
        asRecord(astNode.CreateFunctionStmt) ?? {},
        "function",
      );
    case "CREATE_PROCEDURE":
      return extractCreateFunctionDependencies(
        asRecord(astNode.CreateFunctionStmt) ?? {},
        "procedure",
      );
    case "CREATE_AGGREGATE":
      return extractCreateAggregateDependencies(
        asRecord(astNode.DefineStmt) ?? {},
      );
    case "CREATE_COLLATION":
      return extractCreateCollationDependencies(
        asRecord(astNode.DefineStmt) ?? {},
      );
    case "CREATE_VIEW":
      return extractViewDependencies(asRecord(astNode.ViewStmt) ?? {}, "view");
    case "CREATE_MATERIALIZED_VIEW":
      if (asRecord(astNode.ViewStmt)) {
        return extractViewDependencies(
          asRecord(astNode.ViewStmt) ?? {},
          "materialized_view",
        );
      }
      if (asRecord(astNode.CreateTableAsStmt)) {
        return extractCreateTableAsDependencies(
          asRecord(astNode.CreateTableAsStmt) ?? {},
          "materialized_view",
        );
      }
      return { provides: [], requires: [] };
    case "CREATE_TRIGGER":
      return extractTriggerDependencies(asRecord(astNode.CreateTrigStmt) ?? {});
    case "CREATE_RULE":
      return extractRuleDependencies(asRecord(astNode.RuleStmt) ?? {});
    case "CREATE_EVENT_TRIGGER":
      return extractCreateEventTriggerDependencies(
        asRecord(astNode.CreateEventTrigStmt) ?? {},
      );
    case "CREATE_POLICY":
      return extractPolicyDependencies(
        asRecord(astNode.CreatePolicyStmt) ?? {},
      );
    case "GRANT":
    case "REVOKE":
      return extractGrantDependencies(asRecord(astNode.GrantStmt) ?? {});
    case "ALTER_DEFAULT_PRIVILEGES":
      return extractAlterDefaultPrivilegesDependencies(
        asRecord(astNode.AlterDefaultPrivilegesStmt) ?? {},
      );
    case "SELECT":
      return extractSelectDependencies(asRecord(astNode.SelectStmt) ?? {});
    case "UPDATE":
      return { provides: [], requires: [] };
    case "DO":
      return extractDoDependencies(asRecord(astNode.DoStmt) ?? {});
    case "VARIABLE_SET":
      return { provides: [], requires: [] };
    case "COMMENT":
      return extractCommentDependencies(asRecord(astNode.CommentStmt) ?? {});
    case "ALTER_OWNER":
      return extractAlterOwnerDependencies(
        asRecord(astNode.AlterOwnerStmt) ?? {},
      );
    case "UNKNOWN": {
      const foreignTable = asRecord(astNode.CreateForeignTableStmt);
      return foreignTable
        ? extractCreateTableDependencies(asRecord(foreignTable.base) ?? {})
        : { provides: [], requires: [] };
    }
  }
};

// The created object's own name is a RangeVar or TypeName too; it is not a
// requirement. Keys and routines are excluded: a table requires keys it names
// itself, and overloads may call each other.
const isOwnName = (required: ObjectRef, provides: ObjectRef[]): boolean =>
  required.kind !== "function" &&
  required.kind !== "procedure" &&
  required.kind !== "constraint" &&
  provides.some(
    (provided) =>
      provided.kind !== "constraint" &&
      provided.name === required.name &&
      provided.schema === required.schema,
  );

const extractStatementRefs = (
  statementClass: StatementClass,
  ast: unknown,
): ExtractDependenciesResult => {
  const extracted = extractDependencyRefs(statementClass, ast);
  const harvested: ObjectRef[] = [];
  addExpressionDependencies(ast, harvested);
  // Every object created in a schema requires that schema.
  for (const provided of extracted.provides) {
    if (provided.schema && provided.kind !== "constraint") {
      harvested.push(createObjectRefFromAst("schema", provided.schema));
    }
  }
  return {
    ...extracted,
    requires: [
      ...extracted.requires,
      ...harvested.filter(
        (required) => !isOwnName(required, extracted.provides),
      ),
    ],
  };
};

// When a pg-topo:requires annotation specifies a concrete signature for an
// object, any body-extracted requirement for the same kind:schema:name with an
// ambiguous (unknown-containing) signature is redundant. Keeping both would
// cause the ambiguous ref to trigger false-positive matching in the graph
// builder (e.g. cycle detection on overloaded functions). This filter removes
// the extracted refs that the annotations supersede.
const filterSupersededRequires = (
  extractedRequires: ObjectRef[],
  annotationRequires: ObjectRef[],
): ObjectRef[] => {
  if (annotationRequires.length === 0) {
    return extractedRequires;
  }
  const annotatedBaseKeys = new Set(
    annotationRequires
      .filter((ref) => ref.signature && !ref.signature.includes("unknown"))
      .map((ref) => `${ref.kind}:${ref.schema ?? ""}:${ref.name}`),
  );
  if (annotatedBaseKeys.size === 0) {
    return extractedRequires;
  }
  return extractedRequires.filter((ref) => {
    if (!ref.signature?.includes("unknown")) {
      return true;
    }
    const baseKey = `${ref.kind}:${ref.schema ?? ""}:${ref.name}`;
    return !annotatedBaseKeys.has(baseKey);
  });
};

/** Every top-level DDL node that can carry IF NOT EXISTS. */
const hasIfNotExists = (ast: unknown): boolean => {
  const root = asRecord(ast);
  if (!root) {
    return false;
  }
  const inner = asRecord(Object.values(root)[0]);
  return inner?.if_not_exists === true;
};

export const extractDependencies = (
  statementClass: StatementClass,
  ast: unknown,
  annotations: AnnotationHints,
): ExtractDependenciesResult & {
  declarations: ObjectRef[];
  references: ObjectRef[];
} => {
  const extracted = extractStatementRefs(statementClass, ast);
  if (hasIfNotExists(ast)) {
    for (const ref of extracted.provides) {
      withMeta(ref, { ifNotExists: true });
    }
  }
  const declarations = dedupeObjectRefs([
    ...extracted.provides,
    ...annotations.provides,
  ]);
  const references = [
    ...filterSupersededRequires(extracted.requires, annotations.requires),
    ...annotations.requires,
    ...annotations.dependsOn,
  ];
  // The public lists stay as before: implicit children and unqualified body
  // names are binding input only.
  return {
    provides: declarations.filter((ref) => !metaOf(ref).implicit),
    requires: dedupeObjectRefs(
      references.filter((ref) => {
        const meta = metaOf(ref);
        return !(meta.inBody && meta.unqualified);
      }),
    ),
    declarations,
    references,
    ...(extracted.privilege === undefined
      ? {}
      : { privilege: extracted.privilege }),
  };
};
