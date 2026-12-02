/**
 * Export round-trip check: reload an export into a fresh shadow and plan it
 * against the database it came from, with the export's own profile and
 * manifest. An empty plan means `load(export(db)) == db` held for this
 * database. The library only reports; the caller decides whether a mismatch
 * warns or fails.
 */
import type { Pool } from "pg";
import type { Diagnostic } from "../core/diagnostic.ts";
import type { FactBase } from "../core/fact.ts";
import { encodeId, type FactKind, type StableId } from "../core/stable-id.ts";
import type { Action, ActionChange } from "../plan/plan.ts";
import { ShadowLoadError } from "./load-sql-files.ts";
import type { SchemaExportResult } from "./schema-export.ts";
import {
  planSchemaFiles,
  type PlanSchemaFilesOptions,
  SchemaFrontendError,
} from "./schema-plan.ts";

export const EXPORT_ROUNDTRIP_ISSUE_URL =
  "https://github.com/supabase/pg-toolbelt/issues/new?labels=export-roundtrip";

export type VerifyExportRoundTripOptions = Omit<
  PlanSchemaFilesOptions,
  | "manifest"
  | "scope"
  | "redactSecrets"
  | "targetExtract"
  | "renames"
  | "acceptRenames"
  | "onShadowLoadError"
>;

/** One object the reload does not reproduce, grouped from the plan's action
 *  subjects. The plan runs source -> reloaded export, so `drop` means the
 *  object is missing after reload and `create` means the reload added it. */
export interface ExportRoundTripDifference {
  id: StableId;
  kind: FactKind;
  verbs: Action["verb"][];
  changes: ActionChange[];
  /** Relations to pass to `pg_dump -t` to reproduce this object, found in the
   *  source: the owning relation plus its partition / inheritance parents. */
  relations: { schema: string; name: string }[];
}

export interface ExportRoundTripLoadFailure {
  file?: string;
  /** Compacted text of the failing statement. */
  statement?: string;
  line?: number;
  message: string;
  sqlstate?: string;
}

export interface ExportRoundTripResult {
  /** `skipped`: the check could not run (shadow unusable, missing extension,
   *  same database as the source, …). It says nothing about the export. */
  status: "match" | "mismatch" | "load_failure" | "skipped";
  ok: boolean;
  differences: ExportRoundTripDifference[];
  loadFailure?: ExportRoundTripLoadFailure;
  skipped?: { reason: string };
  /** Unmodeled objects the reload has and the source lacks. Reported, never
   *  counted as a mismatch: unmodeled kinds are outside the export contract. */
  driftDiagnostics: Diagnostic[];
}

/**
 * Reload `exportResult.files` into `shadow` and plan them against `source`.
 * Reuses the export's extract of the source, so the source must not have been
 * written to since the export. Does not end either pool.
 */
export async function verifyExportRoundTrip(
  source: Pool,
  shadow: Pool,
  exportResult: SchemaExportResult,
  options: VerifyExportRoundTripOptions,
): Promise<ExportRoundTripResult> {
  let planned;
  try {
    planned = await planSchemaFiles(source, shadow, exportResult.files, {
      ...options,
      manifest: exportResult.manifest,
      targetExtract: exportResult.sourceExtract,
    });
  } catch (error) {
    if (error instanceof SchemaFrontendError) {
      return skipped(error.message);
    }
    if (error instanceof ShadowLoadError) {
      const loadFailure = toLoadFailure(error);
      return loadFailure === undefined
        ? skipped(error.message)
        : {
            status: "load_failure",
            ok: false,
            differences: [],
            loadFailure,
            driftDiagnostics: [],
          };
    }
    throw error;
  }
  const differences = groupDifferences(
    planned.plan.actions,
    exportResult.sourceExtract.factBase,
  );
  return {
    status: differences.length === 0 ? "match" : "mismatch",
    ok: differences.length === 0,
    differences,
    driftDiagnostics: planned.driftDiagnostics,
  };
}

function skipped(reason: string): ExportRoundTripResult {
  return {
    status: "skipped",
    ok: false,
    differences: [],
    skipped: { reason },
    driftDiagnostics: [],
  };
}

/** The first failing statement of a load, or undefined when the load failed
 *  for a reason that is not a statement of the export (e.g. a non-empty
 *  shadow). */
