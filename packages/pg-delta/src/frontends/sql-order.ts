/**
 * Statement-reordering assist for shadow loading (target-architecture §4.4.1).
 *
 * This is the OPT-IN enhancement layered above the parser-free core loader
 * ([`load-sql-files.ts`](./load-sql-files.ts)). It splits the user's SQL files
 * into one-statement units and topologically pre-sorts them via `@supabase/pg-topo`
 * so the loader's defer-and-retry rounds converge faster and deterministically.
 *
 * Trust posture (the whole reason this lives in its own subpath):
 * - The assist is **advisory**. Correctness comes from the split + the shadow's
 *   real Postgres rounds, never from trusting pg-topo's order (principle P1):
 *   the worst it can do is fail to build the shadow — a visible error BEFORE
 *   extraction — it can never corrupt the extracted desired state.
 * - The core lib and `loadSqlFiles` MUST stay parser-free / WASM-free. So
 *   `@supabase/pg-topo` is imported with a **guarded dynamic `import()`** and is
 *   declared an `optionalPeerDependency`. Merely importing the core never pulls
 *   the WASM parser; only calling into this subpath does.
 *
 * Structural guarantees (D4):
 * - exactly one statement per output `SqlFile`;
 * - a zero-padded ordinal `name` prefix (`0007__schema/users.sql`) so a
 *   caller that lex-sorts by name keeps topo order;
 * - every input statement preserved **exactly once** — including statements
 *   pg-topo classes as `UNKNOWN` and statements trapped in a cycle (pg-topo's
 *   `ordered` is a total order, so cycle members arrive at a best-effort
 *   position rather than being dropped);
 * - statement text carried **verbatim**;
 * - **deterministic** output for the same input.
 */
import type { AnalyzeOptions, ObjectRef, StatementId } from "@supabase/pg-topo";
import {
  findSessionSettingStatements,
  hasPersistentSessionSetting,
  findTransactionControl,
  joinStatements,
  type DeferredSqlFile,
  type SqlFile,
} from "./load-sql-files.ts";
import {
  compactSqlExcerpt,
  type LoadAssistFailure,
  type LoadAssistLocation,
} from "./load-assist.ts";
import { splitSqlStatements } from "./sql-format/format-utils.ts";

/** Provenance back to the authored source, so a caller can render
 *  `schema/users.sql:line:col` after stripping the ordinal name prefix. */
export interface StatementProvenance {
  /** The original `SqlFile.name` this statement came from. */
  filePath: string;
  /** Index of the statement within its original file (0-based). */
  statementIndex: number;
  /** Character offset (UTF-16 code units) of the statement in the original
   *  file content, when pg-topo resolves it (used for line:column rendering). */
  sourceOffset?: number;
}

/** A single-statement `SqlFile` carrying provenance. Assignable to `SqlFile`,
 *  so the array can be fed straight into `loadSqlFiles` — the loader reads only
 *  `name`/`sql` and is blind to the extra fields (and to whether input was
 *  sorted at all). */
export interface OrderedSqlFile extends SqlFile {
  provenance: StatementProvenance;
  /** pg-topo's class for this statement (e.g. `CREATE_TABLE`, `UNKNOWN`), when
   *  the analyzer produced one. Advisory metadata for lint only — the loader and
   *  the planner never read it, and consumers must tolerate its absence. */
  statementClass?: string;
  /** Set for GRANT / REVOKE ... ON ALL <kind> IN SCHEMA; absent on older pg-topo. */
  allInSchema?: true;
}

export interface OrderForShadowOptions {
  /** Objects the shadow already provides (e.g. extension-owned), passed through
   *  to pg-topo so they are not flagged as unresolved. Optional; the lowest-risk
   *  default is none — round-retry + diagnostics handle externals. */
  externalProviders?: ObjectRef[];
}

/**
 * A shadow-load cycle the assist statically detected (e.g. inline mutual FK).
 * Advisory only — the assist never decides correctness; this is annotation a
 * caller can attach to a real (Postgres-driven) stuck error (D6).
 */
