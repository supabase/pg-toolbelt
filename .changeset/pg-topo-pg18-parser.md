---
"@supabase/pg-topo": patch
---

Move to the PostgreSQL 18 parser line (`plpgsql-parser` 18.x). This drops about 21 MB of unused Babel and protobufjs from installs. `@pgsql/traverse` is no longer a direct dependency. Statement text still carries the comments above each statement, and `-- pg-topo:` annotations after `;;` or a leading `;` now apply. `sourceOffset` points at the statement's first keyword instead of a comment above it. PL/pgSQL bodies are compiled with their own function header, so set-returning functions (`RETURN QUERY` / `RETURN NEXT`) now get body dependencies. `validateSqlSyntax` now accepts PostgreSQL 18 syntax. The 18.x AST walker also visits casts and rule actions, so a view or SQL body casting to a domain or a view's row type, and a rule writing to a table, now order after what they reference (CLI-3270, CLI-3271).