function toLoadFailure(
  error: ShadowLoadError,
): ExportRoundTripLoadFailure | undefined {
  const errors = error.details.filter((d) => d.severity === "error");
  if (errors.length === 0) return undefined;
  const stuck = errors.find((d) => d.code === "stuck_statement");
  const ctx = (stuck?.context ?? {}) as {
    file?: unknown;
    line?: unknown;
    excerpt?: unknown;
    error?: unknown;
    sqlstate?: unknown;
  };
  const str = (v: unknown): string | undefined =>
    typeof v === "string" ? v : undefined;
  const file = str(ctx.file);
  const statement = str(ctx.excerpt);
  const sqlstate = str(ctx.sqlstate);
  return {
    ...(file !== undefined ? { file } : {}),
    ...(statement !== undefined ? { statement } : {}),
    ...(typeof ctx.line === "number" ? { line: ctx.line } : {}),
    message: str(ctx.error) ?? errors[0]!.message,
    ...(sqlstate !== undefined ? { sqlstate } : {}),
  };
}

function groupDifferences(
  actions: readonly Action[],
  sourceFb: FactBase,
): ExportRoundTripDifference[] {
  const byId = new Map<string, ExportRoundTripDifference>();
  for (const action of actions) {
    const key = encodeId(action.subject);
    let diff = byId.get(key);
    if (diff === undefined) {
      diff = {
        id: action.subject,
        kind: action.subject.kind,
        verbs: [],
        changes: [],
        relations: relationsOf(action.subject, sourceFb),
      };
      byId.set(key, diff);
    }
    if (!diff.verbs.includes(action.verb)) diff.verbs.push(action.verb);
    if (action.change !== undefined) diff.changes.push(action.change);
  }
  return [...byId.values()];
}

const RELATION_KINDS = new Set<FactKind>([
  "table",
  "view",
  "materializedView",
  "foreignTable",
  "sequence",
]);
const SUB_ENTITY_KINDS = new Set<FactKind>([
  "column",
  "constraint",
  "trigger",
  "rule",
  "policy",
  "default",
]);

function relationsOf(
  id: StableId,
  sourceFb: FactBase,
): { schema: string; name: string }[] {
  const out = new Map<string, { schema: string; name: string }>();
  const addRelation = (schema: string, name: string): void => {
    const key = encodeId({ kind: "table", schema, name });
    if (out.has(key)) return;
    out.set(key, { schema, name });
    // a partition or inheritance child does not load without its parents
    const payload = sourceFb.get({ kind: "table", schema, name })?.payload as
      | {
          parentTable?: { schema: string; name: string } | null;
          inheritsAlso?: { schema: string; name: string }[];
        }
      | undefined;
    for (const parent of [
      ...(payload?.parentTable ? [payload.parentTable] : []),
      ...(payload?.inheritsAlso ?? []),
    ]) {
      addRelation(parent.schema, parent.name);
    }
  };
  const visit = (cur: StableId): void => {
    if ("target" in cur) return visit(cur.target);
    if (RELATION_KINDS.has(cur.kind) && "schema" in cur && "name" in cur) {
      return addRelation(cur.schema, cur.name);
    }
    if (SUB_ENTITY_KINDS.has(cur.kind) && "table" in cur) {
      return addRelation(cur.schema, cur.table);
    }
    const parent = sourceFb.get(cur)?.parent;
    if (parent !== undefined) visit(parent);
  };
  visit(id);
  return [...out.values()];
}

const ROLE_KINDS = new Set<FactKind>([
  "role",
  "membership",
  "defaultPrivilege",
]);

export interface RenderExportRoundTripWarningOptions {
  /** How the user refers to the exported files. Default: "the exported files". */
  filesLabel?: string;
  /** What to attach to identify the tool version. Default: "your pg-delta version". */
  versionHint?: string;
  /** A last line telling the user how to turn the check off, if any. */
  skipHint?: string;
}

/**
 * The user-facing warning for a round-trip result, or undefined when the
 * export reproduced the database. A skipped check renders one notice line.
 */
