# @supabase/pg-checks

Security checks on migration apply. It vendors a released `splinter.sql`, builds the SQL an
executor appends to each migration, and parses what comes back. Nothing is
installed in the user database.

## API

```ts
import {
  resolvePolicy,
  buildCheckStatements,
  buildCheckBlock,
  buildAfterCommitRead,
  buildInTransactionWarnRead,
  parseCheckError,
  parseFindings,
  parseInTransactionWarnRead,
  validateCheckInputs,
} from "@supabase/pg-checks";

const policy = resolvePolicy(config.db?.migrations?.checks); // throws PolicyError
const exposedSchemas = config.api?.schemas ?? ["public"];

// Preflight before anything destructive: throws for every input the builders reject
// (bad timeoutMs, exposedSchemas with a comma or "$sbc$"/"$sbcq$"). resolvePolicy already
// rejected bad exclusion entries; parseObjectName / closesCheckQuote are exported to
// validate an entry with the same grammar.
validateCheckInputs(policy, { exposedSchemas, timeoutMs: 2000 });

// In the migration's transaction, after the file, before the history insert.
// [] / "" when no rule is at "error".
const statements = buildCheckStatements(policy, { exposedSchemas, timeoutMs: 2000 }); // pipelined executors (CLI)
const script = buildCheckBlock(policy, { exposedSchemas });                          // one-string executors (Mgmt API)

try { /* run file + statements + history insert */ } catch (error) {
  // fromCheck: the failing statement was one of `statements` (a cancel while the DO compiles is a raw 57014).
  const check = parseCheckError(error, { fromCheck }); // { kind: "blocked", errors, warnings, warningCount } | { kind: "timed_out" } | null
}

// After commit, outside any transaction: begin; set_config...; select; rollback.
// If any statement fails (error or timeout), run `read.onError` ("rollback") before reusing the connection.
const read = buildAfterCommitRead(policy, { exposedSchemas });
const findings = parseFindings(rowsOf(read.statements[read.resultIndex]), policy);

// One-string executors (Mgmt API, D28): read before commit, in the same string.
// `begin; <file>; <script>; <history insert>; <warnRead> commit;`  ("" when every rule is off)
const warnRead = buildInTransactionWarnRead(policy, { exposedSchemas, timeoutMs: 2000 });
const result = parseInTransactionWarnRead(responseRows, policy); // { findings } | { readError }
```

- `resolvePolicy(input)`: rules `rls_disabled_in_public`, `rls_enabled_no_policy`,
  `policy_exists_rls_disabled`, `security_definer_view`, `rls_policy_always_true`,
  `sensitive_columns_exposed`, `auth_users_exposed`, `function_search_path_mutable`,
  `rls_references_user_metadata`, `anon_dynamic_sql_function_executable`,
  `authenticated_dynamic_sql_function_executable`; severity `error | warn | off`, absent = `warn`;
  `exclude: { <rule>: ["schema.name"] }` (parts may be SQL double-quoted, e.g. `"api.v2".users`; per rule, mirrors
  `[db.migrations.checks.exclude]`; duplicates removed). Unknown rules, severities and malformed
  exclusions are all reported in one `PolicyError`.
- Every lint select unions only the selected rules' splinter SQL (D27): about
  3.5 KB for one rule, 44 KB for all eleven, instead of the 93 KB file.
- Check block: `set_config('sbc.statement_timeout', …)`, `SET LOCAL statement_timeout`,
  one `DO` block, restore. The `DO` saves and restores `search_path` (`''` for
  splinter) and `pgrst.db_schemas` (the exposed schemas) itself. A finding at
  `error` raises `SB001` with
  `DETAIL = {"errors": [...], "warnings": []}` (full splinter rows). The block
  evaluates only rules at `error`, so a slow warn scan cannot raise `SB002`;
  warnings come from the read after commit. A check over its timeout raises
  `SB002`.
