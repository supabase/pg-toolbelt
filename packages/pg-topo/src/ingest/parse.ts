import {
  deparseSql,
  loadModule as loadPlpgsqlParserModule,
  parseSql,
  type ParsedScript,
  parseSync,
} from "plpgsql-parser";
import { parseAnnotations } from "../annotations/parse-annotations.ts";
import type {
  AnnotationHints,
  Diagnostic,
  StatementId,
} from "../model/types.ts";

type RawParserStatement = {
  stmt?: unknown;
  stmt_location?: number;
  stmt_len?: number;
};

type RawParserResult = {
  stmts?: RawParserStatement[];
};

export type ParsedStatement = {
  id: StatementId;
  ast: unknown;
  sql: string;
  annotations: AnnotationHints;
  /** Hydrated PL/pgSQL body compiled with the statement's own header;
   *  absent when the statement is not a PL/pgSQL routine or its body did not
   *  compile. */
  plpgsqlHydrated?: unknown;
};

type ParseContentResult = {
  statements: ParsedStatement[];
  diagnostics: Diagnostic[];
};

let parserModuleLoadPromise: Promise<void> | null = null;

const ensureParserModuleLoaded = async (): Promise<void> => {
  if (!parserModuleLoadPromise) {
    parserModuleLoadPromise = loadPlpgsqlParserModule();
  }
  await parserModuleLoadPromise;
};

const ensureStatementTerminator = (sql: string): string =>
  sql.trimEnd().endsWith(";") ? sql.trim() : `${sql.trim()};`;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Re-parse `candidate` and report whether it is executable on its own. */
const reparses = (candidate: string): boolean => {
  try {
    const parsed = parseSql(candidate) as RawParserResult;
    return (parsed.stmts ?? []).length > 0;
  } catch {
    return false;
  }
};

/** Convert byte offsets into `contentBytes` to UTF-16 character offsets.
 *  Statement locations always fall on character boundaries, so decoding byte
 *  prefixes is exact. Offsets are converted incrementally (statements arrive
 *  in source order), so the total decode work stays linear in the content
 *  size instead of quadratic in the statement count. */
const makeByteToCharOffset = (
  contentBytes: Uint8Array,
): ((byteOffset: number) => number) => {
  let prevByte = 0;
  let prevChar = 0;
  return (byteOffset: number): number => {
    const clamped = Math.min(Math.max(byteOffset, 0), contentBytes.length);
    if (clamped < prevByte) {
      prevByte = 0;
      prevChar = 0;
    }
    prevChar += textDecoder.decode(
      contentBytes.subarray(prevByte, clamped),
    ).length;
    prevByte = clamped;
    return prevChar;
  };
};

const SEMICOLON = 0x3b;
const DASH = 0x2d;
const SLASH = 0x2f;
const STAR = 0x2a;
const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;

/** Byte offset right after the last `;` in `bytes[from, to)`, or `from` when
 *  there is none. Only whitespace, comments and empty statements can sit
 *  between two statements, so the scan only has to skip `--` comments (ended
 *  by LF or CR, as in the Postgres lexer) and nested block comments; no string
 *  or dollar quoting can occur here. */
const startAfterLastSemicolon = (
  bytes: Uint8Array,
  from: number,
  to: number,
): number => {
  let start = from;
  let index = from;
  while (index < to) {
    const byte = bytes[index];
    const next = index + 1 < to ? bytes[index + 1] : undefined;
    if (byte === DASH && next === DASH) {
      index += 2;
      while (
        index < to &&
        bytes[index] !== LINE_FEED &&
        bytes[index] !== CARRIAGE_RETURN
      ) {
        index += 1;
      }
      continue;
    }
    if (byte === SLASH && next === STAR) {
      let depth = 1;
      index += 2;
      while (index < to && depth > 0) {
        const inner = bytes[index];
        const innerNext = index + 1 < to ? bytes[index + 1] : undefined;
        if (inner === SLASH && innerNext === STAR) {
          depth += 1;
          index += 2;
        } else if (inner === STAR && innerNext === SLASH) {
          depth -= 1;
          index += 2;
        } else {
          index += 1;
        }
      }
      continue;
    }
    if (byte === SEMICOLON) {
      start = index + 1;
    }
    index += 1;
  }
  return start;
};

/** Recover a statement's SQL text, preferring the verbatim source slice
 *  `bytes[sliceStart, sliceEnd)`. Offsets are UTF-8 BYTE offsets
 *  (libpg_query), so the slice must be taken from the encoded content, never
 *  from the JS string: UTF-16 indices drift on any non-ASCII content
 *  (supabase/pg-toolbelt#369). Returns `null` when no executable text can be
 *  recovered: the deparse fallback is not trusted blindly because
 *  plpgsql-parser deparses some statements into invalid SQL (e.g.
 *  `COMMENT ON TRIGGER public.t.tr`). */
