---
"@supabase/pg-delta": patch
---

Stop reporting a spurious `dangling_edge` warning for generated column expressions. The extractor keeps the generated column's real dependencies for migration ordering and still warns about genuinely missing facts.
