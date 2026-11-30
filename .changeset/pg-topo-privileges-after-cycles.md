---
"@supabase/pg-topo": patch
---

When `CYCLE_DETECTED` is reported, object `GRANT` and `REVOKE` statements in the `privileges` phase that nothing depends on now move after the cyclic statements, in source order, unless an object grant or revoke that cannot move comes after them on the same family of objects (tables and sequences, routines, or types and domains; any other kind counts as every family). Acyclic input keeps its order, diagnostics and graph. pg-topo drops a dependency inferred only from an executable PL/pgSQL body expression when it would close a cycle, unless both statements are in a cyclic strongly connected component that includes a populated `CREATE TABLE AS` or materialized view. pg-topo keeps the dependencies it already selected within such a component and reports the cycle.
