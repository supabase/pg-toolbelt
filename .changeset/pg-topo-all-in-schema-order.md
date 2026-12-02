---
"@supabase/pg-topo": patch
---

`GRANT` / `REVOKE … ON ALL <kind> IN SCHEMA <name>` now sorts after every statement that creates a `<kind>` in `<name>`. A bulk `GRANT` also sorts before every per-object `GRANT` / `REVOKE` on the same family of objects (tables, views and sequences, or routines) in any schema, so a bulk grant in a later file no longer re-opens an object revoked by name. A bulk `REVOKE` keeps its written order against per-object statements on its family, enforced by the same edges. These edges use the new `all_in_schema_order` reason in `graph.edges`. Per-object `GRANT` / `REVOKE … ON ROUTINE` now depends on the routine it names.

`REVOKE` statements are now classified `REVOKE` instead of `GRANT`. They keep the same sort weight as `GRANT`, so grants and revokes stay in written order.

`ALTER DEFAULT PRIVILEGES` now keeps its written order against the creates it covers (new `default_privileges_order` edge reason), so it applies to the objects written after it and not to those written before it. It used to sort after every create.
