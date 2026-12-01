import {
  createObjectRefFromAst,
  DEFAULT_SCHEMA,
  isBuiltInTypeName,
  isSchemalessKind,
} from "../model/object-ref.ts";
import { metaOf, type TypeKey, withMeta } from "../model/ref-meta.ts";
import type { ObjectRef } from "../model/types.ts";
import { asRecord } from "../utils/ast.ts";

export const extractStringValue = (node: unknown): string | undefined => {
  const nodeRecord = asRecord(node);
  if (!nodeRecord) {
    return undefined;
  }

  const stringNode = asRecord(nodeRecord.String);
  const value = stringNode?.sval;
  return typeof value === "string" ? value : undefined;
};

export const extractNameParts = (parts: unknown): string[] => {
  if (!Array.isArray(parts)) {
    return [];
  }
  const result: string[] = [];
  for (const part of parts) {
    const stringValue = extractStringValue(part);
    if (stringValue) {
      result.push(stringValue);
    }
  }
  return result;
};

export const objectKindFromObjType = (
  objType: unknown,
): ObjectRef["kind"] | null => {
  switch (objType) {
    case "OBJECT_AGGREGATE":
      return "aggregate";
    case "OBJECT_COLLATION":
      return "collation";
    case "OBJECT_DOMAIN":
      return "domain";
    case "OBJECT_EXTENSION":
      return "extension";
    case "OBJECT_EVENT_TRIGGER":
      return "event_trigger";
    case "OBJECT_FDW":
      return "foreign_data_wrapper";
    case "OBJECT_FOREIGN_SERVER":
      return "foreign_server";
    case "OBJECT_FUNCTION":
      return "function";
    case "OBJECT_INDEX":
      return "index";
    case "OBJECT_LANGUAGE":
      return "language";
    case "OBJECT_MATVIEW":
      return "materialized_view";
    case "OBJECT_POLICY":
      return "policy";
    case "OBJECT_PROCEDURE":
      return "procedure";
    case "OBJECT_PUBLICATION":
      return "publication";
    case "OBJECT_ROLE":
      return "role";
    case "OBJECT_RULE":
      return "rule";
    case "OBJECT_SCHEMA":
      return "schema";
    case "OBJECT_SEQUENCE":
      return "sequence";
    case "OBJECT_SUBSCRIPTION":
      return "subscription";
    case "OBJECT_TABLE":
      return "table";
    case "OBJECT_TRIGGER":
      return "trigger";
    case "OBJECT_TYPE":
      return "type";
    case "OBJECT_VIEW":
      return "view";
    default:
      return null;
  }
};

export const objectFromNameParts = (
  kind: ObjectRef["kind"],
  parts: string[],
  fallbackSchema: string = DEFAULT_SCHEMA,
): ObjectRef | null => {
  if (parts.length === 0) {
    return null;
  }

  // COMMENT ON TRIGGER/POLICY/RULE name parts are [schema?, relation, objectName].
  // Identity for these relation-scoped objects is relation.objectName so dependency
  // resolution matches CREATE.
  if (
    (kind === "trigger" || kind === "policy" || kind === "rule") &&
    parts.length >= 2
  ) {
    const objectName = parts.at(-1);
    const relationName = parts.at(-2);
    if (!objectName || !relationName) {
      return null;
    }

    return withMeta(
      createObjectRefFromAst(
        kind,
        `${relationName}.${objectName}`,
        parts.at(-3) ?? fallbackSchema,
      ),
      { unqualified: parts.length < 3 },
    );
  }

  if (parts.length === 1) {
    const first = parts[0];
    if (!first) {
      return null;
    }
    if (isSchemalessKind(kind)) {
      return createObjectRefFromAst(kind, first);
    }
    return withMeta(createObjectRefFromAst(kind, first, fallbackSchema), {
      unqualified: true,
    });
  }

  return createObjectRefFromAst(
    kind,
    parts.at(-1) ?? "",
    parts.at(-2) ?? fallbackSchema,
  );
};

export const typeFromTypeNameNode = (
  typeNameNode: unknown,
): ObjectRef | null => {
  const typeNameRecord = asRecord(typeNameNode);
  if (!typeNameRecord) {
    return null;
  }
  const nameParts = extractNameParts(typeNameRecord.names);
  // pg_catalog is searched before public, so an unqualified built-in name is
  // the pg_catalog type — the same ref the grammar emits for `integer` etc.
  const [onlyPart] = nameParts;
  if (nameParts.length === 1 && onlyPart && isBuiltInTypeName(onlyPart)) {
    return objectFromNameParts("type", nameParts, "pg_catalog");
  }
  return objectFromNameParts("type", nameParts);
};

// `rel.col%type` names a column, not a type: depend on its relation.
export const dependencyFromTypeNameNode = (
  typeNameNode: unknown,
): ObjectRef | null => {
  const typeNameRecord = asRecord(typeNameNode);
  if (typeNameRecord?.pct_type === true) {
    const relationParts = extractNameParts(typeNameRecord.names).slice(0, -1);
    return objectFromNameParts("table", relationParts);
  }
  return typeFromTypeNameNode(typeNameNode);
};

// `uuid[]` is a different argument type from `uuid`, and every array of a type
// is the same one (`uuid[][]` is `uuid[]`).
export const arraySuffixFromTypeNameNode = (typeNameNode: unknown): string => {
  const arrayBounds = asRecord(typeNameNode)?.arrayBounds;
  return Array.isArray(arrayBounds) && arrayBounds.length > 0 ? "[]" : "";
};

