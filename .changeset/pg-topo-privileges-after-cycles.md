---
"@supabase/pg-topo": patch
---

When `CYCLE_DETECTED` is reported, `GRANT` and `REVOKE` statements in the `privileges` phase that nothing depends on now come last in `ordered`, in source order, so `ON ALL … IN SCHEMA` runs after the objects in the cycle. Acyclic input is unchanged.
