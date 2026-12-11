import type { Pool } from "pg";
import type { Diagnostic } from "../core/diagnostic.ts";
import { encodeId, type FactKind, type StableId } from "../core/stable-id.ts";
import type { Action, ActionChange } from "../plan/plan.ts";
import { ShadowLoadError } from "./load-sql-files.ts";
import type { SchemaExportResult } from "./schema-export.ts";
import {
  planSchemaFiles,
  type PlanSchemaFilesOptions,
  SchemaFrontendError,
  type SchemaFrontendErrorCode,
} from "./schema-plan.ts";

export const EXPORT_ROUNDTRIP_ISSUE_URL =
  "https://github.com/supabase/pg-toolbelt/issues/new?labels=export-roundtrip";

/** Shadow-load options only: the profile, its resolve options, the manifest
 *  and the source extract all come from the export itself. */
export type VerifyExportRoundTripOptions = Omit<
  PlanSchemaFilesOptions,
  | "profile"
  | "resolveOptions"
  | "manifest"
  | "scope"
  | "redactSecrets"
  | "targetExtract"
  | "allowEmptyInput"
  | "skipClusterDdl"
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
}

export interface ExportRoundTripLoadFailure {
  file?: string;
  /** Compacted text of the failing statement. */
  statement?: string;
  line?: number;
  message: string;
  sqlstate?: string;
}

/** Why the check could not run. None of these says anything about the export. */
export type ExportRoundTripSkipCode =
  | Exclude<SchemaFrontendErrorCode, "empty_input" | "cluster_ddl">
  | "shadow_missing_extension"
  | "shadow_unusable";

export interface ExportRoundTripResult {
  status: "match" | "mismatch" | "load_failure" | "skipped";
  ok: boolean;
  differences: ExportRoundTripDifference[];
  loadFailure?: ExportRoundTripLoadFailure;
  skipped?: { code: ExportRoundTripSkipCode; reason: string };
  /** Unmodeled objects the reload has and the source lacks. Reported, never
   *  counted as a mismatch: unmodeled kinds are outside the export contract. */
  driftDiagnostics: Diagnostic[];
}

/**
 * Reload `exportResult.files` into `shadow` and plan them against `source`
 * with the export's own profile, resolve options and manifest. An empty plan
 * means `load(export(db)) == db` held. Reuses the export's extract of the
 * source, so the source must not have been written to since the export. Only
 * reports; the caller decides whether a mismatch warns or fails. Does not end
 * either pool.
 */
export async function verifyExportRoundTrip(
  source: Pool,
  shadow: Pool,
  exportResult: SchemaExportResult,
  options: VerifyExportRoundTripOptions = {},
): Promise<ExportRoundTripResult> {
  let planned;
  try {
    planned = await planSchemaFiles(source, shadow, exportResult.files, {
      ...options,
      ...exportResult.profileInputs,
      manifest: exportResult.manifest,
      targetExtract: exportResult.sourceExtract,
      // a baseline can subtract the whole source; nothing is applied here
      allowEmptyInput: true,
      skipClusterDdl: false,
    });
  } catch (error) {
    if (error instanceof SchemaFrontendError) {
      if (error.code === "cluster_ddl") {
        // the export put cluster DDL in a database-scope export
        return loadFailed({ message: error.message });
      }
      if (error.code === "empty_input") throw error;
      return skipped(error.code, error.message);
    }
    if (error instanceof ShadowLoadError) {
      const failures = toLoadFailures(error);
      if (failures.length === 0) {
        return skipped("shadow_unusable", error.message);
      }
      const missing = await missingExtensionFailure(shadow, failures);
      if (missing !== undefined) {
        return skipped(
          "shadow_missing_extension",
          `the shadow cannot create an extension the source has: ${missing.message}`,
        );
      }
      return loadFailed(failures[0]!);
    }
    throw error;
  }
  const differences = groupDifferences(planned.plan.actions);
  return {
    status: differences.length === 0 ? "match" : "mismatch",
    ok: differences.length === 0,
    differences,
    driftDiagnostics: planned.driftDiagnostics,
  };
}

function skipped(
  code: ExportRoundTripSkipCode,
  reason: string,
): ExportRoundTripResult {
  return {
    status: "skipped",
    ok: false,
    differences: [],
    skipped: { code, reason },
    driftDiagnostics: [],
  };
}

