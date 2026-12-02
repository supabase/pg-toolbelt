# pg-topo

_deterministic dependency sorting for declarative PostgreSQL schemas_

For acyclic inputs, `pg-topo` sorts declarative PostgreSQL schema statements
into a deterministic, dependency-safe execution order. When cycles remain, it
returns a deterministic cycles-last fallback; callers must handle
`CYCLE_DETECTED` before executing the result directly.

It is designed for SQL-first projects where schema lives in many `.sql` files and statement order is not guaranteed.

## Why

In declarative schema repos, statements are often split by concern (tables, functions, policies, grants, etc.).  
Execution order then becomes fragile:

- function created before a referenced function
- view created before a base table
- FK/constraint/index ordering issues
- policy/trigger statements applied before targets exist

`pg-topo` performs static analysis over SQL ASTs, builds a dependency graph, and returns the sorted order plus diagnostics.

## Role: an advisory dev-layer assist

`pg-topo` is **advisory** static analysis, never a trusted source of truth. Its
`ObjectRef` identity is approximate and it cannot resolve fundamentally
runtime-only cases, so consumers must treat its order and diagnostics as a
best-effort aid, not a guarantee.

Its primary consumer is [`@supabase/pg-delta`](../pg-delta), which uses
it as the **statement reordering assist for shadow loading**: it splits and
pre-sorts declarative SQL files so an ephemeral shadow database converges in
fewer rounds, while Postgres remains the actual elaborator
([target-architecture §4.4.1](../../docs/architecture/target-architecture.md)).
pg-delta declares pg-topo an _optional peer dependency_ and loads it through
a guarded dynamic `import()`, so the assist degrades cleanly when pg-topo is
absent — it can only fail to _build_ the shadow (a visible error), never corrupt
the extracted schema.

## Current Scope

- Pure library API (no CLI yet, no filesystem dependency in core)
- Static analysis only in publishable library code
- Deterministic output for the same input set
- Runtime validation is test-support code in this repository (not part of public API)

## Installation

When published:

```bash
bun add @supabase/pg-topo
```

For local development in this repo:

```bash
bun install
```

## Quick Start

The core API accepts a list of SQL content strings (each string can contain multiple statements):

```ts
import { analyzeAndSort } from "@supabase/pg-topo";

const result = await analyzeAndSort([
  "create schema app;",
  "create table app.users(id int primary key, email text not null);",
  "create view app.user_emails as select email from app.users;",
]);

if (result.diagnostics.length > 0) {
  for (const diagnostic of result.diagnostics) {
    console.log(`[${diagnostic.code}] ${diagnostic.message}`);
  }
}

const sortedSql = result.ordered.map((statement) => statement.sql).join("\n\n");
console.log(sortedSql);
```

## Using with Files

If you want to point at directories or `.sql` files on disk, use the filesystem adapter:

```ts
import { analyzeAndSortFromFiles } from "@supabase/pg-topo";

const result = await analyzeAndSortFromFiles(["./schema"]);
```

`analyzeAndSortFromFiles` discovers `.sql` files, reads them, and delegates to the core `analyzeAndSort`. This is the only part of the package that uses Node `fs`.

## Public API

### `analyzeAndSort(sql: string[]): Promise<AnalyzeResult>`

Pure library function. Accepts an array of SQL content strings. Each string is
parsed atomically: if any SQL in one string is invalid, that entry contributes
no statements and emits `PARSE_ERROR`. Separate array entries are parsed
independently. No filesystem access.

### `analyzeAndSortFromFiles(roots: string[]): Promise<AnalyzeResult>`

Filesystem adapter. Accepts file paths and/or directory paths. Discovers `.sql` files, reads them, and calls `analyzeAndSort` internally.

### `AnalyzeResult`

```ts
type AnalyzeResult = {
  ordered: StatementNode[];
  diagnostics: Diagnostic[];
  graph: GraphReport;
};
```

Additional exported types:

- `AnnotationHints`
- `DiagnosticCode`
- `GraphEdge`
- `GraphEdgeReason`
- `ObjectKind`
- `ObjectRef`
- `PhaseTag`
- `PrivilegeTarget`
- `StatementId`

### `ordered`

`ordered` is the deterministically ordered statement list.
Each item includes:

- original `sql`
- `statementClass`
- `phase`
- extracted `provides` / `requires`
- optional `privilege` (GRANT / REVOKE / ALTER DEFAULT PRIVILEGES AST facts; not graph edges). `isGrant` is true only when the parser sets `is_grant` — REVOKE omits the field. On `grant` / `revoke`, `allInSchema: true` marks `ON ALL … IN SCHEMA` and `schemas` lists its schema names. `ALTER_DEFAULT_PRIVILEGES` stays that class for both directions so toposort weights do not change. Prefer this payload over regex on `sql`.
- stable `id` (`filePath`, `statementIndex`)