export interface ShadowLoadCycle {
  /** The statements forming the cycle, in cycle order, mapped back to source. */
  members: StatementProvenance[];
  /** pg-topo object keys involved in the cycle (e.g. `table:public.a`), if any. */
  objectKeys: string[];
}

/** A pg-topo static-analysis diagnostic, mapped back to the original source.
 *  Surfaced for proactive authoring (`schema lint`) — advisory, never consulted
 *  on the apply path. */
export interface ShadowOrderDiagnostic {
  /** pg-topo diagnostic code (e.g. `UNKNOWN_STATEMENT_CLASS`, `CYCLE_DETECTED`). */
  code: string;
  message: string;
  /** Source location of the offending statement, when pg-topo provides one. */
  location?: StatementProvenance;
}

/** Result of analyzing files for shadow loading: the reordered single-statement
 *  files, any statically-detected shadow-load cycles, and the raw pg-topo
 *  diagnostics (for lint). */
export interface ShadowOrderResult {
  files: OrderedSqlFile[];
  cycles: ShadowLoadCycle[];
  diagnostics: ShadowOrderDiagnostic[];
}

/**
 * Thrown when the reordering assist is invoked but `@supabase/pg-topo` is not
 * installed. Carries the exact install command plus the escape hatch (call
 * `loadSqlFiles` directly for raw file-granular loading).
 */
export class ReorderUnavailableError extends Error {
  constructor(cause?: unknown) {
    super(
      "The statement reordering assist requires the optional peer " +
        "'@supabase/pg-topo', which is not installed. Install it with " +
        "`pnpm add @supabase/pg-topo` (or `bun add @supabase/pg-topo`), or call " +
        "`loadSqlFiles` directly to load SQL files at file granularity without " +
        "reordering.",
    );
    this.name = "ReorderUnavailableError";
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
  }
}

/**
 * Thrown by the convenience {@link orderForShadow} when `@supabase/pg-topo`
 * cannot parse one or more inputs. pg-topo returns an empty statement list for a
 * whole-content parse failure, so the offending file would silently vanish from
 * the ordered output. `orderForShadow` returns ONLY files (no diagnostics
 * channel), so a silent shrink would leave a library caller building an
 * INCOMPLETE desired state — and destructive drops when it diffs. Throwing keeps
 * the invariant that no caller can receive a silently-shrunk file set; a caller
 * that prefers graceful degradation (the CLI's fall-back-to-raw path) calls
 * {@link analyzeForShadow} directly and inspects its diagnostics instead.
 */
export class ReorderParseError extends Error {
  /** The PARSE_ERROR / DISCOVERY_ERROR diagnostics that caused the shrink. */
  readonly diagnostics: ShadowOrderDiagnostic[];
  constructor(diagnostics: ShadowOrderDiagnostic[]) {
    const locations = [
      ...new Set(
        diagnostics
          .map((d) => d.location?.filePath)
          .filter((f): f is string => f !== undefined),
      ),
    ];
    super(
      `The statement reordering assist could not parse ${diagnostics.length} ` +
        `input(s)${locations.length > 0 ? ` (${locations.join(", ")})` : ""} — ` +
        `reordering would silently drop them and shrink the desired state. Fix the ` +
        `SQL, or call analyzeForShadow(...) and inspect its diagnostics to degrade ` +
        `to raw file loading (loadSqlFiles) instead.`,
    );
    this.name = "ReorderParseError";
    this.diagnostics = diagnostics;
  }
}

type PgTopoModule = typeof import("@supabase/pg-topo");

/** The dynamic importer, behind an indirection so tests can simulate the
 *  pg-topo-absent path without uninstalling the workspace dependency. */
let importPgTopo: () => Promise<PgTopoModule> = () =>
  import("@supabase/pg-topo");

/**
 * @internal Test-only seam. Pass an importer that rejects/throws to exercise the
 * degradation path; pass `null` to restore the real dynamic `import()`.
 */