export const relationFromRangeVarNode = (
  rangeVarNode: unknown,
  kind: ObjectRef["kind"] = "table",
): ObjectRef | null => {
  const rangeVar = asRecord(rangeVarNode);
  if (!rangeVar) {
    return null;
  }

  const relname =
    typeof rangeVar.relname === "string" ? rangeVar.relname : undefined;
  if (!relname) {
    return null;
  }

  if (typeof rangeVar.schemaname === "string") {
    return createObjectRefFromAst(kind, relname, rangeVar.schemaname);
  }
  return withMeta(createObjectRefFromAst(kind, relname, DEFAULT_SCHEMA), {
    unqualified: true,
  });
};

export const typeKeyFromTypeNameNode = (
  typeNameNode: unknown,
): TypeKey | null => {
  const typeRef = typeFromTypeNameNode(typeNameNode);
  if (!typeRef) {
    return null;
  }
  return {
    schema: typeRef.schema,
    name: typeRef.name,
    array: arraySuffixFromTypeNameNode(typeNameNode) === "[]",
  };
};

const stringValuesFromNodeArray = (nodes: unknown): string[] => {
  if (!Array.isArray(nodes)) {
    return [];
  }

  const values: string[] = [];
  for (const node of nodes) {
    const value = extractStringValue(node);
    if (value) {
      values.push(value);
    }
  }
  return values;
};

export const keyRefForTableColumns = (
  tableRef: ObjectRef | null,
  columnNames: string[],
): ObjectRef | null => {
  if (!tableRef || columnNames.length === 0) {
    return null;
  }

  return withMeta(
    createObjectRefFromAst(
      "constraint",
      tableRef.name,
      tableRef.schema,
      `(${columnNames.join(",")})`,
    ),
    { unqualified: metaOf(tableRef).unqualified },
  );
};

export const constraintKeyColumns = (
  constraint: Record<string, unknown>,
  fallbackColumnName?: string,
): string[] => {
  const keys = stringValuesFromNodeArray(constraint.keys);
  if (keys.length > 0) {
    return keys;
  }

  const pkAttrs = stringValuesFromNodeArray(constraint.pk_attrs);
  if (pkAttrs.length > 0) {
    return pkAttrs;
  }

  if (fallbackColumnName) {
    return [fallbackColumnName];
  }

  return [];
};

export const addForeignConstraintDependencies = (
  constraint: Record<string, unknown>,
  requires: ObjectRef[],
): void => {
  const foreignTable = relationFromRangeVarNode(constraint.pktable, "table");
  if (foreignTable) {
    requires.push(foreignTable);
    const referencedKey = keyRefForTableColumns(
      foreignTable,
      constraintKeyColumns(constraint),
    );
    if (referencedKey) {
      requires.push(referencedKey);
    }
  }
};

export const roleNameFromRoleSpec = (roleSpecNode: unknown): string | null => {
  const roleSpec = asRecord(roleSpecNode);
  if (!roleSpec) {
    return null;
  }

  if (typeof roleSpec.rolename === "string") {
    return roleSpec.rolename;
  }

  if (roleSpec.roletype === "ROLESPEC_PUBLIC") {
    return "public";
  }

  return null;
};

export const parseNamedObjectRef = (
  objectNode: unknown,
  kind: ObjectRef["kind"],
): ObjectRef | null => {
  const nodeRecord = asRecord(objectNode);
  if (!nodeRecord) {
    return null;
  }

  const directStringValue = extractStringValue(nodeRecord);
  if (directStringValue) {
    if (isSchemalessKind(kind)) {
      return createObjectRefFromAst(kind, directStringValue);
    }
    return withMeta(
      createObjectRefFromAst(kind, directStringValue, DEFAULT_SCHEMA),
      { unqualified: true },
    );
  }

  const listNode = asRecord(nodeRecord.List);
  if (listNode) {
    return objectFromNameParts(kind, extractNameParts(listNode.items));
  }

  const rangeVarRef = relationFromRangeVarNode(
    asRecord(nodeRecord.RangeVar),
    kind,
  );
  if (rangeVarRef) {
    return rangeVarRef;
  }

  const objectWithArgs = asRecord(nodeRecord.ObjectWithArgs);
  if (objectWithArgs) {
    return routineFromObjectWithArgs(objectWithArgs, kind);
  }

  return null;
};

/** `f(int, text)` in GRANT / COMMENT / ALTER / DROP: a routine identity. */
export const routineFromObjectWithArgs = (
  objectWithArgs: Record<string, unknown>,
  kind: ObjectRef["kind"],
): ObjectRef | null => {
  const nameParts = extractNameParts(objectWithArgs.objname);
  const baseRef = objectFromNameParts(kind, nameParts);
  if (!baseRef) {
    return null;
  }
  if (objectWithArgs.args_unspecified === true) {
    return baseRef;
  }
  const typeNames = (
    Array.isArray(objectWithArgs.objargs) ? objectWithArgs.objargs : []
  ).map((argNode) => asRecord(argNode)?.TypeName);
  const signatureParts = typeNames.map((typeName) => {
    const typeRef = typeFromTypeNameNode(typeName);
    if (!typeRef) {
      return "unknown";
    }
    const name = typeRef.schema
      ? `${typeRef.schema}.${typeRef.name}`
      : typeRef.name;
    return `${name}${arraySuffixFromTypeNameNode(typeName)}`;
  });
  return withMeta(
    createObjectRefFromAst(
      kind,
      baseRef.name,
      baseRef.schema,
      `(${signatureParts.join(",")})`,
    ),
    {
      unqualified: metaOf(baseRef).unqualified,
      argTypes: typeNames.map(typeKeyFromTypeNameNode),
    },
  );
};
