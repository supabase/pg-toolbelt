---
"@supabase/pg-topo": patch
---

When `CYCLE_DETECTED` is reported, object `GRANT` and `REVOKE` statements in the `privileges` phase that nothing depends on now move after the cyclic statements, in source order, unless an object grant or revoke on the same family of objects that cannot move comes after them. Acyclic input keeps its order and diagnostics. References found only inside a `language plpgsql` function or procedure body no longer report `CYCLE_DETECTED`: Postgres resolves them only when the routine runs, so they order statements only when they close no cycle. A cycle through a populated `CREATE TABLE AS` or materialized view, which runs the routines it calls at `CREATE`, keeps every reference and is still reported.