For the core `analyzeAndSort`, `filePath` uses synthetic source labels (e.g. `<input:0>`, `<input:1>`).  
For `analyzeAndSortFromFiles`, `filePath` is the relative path to the source `.sql` file.

`ordered` is a **total order**: it contains every successfully parsed statement
exactly once. When the retained graph is acyclic, `ordered` is a topological
order. pg-topo drops a dependency inferred only from an executable PL/pgSQL body
expression when it would close a cycle, since Postgres resolves such an
expression when the routine runs. PL/pgSQL declaration types such as `%ROWTYPE`
are resolved at `CREATE` unless `check_function_bodies = off`; pg-topo does not
extract them. A cyclic strongly connected component keeps the dependencies
pg-topo already selected, and its cycle is reported, when a statement that runs
code at load depends on it, directly or transitively: a populated `CREATE TABLE
AS` or materialized view, a `SELECT`, `UPDATE` or `DO`, or a routine or type
that a `CREATE INDEX`, a `CREATE TABLE` with a stored generated column or an
EXCLUDE constraint, or an `ALTER TABLE` that adds a column, changes a column
type or generation expression, or adds a CHECK or EXCLUDE constraint requires,
outside its own component. pg-topo reads no routine or relation references from
`DO` bodies or index expressions, so those count only through `--
pg-topo:requires` annotations. With a cycle, the fallback drains the acyclic
prefix and appends the residual cycle components and any descendants they block
in condensation-DAG order. It then moves object `GRANT` / `REVOKE` statements in
the `privileges` phase that nothing depends on to the end in source order,
unless an object grant or revoke that cannot move comes after them on the same
family of objects (tables and sequences, routines, or types and domains; any
other kind counts as every family). Tie-breaks between ready components and the
order within each cycle are deterministic; the order within a cycle is not a
topological order. Cycles are still reported through `CYCLE_DETECTED` and
`graph.cycleGroups`.

### `diagnostics`

Static diagnostics emitted by the library:

- `PARSE_ERROR`
- `DISCOVERY_ERROR`
- `UNKNOWN_STATEMENT_CLASS`
- `UNRESOLVED_DEPENDENCY`
- `DUPLICATE_PRODUCER`
- `CYCLE_DETECTED`
- `INVALID_ANNOTATION`

### `graph`

Graph metadata includes:

- `nodeCount`
- `edges` (`from`, `to`, `reason`, optional `objectRef`)
- `cycleGroups`

## Input Discovery Rules (filesystem adapter only)

Given `roots`, `analyzeAndSortFromFiles`:

- accepts `.sql` files directly
- recursively scans directories for `.sql` files
- sorts discovered files deterministically
- emits `DISCOVERY_ERROR` for missing roots

## Deterministic Ordering

Ordering combines:

1. dependency graph edges (`requires` -> `provides`), plus `all_in_schema_order` edges: `GRANT` / `REVOKE … ON ALL … IN SCHEMA` runs after the objects it reaches, a bulk `GRANT` runs before per-object grants and revokes on tables, sequences or routines, and a bulk `REVOKE` keeps its written order against them; `default_privileges_order` edges keep `ALTER DEFAULT PRIVILEGES` in written order against the creates it covers
2. phase ordering (`bootstrap`, `pre_data`, `data_structures`, `routines`, `post_data`, `privileges`)
3. statement-class priority tie-breaks (pg_dump-inspired)
4. stable source tie-breakers (source label + statement index)

## Annotations

You can provide explicit hints with leading SQL comments:

```sql
-- pg-topo:phase routines
-- pg-topo:depends_on app.users
-- pg-topo:requires function:app.normalize(jsonb)
-- pg-topo:provides view:app.user_ids
create view app.user_ids as
select id from app.users;
```

Supported directives:

- `phase`
- `depends_on`
- `requires`
- `provides`

Notes:

- only _leading_ comment lines are parsed as annotations
- invalid or conflicting annotations produce `INVALID_ANNOTATION` diagnostics
- annotation directive prefix is `pg-topo:`

## What It Does Not Do

- It does not execute SQL as part of library API.
- It does not infer every extension-provided object statically.
- It does not solve fundamentally ambiguous runtime-only cases (for example deeply dynamic SQL).

## Quality Checks and Tests

```bash
bun run --parallel "*:check"
bun run --parallel "*:fix"
bun run test
```

Individual scripts from `package.json`:

- `test`
- `types:check`
- `lint:check`
- `lint:fix`
- `fmt:check`
- `fmt:fix`
- `knip:check`
- `knip:fix`

This repo includes test-support runtime validation against live PostgreSQL containers (Testcontainers) to verify sorted output execution in integration fixtures.

## License

[PostgreSQL License](./LICENSE)
