---
"@supabase/pg-topo": patch
---

A function that calls itself no longer gets an `UNRESOLVED_DEPENDENCY` when it is the only definition matching the call.