- In-transaction warn read: the same save/`SET LOCAL`/`DO` shape, but the `DO`
  never raises from the lint: it catches `query_canceled` and `others` and stores
  `{"findings": [...]}` or `{"read_error": "<sqlstate>: <message>"}` in
  `sbc.findings`, restores `statement_timeout` itself, then one
  `select … as sbc_findings` row comes back (pg-meta returns the last result with
  rows, so the file's own rows never pass for findings). Default timeout 2000 ms.
- `pgrst.db_schemas` is set only when splinter's own
  `coalesce(current_setting('pgrst.db_schemas', true), 'public')` would not
  already give the exposed schemas (CLI-2826). A public-only project never creates
  the placeholder; `exposedSchemas: []` (Data API off) sets `''`.
- `exposedSchemas` only scopes the rules that read `pgrst.db_schemas`.
  `rls_enabled_no_policy`, `policy_exists_rls_disabled`, `rls_policy_always_true`,
  `function_search_path_mutable` and `rls_references_user_metadata` check every
  user schema, as splinter does; pg-checks does not filter them.
- Findings: `{rule, severity, splinterLevel, schema, name, type, detail, fixes, docs}`
  (RFC §8). `severity` is the policy's (`error | warn`); `splinterLevel` is
  splinter's own `level` for the rule (`ERROR | WARN | INFO`, `null` if absent),
  e.g. `rls_enabled_no_policy` is `INFO` in splinter. `fixes` is pg-checks' own
  list per rule, one entry per intent (O13, `src/fix.ts`): `{kind, label, sql,
  why}`, where `kind` is `statement` (complete SQL), `template` (SQL with
  `<placeholders>`) or `guidance` (`sql: null`). Fixes point at the change and
  name the object; they are not meant to be applied as-is, and nothing applies
  them. `docs` is splinter's `remediation` URL.

## Vendored splinter

`src/vendor/splinter.sql` is the splinter release named by `SPLINTER_VERSION` in
`src/vendor/splinter.ts`, byte for byte.
The daily `Sync splinter` workflow (`.github/workflows/sync-splinter.yml`)
vendors the latest splinter release with `bun run sync-splinter --remote --tag latest`,
runs the package tests, and opens one PR per new release.
`src/vendor/splinter.ts` is generated from it: `RULE_SQL`, one entry per checked
rule, each the rule's `(…)` branch of the release's `(<rule>) union all (<rule>) …`
query, verbatim. The sync cuts the file at its structural boundaries (header
line, `do $$ … end $$;`, then the branches) and checks every branch against the
tag's `lints/*.sql` as splinter's `bin/compile.py` writes them, so a cut cannot
land inside a rule. It fails if the shape changes, a branch differs from its lint
file, a checked rule is missing or not `SECURITY`, a checked rule reads a
`splinter.*` setting (the preamble is not vendored: it only sets
`splinter.public_buckets`, read by rule 0025 alone), or the query contains the
check's `$sbc` dollar-quote tags.

```bash
bun run sync-splinter                      # re-vendor SPLINTER_VERSION (after a RULES change) from ~/Documents/Programming/Supa/splinter
bun run sync-splinter --tag 2026.10.0 --repo ../splinter
bun run sync-splinter --tag 2026.10.0 --remote   # raw.githubusercontent.com + GitHub contents API
```

## Tests

```bash
bun run test                               # unit (no Docker)
DOCKER_HOST=unix://$HOME/.orbstack/run/docker.sock bun run test:integration   # supabase/postgres 17.11.0.005 + 15.19.0.005
PGCHECKS_PG=17 bun run test:integration
```

`tests/cli-executor.ts` replays a file the way the CLI's TS executor does
(`RESET ALL`, history DDL, one extended-protocol pipeline with one Sync, D22
split paths) with the check inserted before the history insert.
`tests/mgmt-api.ts` starts supabase/postgres behind a real pg-meta
(`postgres-meta:v0.100.0`, as `supabase_admin`) and builds the platform's
`begin; file; history upsert; commit;` string for `/query`.
