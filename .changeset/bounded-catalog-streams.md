---
"@supabase/pg-delta": minor
---

Add `--extract-concurrency <n>` to CLI commands that read a live catalog. Extraction stays serial by default and uses at most five connections per pool when enabled.
