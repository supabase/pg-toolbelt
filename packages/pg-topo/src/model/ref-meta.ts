import { splitTopLevel } from "../utils/split-top-level.ts";
import type { ObjectRef } from "./types.ts";

/** One argument or parameter type, compared structurally (never as text). */
export type TypeKey = { schema?: string; name: string; array: boolean };

/** Shape of a function call site. Only explicit casts carry a type. */
export type CallShape = {
  argc: number;
  castTypes: (TypeKey | null)[];
  named: boolean;
  /** `f(variadic arr)`: the last argument is the whole array. */
  variadic: boolean;
};

/** Input parameters of a routine declaration (OUT/TABLE excluded). */
export type Params = {
  types: (TypeKey | null)[];
  minArgs: number;
  maxArgs: number;
  variadic: boolean;
};

/**
 * Binding facts that are not part of the public ObjectRef shape. Kept beside
 * the ref so the public `provides` / `requires` stay unchanged.
 */
export type RefMeta = {
  /** The name had no schema in the source; the default schema was filled in. */
  unqualified?: boolean;
  /** Referenced from inside a routine body. */
  inBody?: boolean;
  call?: CallShape;
  /** Explicit argument types (ObjectWithArgs, annotation signature). */
  argTypes?: (TypeKey | null)[];
  params?: Params;
  /** Created as a side effect of another object (serial sequence, pkey index). */
  implicit?: boolean;
  ifNotExists?: boolean;
};

const META = new WeakMap<ObjectRef, RefMeta>();

export const withMeta = <T extends ObjectRef>(ref: T, meta: RefMeta): T => {
  META.set(ref, { ...META.get(ref), ...meta });
  return ref;
};

export const metaOf = (ref: ObjectRef): RefMeta => META.get(ref) ?? {};

const TYPE_ALIASES: Record<string, string> = {
  bigint: "int8",
  smallint: "int2",
  integer: "int4",
  int: "int4",
  real: "float4",
  float: "float8",
  "double precision": "float8",
  boolean: "bool",
  character: "bpchar",
  char: "bpchar",
  "character varying": "varchar",
  "char varying": "varchar",
  decimal: "numeric",
  dec: "numeric",
  "bit varying": "varbit",
  "timestamp without time zone": "timestamp",
  "timestamp with time zone": "timestamptz",
  "time without time zone": "time",
  "time with time zone": "timetz",
  serial: "int4",
  bigserial: "int8",
  smallserial: "int2",
};

export const canonicalTypeName = (name: string): string =>
  TYPE_ALIASES[name] ?? name;

const POLYMORPHIC = new Set([
  "any",
  "anyarray",
  "anycompatible",
  "anycompatiblearray",
  "anycompatiblenonarray",
  "anycompatiblemultirange",
  "anycompatiblerange",
  "anyelement",
  "anyenum",
  "anymultirange",
  "anynonarray",
  "anyrange",
]);

const unquoteOrFold = (part: string): string => {
  const trimmed = part.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replaceAll('""', '"');
  }
  return trimmed.toLowerCase().replace(/\s+/gu, " ");
};

/** Strip a top-level `(typmod)` that sits outside quotes. */
const stripTypmod = (value: string): string => {
  let inQuotes = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && char === "(") {
      const close = value.indexOf(")", index);
      return `${value.slice(0, index)}${close >= 0 ? value.slice(close + 1) : ""}`.trim();
    }
  }
  return value;
};

/** Parse one SQL type spelling (`numeric(10,2)`, `public."My Type"[]`). */
export const parseTypeText = (text: string): TypeKey | null => {
  let value = text.trim().replace(/^variadic\s+/iu, "");
  if (value.length === 0 || value.toLowerCase() === "unknown") {
    return null;
  }
  let array = false;
  const arrayMatch = value.match(/(\s+array)?(\s*\[\d*\])*$/iu);
  if (arrayMatch && arrayMatch[0].length > 0) {
    array = true;
    value = value.slice(0, value.length - arrayMatch[0].length);
  }
  value = stripTypmod(value);
  const parts = splitTopLevel(value, ".").map(unquoteOrFold);
  const name = parts.at(-1);
  if (!name) {
    return null;
  }
  const schema = parts.length > 1 ? parts.at(-2) : undefined;
  return { schema, name: canonicalTypeName(name), array };
};

/** Parse a `(t1,t2,...)` signature into types; null when not a signature. */
export const parseSignatureTypes = (
  signature: string | undefined,
): { types: (TypeKey | null)[]; variadic: boolean } | null => {
  if (!signature) {
    return null;
  }
  const trimmed = signature.trim();
  if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) {
    return null;
  }
  const body = trimmed.slice(1, -1).trim();
  if (body.length === 0) {
    return { types: [], variadic: false };
  }
  const parts = splitTopLevel(body, ",");
  const variadic = /^\s*variadic\s+/iu.test(parts.at(-1) ?? "");
  return { types: parts.map(parseTypeText), variadic };
};

export const paramsFromSignature = (
  signature: string | undefined,
): Params | undefined => {
  const parsed = parseSignatureTypes(signature);
  if (!parsed) {
    return undefined;
  }
  const count = parsed.types.length;
  // A signature string cannot say which parameters have defaults.
  return {
    types: parsed.types,
    minArgs: 0,
    maxArgs: parsed.variadic ? Number.POSITIVE_INFINITY : count,
    variadic: parsed.variadic,
  };
};

export const typeKeysMatch = (
  wanted: TypeKey | null,
  declared: TypeKey | null,
): boolean => {
  if (!wanted || !declared) {
    return true;
  }
  if (
    POLYMORPHIC.has(declared.name) &&
    (declared.schema === "pg_catalog" || declared.schema === undefined)
  ) {
    return true;
  }
  if (wanted.array !== declared.array) {
    return false;
  }
  if (
    wanted.schema !== undefined &&
    declared.schema !== undefined &&
    wanted.schema !== declared.schema
  ) {
    return false;
  }
  return canonicalTypeName(wanted.name) === canonicalTypeName(declared.name);
};

/** Identity of a routine: its input types, variadic folded to the array type. */
export const paramsIdentity = (params: Params): string =>
  params.types
    .map((type) =>
      type
        ? `${type.schema === "pg_catalog" ? "" : (type.schema ?? "")}.${canonicalTypeName(type.name)}${type.array ? "[]" : ""}`
        : "?",
    )
    .join(",");
