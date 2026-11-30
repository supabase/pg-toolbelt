---
"@supabase/pg-topo": patch
---

When `CYCLE_DETECTED` is reported, `GRANT` and `REVOKE` statements in the `privileges` phase that nothing depends on now move after the cyclic statements, in source order, unless a grant or revoke that cannot move comes after them. Acyclic input is unchanged.
