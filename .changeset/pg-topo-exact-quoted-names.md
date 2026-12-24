---
"@supabase/pg-topo": patch
---

Quoted names with leading or trailing spaces or literal quotes, such as `" x"` and `"""x"""`, are no longer treated as the same object as `x`. Quoted sequence names in `nextval('…'::regclass)` and quoted enum names in `do` blocks now keep their case.
