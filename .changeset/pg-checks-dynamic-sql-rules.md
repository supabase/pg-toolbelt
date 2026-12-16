---
"@supabase/pg-checks": minor
---

Check splinter's `anon_dynamic_sql_function_executable` and `authenticated_dynamic_sql_function_executable` rules (lints 0031/0032): functions callable through the API that appear to run caller-supplied SQL. Like every rule, they default to `warn`. The fix revokes `EXECUTE` from `public` and the role.
