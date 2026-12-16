---
"@supabase/pg-delta": minor
---

Add `--extract-concurrency <n>` to CLI commands that read a live catalog. Extraction stays serial by default and uses at most five connections per pool when enabled.

Library callers can set `ResolveProfileOptions.extractConcurrency` as the default for all extractions through a profile, including shadow extraction and apply/prove re-extraction. A per-call `concurrency` value takes precedence.