export function __setPgTopoImporterForTests(
  importer: (() => Promise<PgTopoModule>) | null,
): void {
  importPgTopo = importer ?? (() => import("@supabase/pg-topo"));
}

async function loadPgTopo(): Promise<PgTopoModule> {
  try {
    return await importPgTopo();
  } catch (cause) {
    throw new ReorderUnavailableError(cause);
  }
}

/**
 * Resolve whether the reordering assist can run (i.e. `@supabase/pg-topo` is
 * importable). Lets a caller that prefers silent fallback probe instead of
 * catching `ReorderUnavailableError`.
 */
export async function canReorder(): Promise<boolean> {
  try {
    await loadPgTopo();
    return true;
  } catch {
    return false;
  }
}

/**
 * Analyze `files` for shadow loading: split them into one-statement units,
 * topologically pre-sort them, and surface any statically-detected shadow-load
 * cycles. Returns the reordered single-statement `OrderedSqlFile`s (each with a
 * zero-padded ordinal `name` prefix and provenance) plus the cycles.
 *
 * Both outputs are advisory — Postgres still elaborates the shadow (P1). The
 * cycles let a caller annotate a real (Postgres-driven) stuck load (D6).
 *
 * @throws {ReorderUnavailableError} when `@supabase/pg-topo` is not installed.
 */
export async function analyzeForShadow(
  files: SqlFile[],
  options: OrderForShadowOptions = {},
): Promise<ShadowOrderResult> {
  if (files.length === 0) {
    return { files: [], cycles: [], diagnostics: [] };
  }

  const { analyzeAndSort } = await loadPgTopo();

  // pg-topo addresses each input by a synthetic `<input:i>` path; map back to
  // the original SqlFile name for provenance.
  const sql = files.map((f) => f.sql);
  const analyzeOptions: AnalyzeOptions | undefined =
    options.externalProviders === undefined
      ? undefined
      : { externalProviders: options.externalProviders };
  const { ordered, diagnostics, graph } = await analyzeAndSort(
    sql,
    analyzeOptions,
  );

  const toProvenance = (id: StatementId): StatementProvenance => {
    const inputIndex = parseInputIndex(id.filePath);
    const originalName =
      inputIndex !== null && inputIndex < files.length
        ? (files[inputIndex] as SqlFile).name
        : id.filePath;
    return {
      filePath: originalName,
      statementIndex: id.statementIndex,
      // omit `sourceOffset` when pg-topo did not resolve it (exactOptionalPropertyTypes)
      ...(id.sourceOffset === undefined
        ? {}
        : { sourceOffset: id.sourceOffset }),
    };
  };

  // zero-pad ordinals so a caller that lex-sorts by name keeps topo order
  // past 9 / 99 statements. `ordered` is already a total order.
  const width = String(Math.max(ordered.length - 1, 0)).length;
  const orderedFiles: OrderedSqlFile[] = ordered.map((node, index) => {
    const provenance = toProvenance(node.id);
    const ordinal = String(index).padStart(width, "0");
    return {
      name: `${ordinal}__${provenance.filePath}`,
      sql: node.sql,
      provenance,
      // carried for `schema lint`'s `_custom/` modeled-kind rule; omitted when
      // pg-topo produced no class (exactOptionalPropertyTypes)
      ...(node.statementClass === undefined
        ? {}
        : { statementClass: node.statementClass }),
      ...(node.privilege?.allInSchema === true ? { allInSchema: true } : {}),
    };
  });

  // map pg-topo's cycle groups (statement ids, in cycle order) to provenance,
  // pulling the object keys from the matching CYCLE_DETECTED diagnostic.
  const cycleDiagnostics = diagnostics.filter(
    (d) => d.code === "CYCLE_DETECTED",
  );
  const cycles: ShadowLoadCycle[] = graph.cycleGroups.map((group) => {
    const head = group[0];
    const diagnostic = cycleDiagnostics.find(
      (d) =>
        d.statementId !== undefined &&
        head !== undefined &&
        d.statementId.filePath === head.filePath &&
        d.statementId.statementIndex === head.statementIndex,
    );
    const objectKeys = diagnostic?.details?.["cycleObjectKeys"];
    return {
      members: group.map(toProvenance),
      objectKeys: Array.isArray(objectKeys)
        ? objectKeys.filter((k): k is string => typeof k === "string")
        : [],
    };
  });

  // map every pg-topo diagnostic back to source for `schema lint`.
  const orderDiagnostics: ShadowOrderDiagnostic[] = diagnostics.map((d) => ({
    code: d.code,
    message: d.message.replace(
      /<input:(\d+)>/g,
      (match, index: string) => files[Number(index)]?.name ?? match,
    ),
    ...(d.statementId === undefined
      ? {}
      : { location: toProvenance(d.statementId) }),
  }));

  return { files: orderedFiles, cycles, diagnostics: orderDiagnostics };
}