function loadFailed(
  loadFailure: ExportRoundTripLoadFailure,
): ExportRoundTripResult {
  return {
    status: "load_failure",
    ok: false,
    differences: [],
    loadFailure,
    driftDiagnostics: [],
  };
}

const CREATE_EXTENSION =
  /^\s*CREATE\s+EXTENSION\s+(?:IF\s+NOT\s+EXISTS\s+)?("(?:[^"]|"")+"|[^\s;]+)/i;

/** A CREATE EXTENSION that failed because the shadow server does not ship the
 *  extension. PG 15+ raises 0A000 for that, older majors 58P01; 0A000 also
 *  covers other refusals (a wrong SCHEMA), so the shadow's catalog decides. */
async function missingExtensionFailure(
  shadow: Pool,
  failures: ExportRoundTripLoadFailure[],
): Promise<ExportRoundTripLoadFailure | undefined> {
  const candidates = failures.flatMap((failure) => {
    if (failure.sqlstate !== "0A000" && failure.sqlstate !== "58P01") {
      return [];
    }
    const quoted = CREATE_EXTENSION.exec(failure.statement ?? "")?.[1];
    if (quoted === undefined) return [];
    const name = quoted.startsWith('"')
      ? quoted.slice(1, -1).replaceAll('""', '"')
      : quoted.toLowerCase();
    return [{ failure, name }];
  });
  if (candidates.length === 0) return undefined;
  const { rows } = await shadow.query<{ name: string }>(
    "SELECT name FROM pg_catalog.pg_available_extensions WHERE name = ANY($1::text[])",
    [candidates.map((c) => c.name)],
  );
  const available = new Set(rows.map((r) => r.name));
  return candidates.find((c) => !available.has(c.name))?.failure;
}

/** Every failing statement of a load, in load order; empty when the load
 *  failed for a reason that is not a statement of the export (e.g. a
 *  non-empty shadow). */
function toLoadFailures(error: ShadowLoadError): ExportRoundTripLoadFailure[] {
  const errors = error.details.filter((d) => d.severity === "error");
  const str = (v: unknown): string | undefined =>
    typeof v === "string" ? v : undefined;
  const stuck = errors.filter((d) => d.code === "stuck_statement");
  if (stuck.length === 0) {
    return errors.length === 0 ? [] : [{ message: errors[0]!.message }];
  }
  return stuck.map((d) => {
    const ctx = (d.context ?? {}) as {
      file?: unknown;
      line?: unknown;
      excerpt?: unknown;
      error?: unknown;
      sqlstate?: unknown;
    };
    const file = str(ctx.file);
    const statement = str(ctx.excerpt);
    const sqlstate = str(ctx.sqlstate);
    return {
      ...(file !== undefined ? { file } : {}),
      ...(statement !== undefined ? { statement } : {}),
      ...(typeof ctx.line === "number" ? { line: ctx.line } : {}),
      message: str(ctx.error) ?? d.message,
      ...(sqlstate !== undefined ? { sqlstate } : {}),
    };
  });
}

function groupDifferences(
  actions: readonly Action[],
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
      };
      byId.set(key, diff);
    }
    if (!diff.verbs.includes(action.verb)) diff.verbs.push(action.verb);
    if (action.change !== undefined) diff.changes.push(action.change);
  }
  return [...byId.values()];
}

export interface RenderExportRoundTripWarningOptions {
  /** How the user refers to the exported files. Default: "the export directory". */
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
  const filesLabel = options.filesLabel ?? "the export directory";
  if (result.status === "match") return undefined;
  if (result.status === "skipped") {
    return `Note: export round-trip check skipped: ${result.skipped?.reason ?? "unknown reason"}`;
  }
  const lines: string[] = [];
  if (result.status === "load_failure") {
    const f = result.loadFailure;
    lines.push(
      "Warning: the exported schema could not be reloaded.",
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
  }
  const subject =
    result.status === "load_failure"
      ? "the failing statement"
      : "these objects";
  lines.push(
    `Your database was not changed, but ${filesLabel} may produce an unexpected migration on the next plan.`,
    "",
    "Help us fix it: open an issue at",
    `  ${EXPORT_ROUNDTRIP_ISSUE_URL}`,
    `with this output and ${options.versionHint ?? "your pg-delta version"}, and attach the files`,
    `in ${filesLabel} that define ${subject}, after removing anything sensitive.`,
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
