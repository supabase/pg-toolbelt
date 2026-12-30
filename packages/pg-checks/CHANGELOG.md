# @supabase/pg-checks

## 0.1.0-alpha.1

### Patch Changes

- 8aeb245: Vendor splinter 2026.11.0.

## 0.1.0-alpha.0

### Minor Changes

- d7320ae: First release of `@supabase/pg-checks`: security checks on migration apply. It vendors splinter 2026.09.1 split per rule, validates the `[db.migrations.checks]` policy, builds the in-transaction check block (`SB001` blocked, `SB002` timed out) and the warn reads (after commit, or before commit for one-string executors), and parses findings with fix suggestions.
