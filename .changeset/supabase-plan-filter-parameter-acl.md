---
"@supabase/pg-delta": patch
---

The supabase profile no longer reports the bootstrap `plan_filter.filter_select_only` and `plan_filter.statement_cost_limit` parameter ACL entries (`authenticator` SET, `supabase_admin` SET/ALTER SYSTEM) that supabase/postgres 17.12.0.008 adds as `unmodeled_kind`, so strict coverage accepts a fresh Supabase database again. Any other parameter ACL, including one of these entries granted `WITH GRANT OPTION`, is still reported.
