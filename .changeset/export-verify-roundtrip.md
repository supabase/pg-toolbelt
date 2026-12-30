---
"@supabase/pg-delta": minor
---

Add `verifyExportRoundTrip` and `renderExportRoundTripWarning`: reload an export into a fresh shadow, plan it against the source with the export's own profile inputs, and report the objects the export does not reproduce (or the statement that failed to load). A check that cannot run returns `skipped` with a typed `code`, never a mismatch. `buildSchemaExport` now returns its `sourceExtract` and `profileInputs`, and `planSchemaFiles` accepts the extract as `targetExtract` to skip a second extract of the target. `SchemaFrontendError` now carries a `code`, and a role that cannot read `pg_control_system()` raises it (code `identity_unavailable`) instead of a plain `Error`. Load-failure diagnostics now carry the failing file, line, statement and SQLSTATE in `context`.
