---
"@supabase/pg-delta": patch
---

Changing the type of a column that a generated column reads no longer fails at apply with `cannot alter type of a column used by a generated column`. The plan drops the generated column before the `ALTER COLUMN … TYPE` and adds it back with its expression after, so PostgreSQL recomputes its values. The drop is reported as destructive, so `apply` needs `--allow-data-loss`, and the generated column moves to the end of the table. When a partition or child table overrides that generated column's expression, the plan refuses the change instead of resetting the override.
