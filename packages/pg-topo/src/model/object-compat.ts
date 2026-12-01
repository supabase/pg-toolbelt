import type { ObjectRef } from "./types.ts";

export const isKindCompatible = (
  requiredKind: ObjectRef["kind"],
  providedKind: ObjectRef["kind"],
): boolean => {
  if (requiredKind === "table") {
    return (
      providedKind === "table" ||
      providedKind === "view" ||
      providedKind === "materialized_view"
    );
  }
  if (requiredKind === "function") {
    return (
      providedKind === "function" ||
      providedKind === "procedure" ||
      providedKind === "aggregate"
    );
  }
  if (requiredKind === "procedure") {
    return providedKind === "procedure" || providedKind === "function";
  }
  if (requiredKind === "type") {
    return (
      providedKind === "type" ||
      providedKind === "domain" ||
      providedKind === "table" ||
      providedKind === "view" ||
      providedKind === "materialized_view"
    );
  }
  return requiredKind === providedKind;
};
