---
"@supabase/pg-delta": patch
---

Fix `cannot alter type ... because function ... uses it` when a plan adds or validates a domain's CHECK, or sets it NOT NULL. Since 14.25, 15.20, 16.16, 17.12 and 18.7, PostgreSQL refuses that while a function or procedure with a `RETURN` or `BEGIN ATOMIC` body uses a row, composite or range type holding the domain. The plan now drops the routine and its dependents first and recreates them after, on every server version. If that would lose data, or the plan can't recreate one of them, nothing is rebuilt and the change still fails on those releases.
