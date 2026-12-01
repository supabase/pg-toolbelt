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

/** `C` is caller state that flows from a node to its children (a scope). */
export type AstVisit<C = undefined> = {
  tag: string;
  node: Record<string, unknown>;
  parent: AstVisit<C> | undefined;
  field: string | undefined;
  context: C;
};

/** Gives the context of each child, by field name and list position. */
type ChildContext<C> = (field: string, index: number | undefined) => C;

/**
 * Return false to skip the visited node's children, or a ChildContext to
 * walk them with a different context than the node's own.
 */
export type AstVisitor<C> = (
  visit: AstVisit<C>,
) => boolean | void | ChildContext<C>;

const walkValue = <C>(
  value: unknown,
  declaredType: string,
  parent: AstVisit<C> | undefined,
  field: string | undefined,
  context: C,
  visitor: AstVisitor<C>,
): void => {
  if (Array.isArray(value)) {
    walkList(value, declaredType, parent, field, () => context, visitor);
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
        walkList(child, "Node", parent, field, () => context, visitor);
      }
      return;
    }
    tag = onlyKey;
    node = wrapped;
  }

  const visit: AstVisit<C> = { tag, node, parent, field, context };
  const result = visitor(visit);
  if (result === false) {
    return;
  }
  const childContext: ChildContext<C> =
    typeof result === "function" ? result : () => context;
  for (const nodeField of nodeFieldsByTag.get(tag) ?? []) {
    const child = node[nodeField.name];
    if (child != null) {
      walkList(
        child,
        nodeField.type,
        visit,
        nodeField.name,
        (index) => childContext(nodeField.name, index),
        visitor,
      );
    }
  }
};

const walkList = <C>(
  value: unknown,
  declaredType: string,
  parent: AstVisit<C> | undefined,
  field: string | undefined,
  contextAt: (index: number | undefined) => C,
  visitor: AstVisitor<C>,
): void => {
  if (!Array.isArray(value)) {
    walkValue(
      value,
      declaredType,
      parent,
      field,
      contextAt(undefined),
      visitor,
    );
    return;
  }
  value.forEach((item, index) => {
    walkValue(item, declaredType, parent, field, contextAt(index), visitor);
  });
};

export const walkAst = <C>(
  root: unknown,
  context: C,
  visitor: AstVisitor<C>,
): void => {
  walkList(root, "Node", undefined, undefined, () => context, visitor);
};