export function renderExportRoundTripWarning(
  result: ExportRoundTripResult,
  options: RenderExportRoundTripWarningOptions = {},
): string | undefined {
  const filesLabel = options.filesLabel ?? "the exported files";
  if (result.status === "match") return undefined;
  if (result.status === "skipped") {
    return `Note: export round-trip check skipped: ${result.skipped?.reason ?? "unknown reason"}`;
  }
  const lines: string[] = [];
  let relations: { schema: string; name: string }[] = [];
  let needsRoles = false;
  // a difference with no owning relation (function, schema, default privilege, …)
  // is only in a full schema dump; `-t` would leave it out
  let needsFullDump = result.status === "load_failure";
  if (result.status === "load_failure") {
    const f = result.loadFailure;
    lines.push(
      "Warning: the exported schema could not be reloaded (pg-delta export bug).",
      `Loading ${filesLabel} into a fresh shadow failed${f?.file !== undefined ? ` in ${f.file}${f.line !== undefined ? `:${f.line}` : ""}` : ""}:`,
    );
    if (f?.statement !== undefined) lines.push(`  ${f.statement}`);
    lines.push(
      `  ERROR: ${f?.message ?? "unknown error"}${f?.sqlstate !== undefined ? ` (SQLSTATE ${f.sqlstate})` : ""}`,
    );
  } else {
    lines.push(
      "Warning: the exported schema does not reproduce your database (pg-delta export bug).",
      `Reloading ${filesLabel} into a fresh shadow produced ${result.differences.length} difference(s):`,
    );
    const rows = result.differences.map((d) => [
      d.kind,
      encodeId(d.id).slice(d.kind.length + 1),
      `(${describeDifference(d)})`,
    ]);
    const w0 = Math.max(...rows.map((r) => r[0]!.length));
    const w1 = Math.max(...rows.map((r) => r[1]!.length));
    for (const [kind, name, what] of rows) {
      lines.push(`  ${kind!.padEnd(w0)}  ${name!.padEnd(w1)}  ${what}`);
    }
    const seen = new Set<string>();
    for (const d of result.differences) {
      if (ROLE_KINDS.has(d.kind)) needsRoles = true;
      // a pure create is not in the source, so it has no relation to find;
      // the source objects behind it show up as their own differences
      const onlyCreated = d.verbs.length === 1 && d.verbs[0] === "create";
      if (
        d.relations.length === 0 &&
        !onlyCreated &&
        d.kind !== "role" &&
        d.kind !== "membership"
      ) {
        needsFullDump = true;
      }
      for (const r of d.relations) {
        const key = `${r.schema}.${r.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        relations.push(r);
      }
    }
    relations = relations.sort((a, b) =>
      `${a.schema}.${a.name}` < `${b.schema}.${b.name}` ? -1 : 1,
    );
  }
  const tables = needsFullDump
    ? ""
    : relations
        .map(
          (r) =>
            ` -t ${shellQuote(`${pgPattern(r.schema)}.${pgPattern(r.name)}`)}`,
        )
        .join("");
  lines.push(
    `Your database was not changed, but ${filesLabel} may produce an unexpected migration on the next plan.`,
    "",
    "Help us fix it:",
  );
  const dumpSchema = needsFullDump || relations.length > 0 || !needsRoles;
  if (dumpSchema) {
    lines.push(
      `  pg_dump --schema-only --no-owner${tables} "$DB_URL" > repro.sql`,
    );
  }
  if (needsRoles) {
    lines.push(
      `  pg_dumpall --roles-only --dbname "$DB_URL" ${dumpSchema ? ">>" : ">"} repro.sql`,
    );
  }
  lines.push(
    "  Remove any sensitive names, comments, or defaults from repro.sql, then attach it to",
    `  ${EXPORT_ROUNDTRIP_ISSUE_URL}`,
    `  with this output and ${options.versionHint ?? "your pg-delta version"}.`,
  );
  if (options.skipHint !== undefined) lines.push(options.skipHint);
  return lines.join("\n");
}

function describeDifference(d: ExportRoundTripDifference): string {
  const has = (v: Action["verb"]): boolean => d.verbs.includes(v);
  if (has("drop") && has("create")) return "recreated after reload";
  if (has("drop") && !has("alter")) return "missing after reload";
  if (has("create") && !has("alter")) return "added by reload";
  const changes = d.changes.map((c) => {
    switch (c.kind) {
      case "attribute":
        return `${c.name} differs`;
      case "owner":
        return `owner differs`;
      case "rename":
        return `renamed`;
      case "defaultPrivileges":
        return `default privileges differ`;
    }
  });
  return [...new Set(changes)].join(", ") || "differs after reload";
}

/** A psql pattern matching exactly this identifier. */
function pgPattern(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function shellQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}
