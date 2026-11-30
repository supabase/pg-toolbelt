---
"@supabase/pg-topo": patch
---

When `CYCLE_DETECTED` is reported, object `GRANT` and `REVOKE` statements in the `privileges` phase that nothing depends on now move after the cyclic statements, in source order, unless an object grant or revoke that cannot move comes after them on the same family of objects (tables and sequences, routines, or types and domains; any other kind counts as every family). Acyclic input keeps its order, diagnostics and graph. References found only inside a `language plpgsql` function or procedure body no longer report `CYCLE_DETECTED`: Postgres resolves them only when the routine runs, so they order statements only when they close no cycle. A populated `CREATE TABLE AS` or materialized view runs the routines it calls at `CREATE`, so references between statements on a cycle through one are kept and that cycle is still reported; other cycles are not affected.
