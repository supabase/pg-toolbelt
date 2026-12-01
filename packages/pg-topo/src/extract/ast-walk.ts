import { runtimeSchema } from "@pgsql/traverse/17/runtime-schema.js";
import { asRecord } from "../utils/ast.ts";

// libpg_query's JSON wraps a field typed `Node` as `{Tag: {...}}` but emits a
// field typed as a concrete node (TypeCast.typeName, InsertStmt.relation,
// SelectStmt.larg) bare. The generated proto schema says which is which, so
// the walk follows declared field types instead of guessing from key shape.
const nodeFieldsByTag = new Map<
  string,
  Array<{ name: string; type: string }>
>();
{
  const tags = new Set(runtimeSchema.map((spec) => spec.name));
  for (const spec of runtimeSchema) {
    nodeFieldsByTag.set(
      spec.name,
      spec.fields.filter(
        (field) => field.type === "Node" || tags.has(field.type),
      ),
    );
  }
}

export type AstVisit = {
  tag: string;
  node: Record<string, unknown>;
  parent: AstVisit | undefined;
  field: string | undefined;
};

/** Return false to skip the visited node's children. */
type AstVisitor = (visit: AstVisit) => boolean | void;

const walkValue = (
  value: unknown,
  declaredType: string,
  parent: AstVisit | undefined,
  field: string | undefined,
  visitor: AstVisitor,
): void => {
  if (Array.isArray(value)) {
    for (const item of value) {
      walkValue(item, declaredType, parent, field, visitor);
    }
    return;
  }
  const record = asRecord(value);
  if (!record) {
    return;
  }

  let tag = declaredType;
  let node = record;
  if (declaredType === "Node") {
    const keys = Object.keys(record);
    const onlyKey = keys.length === 1 ? keys[0] : undefined;
    const wrapped = onlyKey ? asRecord(record[onlyKey]) : undefined;
    if (!onlyKey || !wrapped || !nodeFieldsByTag.has(onlyKey)) {
      // A container outside the schema (parse result, hydrated plpgsql).
      for (const child of Object.values(record)) {
        walkValue(child, "Node", parent, field, visitor);
      }
      return;
    }
    tag = onlyKey;
    node = wrapped;
  }

  const visit: AstVisit = { tag, node, parent, field };
  if (visitor(visit) === false) {
    return;
  }
  for (const nodeField of nodeFieldsByTag.get(tag) ?? []) {
    const child = node[nodeField.name];
    if (child != null) {
      walkValue(child, nodeField.type, visit, nodeField.name, visitor);
    }
  }
};

export const walkAst = (root: unknown, visitor: AstVisitor): void => {
  walkValue(root, "Node", undefined, undefined, visitor);
};
