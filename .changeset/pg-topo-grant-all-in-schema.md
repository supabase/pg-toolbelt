---
"@supabase/pg-topo": patch
---

`GRANT` / `REVOKE … ON ALL … IN SCHEMA <name>` now depends on schema `<name>` and lists it in `privilege.schemas` with `privilege.allInSchema: true`. It no longer warns about a missing `public.<name>`.
