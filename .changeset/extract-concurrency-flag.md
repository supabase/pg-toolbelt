---
"@supabase/pg-delta": minor
---

Add an opt-in `--extract-concurrency <n>` flag to every CLI command that extracts a catalog (`plan`, `diff`, `drift`, `snapshot`, `apply`, `prove`, `schema export` and `schema apply`). It passes `n` to `ExtractOptions.concurrency`, so each catalog is extracted over up to `n` connections that share one snapshot, with output identical to a serial extraction, and sizes each connection pool to fit (at most 8). Without the flag, extraction stays serial and pools keep 5 connections. The `buildSchemaExport` and `planSchemaFiles` library frontends accept the same setting as `extractConcurrency`.