/**
 * Split `files` into one-statement units and topologically pre-sort them for
 * shadow loading. Returns single-statement `OrderedSqlFile`s in topo order, each
 * with a zero-padded ordinal `name` prefix and provenance back to the source.
 *
 * Thin wrapper over {@link analyzeForShadow} for callers that only need the
 * files (the statically-detected cycles are discarded).
 *
 * @throws {ReorderUnavailableError} when `@supabase/pg-topo` is not installed.
 */
export async function orderForShadow(
  files: SqlFile[],
  options: OrderForShadowOptions = {},
): Promise<OrderedSqlFile[]> {
  const result = await analyzeForShadow(files, options);
  // A whole-content parse failure yields no statements, so the input vanishes
  // from `result.files`. This convenience wrapper has no diagnostics channel, so
  // it must refuse rather than hand back a silently-shrunk set (the same codes
  // the CLI degrade-to-raw path keys on in schema-plan.ts).
  const parseErrors = result.diagnostics.filter(
    (d) => d.code === "PARSE_ERROR" || d.code === "DISCOVERY_ERROR",
  );
  if (parseErrors.length > 0) {
    throw new ReorderParseError(parseErrors);
  }
  return result.files;
}

/** Plan warnings for the ordering edges pg-topo skipped; `schema lint` reports the same diagnostics. */
export function skippedEdgeWarnings(
  diagnostics: readonly ShadowOrderDiagnostic[],
): string[] {
  return diagnostics
    .filter((d) => d.code === "CYCLE_EDGE_SKIPPED")
    .map((d) => `pg-topo [CYCLE_EDGE_SKIPPED] ${d.message}`);
}

/** Parse the `i` out of pg-topo's synthetic `<input:i>` file path. */
function parseInputIndex(filePath: string): number | null {
  const match = /^<input:(\d+)>$/.exec(filePath);
  return match ? Number.parseInt(match[1] as string, 10) : null;
}

/** pg-topo classes that need relations to exist (and can poison a session). */
export const LATE_KIND_CLASSES: ReadonlySet<string> = new Set([
  "CREATE_POLICY",
  "ALTER_PUBLICATION",
  "CREATE_SUBSCRIPTION",
  "ALTER_SUBSCRIPTION",
]);

export function isLateKindClass(statementClass: string | undefined): boolean {
  return statementClass !== undefined && LATE_KIND_CLASSES.has(statementClass);
}

/** Within the late band, policies before publication/subscription DDL. */
function lateKindRank(statementClass: string | undefined): number {
  if (!isLateKindClass(statementClass)) return 0;
  if (statementClass === "CREATE_POLICY") return 1;
  return 2;
}

export function classesByFileFromAnalyzed(
  analyzed: ShadowOrderResult,
): Map<string, string[]> {
  const byFile = new Map<string, string[]>();
  for (const file of analyzed.files) {
    const path = file.provenance.filePath;
    const list = byFile.get(path) ?? [];
    if (file.statementClass !== undefined) {
      list.push(file.statementClass);
    }
    byFile.set(path, list);
  }
  return byFile;
}

