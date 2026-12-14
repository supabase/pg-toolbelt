---
"@supabase/pg-delta": patch
---

A stored generated column that becomes a plain column is now changed in place with `ALTER COLUMN … DROP EXPRESSION`, which keeps its stored values, instead of being dropped and re-added empty. A column that another table of its inheritance tree also declares, or whose child table has its own generation expression, is still dropped and re-added.
