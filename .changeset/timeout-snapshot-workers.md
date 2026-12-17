---
"@supabase/pg-delta": patch
---

Fall back to serial catalog extraction if snapshot workers wait more than two seconds for setup behind a transaction pooler.