const extractStatementSql = async (
  contentBytes: Uint8Array,
  statement: RawParserStatement,
  sliceStart: number,
  sliceEnd: number,
): Promise<string | null> => {
  if (
    Number.isInteger(sliceStart) &&
    Number.isInteger(sliceEnd) &&
    sliceStart >= 0 &&
    sliceEnd > sliceStart &&
    sliceEnd <= contentBytes.length
  ) {
    const sliced = textDecoder
      .decode(contentBytes.subarray(sliceStart, sliceEnd))
      .trim();
    if (sliced.length > 0) {
      const candidate = ensureStatementTerminator(sliced);
      if (reparses(candidate)) {
        return candidate;
      }
      // Fallback to deparse below when the stmt_location slice is not
      // executable on its own.
    }
  }

  if (statement.stmt) {
    try {
      const deparsed = ensureStatementTerminator(
        await deparseSql(statement.stmt as object),
      );
      if (reparses(deparsed)) {
        return deparsed;
      }
    } catch {
      // fall through to the unrecoverable result
    }
  }

  return null;
};

export const parseSqlContent = async (
  content: string,
  sourceLabel: string,
): Promise<ParseContentResult> => {
  const diagnostics: Diagnostic[] = [];
  await ensureParserModuleLoaded();

  let parseResult: ParsedScript;
  try {
    parseResult = parseSync(content, { hydrate: true });
  } catch (error) {
    diagnostics.push({
      code: "PARSE_ERROR",
      message: error instanceof Error ? error.message : "Unknown parser error.",
      statementId: {
        filePath: sourceLabel,
        statementIndex: 0,
      },
    });
    return { statements: [], diagnostics };
  }

  const statements: ParsedStatement[] = [];
  const parserStatements: RawParserStatement[] = parseResult.sql.stmts ?? [];
  const contentBytes = textEncoder.encode(content);
  const byteToCharOffset = makeByteToCharOffset(contentBytes);
  const hydratedByIndex = new Map<number, unknown>();
  for (const routine of parseResult.functions) {
    const hydrated = routine.plpgsql?.hydrated;
    if (hydrated) {
      hydratedByIndex.set(routine.stmtIndex, hydrated);
    }
  }

  let previousEnd = 0;
  for (let index = 0; index < parserStatements.length; index += 1) {
    const statement = parserStatements[index];
    // PG18's libpg_query puts stmt_location on the statement's first token.
    // The text keeps the comments above the statement (annotations live
    // there and pg-delta writes `sql` back out), so the slice starts after
    // the previous statement's `;`, as libpg_query did up to PG17.
    const tokenStart = statement?.stmt_location ?? 0;
    // libpg_query omits stmt_len for a final statement that has no terminating
    // semicolon; the statement then runs to the end of the content.
    const tokenEnd =
      statement?.stmt_len === undefined
        ? index === parserStatements.length - 1
          ? contentBytes.length
          : tokenStart
        : tokenStart + statement.stmt_len;
    const sliceStart = startAfterLastSemicolon(
      contentBytes,
      previousEnd,
      tokenStart,
    );
    previousEnd = tokenEnd;
    if (!statement?.stmt) {
      diagnostics.push({
        code: "PARSE_ERROR",
        message: "Parser returned an empty statement node.",
        statementId: {
          filePath: sourceLabel,
          statementIndex: index,
        },
      });
      continue;
    }

    const sql = await extractStatementSql(
      contentBytes,
      statement,
      sliceStart,
      tokenEnd,
    );
    if (sql === null) {
      diagnostics.push({
        code: "PARSE_ERROR",
        message:
          "Statement text could not be recovered: neither the source slice " +
          "nor its deparsed fallback re-parses as executable SQL.",
        statementId: {
          filePath: sourceLabel,
          statementIndex: index,
        },
      });
      continue;
    }
    const annotationResult = parseAnnotations(sql);

    // Advance past leading whitespace so sourceOffset points to the first character
    // of the statement (e.g. "CREATE"); statement IDs and diagnostics then refer to
    // the real start of the statement for display and editor jump-to.
    // stmt_location is a byte offset; convert to a character offset first.
    let sourceOffset = byteToCharOffset(tokenStart);
    while (
      sourceOffset < content.length &&
      /\s/.test(content[sourceOffset] ?? "")
    ) {
      sourceOffset += 1;
    }
    statements.push({
      id: {
        filePath: sourceLabel,
        statementIndex: index,
        sourceOffset,
      },
      ast: statement.stmt,
      sql,
      annotations: annotationResult.annotations,
      ...(hydratedByIndex.has(index)
        ? { plpgsqlHydrated: hydratedByIndex.get(index) }
        : {}),
    });

    for (const diagnostic of annotationResult.diagnostics) {
      diagnostics.push({
        ...diagnostic,
        statementId: {
          filePath: sourceLabel,
          statementIndex: index,
          sourceOffset,
        },
      });
    }
  }

  return { statements, diagnostics };
};
