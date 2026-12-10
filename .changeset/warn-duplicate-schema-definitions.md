---
"@supabase/pg-delta": patch
---

`planSchemaFiles` and `schema apply` now emit a `duplicate_producer` warning, naming each statement as `file:line:col` (file name only under `--skip-cluster-ddl`), when two statements define the same object (which one takes effect depends on load order); it never blocks, even with `--strict-coverage`. The check runs in the reorder assist, so `--no-reorder` or a missing `@supabase/pg-topo` skips it.
