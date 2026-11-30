---
"@supabase/pg-delta": patch
---

In-place changes to one column now run in a fixed order: DROP IDENTITY, DROP DEFAULT, narrowing identity bounds, TYPE, widening identity bounds, SET DEFAULT, SET NOT NULL, ADD IDENTITY, DROP NOT NULL. A plain column that becomes a wider identity column now plans SET NOT NULL and the type change before ADD IDENTITY, and a new default on a retyped column is set once, after the type change and after the type it uses is created. A type change keeps the column's collation (`TYPE … COLLATE …`), and a collation-only change is an in-place `ALTER COLUMN … TYPE … COLLATE …` instead of dropping and re-adding the column.