function filenameLateHint(name: string): boolean {
  const base = (name.split(/[\\/]/).pop() ?? "").toLowerCase();
  return base === "publications.sql" || base === "subscriptions.sql";
}

function fileIsLate(
  name: string,
  classesByFile: ReadonlyMap<string, readonly string[]>,
  filenameFallback: boolean,
): boolean {
  const classes = classesByFile.get(name) ?? [];
  const classified = classes.filter((c) => c !== "UNKNOWN");
  if (classified.length > 0) {
    return classified.every((c) => isLateKindClass(c));
  }
  return filenameFallback && filenameLateHint(name);
}

/** Stable two-band sort: late-kind-only files last. */
export function preorderFilesByKind(
  files: SqlFile[],
  classesByFile: ReadonlyMap<string, readonly string[]>,
  options: { filenameFallback?: boolean } = {},
): SqlFile[] {
  const filenameFallback = options.filenameFallback === true;
  return files
    .map((file, index) => ({ file, index }))
    .sort((a, b) => {
      const lateA = fileIsLate(a.file.name, classesByFile, filenameFallback);
      const lateB = fileIsLate(b.file.name, classesByFile, filenameFallback);
      if (lateA !== lateB) {
        return lateA ? 1 : -1;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.file);
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().replace(/;$/, "");
}

function lineOfUnit(
  originalSql: string | undefined,
  unit: OrderedSqlFile,
): number | undefined {
  if (originalSql === undefined) return undefined;
  if (unit.provenance.sourceOffset !== undefined) {
    return originalSql.slice(0, unit.provenance.sourceOffset).split("\n")
      .length;
  }
  const idx = originalSql.indexOf(unit.sql.trim());
  if (idx < 0) return undefined;
  return originalSql.slice(0, idx).split("\n").length;
}

function locationOfUnit(
  unit: OrderedSqlFile,
  originalSqlByName: ReadonlyMap<string, string>,
): LoadAssistLocation {
  const file = unit.provenance.filePath;
  const line = lineOfUnit(originalSqlByName.get(file), unit);
  const excerpt = compactSqlExcerpt(unit.sql);
  return line === undefined ? { file, excerpt } : { file, line, excerpt };
}

function matchFailedUnit(
  analyzed: ShadowOrderResult,
  failure: LoadAssistFailure,
  originalSql: string | undefined,
): OrderedSqlFile | undefined {
  const units = analyzed.files.filter(
    (file) => file.provenance.filePath === failure.file,
  );
  if (units.length === 0) return undefined;
  if (failure.excerpt !== undefined) {
    const needle = normalizeSql(failure.excerpt.replace(/…$/, ""));
    const hit = units.find((unit) => {
      const hay = normalizeSql(unit.sql);
      return hay.includes(needle) || needle.includes(hay);
    });
    if (hit !== undefined) return hit;
  }
  if (failure.line !== undefined) {
    const hit = units.find(
      (unit) => lineOfUnit(originalSql, unit) === failure.line,
    );
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** Point a stuck statement at the topo statement that should run before it. */
export function attachReorderPredecessors(
  failures: readonly LoadAssistFailure[],
  analyzed: ShadowOrderResult,
  originalSqlByName: ReadonlyMap<string, string>,
): LoadAssistFailure[] {
  return failures.map((failure) => {
    const unit = matchFailedUnit(
      analyzed,
      failure,
      originalSqlByName.get(failure.file),
    );
    if (unit === undefined) return failure;
    const index = analyzed.files.indexOf(unit);
    if (index <= 0) return failure;
    const sameFileBefore = analyzed.files
      .slice(0, index)
      .filter((file) => file.provenance.filePath === unit.provenance.filePath);
    const predecessor = sameFileBefore.at(-1) ?? analyzed.files[index - 1];
    if (predecessor === undefined) return failure;
    return {
      ...failure,
      after: locationOfUnit(predecessor, originalSqlByName),
    };
  });
}

/** Split one file (or a fallback remainder) into statement units, late-kind last. */
export function splitAndReorderFile(
  file: SqlFile,
  analyzed: ShadowOrderResult,
): SqlFile[] {
  const remainderStmts = splitSqlStatements(file.sql);
  const remainderUnits = new Set(
    remainderStmts.map((stmt) => normalizeSql(stmt)),
  );
  const stmts = analyzed.files
    .filter((f) => f.provenance.filePath === file.name)
    .filter((f) => remainderUnits.has(normalizeSql(f.sql)))
    .sort((a, b) => a.provenance.statementIndex - b.provenance.statementIndex);
  if (stmts.length === 0 || stmts.length !== remainderStmts.length) {
    return [file];
  }
  const ordered = [...stmts].sort((a, b) => {
    const rankA = lateKindRank(a.statementClass);
    const rankB = lateKindRank(b.statementClass);
    if (rankA !== rankB) {
      return rankA - rankB;
    }
    return a.provenance.statementIndex - b.provenance.statementIndex;
  });
  return ordered.map((stmt) => ({
    name: `${file.name}#${stmt.provenance.statementIndex}`,
    sql: stmt.sql,
  }));
}

export interface DeferredPrivileges {
  files: SqlFile[];
  deferred: DeferredSqlFile[];
}

const PRIVILEGE_CLASSES: ReadonlySet<string> = new Set(["GRANT", "REVOKE"]);

/**
 * Lift object-privilege statements out of `files` into single-statement units in
 * pg-topo's global order, so a load can apply them after everything else.
 */
export function deferPrivilegeStatements(
  files: SqlFile[],
  analyzed: ShadowOrderResult,
): DeferredPrivileges {
  if (files.some((file) => hasPersistentSessionSetting(file.sql))) {
    return { files, deferred: [] };
  }
  const unparsed = new Set(
    analyzed.diagnostics
      .filter((d) => d.code === "PARSE_ERROR" || d.code === "DISCOVERY_ERROR")
      .map((d) => d.location?.filePath),
  );
  if (unparsed.has(undefined)) return { files, deferred: [] };
  const plans = files.map((file) => {
    const units = analyzed.files
      .filter((unit) => unit.provenance.filePath === file.name)
      .sort(
        (a, b) => a.provenance.statementIndex - b.provenance.statementIndex,
      );
    const privileges = units.filter(
      (unit) =>
        unit.statementClass !== undefined &&
        PRIVILEGE_CLASSES.has(unit.statementClass),
    );
    const stmts = splitSqlStatements(file.sql);
    const mismatch =
      units.length !== stmts.length ||
      units.some(
        (unit, i) =>
          normalizeSql(unit.sql) !== normalizeSql(stmts[i] as string),
      );
    const whole =
      mismatch ||
      findSessionSettingStatements(file.sql).length > 0 ||
      findTransactionControl(file.sql).length > 0;
    return { file, units, privileges, stmts, whole };
  });
  if (
    plans.some(
      (plan) =>
        unparsed.has(plan.file.name) ||
        (plan.whole && plan.privileges.length > 0),
    )
  ) {
    return { files, deferred: [] };
  }
  const removed = new Set<OrderedSqlFile>();
  const kept: SqlFile[] = [];
  for (const { file, units, privileges, stmts, whole } of plans) {
    if (privileges.length === 0 || whole) {
      kept.push(file);
      continue;
    }
    for (const unit of privileges) removed.add(unit);
    const rest = stmts.filter((_, i) => !privileges.includes(units[i]!));
    if (rest.length > 0) {
      kept.push({ name: file.name, sql: joinStatements(rest) });
    }
  }
  const deferred = analyzed.files
    .filter((unit) => removed.has(unit))
    .map((unit) => ({
      ...unit,
      name: `${unit.provenance.filePath}#${unit.provenance.statementIndex}`,
      ...(unit.allInSchema === true ? { holdUntilLoaded: true } : {}),
    }));
  return { files: kept, deferred };
}
