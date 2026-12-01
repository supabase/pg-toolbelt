---
"@supabase/pg-delta": patch
---

Mark a column type change that can round or truncate stored values, such as `numeric(10,2)` to `numeric(10,0)`, `timestamp` to `timestamp(0)` or `double precision` to `real`, as data loss, so `apply` refuses it without `--allow-data-loss` and `render` without `--allow-drops`. Except for a virtual generated column, which stores nothing, only a known built-in widening, or a type that only moved with its extension, stays non-destructive, so any other change, such as one to or from a domain, enum or array type, also needs the flag. Regenerate plans and snapshots made by an earlier version: an old plan keeps its old flag, and an old snapshot lacks the type metadata, so a stored column retype planned from it counts as data loss.
