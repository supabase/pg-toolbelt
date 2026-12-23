---
"@supabase/pg-topo": patch
---

Quoted names containing a colon, such as `"a:b".c` and `a."b:c"`, are no longer treated as the same object. Diagnostics now escape a colon or backslash in a name, for example `table:a\:b:c:`.
