---
"@supabase/pg-delta": patch
---

Schema plans now warn when pg-topo skips an ordering edge (`CYCLE_EDGE_SKIPPED`), as `schema lint` already does. pg-topo diagnostic messages now name the original files instead of `<input:N>`.
