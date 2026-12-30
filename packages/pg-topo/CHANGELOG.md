# @supabase/pg-topo

## 1.0.0-alpha.11

### Patch Changes

- 484fe2a: Export `./package.json` from `@supabase/pg-delta` and `@supabase/pg-topo`, so tools can resolve the installed version (`require.resolve("@supabase/pg-delta/package.json")`) instead of failing with `ERR_PACKAGE_PATH_NOT_EXPORTED`.
- 1143e0c: Quoted names containing a colon, such as `"a:b".c` and `a."b:c"`, are no longer treated as the same object. Diagnostics now escape a colon or backslash in a name, for example `table:a\:b:c:`.

## 1.0.0-alpha.10

### Patch Changes

- fb838c9: Move to the PostgreSQL 18 parser line (`plpgsql-parser` 18.x). This drops about 21 MB of unused Babel and protobufjs from installs. `@pgsql/traverse` is no longer a direct dependency. Statement text still carries the comments above each statement, and `-- pg-topo:` annotations after `;;` or a leading `;` now apply. `sourceOffset` points at the statement's first keyword instead of a comment above it. PL/pgSQL bodies are compiled with their own function header, so set-returning functions (`RETURN QUERY` / `RETURN NEXT`) now get body dependencies. `validateSqlSyntax` now accepts PostgreSQL 18 syntax. The 18.x AST walker also visits casts and rule actions, so a view or SQL body casting to a domain or a view's row type, and a rule writing to a table, now order after what they reference (CLI-3270, CLI-3271).
- 2591f8a: Treat a `create … if not exists` statement repeated across files (for example `create schema if not exists app;` at the top of each file) as one object instead of reporting `DUPLICATE_PRODUCER`. Statements that use the object are ordered after every copy. A plain `create` next to an `if not exists` one, or two `if not exists` statements that differ, still report the duplicate.
- 98b4abf: A function that calls itself no longer gets an `UNRESOLVED_DEPENDENCY` when it is the only definition matching the call.

## 1.0.0-alpha.9

### Patch Changes

- 4125f82: Update `pg-topo:requires` annotations and `externalProviders` signatures for array parameters to use the array type, for example `function:public.f(bigint[])` or `function:public.f(variadic text[])`: the element type no longer matches. Array and `variadic` parameters now get their own signature, so overloads like `f(text, uuid)` and `f(text, uuid[])` are no longer reported as `DUPLICATE_PRODUCER`, and calls order after the overload they reach. A function's `out` parameters no longer count toward its signature.
- 08d7a62: A column `%type` in a function's argument or return type now depends on its table or view instead of reporting an unresolved type.
- f0e1dad: `GRANT` / `REVOKE … ON ALL … IN SCHEMA <name>` now depends on schema `<name>` and lists it in `privilege.schemas` with `privilege.allInSchema: true`. It no longer warns about a missing `public.<name>`.
- 748417b: When `CYCLE_DETECTED` is reported, object `GRANT` and `REVOKE` statements in the `privileges` phase that nothing depends on now move after the cyclic statements, in source order, unless an object grant or revoke that cannot move comes after them on the same family of objects (tables and sequences, routines, or types and domains; any other kind counts as every family). Acyclic input keeps its order, diagnostics and graph. pg-topo drops a dependency inferred only from an executable PL/pgSQL body expression when it would close a cycle. A cyclic strongly connected component keeps the dependencies pg-topo already selected, and its cycle is reported, when a statement that runs code at load depends on it, directly or transitively: a populated `CREATE TABLE AS` or materialized view, a `SELECT`, `UPDATE` or `DO`, or a routine or type that a `CREATE INDEX`, a `CREATE TABLE` with a stored generated column or an EXCLUDE constraint, or an `ALTER TABLE` that adds a column, changes a column type or generation expression, or adds a CHECK or EXCLUDE constraint requires, outside its own component. `DO` body calls and index expressions count only through `-- pg-topo:requires` annotations.

## 1.0.0-alpha.8

### Patch Changes

- 6845a0b: Relicense under the PostgreSQL License (previously MIT). Both packages now ship a `LICENSE` file and declare `"license": "PostgreSQL"` in `package.json`.

## 1.0.0-alpha.7

### Patch Changes

- 73aafae: Support PostgreSQL range type ordering in pg-topo, including calls to a range's generated constructor functions. Unqualified built-in type names (e.g. `int4`) now resolve to `pg_catalog`, so calls with keyword casts like `1::integer` match functions declared with `int4` parameters.

## 1.0.0-alpha.6

### Minor Changes

- 7c9a23f: Expose a typed `privilege` payload on GRANT / REVOKE / ALTER DEFAULT PRIVILEGES nodes so consumers can read direction, roles, schemas, and privileges from the AST instead of regex-matching `sql`.

## 1.0.0-alpha.5

### Patch Changes

- fdbcb42: Slice statements by UTF-8 byte offsets so SQL containing non-ASCII text is carried verbatim. libpg_query reports `stmt_location`/`stmt_len` in bytes, but statements were sliced with UTF-16 string indices — any non-ASCII content misaligned the slice and silently swapped the authored text for a deparse fallback that renders `COMMENT ON TRIGGER/POLICY/RULE` targets as invalid dotted names (e.g. `COMMENT ON TRIGGER public.t.tr`). `sourceOffset` is now a character offset (it was a byte offset consumed as a character index by downstream line:column rendering), and a deparse fallback that fails to re-parse now surfaces a `PARSE_ERROR` diagnostic instead of returning invalid SQL.

## 1.0.0-alpha.4

### Patch Changes

- ff57cfc: `analyzeAndSort` now returns every successfully parsed statement exactly once. Each input string is parsed atomically, while separate array entries remain independent. The result keeps its maximal acyclic prefix first, then emits residual cycle components and blocked descendants in deterministic condensation-DAG order. `CYCLE_DETECTED` diagnostics and `graph.cycleGroups` are unchanged.

  Consumers that feed `ordered` into a defer-and-retry applier now receive every successfully parsed statement exactly once. For example, `@supabase/pg-delta` declarative apply now reports genuinely unbuildable cycles as stuck instead of falsely reporting success after dropping the cycle statements.

## 1.0.0-alpha.3

### Patch Changes

- c06f081: Support classifying and ordering ALTER PUBLICATION and ALTER SUBSCRIPTION statements.

## 1.0.0-alpha.2

### Patch Changes

- a5a69fc: Track function dependencies in ALTER TABLE expression subcommands.
- cf0df37: Resolve `COMMENT ON RULE` dependencies so comments are ordered after the rule they target. `objectKindFromObjType` now maps `OBJECT_RULE`, and rule comment refs use the same `relation.objectName` identity as triggers and policies. Plain views now also provide their implicit `_RETURN` rewrite rule, so `COMMENT ON RULE "_RETURN" ON <view>` resolves to the view instead of reporting an unresolved dependency.
- 436b3d1: Support ordering CREATE RULE statements with predicate and action dependencies.

## 1.0.0-alpha.1

### Minor Changes

- 2441e1c: feat: add declarative export/apply and catalog-export to pg-delta

## 1.0.0-alpha.0

### Major Changes

- 0cefa0a: alpha release @supabase/pg-topo
