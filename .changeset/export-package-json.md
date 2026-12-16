---
"@supabase/pg-delta": patch
"@supabase/pg-topo": patch
---

Export `./package.json` from `@supabase/pg-delta` and `@supabase/pg-topo`, so tools can resolve the installed version (`require.resolve("@supabase/pg-delta/package.json")`) instead of failing with `ERR_PACKAGE_PATH_NOT_EXPORTED`.
