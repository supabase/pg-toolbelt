---
"@supabase/pg-topo": patch
---

Order in-memory `<input:N>` source labels by number in the final tie-break, so independent statements keep input order with 11 or more inputs instead of `<input:10>` sorting before `<input:2>`.
