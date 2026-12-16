---
"@supabase/pg-delta": patch
---

A stored generated column that becomes a plain column is now changed in place with `ALTER COLUMN … DROP EXPRESSION`, which keeps its stored values, instead of being dropped and re-added empty. A column that also changes its declared type, declares a non-default collation, is declared by another table of its inheritance tree too, or whose child table has its own generation expression, is still dropped and re-added. Removing or reordering enum labels now also drops and recreates the views, materialized views, rules, policies and triggers on a column it retypes.
