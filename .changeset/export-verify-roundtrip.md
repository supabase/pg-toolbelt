---
"@supabase/pg-delta": minor
---

Add `verifyExportRoundTrip` and `renderExportRoundTripWarning`: reload an export into a fresh shadow, plan it against the source with the export's profile, and report the objects the export does not reproduce (or the statement that failed to load), with a `pg_dump` repro for an issue report. `buildSchemaExport` now returns its `sourceExtract`, and `planSchemaFiles` accepts it as `targetExtract` to skip a second extract of the target. Load-failure diagnostics now carry the failing file, line, statement and SQLSTATE in `context`.
