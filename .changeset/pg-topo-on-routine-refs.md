---
"@supabase/pg-topo": patch
---

Resolve `GRANT` / `REVOKE … ON ROUTINE` to the function, procedure or aggregate it names. The statement previously referenced nothing, so it got no dependency edge to the routine's `CREATE`.
