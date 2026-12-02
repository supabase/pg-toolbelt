---
"@supabase/pg-delta": patch
---

When `@supabase/pg-topo` is installed, the shadow load now applies `GRANT` and `REVOKE` statements after all other statements, in pg-topo order. A bulk grant no longer re-opens an object that a per-object revoke closed, whatever the file names.
