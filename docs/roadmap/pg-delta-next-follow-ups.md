# pg-delta-next — known pitfalls & follow-ups

Captured from the code review of PR #315 (orderless declarative apply, grouped
export, formatting, redaction). These are **known, accepted** at merge time —
recorded here so they aren't rediscovered. Nothing below blocks the stacked
`feat/pg-delta-next` line from landing, but each should be picked up before the
engine is promoted past preview.

Severity legend: **P1** correctness/safety, **P2** contract/coverage gap,
**P3** cleanup/maintainability.

> **Cutover triage (2026-08):** see the "Old-engine differential review" section
> below for the triage of the differential review against the legacy engine.
> This ledger was reconciled against the code on 2026-08-04 — a number of
> entries below had already been fixed (each now carries a ✅ with its commit).

## P1 — correctness & safety

### Co-located shadow can execute cluster-global DDL against the live cluster — ✅ core hole fixed in this PR

`packages/pg-delta-next/src/frontends/load-sql-files.ts` applies each file inside
`BEGIN`/`COMMIT`, which already blocks every cluster-global non-transactional
statement (`ALTER SYSTEM`, `CREATE/DROP DATABASE`, `CREATE/DROP TABLESPACE`,
`VACUUM`, …) with `SQLSTATE 25001`. The actual escape was the 25001 **raw
fallback**: `applyFile` re-ran the offending single statement via
`client.query(sql)` *outside* the transaction, so on a co-located shadow (which
shares the target's live cluster) those statements executed against the customer's
cluster and persisted after the shadow was dropped.

**Fixed:** the raw fallback is now gated by `RAW_FALLBACK_ALLOWLIST` — one entry,
`CREATE INDEX CONCURRENTLY`, the only non-transactional statement a declarative
schema legitimately contains. Every other 25001-raiser is refused with a
`ShadowLoadError` (`unsupported_non_transactional`) instead of running
unsandboxed; this also closes `CREATE SUBSCRIPTION (connect = true)` opening a
live replication connection from the shadow. Deterministic loader refusals now
rethrow immediately rather than being retried until the round budget exhausts.
Regression coverage in `tests/load-sql-files-atomicity.test.ts` (a `VACUUM` file
is refused; a `CREATE DATABASE` file is refused and never creates the sibling
database; `CREATE INDEX CONCURRENTLY` still loads).

**Deliberately not done (low likelihood — see review discussion):** the engine
never emits these statements and Supabase declarative schemas realistically never
contain them (on managed Supabase the applier isn't even superuser, so they fail
permission-denied rather than leak). So the two heavier layers from the design
were skipped:

- Extending `CLUSTER_DDL_RULES` / flipping it to an allowlist for an *up-front*
  refusal (before the shadow is provisioned) and to also catch the *transactional*
  cluster-global forms (`ALTER DATABASE … SET`, `GRANT … ON DATABASE`).
- Post-load `pg_database` / `pg_tablespace` snapshot checks (mirroring the
  existing role-leak snapshot) to catch dynamic-SQL-smuggled transactional forms.

The genuinely airtight fix remains the isolated ephemeral cluster in
[ephemeral-shadow-design.md](ephemeral-shadow-design.md); the fallback allowlist
is correct and useful regardless of whether that lands.

### pg-topo total-order change flips pg-delta declarative-apply on cycles — ✅ resolved in this PR

`packages/pg-topo/src/analyze-and-sort.ts` now returns `ordered` as a **total
order** that appends dependency-cycle members, where it previously returned only
the acyclic-drainable prefix (cycle members surfaced separately via
`cycleGroups`). `@supabase/pg-topo` is a published package and
`packages/pg-delta/src/core/declarative-apply` consumes `ordered` directly: on a
genuine cycle its status now flips from silent-success-with-fewer-statements to
`stuck` — the correct outcome, since an unbreakable cycle cannot be applied and
should fail loudly rather than silently drop statements.

**Resolved:**

- Semver: the changeset (`.changeset/pg-topo-total-ordered.md`) is bumped from
  patch to **minor** and its wording now spells out the consumer-observable
  behavior change (declarative apply reports `stuck` on a true cycle instead of
  a partial success).
- Coverage: `packages/pg-delta/tests/integration/declarative-apply.test.ts` now
  has a cycle case (mutual-FK tables) asserting every input statement reaches
  the applier (`totalStatements === 3`), a `CYCLE_DETECTED` diagnostic, and a
  `stuck` result. Verified RED against the pre-total-order behavior
  (`totalStatements` was `1` — the two cyclic tables were dropped from
  `ordered`).

### Formatter strands the action keyword on every `ALTER TABLE` under `--format` — ✅ resolved in this PR

In `packages/pg-delta-next/src/frontends/sql-format/`, `scanTokens` drops
double-quoted identifiers, so `formatAlterTable`'s positional cursor landed on
the action keyword and `skipQualifiedName` (`tokenizer.ts`) consumed it. Because
the renderer's `qid()` **always** double-quotes, every engine-rendered
`ALTER TABLE "s"."t" <ACTION> …` hit this when formatting was enabled:

```
ALTER TABLE "public"."users" ADD
    COLUMN a int
```

This affected **all** `ALTER TABLE` forms (`ADD COLUMN`, `ENABLE ROW LEVEL
SECURITY`, `REPLICA IDENTITY`, …) and the sibling `formatAlterGeneric`
(`ALTER MATERIALIZED VIEW`/`DOMAIN`/`FOREIGN TABLE`/…).

**Fixed:** both `formatAlterTable` and `formatAlterGeneric` now find the name's
true end from the raw statement via `qualifiedNameEnd` (the helper the
CREATE-family formatters already use), instead of positional token indexing.
Regression coverage lives in `format-quoted-names.test.ts`.

**Remaining follow-up (same root cause, different symptom):**
`keyword-case.ts` (`isCaseableInContext` / the ALTER handler around line 846)
still uses `skipQualifiedName` to find the action-token region, so for a
quoted-name `ALTER TABLE` the per-action keyword-casing loop starts one token
late and can skip casing the first action keyword. Lower severity (casing, not
stranding) — fix it the same way (anchor on `qualifiedNameEnd`) when the
keyword-case pass is next touched.

## P2 — contract & coverage gaps

### pg-delta CI does not re-run on pg-topo changes — ✅ resolved in this PR

`.github/workflows/tests.yml` gated the pg-delta unit/integration/check-types
jobs on `packages/pg-delta/**` (or root) only. A pg-topo-only change — like this
PR's `ordered` contract change — never re-ran pg-delta's suites, even though
pg-delta imports `@supabase/pg-topo` at runtime. (The merge queue forces all
outputs true, so the gap was real at PR-review time but masked at merge time.)

**Fixed:** the `pg-delta` check-types step, `pg-delta-unit`,
`pg-delta-test-image-hash`, and `pg-delta-integration` jobs now also fire on
`needs.detect-changes.outputs.pg-topo == 'true'`. The `detect-changes` action
already emitted a `pg-topo` output, so no filter change was needed. `knip
(pg-delta)` was intentionally left on the pg-delta-only gate — it inspects
pg-delta's own unused code, which a pg-topo change cannot affect.

### Changesets version a private package — ✅ resolved in this PR

55 changesets target `@supabase/pg-delta`, which is `"private": true` /
`0.0.0`. The repo is in changeset pre-release (alpha) mode and
`.changeset/pre.json`'s `initialVersions` doesn't list pg-delta-next, so
`changeset status` planned a **minor** bump for it — the release workflow would
have consumed all 55 into a `chore: release` PR that bumps the unpublishable
package and writes a large CHANGELOG (`changeset publish` skips private packages,
so this was churn, not breakage).

**Fixed:** added `@supabase/pg-delta` to `.changeset/config.json` `ignore`.
This is safe and non-destructive — all 55 changesets are standalone (they
reference no other package) and no published package depends on pg-delta-next, so
`ignore` neither errors nor cascades. The changesets are preserved (ignored
changesets aren't consumed) and `changeset status` now plans only
`@supabase/pg-topo` (patch). When pg-delta-next is eventually published, remove
it from `ignore` to release the accumulated history.

### `elideCascadeSubsumedPolicyDrops` ignores policy→role references

`packages/pg-delta-next/src/plan/internal.ts` judges whether a dropped object is
load-bearing from `pg_depend` edges only. A policy's referenced roles live in
`pg_shdepend` and are carried on the fact payload (`roles`), not as graph edges,
so a role-referencing policy's `DROP POLICY` can be elided as cascade-subsumed.
The `DROP OWNED BY <role>; DROP ROLE <role>` sequence in `rules/roles.ts` covers
the general case, but the sole-role-in-policy ordering is untested
(`policy-drop-compaction.test.ts` covers only the view case). **Follow-up:** add
the role scenario to the corpus.

### `elideCoCreateRevokeBeforeGrant` guard reads only desired facts

The `defaultGrantsOutside` guard in `internal.ts` inspects only **desired**
`defaultPrivilege` facts, so a *source-only* `ALTER DEFAULT PRIVILEGES` being
dropped in the same plan can still fire at create time — leaving the applied ACL
a superset of desired. The proof loop diffs ACLs post-apply, so any
corpus-covered scenario is safe; an uncovered one ships undetected.
**Follow-up:** add a corpus scenario that drops a source-only ADP alongside a
co-created grant.

### pgmq tables excluded by a name-glob bandaid

`packages/pg-delta-next/src/policy/supabase.ts` re-includes user triggers in
managed schemas, then carves pgmq's `q_*`/`a_*` queue/archive tables back out by
name glob (scoped to the `pgmq` schema). The comment concedes this compensates
for pgmq creating its tables via `pgmq.create()` rather than `CREATE EXTENSION`,
so extract-time `pg_depend` `'e'` membership misses them. If pgmq changes its
internal naming — or a user creates a `q_*` table inside the pgmq schema — the
classification is wrong. **Deeper fix:** tag pgmq-created objects as
extension/owner-owned at extraction time so the generic ownership exclusion
covers them.

### `$1$…$1$` digit dollar-tags mis-scanned

`sql-scanner.ts`'s `readDollarTag` (and the regex in `load-sql-files.ts`) accept
digit-leading dollar tags, so `$1$…$1$` is treated as a dollar-quoted span even
though Postgres parses `$1` as a positional parameter. Unlikely in
engine-rendered SQL; low severity but a real divergence from Postgres
tokenization.

## P3 — cleanup (batch into a follow-up chore PR)

- **Three hand-rolled SQL scanners, two disagreeing.** `walkSql`
  (`sql-scanner.ts`) and `protectDollarQuotes` (`protect.ts`) don't nest-count
  block comments; `maskLiteralsAndComments` (`load-sql-files.ts`) does. Unify on
  one scanner (this also closes the `$1$` item above).
- **`quoteIdent` re-implemented ~6×** (`plan/render.ts`, `core/stable-id.ts`,
  `cli/shadow.ts`, `load-sql-files.ts` ×2, `proof/prove.ts`). Extract one
  helper; runtime/CLI callers can use `escapeIdentifier` from `pg`.
- **`formatMixedItems` is a byte-for-byte duplicate** of `formatKeyValueItems`
  (`format-utils.ts`). Delete it; point its call sites at the original.
- **Dead branches** in `keyword-case.ts` `isCaseableInContext` (`OR`, and
  `AS`+`CREATE`) return the same value as the fall-through default.
- **`cmdSchemaApply` is a ~600-line God-function** (`cli/commands/schema.ts`):
  duplicated role-name derivation, 5× copy-pasted enum-flag validation. Split
  into `parseApplyFlags` / `resolveScopeAndProfile` / `prepareFiles` /
  `resolveShadow` / `runApply`, add a `parseEnumFlag` helper.
- **Perf nits:** `internal.ts` teardown scans the full edge list per destroyed
  id (use the existing `incomingEdgesByEncoded` reverse index, cf.
  `replacement-expansion.ts`); `diff.ts` and `snapshot.ts` sort comparators
  rebuild keys per comparison (Schwartzian transform); `keyword-case.ts` makes
  two full passes (scanTokens + walkSql); `load-sql-files` does 3 round-trips per
  file; `schema.ts` calls `mkdirSync` per exported file.
- **Test/script infra duplicated from pg-delta:** `tests/containers.ts` and
  `scripts/sync-supabase-base-images.ts` re-derive helpers that already exist in
  pg-delta's test/script harness (`ensureSupabaseDbMajorVersion` is already
  exported). `collectSqlFiles` duplicates pg-topo's `discoverSqlFiles`. `hash.ts`
  vs pg-delta `fingerprint.ts` is likely a deliberate independent equality
  surface — add a comment saying so, so nobody "fixes" it by importing.
- **`protect.ts` body-protection kind list** is hand-maintained and disconnected
  from the per-kind rule metadata the renderer uses; drive it from the same
  metadata so the formatter and plan agree on which kinds carry an opaque body.
- **`formatters.ts` repetition:** ~18 hand-written command-prefix guards and a
  copy-pasted parenthesized-list assembly → `matchesPrefix` + `formatParenBlock`
  helpers.

## Documented, by-design (no action — recorded so they aren't re-flagged)

- **`rootHash` folds reference-only facts** (`core/fact.ts`). Intentional: the
  apply fingerprint gate relies on it, so a plan is only applicable against the
  same baseline. Consequence: the same database fingerprinted under different
  profiles yields different `rootHash`es, and `view.facts()` includes
  reference-only platform/extension facts. Consumers that care must filter
  `referenceOnly`; the load-bearing ones already do.
- **pg-topo README** states `ordered` "always contains every input statement
  exactly once." Accurate for *statements*, but a file that fails parsing
  contributes zero statement nodes and is therefore absent. pg-delta's
  declarative-apply has no `PARSE_ERROR` fallback, so a parse failure yields a
  silently-incomplete apply reported as success. Doc-wording + consumer-hardening
  follow-up.
- **Deleted dogfood differential harness** (`differential.test.ts`,
  `old-engine.ts`). Not a coverage loss: the new proof loop applies each scenario
  against real Postgres and diffs the resulting facts against ground truth — a
  stronger check than comparing two engines. Only the cross-engine
  *diagnostic-quality* comparison is gone.

## PR #315 review triage (Codex)

**Fixed in this PR (P1):**

- `export-manifest.ts` — fail closed on a malformed manifest.
- `view.ts` — preserve reference-only marks across fact projection.
- `schema.ts` — re-check executable SQL after `--skip-cluster-ddl` stripping.
- `load-sql-files.ts` non-role cluster DDL — already closed by the 25001
  fallback allowlist (see the shadow item above).
- `.changeset/pg-topo-total-ordered.md` — already bumped to minor.

**False positive:** `dbdev-roundtrip.test.ts` "missing dbdev fixture helper" —
`scripts/lib/bootstrap-dbdev-fixture.ts` is committed and tracked.

**Deferred P1 — owner-based policy exclusion is blind under `--scope database`
— ✅ resolved (Unit H; see "Supabase roundtrip hardening" below — the managed
view is now `projectManagementScope(resolveView(raw, …), scope)` in one place):**

`cmdSchemaApply` projects both fact bases to management scope (`schema.ts:936-937`)
*before* `plan()` applies the policy. `projectManagementScope("database")` prunes
`role`/`membership` facts and every `owner` edge (they point at roles); the policy
owner predicate (`policy.ts:~397`) resolves owner from that edge (the extractor
never populates `payload.owner`), so the Supabase `{ owner: SUPABASE_SYSTEM_ROLES }`
exclusion (`supabase.ts:322`) can't match — a platform-role-owned object in a USER
schema (e.g. a `supabase_admin`-owned table in `public`) is treated as managed and
planned for DROP/ALTER. Data loss, in the default scope. (`schema export` already
composes the correct order — `resolveView` then project — so an export omits these
objects while a subsequent apply drops them.)

Deferred to its own PR because it changes core plan/apply/prove signatures and has
deliberate test-harness fallout. Recommended fix (Fable design):

- Add a trailing `scope: ManagementScope = "cluster"` param to `resolveView`
  (`policy.ts`) that applies `projectManagementScope` as the LAST step — owner
  edges are intact when the owner rule is evaluated, and
  `excludeFactsAndDescendants` already carries `referenceOnly` forward.
- Thread `scope` through `PlanOptions.scope` → `Plan.scope` (stamped like
  `capability`) → both `resolveView` calls in `change-set.ts` → the `apply`
  fingerprint gate (`apply.ts:145`) → both `resolveView` calls in `prove.ts:436`.
- In `schema.ts`, delete the two `projectManagementScope` calls (936-937) and the
  one in the fingerprint-gate re-extract closure (1000-1004); pass `scope` in
  `planOptions` instead. Export path unchanged.
- `"cluster"` (default) makes `projectManagementScope` identity, so the DB-to-DB
  plan path and the corpus are byte-identical (verify with a full corpus run).
- **Test-harness landmine:** `supabaseCluster()` connects as `supabase_admin` (a
  system role), so `phase2b-seed-shadow.test.ts` shadow objects become owner-
  excluded and strand requirements. Fix those tests to apply as a non-system
  login role (as `supabase-dsl-e2e.test.ts` already does) — do NOT weaken the fix.
- RED: a supabase-profile integration test where a `supabase_admin`-owned table in
  `public` must survive `schema apply --scope database --profile supabase` (today
  it is planned for DROP). Plus `resolve-view.test.ts` unit cases for the new param.

**Deferred P2 (tracked follow-ups; not blocking this PR):**

- ✅ **resolved** — `extract/routines.ts` window functions: `prokind 'w'` is now
  in the extraction query and the dependency resolver
  (`src/extract/routines.ts:37`, `src/extract/dependencies.ts:104`). Was: the
  resolver used `('f','p','a')` only.
- `integrations/seed-assumed-schemas.ts` — quick-mode supabase seeding filters out
  platform extension members (e.g. `pg_graphql`), so a user object referencing
  one fails to load in the co-located shadow. Seed the owning platform extension
  or keep those members.
- `frontends/sql-order.ts` `orderForShadow` — drops parse diagnostics, so a
  library caller can silently pass a partial desired state (same root as the
  pg-topo PARSE_ERROR item above). Return the analysis or throw on blocking
  diagnostics.
- `cli/commands/schema.ts` — co-located shadow lifecycle: `process.exit` skips
  the `finally` that drops `pgdelta_shadow_*` (Bun); `--isolated-shadow` on the
  co-located path skips the role-leak snapshot; dynamic (DO-block) cluster DDL
  isn't contained. (Related to the deferred shadow-hardening layers above.)
- Redaction/legacy-snapshot handling: `apply.ts`, `drift.ts`, `schema.ts` —
  treat legacy (unstamped) snapshots/exports as unredacted; `routines.ts` reject
  snapshots missing routine metadata.
- `plan/rules/helpers.ts` / `frontends/export-sql-files.ts` — preserve built-in
  defaults when dropping ADPs; avoid seeding non-ambient reference-only facts.
- Test hygiene: `redaction-output.test.ts` and `policy.test.ts` create databases
  / roles on the shared cluster without dropping them (leak); the
  `privilege-operations--create-grant-drop-unrelated` corpus case needs
  `isolatedCluster: true` so the CREATE ROLE + GRANT ordering is actually tested.
- `plan/internal.ts` `elideCascadeSubsumedPolicyDrops` — a policy's `TO <role>`
  refs live in the payload, not as edges, so dropping a table+role can elide the
  only `DROP POLICY` that releases the role (also on our own review list).
- ✅ **resolved** — `frontends/load-sql-files.ts` `CLUSTER_DDL_RULES` user
  mappings: the role regexes now carry a `user(?!\s+mapping)` negative lookahead
  (`load-sql-files.ts:373-395`), so `CREATE/ALTER/DROP USER MAPPING` is no
  longer refused/stripped under database scope.
- `frontends/load-sql-files.ts` `maskLiteralsAndComments` — treats only doubled
  quotes as escapes, not `E'...\''` backslash escapes, so an `E`-string with a
  `;` can mis-split and trip the cluster-DDL / statement scanners. Make the mask
  E-string-aware (or reuse the sql-format scanner).
- `cli/commands/schema.ts` — a dir with `SET ROLE` / `SET SESSION AUTHORIZATION`
  / `SET search_path` leaves session state on the pooled client after the load
  (survives COMMIT), so validation/extraction can run under the wrong role. Reset
  session state after loading or isolate it.
- `plan/phases/action-emitter.ts` — default-ACL hygiene on replaced objects keys
  off the FINAL owner, but under `--restrict-to-applier` the recreate runs as the
  applier, so an applier-level ADP grant can survive without a matching REVOKE.
  Key the hygiene off the creator/applier role for recreated objects.
- Redaction safety: `extract/sensitive-options.ts` redacts `file_fdw`'s standard
  `filename` (not in the allowlist), producing a placeholder path that applies to
  a bogus file; `extract/publications.ts` keeps `enabled: true` for a redacted
  subscription, so a default redacted export can activate a worker against a
  placeholder conninfo. Both should preserve the non-credential value or refuse.

## PR #299 review triage (Codex) — engine-hardening backlog

Context: PR #299 promoted the clean-room engine to `@supabase/pg-delta` (the hard
switch). Codex re-reviews every commit and re-surfaces **pre-existing** engine gaps
— the switch itself only moved the package and added the build/CI/docs, so the
engine code is byte-identical to pre-switch. **None of these are switch
regressions**, and none were fixed in #299 (scope kept to the switch). They belong
to the engine-hardening track, alongside the extract-completeness fixes already
landed here (reloptions, aggregate/range/identity/subscription options: `f530082`,
`1fbdc69`, `528bc60`, `ed1bcdd`, `a638ecf`). Recorded with `comment_id`s for pickup.

### Batch A — planning/extract crashes on legitimate declarative input (highest value)

These make `plan` / `schema apply` / `export` throw on inputs a user can legitimately
author. The first two share the "nullable/`false` transition → `str()` throws → route
to **replace**" pattern already used for policy clause removal (`d2cdbf7`).

- **constraint validated→NOT VALID** — ✅ **resolved** (`e1f46694`): routed to
  replace (`src/plan/rules/constraints.ts:63-82`); corpus
  `domain-operations--not-valid-constraint`. Was: `validated` delta with
  `to === false` called `str(to)` and aborted (comment `3537607442`).
- **foreign server VERSION removal** — ✅ **resolved**:
  `replaceWhen: (_from, to) => to == null` (`src/plan/rules/foreign.ts:73`);
  corpus `foreign-data-wrapper-operations--remove-server-version`. Was:
  `version` → `null` threw in the alter path (comment `3537607455`).
- **enum rebuild with enum-array column** — ✅ **resolved** (`c410cd19`): the
  rewrite reads each dependent column fact's desired type and renders the array
  cast (`src/plan/rules/types.ts:389-398`); corpus
  `type-ops--enum-replace-array-column`. Was: scalar `TYPE <enum>` rendered
  unconditionally (comment `3537607496`).
- **reference-only export member under a managed non-public schema** — ✅ **resolved**
  `src/frontends/export-sql-files.ts` (comment `3537607461`). Member seeded into
  the pristine baseline without its schema parent → `buildFactBase` missing-parent
  throw before any file renders. **Fix:** exclude extension members from the export
  baseline (via `extensionMemberReferenceOnly`) — they never need seeding
  (`CREATE EXTENSION` materializes them; the requirement guard's
  `memberExtensionPresent` satisfies any consumer), and the managed install schema
  is still exported so the result reloads. Regression:
  `tests/export-extension-member-parent.test.ts`.
- **user mapping on a filtered extension-owned server** — ✅ **resolved**
  (`3aa068c0`): mappings share the server's `notExtensionMember` anti-join
  (`src/extract/foreign.ts`); regression
  `tests/foreign-extension-user-mapping.test.ts`. Was: orphan mappings parented
  to an absent server fact → missing-parent throw (comment `3537607477`).

### Batch B — rendering / access / library correctness

- **zero-argument aggregate metadata** — ✅ **resolved** (`9c9c81d9`): renders
  `(*)` for empty args (`src/plan/render.ts:68-70`); corpus
  `aggregate-operations--comment-zero-arg`. Was: `()` rendered, failing the
  metadata statement (comment `3537607470`).
- **role security labels touch `pg_authid`** — ✅ **resolved** (`56729c76`):
  joins through `pg_roles` (`src/extract/security-labels.ts:230`); regression
  `tests/nonsuperuser-extraction-gaps.test.ts`. Was: superuser-only `pg_authid`
  read failed non-superuser extraction (comment `3537607465`).
- **default apply gate ignores plan redaction mode** — ✅ **resolved**
  (`56729c76`): the default re-extract passes
  `redactSecrets: thePlan.redactSecrets ?? true` (`src/apply/apply.ts:235`).
  Was: an unredacted plan re-extracted redacted, so the fingerprint gate
  rejected an unchanged target (comment `3537607487`; display-vs-apply
  redaction follow-up `3428269873` still open).

### Earlier open extract-completeness batch (same track)

From the same review stream; jgoux fixed several siblings, these remain for pickup —
role membership SET/INHERIT options (`3530186654`), database-scoped role GUCs
`setdatabase<>0` (`3530186665`), unlogged sequences `relpersistence` (`3530186678`),
matview populated state `WITH [NO] DATA` (`3530186683`), user-defined base types
(`3530186693`), user-rule dependency resolution to rule facts (`3530186701`), custom
identity sequence names (`3530186709`), foreign-column FDW options `attfdwoptions`
(`3530186714`), ~~PG18 virtual generated columns (`3530186719`)~~ ✅ resolved
(`relations.ts:292`, `tables.ts:802`), publication
`publish_generated_columns` (`3530186730`), role connection limits `rolconnlimit`
(`3530186736`), multiple-inheritance parents (`3536715681`), foreign-table partition
attachments (`3536715689`), non-relocatable extension `SET SCHEMA` (`3536715698`),
enum metadata restore after value-set rebuild (`3536715704`), partial default-privilege
reset before grants (`3536715708`), ~~window-function dependency resolution
`prokind='w'` (`3536715714`)~~ ✅ resolved (`routines.ts:37`,
`dependencies.ts:104`), publication-member rebuild on table replace (`3536715717`).

### Wave 2 (re-review of commit `ada0ab5`) — more of the same track

Planning / export / apply fidelity:

- **typed-table `OF` relationships** — `src/plan/rules/tables.ts:64` (comment
  `3537805071`). A `CREATE TABLE ... OF composite_type` renders as an ordinary
  `CREATE TABLE (...)`; the only catalog difference is a depends-edge (which emits no
  DDL), so typedness-only changes no-op and from-empty plans recreate typed tables as
  ordinary ones. Needs a `pg_class.reloftype` marker on the payload to drive replace.
- **by-object export FK atomicity** — `src/frontends/export-sql-files.ts:388` (comment
  `3537805092`). By-object export appends every table action to one file, but
  `loadSqlFiles` applies each file atomically; for mutually-dependent FKs the plan is
  correctly ordered but regrouped so each file's FK references the other's not-yet-
  committed table → both roll back. Keep FK alters in dependency-order runs / separate
  files to preserve the by-object fidelity contract.
- **policy `TO`-role release before DROP ROLE** — ✅ **resolved**: the alter
  releases every role in `fromRoles` not present in `toRoles`
  (`src/plan/rules/policies.ts:63-65`). Was: `ALTER POLICY … TO …` neither
  released nor consumed the old role (comment `3537805111`). The sibling
  `elideCascadeSubsumedPolicyDrops` payload-roles gap is still open.

Extract-completeness / coverage (invisible drift):

- **ICU collation rules** — `src/extract/types.ts:298` (comment `3537805075`).
  `pg_collation.collicurules` isn't hashed, so a `RULES`-only difference compares equal
  and from-empty emits `CREATE COLLATION` without the rules.
- **user-defined conversions unmodeled** — `src/extract/unmodeled.ts:62` (comment
  `3537805081`). The completeness probe omits `pg_conversion`, so a `CREATE CONVERSION`
  yields neither a fact nor an `unmodeled_kind` diagnostic — strict coverage silently
  ignores it.
- **extension-member columns dropped from the reference view** —
  `src/extract/relations.ts:138` (comment `3537805086`). The anti-join skips column
  facts of an ext-owned table even when the table is kept as a member, so column
  satellites (comment/seclabel) and column-level edges dangle. Keep columns as
  reference-only descendants.
- **column-level privileges** — `src/extract/relations.ts:129` (comment `3537805098`).
  `pg_attribute.attacl` (`GRANT SELECT (col)`) isn't emitted as an `acl` satellite, so
  column-grant-only diffs are invisible and from-empty exports drop them.
- **role comments in cluster scope** — `src/extract/roles.ts:32` (comment `3537805102`).
  Cluster-scope role facts never emit a comment satellite, so `COMMENT ON ROLE` drift is
  invisible and from-empty cluster exports omit it (the renderer already supports it).

### Wave 3 (re-reviews of `671a799` / `5e26a52`) — more extract-completeness / replace-cascade

Only the findings NOT already listed above (Codex re-issues the earlier ones — role
membership options, db-scoped GUCs, unlogged sequences, matview populated, range
CANONICAL, foreign-column `attfdwoptions` — with fresh comment_ids each pass).

Replace / apply cascade:

- **FDW server children rebuild on replace** — ✅ **resolved** by `da2d75c1`.
  Replacement emission recursively drops children across non-cascading server
  boundaries, recreates surviving descendants after the server, and is pinned in
  both directions by `foreign-data-wrapper-operations--replace-server-with-children`.
  The original finding was comment `3537910549`.

Extract-completeness (invisible drift / wrong from-empty replay):

- **composite attribute order** — `src/extract/types.ts` (comment `3537910546`). ✅ **partially
  resolved** (Unit A, this branch): `attnum` is now carried as non-semantic `_position` and the
  from-empty composite `CREATE TYPE` renders in declared order, so reconstruction no longer
  changes row layout. STILL OPEN: the order-only-diff-*detection* half — a field-order-only
  difference still compares equal (position is `_`-excluded from the hash by design), so a live
  reorder is not detected as a delta. Making position semantic needs type-rebuild machinery for
  order-only changes and would invalidate every snapshot/baseline — deferred.
- **comments on constraint-backed indexes** — `src/extract/relations.ts:272` (comment
  `3537910554`). The index anti-join drops the index fact for a PK/unique/exclusion
  constraint, and the constraint extractor reads only `pg_constraint` comments, so a
  `COMMENT ON INDEX` on that index is lost.
- **table tablespaces** — `src/extract/relations.ts:82` (comment `3537910560`).
  `pg_class.reltablespace` isn't hashed and no create/alter renders `TABLESPACE`;
  tablespace-only diffs no-op and from-empty replay uses the default tablespace.
- **table access methods** — `src/extract/relations.ts:36` (comment `3537910571`).
  `pg_class.relam` (`CREATE TABLE … USING …`) isn't recorded; AM-only diffs compare
  equal and from-empty replay uses the default table AM.
- **column storage metadata** — `src/extract/relations.ts:100` (comment `3537910575`).
  `SET STORAGE` / `SET COMPRESSION` / `SET STATISTICS` (on `pg_attribute`) aren't
  extracted or rendered; those-only diffs are invisible and from-empty replay uses
  defaults.
- **role `VALID UNTIL`** — `src/extract/roles.ts:30` (comment `3537910580`). The
  password-expiry attribute isn't on the role payload; a login role differing only by
  expiry compares equal and from-empty cluster export drops it.
- **subscription `failover`** — `src/extract/publications.ts:135` (comment `3537910587`).
  The version-gated subscription option list stops at `run_as_owner`/`origin`; a
  `failover`-only difference hashes identically and from-empty replay omits it.
- **subscription `password_required`** — `src/extract/publications.ts` (PR #388
  Codex re-review; the only NEW fragment in that batch). `subpasswordrequired`
  (PG16+) isn't extracted, so `password_required = false` compares equal to the
  default and a recreate re-enables it. Superuser-only DDL that interacts with
  the `subconninfo` secret-redaction path — handle with the `failover` entry
  above. Tracked in Linear CLI-2134.

### Wave 4 (re-review of `bd68f7b`) — apply-ordering / access / shadow

New findings only (multiple-inheritance parents `3538433909` and window-function deps
`3538433920` are re-issues of `3536715681` / `3536715714` above).

Apply ordering / cascade (plan can fail at apply):

- **release old sequence owner before dropping it** — ✅ **resolved**:
  `sequenceOwnedBySpecs` takes `releaseOld` and populates `releases`
  (`src/plan/rules/sequences.ts:104`, `helpers.ts:476-512`). Was: the alter
  consumed only the new owner, so the old table could drop first (comment
  `3538433876`).
- **order in-place alters after new dependencies** — ✅ **resolved**: column
  type alters consume the new target via `dependencyConsumes(view, fact.id)`
  (`src/plan/rules/tables.ts:256`). Was: the desired dependency edge was never
  walked, so the ALTER could sort before the CREATE (comment `3538433892`).
- **move extensions before dropping their old schema** — ✅ **resolved**: the
  move declares `releases: [{ kind: "schema", name: str(from) }]`
  (`src/plan/rules/schemas.ts:107`), ordering it before `DROP SCHEMA old`. Was:
  only `new` was consumed (comment `3538433899`).

Access / shadow correctness:

- **subscription conninfo read as non-superuser** — ✅ **resolved**
  (`56729c76`): the query includes `subconninfo` only after a
  `has_column_privilege` probe (`src/extract/publications.ts:145-152`);
  regression `tests/nonsuperuser-extraction-gaps.test.ts`. Was: the
  unconditional select aborted non-superuser diffs (comment `3538433886`).
- **shadow emptiness check misses non-relation objects** —
  `src/frontends/load-sql-files.ts:459` (comment `3538433916`). The guard checks only
  `pg_class`, so a shadow pre-loaded with enums/domains/routines/collations/extensions/
  default-privileges is treated as empty; the load then extracts that pre-existing state
  as if it were declared, contaminating the desired fact base. Cover all managed catalogs.

## Supabase roundtrip hardening (non-superuser Cloud fidelity) — this branch

Driven by the Supabase roundtrip acceptance harness (`scripts/roundtrip-supabase.ts`)
applying as the production-faithful role a real Cloud project hands users: a NON-superuser
`postgres` that is a member of `supabase_privileged_role` (not the `supabase_admin` the test
harness previously stood in with — see `tests/containers.ts`). The old SUPERUSER shim masked
a series of real non-superuser failures, each fixed RED-first on this branch:

- **composite attribute order** — Unit A (see above; ✅ render/export, detection deferred).
- **body validation blocked user applies on platform code** — ✅ Unit B: routine-body
  validation failures in seeded (assumed-schema) schemas are now named warnings, not hard
  errors; user-schema failures still block and now name the routine; the CLI prints the
  per-routine `ShadowLoadError.details`.
- **body validation of non-sql/plpgsql routines** — ✅ Unit G
  (`src/frontends/load-sql-files.ts`): the pass is scoped to `lanname IN ('sql','plpgsql')`
  (the only bodies `check_function_bodies` validates). `LANGUAGE internal` range-support
  functions auto-generated by `CREATE TYPE … AS RANGE` are non-superuser-uncreatable and
  have no checkable body.
- **co-located seed not replayable by non-superuser** — ✅ Unit C
  (`src/integrations/seed-assumed-schemas.ts`): the seed omits `defaultPrivilege` facts and
  skips routines whose `pg_proc.proconfig` sets a superuser-only GUC (carried structurally
  as non-semantic `_configGucs`; NO SQL-text editing — see the doctrine in
  `.github/agents/pg-toolbelt.md`) plus their in-seed dependents.
- **system-role ADP exported as user state** — ✅ Unit E (`src/policy/supabase.ts` Rule 6b):
  `defaultPrivilege` facts whose FOR-role (`id.role`) is a system role are excluded
  (platform-managed); grantee-side ADP (the user-owned API-role default) is kept.
- **inline constraints folded over deferred columns** — ✅ Unit D
  (`src/plan/internal.ts` `compactColumnFolds`): a table constraint is no longer folded
  inline when a same-table column it references was deferred to a later `ADD COLUMN`
  (domain-typed / generated columns) — it renders as a standalone `ADD CONSTRAINT`.
- **owner-based policy exclusion defeated under database scope** — ✅ Unit H
  (`src/plan/phases/change-set.ts` + `plan.ts`/`apply.ts`/`prove.ts`): the managed view is
  now `projectManagementScope(resolveView(raw, …), scope)` in one place, so owner edges
  survive policy resolution and a policy owner-exclusion rule (Supabase Rule 6) correctly
  excludes system-role-owned platform objects (event triggers, etc.) instead of planning a
  DROP the applier cannot execute. This had been silently DROPping platform event triggers
  under the SUPERUSER shim.

### Still open

- **P2 — local-`supabase start` vs Cloud baseline drift.** After all fixes, the roundtrip's
  ONLY residual diff is `schemas/public/default_privileges.sql`: the local base-init fixture
  (`tests/fixtures/supabase-base-init/*.sql`, from `supabase start`) carries
  `ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" … REVOKE ALL … FROM "postgres"` entries the
  Cloud source project does not. No loader/policy/engine change fixes this — it is a
  baseline-DATA divergence between local and Cloud provisioning. This is the concrete case
  for the versioned-baseline-sidecar work (per-stack-fingerprint baselines derived from real
  Cloud state rather than a local-fixture capture). See
  [ephemeral-shadow-design.md § "Adjacent proposal"](ephemeral-shadow-design.md#adjacent-proposal-docker-urls-and-a-supabase-shadow-image)
  for why generating that baseline from a `docker://supabase/<major>` image (+ per-service
  setup scripts) was rejected, and the recommended derive-from-the-target sequencing.
- **P3 — bootstrapped explicit `--shadow` for the supabase profile.** A user-bootstrapped
  (base-init'd) explicit `--shadow` currently trips the loader emptiness guard ("shadow
  database is not empty"). Deferred deliberately: a bootstrapped shadow's platform surface
  matches the installer era, not the target, so managed-scope divergences would surface as
  phantom migrations — strictly more dangerous than the target-derived co-located seed, and
  its one advantage (no reconstruction) is moot now that the seed is non-superuser-replayable
  (Unit C). Revisit only alongside the baseline-sidecar work, which would make
  bootstrap-vs-target drift detectable.

## Old-engine differential review (2026-08) — cutover triage

A differential review of the clean-room engine against the last legacy release,
triaged for the cutover decision (promoting `@supabase/pg-delta` past
preview/alpha). This section is the durable record — if a finding below is
re-raised in a later review, reply with a link here.

| # | Finding | State | vs. previous engine | Disposition |
|---|---|---|---|---|
| P1a | `DROP DEFAULT` emitted on identity/generated column type change | reproduced | **regression** — old engine guarded it | **blocker** → ✅ [#379](https://github.com/supabase/pg-toolbelt/pull/379) |
| P1b | `SET MAXVALUE` ordered before `TYPE` widening on identity columns | reproduced, new | regression class (old engine had no identity-bounds emitter) | **blocker** → ✅ [#379](https://github.com/supabase/pg-toolbelt/pull/379) |
| P2a | `relam` / `reltablespace` invisible to diff | real, tracked | shared pre-existing gap | subsumed by the Wave 3 entries above |
| P2b | `pg_parameter_acl` (PG15+) silently dropped | real, untracked | shared pre-existing gap | probe + docs → ✅ [#380](https://github.com/supabase/pg-toolbelt/pull/380) |
| P2c | identity sequence grants | real, fixed | identical behavior in old engine | ✅ modeled as `acl` satellites of the identity column (#477) |
| P3 | no outside-observer verification gate | absent | never existed in either engine | post-cutover — tracked in [backlog.md](backlog.md) § Validation |

Notes:

- **P1a/P1b (#379):** one corpus scenario
  (`identity-operations--widen-identity-column`) turned both RED; the fix gates
  the `DROP DEFAULT` sandwich on the SOURCE-side column being neither identity
  nor generated, and folds the identity bounds specs after the `TYPE` statement
  when both deltas land on one column fact. A **third defect** surfaced during
  RED: the `USING` cast is illegal on generated columns, and those do NOT route
  through replace (the generation expression renders identically across the
  type change, so only a `type` delta exists) — `USING` is now omitted for
  source-generated columns, `rewriteRisk` retained.
- **P2b (#380):** `pg_parameter_acl` was neither a fact nor in the
  `unmodeled_kind` probe list — silently invisible, violating the completeness
  module's own contract. Now a probe (with `minVersion` version gating);
  modeling the grant as a fact remains add-when-needed.
- **P2c:** identity sequences are still not facts of their own, but their grants
  are: the columns extractor reads the backing sequence's `relacl` and emits
  `acl` satellites whose parent is the column and whose target is the sequence
  (#477). They plan as `GRANT` / `REVOKE ON SEQUENCE`, export into the owning
  table's file, and get default-privilege hygiene on `CREATE TABLE`. The owner's
  untouched default is skipped at extract (the sequence is never a co-created
  object for the default-ACL elision). #475 separately sorts overlay `REVOKE ALL`
  with CREATE SCHEMA so a dest auto-expose baseline does not inject at
  `CREATE TABLE` / `CREATE EXTENSION` time; positive ADP `GRANT`s stay at plan
  order.
- **Still open (discovered during #379):** a desired identity bound pinned
  exactly at the source type's max (e.g. `bigint … (MAXVALUE 2147483647)` from
  an `integer` identity) produces **no** `identity` delta, yet PostgreSQL
  re-derives the bound on retype — invisible drift. Needs a synthesized bounds
  delta at extract/diff time when the column type changes.
- **Cutover bar:** merge #379/#380, then the standing validation gates in
  [backlog.md](backlog.md) (generative soak at quota, real-world shakedown,
  scope statement).

## PR #368 review triage (Codex) — `schema export` out-dir hardening (deferred by design)

PR #368 (case-twin export path collisions, issue #365) went through ~12 rounds
of automated Codex review. The core fix and its load-bearing consequences were
kept; a large writer-hardening layer that grew out of the loop was **removed
before merge, deliberately**. This section is the record — if an automated
review re-flags one of these, reply with a link here instead of re-fixing.

**Kept (in the PR):** case-collision folding (canonical member spelling per
segment; twins share one file), file-grain cycle handling (two-grain
`cyclicForeignKeys` + `mergeDependencyCycles` — without these, merged files
provably wedge the raw loader), dot-encoding in `seg()` (`Foo.fk` →
`Foo%2Efk.sql`; reserves the `.sql`/`.fk.sql` suffix namespace and fixes a
pre-existing bug where a table named `*.fk` received the FK-split header),
240-byte segment / 255-byte ordered-name clamps (ENAMETOOLONG for dot-rich
group names), and `resolve(outRoot)` in `writeExportFiles` (pre-existing
relative-`--out-dir` prune misbehavior).

**Removed (the deferred hardening layer).** The writer's contract is: **the
export owns every destination it writes**; only *out-of-set* `.sql` files get
the unmanaged refusal (`--prune-unmanaged` to override). This matches
pre-#368 behavior and tools like `tar -x` into a user-chosen directory. The
review loop demanded stronger guarantees for destinations whose *spelling* the
PR introduced (fold-composed paths, dot-encoded names, clamped names), and the
resulting subsystem (~350 lines) was cut because it hardened only the new
spellings to a standard the rest of the writer has never met:

- **In-set overwrite protection** — refusing a pre-existing, not-manifest-owned
  file at a destination the export is about to write (per-file
  `needsOwnershipCheck` marks, lstat probes, guard-before-prune ordering).
- **Symlink/entry attacks inside `--out-dir`** — non-following existence
  probes, top-down ancestor scans rejecting symlinked/non-directory ancestors,
  link-only deletion under `--prune-unmanaged`. Threat model: someone plants
  entries inside your own export directory; if an attacker can do that, the
  pre-existing writer was equally exposed at every old spelling.
- **Case-alias ownership on APFS/NTFS upgrades** — dev+ino identity so a
  manifest path differing only by case counts as owned. Without it, the first
  re-export over a pre-#368 corrupted directory may need `--prune-unmanaged`
  once (fail-closed, self-healing).

If out-dir hardening is ever wanted, do it as a deliberate, whole-writer design
(uniform policy for ALL destinations, not per-spelling marks) — the removed
implementation and its tests live in the PR #368 history up to commit
`176c843` for reference. Known accepted consequences until then: a
hand-authored file placed at exactly a managed object's export path is
overwritten without refusal (as before #368), and exports into directories
containing symlinks follow them (as before #368).

**Meta-lesson (also in AGENTS.md):** cap automated-review iterations. Each
round's finding was locally valid, but the sum re-litigated the writer's
contract one exotic corner at a time. When a bot's findings drift from the
issue's scope — or start finding bugs only in the previous round's fix — stop
patching, decide the contract explicitly, and record it here.

## PR #379 review triage (Codex) — identity columns through a type change

PR #379 made identity/generated columns survive a `type` change. Two Codex P1
findings were fixed in the PR (the `DROP DEFAULT` gate now reads the *desired*
identity side; identity bounds move *before* the `TYPE` when narrowing — both
covered by corpus scenarios `identity-operations--add-identity-with-type-change`
and `identity-operations--widen-identity-explicit-bounds`). Two adjacent corners
are **deliberately deferred** — they are pre-existing ordering gaps that the PR
merely brings within reach, not defects in what it adds. If an automated review
re-flags one, link here instead of re-fixing.

- **Adding identity to a NULLABLE plain column fails.** Identity columns are
  implicitly `NOT NULL`, so the plan carries both an `identity` add and a
  `notNull` set. The differ emits a fact's attributes alphabetically
  (`identity` < `notNull`), so `ADD … AS IDENTITY` runs first and PostgreSQL
  rejects it on a nullable column. This is the same emission-order gap as the
  fixed `type` case, but fixing it needs the `notNull` rule to know an identity
  add is pending (or an ordering edge between two attribute deltas on one fact)
  — a broader change than this PR's scope. Workaround: declare the source column
  `NOT NULL`. The new corpus scenario does exactly that, deliberately.

- **Plain column → identity with inline bounds exceeding the CURRENT column
  type fails.** `ADD … AS IDENTITY (MAXVALUE 5000000000)` on an `integer` column
  that is *also* widening to `bigint` in the same plan is rejected at the ADD:
  inline identity options are validated against the not-yet-retyped column, and
  the `identity` delta orders before the `type` delta. The narrowing fix does
  not cover this because there are no source bounds to move — the bounds arrive
  inline with the ADD. A fix would have to split the ADD into a bare
  `ADD … AS IDENTITY` plus a post-retype chained `SET`, i.e. teach
  `identity.alter` about a concurrent widening; deferred until a real schema
  needs it.

## PR #383 review triage (Codex) — `partitionOf` policy predicate

Codex reviewed #383 while the PR was still mis-based against `main`, so the
diff it saw was the entire delta-next rewrite, not the PR's six files. All
four findings target pre-existing engine code the PR never touches — none is
a defect in what the PR adds — so per the automated-review scope rule they
are recorded here instead of fixed there. If a re-review re-flags one, link
to this section.

- **P1 — `CONCURRENTLY` splice in `src/plan/rules/indexes.ts` "violates the
  no-regex-transform rule".** Pre-existing behavior of the opt-in
  `concurrentIndexes` serialize param. The splice is an anchored prefix
  rewrite inserting an execution modifier that `pg_get_indexdef` can never
  emit (CONCURRENTLY is an execution choice, not catalog state) — it never
  changes what the index *is*, only how it is built, and partitioned parents
  are already exempted. Arguably still a doctrinal wart: a cleaner shape
  would render the statement from structured state. Revisit only if the
  splice ever misfires on a real `def`; not a #383 concern.

- **P2 — `pg_publication_rel` dependencies resolve to the parent publication,
  not the `publicationRel` member (`src/extract/dependencies.ts`, `pubrel`
  CTE).** Plausible: a PG15+ member column list / row filter depending on a
  function or type that is replaced would not rebuild the member, and a
  planned function drop could fail at apply. Pre-existing extraction
  behavior; needs a repro (corpus scenario with a row-filtered publication
  member whose function is replaced) before a fix. Same family as the
  member-grain work in #370.

- **P1 — `databaseScratch` emptiness guard counts only `pg_class` rows
  (`src/frontends/load-sql-files.ts`).** Plausible: a scratch shadow
  pre-populated with only non-relation objects (enum, function, empty user
  schema, …) passes the guard and contaminates the loaded desired state. The
  guard should sweep every managed catalog outside the allowed seeded
  schemas. Pre-existing frontend hardening; needs its own RED test.

- **P2 — composite retype guard rejects a plan that adds the FIRST column of
  the retyped composite (`src/plan/rules/types.ts`).** Plausible
  over-rejection: the guard reads desired-side columns, but PostgreSQL only
  forbids `ALTER TYPE … ALTER ATTRIBUTE` while a column already exists —
  distinguishing source-side users from newly-added columns (and ordering
  those creates after the retype) would admit a valid migration. Pre-existing
  planner conservatism: it fails loud, never corrupts. Fix when a real schema
  hits it.

## PR #388 review triage (Codex) — plan compaction (constraint folds, grant merges)

Codex reviewed #388 while the PR was briefly based against `main` (before the
retarget to `feat/pg-delta-next`), so the diff it saw was the entire delta-next
engine, not the PR's compaction/formatter files. All seven findings target
`src/extract/**` / `load-sql-files.ts` — code the PR never touches — so per the
automated-review scope rule they are recorded, not fixed there. Six of seven are
re-issues of entries already in this ledger (ICU collation rules `3537805075`,
membership SET/INHERIT `3530186654`, `rolconnlimit` `3530186736`, matview
populated state `3530186683`, the `databaseScratch` emptiness guard, range
CANONICAL, subscription `failover` `3537910587`); the ONE new fragment —
subscription `password_required` — is recorded in the extract-completeness list
above. Consolidated for the fidelity-hardening milestone as **Linear CLI-2134**.

## PR #390 review triage (Codex) — jit-disable privilege guard, hash-memo budget

Two Codex findings on PR #390 (extraction-time perf work) were fixed in the PR:
the `SET LOCAL jit = off` pin now degrades gracefully instead of aborting
extraction when the connecting role lacks SET privilege on `jit`
(`src/extract/extract.ts`, mirrored in `src/frontends/load-sql-files.ts`), and
`src/core/hash.ts`'s canonical-string memo no longer retains an individually
oversized key past its advertised total-length budget. One further finding is
**deferred, won't-fix in #390**:

- **WeakMap identity cache can serve a stale digest if a payload object is
  mutated after hashing (`src/core/hash.ts`, `payloadHashes`).** Payload
  mutation after hashing is outside the supported contract — the invariant is
  documented at the `payloadHashes` declaration ("a payload object is never
  mutated after it has first been hashed... every transform that changes one
  returns a NEW object"). Every internal site was audited: the one rewriting
  site (`plan/identity-normalize.ts`'s `normalizePayload`) allocates fresh
  objects rather than mutating in place. And the proof loop (`src/proof/
  prove.ts`) re-extracts applied state with FRESH objects on every run, so a
  stale-hash-induced wrong plan would fail the proof rather than pass
  silently. Revisit only if the public API is ever changed to document
  payload mutability as supported.

## PR #391 review triage — pg_cron username elision

- **Deferred — export-resolved default owner is not threaded into pg_cron
  rendering.** `buildSchemaExport` resolves a per-export owner (`defaultOwner`
  option → profile default → `datdba`; `src/frontends/schema-export.ts:40-111`)
  that can diverge from the handler's configured `defaultJobOwner`; a cron job
  owned by that resolved role still renders an explicit username and needs a
  superuser executor. Deferred because it requires threading export-time
  context into intent rendering (rejected as disproportionate in this PR's
  design); the capture-time `intent-privileged` warning already fires for
  exactly this divergence, so the failure is pre-announced. Revisit if a real
  profile hits it.


## PR #401 review triage (Codex) — wrappers-FDW suppression

Two findings on the CLI-1470 fix. P1 was fixed in the PR; P2 is recorded here.

- **Fixed (P1) — bare `DROP EXTENSION "wrappers"` when the desired state
  omits the dashboard-installed extension.** With wrappers-provisioned FDWs
  projected out (Rule 6c), keeping the extension itself managed planned a
  bare drop that PostgreSQL rejects (the suppressed FDW still depends on the
  extension's handler/validator functions). Fix: `wrappers` joined
  `SUPABASE_SYSTEM_EXTENSIONS` — it is dashboard-installed, never declared in
  user schema files, so the same platform judgment as `pg_graphql` (#5555)
  applies; the extension and its FDWs are now assumed-present together.

- **Deferred (P2) — `isNamedObjectPredicate()` / `containsWildcardMatcher()`
  do not inspect `edgeTo`, so a concrete `edgeTo: { name: "wrappers" }`
  selector in a CUSTOM policy without explicit `audit` metadata defaults to
  the `suspicious` projection-audit classification.** Deferred by design
  judgment, not oversight: no `edgeTo` form was ever classified as a
  named-object selector (including a concrete `schema`), and the default is
  arguably correct — an edge-based rule pins a concrete *provenance*, not
  concrete named objects; it still excludes an unbounded class of dependents
  (every FDW depending on `wrappers`), which is exactly what the audit's
  "suspicious" bucket exists to surface. `suspicious` is a review flag, not
  a behavior change, and explicit `audit` metadata (which the Supabase rule
  supplies) is the intended escape hatch for a policy author who has made
  the judgment deliberately. Revisit only if a real custom-policy consumer
  hits audit friction with a pinned edgeTo selector.

- **Deferred (round 2, P2) — declarative `CREATE EXTENSION wrappers` is not
  emitted for a target that lacks it.** True, and identical to the other four
  `SUPABASE_SYSTEM_EXTENSIONS` entries: the platform list makes an extension
  invisible in BOTH directions, so a user-declared platform extension is
  never created either. The finding's failure mode ("retained user objects
  that depend on its members fail during apply") has no instance under this
  policy: the only objects that depend on wrappers members are FDWs built
  from its handlers, which Rule 6c deliberately removes from the managed
  surface (their servers / foreign tables / user mappings cascade out). The
  fair kernel is that `wrappers` is CONDITIONALLY present (installed when a
  dashboard integration is enabled) while the other entries are
  image-provisioned — that conditionality is exactly the known name-list
  limitation the policy header documents; the committed Supabase baseline
  (docs/roadmap/backlog.md) is the mechanism that can distinguish
  "present on this target" from "assumed by name" and is the revisit path.

- **Deferred (round 3, P1) — a kept user object over a suppressed wrapper
  prerequisite plans SQL that fails at apply.** Tracked as CLI-2178 (pg-delta
  1.0.0 stable release project). Reproduced (2026-08-11): a
  `dsl_owner` view over a foreign table on a suppressed wrappers FDW plans
  `CREATE VIEW public.paying_users AS SELECT … FROM stripe.customers` with no
  prerequisite and no plan-time diagnostic — `excludeFactsAndDescendants`
  prunes by parent descent only, and the view's `depends` edge drops with its
  endpoint, so apply fails on any target lacking the dashboard integration.
  Valid, but the gap is a PRE-EXISTING property of every policy suppression
  of non-schema-keyed objects (an `supabase_admin`-owned FDW chain has the
  identical behavior today); this PR widens its reach to the real Cloud
  ownership rather than introducing it. The PR is still strictly net-positive:
  before it, EVERY integration-bearing project planned unreplayable
  `CREATE FOREIGN DATA WRAPPER` DDL; after it, only the dependent-view subset
  still fails, and one step later. A principled fix is architecturally
  significant and general, not wrappers-specific: either (a) reference-only
  semantics for suppressed prerequisite chains + shadow-seed materialization
  (the `auth.users`-trigger mechanism, but keyed on objects rather than
  assumed schemas — needs seed-side support to materialize a foreign table
  whose server/extension are also suppressed), or (b) a plan-time
  "suppressed prerequisite" diagnostic: the projection-suppression collector
  already records every suppressed fact with attribution, so `plan()` can
  cross-check kept deltas' extraction-time edges against it and escalate
  warning→fatal exactly when a delta touches a stranded consumer (the
  `USER_MAPPING_UNREADABLE` precedent). Option (b) is the cheaper first step
  and benefits every suppression rule, not just Rule 6c.

## PR #403 review triage — the reserved `_custom/` folder

Round-1 findings were fixed in the PR (migration references must resolve to a
FILE, the pruner skips `_custom/` during traversal instead of after the walk and
no longer swallows FS errors, `COMMENT` left the modeled-kind allowlist,
`unmodeled_drift` diffs fully qualified identities, the `unmodeled_kind`
remediation is per kind, and `listCustomFiles` propagates non-ENOENT failures).
One finding is **deferred, won't-fix in #403**:

- **Foreign tables (and `SECURITY LABEL`) cannot be flagged by
  `custom_modeled_kind`.** pg-topo has no statement class for either — both
  classify as `UNKNOWN` (verified against the current classifier), and
  `_custom/` deliberately suppresses the `UNKNOWN_STATEMENT_CLASS` lint, so a
  `CREATE FOREIGN TABLE` parked in the reserved folder is hidden entirely even
  though pg-delta models foreign tables and will regenerate one into the managed
  tree. The correct fix is adding `CreateForeignTableStmt` / `SecurityLabelStmt`
  classes to pg-topo's classifier (`packages/pg-topo/src/classify/`) and listing
  them in `MODELED_STATEMENT_CLASSES`
  (`packages/pg-delta/src/frontends/custom-lint.ts`) — a cross-package change,
  out of scope for #403. Deferred rather than dropped because the failure mode
  today is LOUD, not silent: the duplicate `CREATE` makes the next
  export-then-apply fail to converge on the shadow load
  (`max_rounds_exceeded`), which is exactly the hazard the lint rule
  pre-announces rather than the hazard it prevents.

  Third instance of the same classifier-coverage gap (round-3 review
  finding): pg-topo has no class for `DropStmt` either, so a modeled DROP
  (`DROP TABLE …`, `DROP VIEW …`, etc.) parked in `_custom/` also classifies
  `UNKNOWN` and is hidden by the same `UNKNOWN_STATEMENT_CLASS` suppression
  — `custom_modeled_kind` cannot flag it because it never sees a
  drop-target class to compare against `MODELED_STATEMENT_CLASSES`. The
  hazard shape differs slightly from the create case: a create-then-drop of
  the same object in the shadow (the `_custom/` file creates it, the
  managed tree no longer does) makes the plan schedule dropping the LIVE
  object, not just fail to converge — though this is additionally gated by
  `--allow-data-loss` at apply time, so not silent either. Same correct fix:
  add drop-target statement classes to pg-topo's classifier
  (`packages/pg-topo/src/classify/`) and list them alongside the
  create-target classes in `MODELED_STATEMENT_CLASSES`
  (`packages/pg-delta/src/frontends/custom-lint.ts`). Bundling this with the
  foreign-table / `SECURITY LABEL` fix above is the efficient path, since
  all three land in the same two files.

- **The scratch-loader cluster-DDL preflight does not catch
  `GRANT … ON PARAMETER` (pre-existing).** Discovered while verifying the
  round-1 P1: the preflight's GRANT pattern
  (`src/frontends/load-sql-files.ts:415`,
  `/^\s*grant\b(?![\s\S]*\bon\b)/i`) deliberately exempts privilege grants,
  so `GRANT SET ON PARAMETER … TO …` loads into a co-located
  (`databaseScratch`) shadow and writes to `pg_parameter_acl` — a SHARED
  cluster catalog — while the scratch guard snapshots/restores only
  `pg_roles`/`pg_auth_members`. A plan/dry-run can therefore leave a
  parameter ACL behind on the live cluster. #403 removed the advice that
  steered users toward this (the `unmodeled_kind` remediation is now
  per-kind and never points cluster-shared kinds at `_custom/`), but the
  loader gap predates the PR and applies to any `.sql` in the tree.
  Follow-up: extend the preflight to refuse parameter-ACL grants (and audit
  for other shared-catalog writers, e.g. `ALTER ROLE … SET` is already
  covered?) in `databaseScratch` mode, or widen the snapshot/restore to
  `pg_parameter_acl`.

Round-4 findings (loop capped here per the automated-review policy — both are
re-litigations of already-resolved threads one corner deeper, under
user-constructed pathological setups):

- **Deferred — drift identity serialization is not injective for dotted
  quoted identifiers (Codex P2, round 4).** `probeUnmodeledIdentities`
  renders type/name components with plain `%s`-style joins, so `"a.b".c`
  and `a."b.c"` flatten identically and a pathological same-rendering pair
  across shadow/target can mask an `unmodeled_drift` warning. Accepted:
  the diagnostic is best-effort observability — a masked warning still
  fails loudly when the generated migration runs — and the setup requires
  dots inside quoted identifiers colliding across two databases. Fix if
  ever needed: quote each component (`quote_ident`/`%I`) in the identity
  projections (`src/extract/unmodeled.ts`).
- **Deferred — dangling `_custom/README.md` symlink bypasses the scaffold
  containment (Codex P2, round 4).** Round 3 fixed the symlinked `_custom`
  root; a dangling symlink at the leaf README path still lets
  `writeFileSync` create the file outside `outRoot` (`existsSync` is false
  for dangling links). One-line fix when next touched: create with the
  exclusive `wx` flag (O_CREAT|O_EXCL does not follow symlinks) in
  `scaffoldCustomReadme` (`src/frontends/custom-dir.ts`) and treat EEXIST
  as skip.

## PR #407 review triage (Codex) — platform-provisioned assumed-schema members

Context: PR #407 exempts platform-provisioned members of assumed schemas
(system-role-owned, e.g. `supabase_functions.http_request()`) from the
action-graph missing-requirement guard, so a DB-webhook trigger plans against
a target that has never had webhooks provisioned (Sentry SUPABASE-API-8CX).
Two round-2 findings were fixed in the PR (run-level `defaultOwner` override
excluded from provenance; descendant closure). One is **deferred by design**:

- **Deferred — the plan neither creates the platform object nor proves against
  a target that lacks it ("materialize the dependency before bypassing the
  guard", Codex P1).** Deliberate: the policy's managed view EXCLUDES platform
  objects — a user plan must never `CREATE SCHEMA supabase_functions` /
  `CREATE FUNCTION … http_request` (it may lack the privileges and would claim
  platform state as user state). "Assumed present" is the same contract as
  `assumedRoles`/`assumedSchemas`: a plan with `GRANT … TO anon` or
  `CREATE EXTENSION … SCHEMA extensions` equally fails on a target where the
  platform never provisioned those; the platform (mgmt-api / Supabase image
  migrations) owns provisioning, outside the plan. Consequence, accepted: an
  `apply()`/`provePlan()` run against a bare clone that lacks the webhooks
  infra fails at the CREATE TRIGGER — the same failure mode the other assumed
  kinds already have. Revisit only alongside the committed Supabase baseline
  (docs/roadmap/backlog.md), which is the mechanism that could seed platform
  objects into proof clones for all assumed kinds at once.

Round-4 findings (loop capped here per the automated-review policy — both are
contract re-litigation of the provenance heuristic under hypothetical setups,
not defects reachable on the shipped policy):

- **Deferred — explicit platform-owner designation instead of
  `assumedRoles \ {policy.defaultOwner}` (Codex P1, round 4).** The heuristic
  treats a policy-assumed role other than the policy's own declared default
  owner as a platform object owner within assumed schemas. For the shipped
  Supabase policy this is exact (`assumedRoles` = SUPABASE_SYSTEM_ROLES +
  `postgres`, `defaultOwner: postgres`). A CUSTOM policy that added a user
  role to `assumedRoles` would widen the exemption to that role's objects in
  assumed schemas. No shipped or known custom policy does this; the clean fix
  is a new `Policy` field (e.g. `platformObjectOwners`) — an API addition
  disproportionate to this bug fix. Revisit when a custom-policy consumer
  actually declares assumed user roles.

- **Refuted for the shipped policy — descendant closure covering "user-added"
  children of platform tables (Codex P1, round 4).** The claimed
  counterexample (a user-added `auth.users.custom_flag` column) is not
  creatable on Supabase: `ADD COLUMN` / `CREATE INDEX` / `ADD CONSTRAINT`
  all require table OWNERSHIP, which the user's `postgres` lacks on
  system-role-owned tables. The user-creatable children — a trigger, via the
  grantable TRIGGER privilege, and (**correction, 2026-08-29**) an RLS
  policy, via the platform's `supautils.policy_grants` GUC
  (supabase/postgres `ansible/files/postgresql_config/supautils.conf.j2`,
  which opens CREATE/ALTER/DROP POLICY to `postgres` on 24
  auth/storage/realtime tables it does not own) — are deliberately MANAGED
  (policy include rule 3 for triggers; the user-policy-surface include for
  policies, per-table for storage/realtime and schema-wide for auth), so the
  plan PRODUCES them and the requirement guard never consults the exemption
  for them. The original note's premise "CREATE POLICY requires ownership"
  was wrong on the Supabase platform; the conclusion stands because the
  policy carve-out manages those children. Auth-team answers recorded
  2026-08-29: (1) Auth never ships or manages RLS policies on its own tables
  — all policies there are user-managed (the invariant the schema-wide auth
  rule rests on); (2) the RLS/grant list drift on post-2024 auth tables is
  deliberate, no catch-up planned.

- **Follow-up — customer SELECT re-grants on auth tables (separate PR).**
  `postgres` holds `SELECT ... WITH GRANT OPTION` on the 16 auth tables of
  the 2024 `enable_rls_update_grants` migration, and the docs demonstrate
  `grant select on auth.users to ...`, but Rule 10 drops all ACL satellites
  on system-schema targets — so a customer's re-grant is lost on forks and
  declarative round-trips, same class of bug as the policies. Unlike
  policies, ACLs carry a grantor, so a clean provenance discriminator exists:
  grantor = `postgres` → customer intent. Needs its own RED→GREEN pass over
  the ACL include/exclude rules.

## PR #453 review triage (Codex) — user-policy surfaces

Context: PR #453 manages user RLS policies + `COMMENT ON POLICY` on
storage/realtime (per-table, mirroring `supautils.policy_grants`) and on auth
(schema-wide, per the Auth-team guarantee recorded above). One finding
**deferred by design**:

- **Deferred — the schema-wide auth rule can emit non-replayable DDL for a
  DECLARED policy on a non-grant-listed auth table (Codex P2, round 1).**
  Mechanics confirmed: applier capability v1 gates only FDW ACLs, so a user
  who hand-declares `CREATE POLICY … ON auth.passkeys` (a table outside
  `supautils.policy_grants`) gets a plan whose apply fails with PostgreSQL's
  own "must be owner of table" as the non-owner `postgres`. Deferred because:
  (a) the SOURCE direction can never produce such a policy — only
  `supabase_auth_admin` could create one and the Auth team guarantees it never
  will — so exports and DB-to-DB diffs never emit this spontaneously; (b) the
  failing input is a user declaring DDL the platform forbids them to run, and
  a loud PG error at apply is the honest diagnostic; (c) the alternative
  (mirroring the grant list) reintroduces the silent-drop failure whenever the
  platform widens `policy_grants` ahead of a pg-delta release — silent loss is
  the bug class PR #433/#453 exist to fix. Possible follow-ups if this bites
  in practice: a plan-time diagnostic when a managed policy's parent table is
  reference-only and outside the grant list (accepting the grant-list coupling
  the schema-wide rule deliberately avoids), and an integration leg on a
  supautils-configured image exercising the real ownership/grant matrix
  end-to-end (the current stand-in tables are owned by the applying role, so
  they validate diff/plan/export routing, not the platform's permission
  boundary). The COMMENT ON POLICY apply path is no longer in that bucket:
  the pinned image is `supabase/postgres:17.6.1.167` (supautils 3.4.0, which
  includes the 3.3.0 `COMMENT ON POLICY` elevation), and the REAL-997
  integration test applies as non-owner `postgres` against
  `supabase_admin`-owned stand-in tables.

## PR #412 review triage (Codex) — libpq sslmode semantics

Context: PR #412 restores the legacy engine's `sslmode` translation for
URL-based connections (`parseSslConfig`), fixing `sslmode=require` against
private-CA servers (CLI-2176). The MIGRATION.md pool-construction example was
fixed in the PR (round 1). Two findings are **deferred by design**:

- **Deferred — `sslmode=require` does not read `PGDELTA_*_SSLROOTCERT` env
  content (Codex P1, round 1).** Deliberate legacy parity, asserted by a
  dedicated unit test ("require does NOT read the env CA"). libpq's upgrade
  rule ("require behaves as verify-ca") triggers on a root CA *file*; the
  role-scoped env var is pg-delta's own PEM-content extension and env vars are
  ambient across invocations. Honoring it under `require` would let a CA set
  for one server silently enable chain verification against a different
  server whose URL carries `sslmode=require` (the standard Supabase URL
  shape), breaking connections that work today. Users who want env-CA
  verification say so with `sslmode=verify-ca`. Revisit only if consumers ask
  for an explicit opt-in (e.g. a parse option), not by flipping the default.
- **Deferred — `sslmode=prefer` does not fall back to plaintext when the
  server refuses TLS (Codex P2, round 1).** node-postgres has no
  per-connection retry, so a single pool config cannot express libpq's
  try-SSL-then-plaintext. node-postgres' native `prefer` handling, upstream
  pg-connection-string's `uselibpqcompat` mode, and the legacy engine all
  force TLS identically; a bespoke connect-retry wrapper in `makePool` is
  disproportionate. Documented as a limitation in the module header and
  MIGRATION.md. Revisit if node-postgres grows native fallback support.

## PR #410 review triage (Codex) — extension-replace member handling

Rounds 1–2 were real defects in the PR's own changes and were fixed in-PR
with RED-first regressions (member-satellite removal cycle, traverse-through
for member dependents, member-satellite replay, vanish-gate scoped to
`memberOfExtension` edges into destroyed extensions). Round 3 re-litigates a
pre-existing contract corner; loop capped here per the automated-review
policy.

- **Deferred — renamed dependents escape the forced-rebuild walk (Codex P1,
  round 3).** With `renames: "auto"`, `expandReplacements`' dependent check
  (`desired.has(edge.from)`) sees only the dependent's NEW id, so a dependent
  being renamed in the same plan is never rebuilt around a destroyed
  dependency — e.g. renaming a table whose column uses an extension-owned
  type while that extension is replaced yields `ALTER TABLE … RENAME` +
  `DROP EXTENSION` and PostgreSQL rejects the drop. This gap PREDATES PR
  #410 and is not extension-specific: the same shape exists for a rename
  crossing an enum/type replace (the walk has never carried the
  accepted-rename identity mapping). The clean fix is to thread
  `acceptedRenames` into `ReplacementExpansionInput` and translate ids during
  the walk — or to refuse the plan when a renamed dependent would need a
  rebuild (rename + rebuild of the same object in one plan is currently
  unexpressible). Disproportionate to the pg_net cycle fix; needs its own
  RED coverage for the rename × forced-rebuild matrix.

## PR #418 review triage (Codex) — planId content hash

Context: PR #418 adds required `Plan.planId` (WP1). Threat model: planId is an
**integrity check against accidental divergence** (stale/hand-edited artifacts
drifting from what was approved), NOT a security boundary — `computePlanId` is
a public export, so a deliberate artifact editor can always re-stamp. Findings
whose only failure scenario is a malicious editor gain nothing from hashing.

Fixed in the PR (rounds 1–3): preamble bound into the digest (it is executed
per segment — run content); `ENGINE_VERSION` bumped to 0.3.0 so pre-planId
executors fail closed on stamped artifacts; `assertPlanId` preflight added to
`provePlan()` so every public execution path validates before clone work.

- **Deferred — bind `projectionAudit` into planId (Codex P1, round 2).** The
  audit is gate INPUT under `prove --strict-audit`, so it is the one remaining
  field that neither fails loud nor is reporting-only. Not hashed yet because
  (a) the only exploit path is a deliberate editor (re-stampable → no
  adversarial gain), and (b) `parsePlan` runs `normalizeProjectionAudit`
  BEFORE the digest check, so inclusion requires proving normalize-stability
  between `plan()` output and re-parsed artifacts — a false "re-plan" reject
  is the worst failure mode this feature can have. If revisited: hash the
  NORMALIZED form on both sides and extend the round-trip suite with
  audit-bearing plans.
- **Declined — bind `source.endpointHash`/`source.identity` into planId
  (Codex P1, round 2).** These are transport stamps the CLI attaches AFTER
  `plan()` precisely so planId stays a transport-independent content
  identity (same plan against two replicas must share an id). They defend
  against accidental endpoint mixups (`prove --clone "$SOURCE_URL"`), which
  do not involve artifact editing; the described bypass requires a deliberate
  editor, who re-stamps.
- **Declined — bind `baseline.digest` into planId (Codex P2, round 2).**
  Baseline already fails loud on accidental drift: apply/prove reconcile the
  live-resolved baseline against the stamped digest (even under `--force`).
  The described bypass needs a deliberate two-step edit — re-stampable.
- **Declined — `major` changeset (Codex P1, round 1).** The package is on a
  0.x pre/alpha train (every bump releases as `-alpha.N`); the repo has never
  queued a `major`, and doing so would promote pg-delta to 1.0.0 the day
  `changeset pre exit` runs — a release-train side effect worse than the
  labeling nit. Breaking-in-alpha ships as `minor` here by established
  practice.
## CLI-2054 triage — pgmq intent capture and replay

- **RESOLVED in-PR — `plan()` now has a collision-scoped
  `intent-unsupported` gate** (Codex round-2 P1 sharpened the
  consequence: a regular→partitioned transition of the same queue name
  planned a bare destructive `drop_queue` whose proof falsely converged,
  because the desired re-extract skipped the fact too). It shipped first as
  an unconditional desired-side refusal mirroring the `INTENT_UNKEYED`
  check, then was narrowed to fire only when the opposite side manages a
  fact under the SAME key — an unconditional gate blocked benign diffs whose
  desired state merely contained a partitioned queue. Still open here: whether
  the intervals can be sourced from `part_config` once the pg_partman intent
  handler (CLI-2044) lands, making partitioned queues replayable instead of
  refused.

### PR #399 review triage (Codex)

Fixed: `drop_queue` now reports `lockClass: "accessExclusive"` (it DROPs the
`q_*`/`a_*` relations; the intent adapter's `"none"` default misrepresented a
destructive drop as lock-free in the safety report).

Deferred (recorded here, not fixed in the PR):

- **Old-pgmq catalog shapes are not probed.** `capture()` selects
  `is_partitioned`/`is_unlogged` from `pgmq.meta` unconditionally; a pgmq
  older than 0.31 (mid-2023, before those columns existed) fails extraction
  with a loud `undefined_column` naming `pgmq.meta`. Every pgmq Supabase has
  ever shipped (≥1.4) has both columns, so this is unreachable on the
  Supabase profile; it needs a raw/custom profile composed against a 3+
  year old pgmq. The failure is loud and actionable (upgrade pgmq or drop
  the handler from the profile), and pg-cron makes the same
  stable-catalog-shape assumption. Revisit only if a real profile hits it:
  the fix shape is a column-presence probe degrading to filter-only capture
  with a diagnostic.
- **User DDL referencing operational queue tables can order before the
  replay.** A user view/FK on `pgmq.q_<name>` has its dependency edge pruned
  when `resolveView` projects the `managedBy` table out, and intent replay
  sorts late (weight 90), so a from-empty apply can attempt the view before
  `pgmq.create()`. Referencing pgmq's operational tables in own DDL is
  discouraged upstream; before this PR the same desired state was strictly
  worse (no replay existed at all — the table never appeared); the
  declarative path converges through the loader's retry rounds and the
  plan/apply path fails LOUDLY via the proof, never silently. The clean fix
  (remap pruned dependency edges onto the intent fact before projection) is
  planner/resolveView machinery — deferred as its own design piece (the
  desired-side `intent-unsupported` plan() gate, originally bucketed with
  it, shipped in-PR after the round-2 P1).
- **Partitioned-queue interplay with `DROP EXTENSION pgmq`.** A partitioned
  queue emits no intent fact, so a desired state that removes pgmq relies on
  member-cascade to take the operational tables with it. Partitioned queues
  are already explicitly unmanaged (`intent-unsupported`); their removal
  semantics belong to the same follow-up that makes them replayable
  (part_config-sourced intervals, above), not to this PR.
Also fixed after the round-3 triage:

- **Partitioned→regular transition of the same queue name (Codex round 3) —
  now FIXED.** Source has a partitioned queue `X` (skipped, source-side
  diagnostic), desired declares a regular queue `X` (fact). The plan emitted
  `pgmq.create('X')`, which no-ops against the existing registration (pgmq's
  create is `IF NOT EXISTS`), so apply/proof failed to converge — loudly, via
  the proof backstop, but with a confusing fingerprint mismatch instead of a
  plan-time error. Originally declined because an early rejection needed
  source-side diagnostics to carry the queue key plus a diagnostic × opposite-
  side join in `plan()`. That machinery was then built anyway to
  COLLISION-SCOPE the desired-side gate (which was too strict — it blocked any
  diff whose desired state merely contained a partitioned queue), so the
  mirror-image direction came free: the same key-carrying context and the same
  `FactBase.has` probe, run the other way round. Both directions now throw at
  plan time naming the ext/intentKind/key and which side holds the unreplayable
  form. The residual corner (making partitioned queues replayable via
  part_config-sourced intervals) is still the follow-up above.

Round 4 (final round — loop capped per the automated-review policy):

- **Changeset overclaimed the raw profile's safety (Codex round 4) — FIXED.**
  The release note said "a `raw` or custom profile never plans `DROP TABLE`"
  against the operational tables, but `rawProfile` is `handlers: []` and never
  invokes the handler, so under `--profile raw` a source-to-empty diff still
  treats `pgmq.q_*`/`a_*` as ordinary managed tables. Reworded to scope the
  guarantee to profiles that compose the handler.
- **The `INTENT_UNSUPPORTED` collision gate probes PRE-filter fact bases
  (Codex round 4) — declined, recorded.** `plan()` checks
  `rawSource.has(id)` / `rawDesired.has(id)` before `buildChangeSet` applies
  policy or baseline projection, so a profile that composes `pgmqHandler`
  while simultaneously policy-filtering its intent facts would be over-blocked
  even though the filtered diff would produce no action. Declined because the
  configuration is contrived (a user wanting queues unmanaged simply omits the
  opt-in handler), the failure direction is fail-safe (planning refuses with a
  clear message naming the queue; no wrong DDL is emitted), and the placement
  mirrors the pre-existing `INTENT_UNKEYED` gate directly above it. If a real
  profile ever hits the over-block, the fix shape is to move the probe onto
  the kept-delta / managed views, mirroring the `USER_MAPPING_UNREADABLE`
  gate's zero-over-block approach lower in the same function.


## CLI-2044 triage — pg_partman `create_parent` intent capture and replay

- **Deferred — the DROP path needs a second sync round to converge.**
  Deregistering a parent is `DELETE FROM part_config` (`dataLoss: "none"`).
  There is no single-statement inverse of `create_parent`: `undo_partition()`
  requires a separate `p_target_table` to move rows into and is batched by
  `p_loop_count` (verified on pg_partman 5.3.1), so it cannot be rendered as a
  replay. The consequence is deliberate: once the `part_config` row is gone the
  premade children and the template table lose their `managedBy` tag and become
  ORDINARY user tables, which the plan — computed before that projection change
  — did not account for, so a one-shot `apply` leaves them behind and its proof
  reports drift. A second sync round then drops them explicitly under the normal
  data-loss gate. The alternative (an opaque `DO` block that mass-`DROP TABLE`s
  every descendant) was rejected: it would destroy partition data the user never
  saw planned. A converging one-shot drop needs the planner to re-project after
  an intent removal, which is planner machinery this slice deliberately left
  alone. Covered by an explicit assertion in
  `tests/extension-intent-partman.test.ts` ("drop: an unregistered desired state
  DEREGISTERS the parent without destroying a single partition"), which asserts
  the true two-round behaviour rather than a false convergence.

- **Deferred — sub-partitioned sets are scoped out, not replayed.** A
  `create_sub_parent` set writes a `part_config_sub` row on the top parent AND a
  partman-authored `part_config` row per sub-parent. Neither is a faithful
  `create_parent` replay, so both emit `INTENT_UNSUPPORTED` and no fact (their
  partitions stay `managedBy` at every level, so nothing is ever dropped).
  Replaying them needs a second intent kind driven by `part_config_sub` plus
  ordering between the two levels. Same fail-loud gap as pgmq's partitioned
  queues: a sub-partitioned set declared in the DESIRED state is silently left
  unmanaged rather than failing the plan — see the CLI-2054 triage above, whose
  `plan()`-level `intent-unsupported` gate would cover this case too.

- **Deferred — customizations to partman's AUTO-created template table are not
  captured.** `<partman_schema>.template_<parent_schema>_<parent_name>` is tagged
  `managedBy` and recreated by `create_parent`, so an index or default a user
  added to it is lost on a rebuild. Not fixed here because leaving it as an
  exported fact creates a worse failure: `create_parent` creates it
  `IF NOT EXISTS`, so under the default by-object export layout the later
  `CREATE TABLE` fails permanently with "already exists" and no retry round can
  recover. Users who need a customized template should supply their own via
  `p_template_table` — that path keeps full fidelity and is `consumes`-ordered.

- **Note for CLI-2054 (pgmq partitioned queues).** The CLI-2054 triage above
  anticipated that this handler would make pgmq's partitioned queues replayable
  by sourcing their intervals from `part_config`. That revisit is deliberately
  NOT done here — and after the PR #400 review fix below, pgmq-owned
  `part_config` rows (both the `q_` queue table and the `a_` archive table that
  `pgmq.create_partitioned` registers) are explicitly SKIPPED with an
  `INTENT_UNSUPPORTED` warning rather than captured. Capturing them produced a
  wrong replay: an export / from-empty plan contained
  `create_parent('pgmq.q_x', …)` consuming a table nothing in the plan creates,
  and a live↔live diff whose desired side lacked the queue planned a
  `DELETE FROM part_config` that would disable pgmq's own maintenance. Making
  partitioned queues replayable therefore needs BOTH a pgmq-side intent (the
  intervals re-sourced from `part_config`) and cross-handler ordering — a
  dependency no slice has taken on yet.

## PR #400 review triage (Codex) — pg_partman create_parent intent

Five findings; two fixed in the PR (partman scope only), two deferred here, one
redirected to the pgmq PR (#399).

- **Fixed — pgmq-owned `part_config` rows leaked into create_parent intents
  (P1).** See the reworded CLI-2054 note above for the failure modes. The fix
  resolves pgmq's installed schema from `pg_extension` and skips rows whose
  parent matches a registered queue in `<pgmq_schema>.meta` (both `q_` and `a_`
  prefixes — `create_partitioned` registers TWO parents, verified on pgmq
  1.5.1). Detection must come from the catalog: handler capture runs on the
  RAW pre-projection fact base, so neither fact presence nor cross-handler
  `managedBy` edges can identify the rows.

- **Fixed — `create_parent` under-reported its relation lock (P2).** The
  replay spec inherited the intent-rule default `lockClass: "none"`, but
  `create_parent` takes an explicit `LOCK TABLE … IN ACCESS EXCLUSIVE MODE` on
  the parent (`pg_partman--5.3.1.sql:1348`). Now `accessExclusive`. The
  settings `UPDATE` and the deregister `DELETE` stay `"none"` (plain row DML).

- **Deferred — version-keyed handler gating (P1/P2, two findings).** The
  partman capture projects 5.3.1-audited `part_config` columns
  (`time_encoder`, `maintenance_order`, …) and pgmq's projects `is_unlogged`;
  on an older installed extension version the query fails with
  `undefined_column` and aborts extraction instead of degrading to filter-only
  behavior. This is the `versions?` handler field the architecture doc already
  promises (`docs/architecture/extension-intent.md` §risks: "handlers are
  version-keyed; unsupported versions degrade to filter-only with a notice")
  but which was never implemented — and it equally affects the shipped pg_cron
  handler (comment-only "stable since 1.4" posture). Fixing it per-handler
  inside feature PRs is piecemeal hardening of a framework contract; do it
  once, across pg_cron + pgmq + pg_partman: resolve `extversion` in capture,
  compare against a per-handler supported range, and degrade to Phase-A
  tagging plus a diagnostic outside it.

- **Redirected to PR #399 — `pgmq.drop_queue` lock class (P2).** Valid
  one-liner (`drop_queue` drops the queue and archive tables → access
  exclusive), but it is pgmq-handler code owned by the stacked pgmq PR, not
  this one. Landed there (see the PR #399 triage above).

### Round 2 (post-rebase)

Codex's second pass ran against a rebase that had transiently dropped the
round-1 fixes (restored since), so one finding is a stale artifact. The other
two are real but out of this PR's partman scope; recorded here.

- **Stale — "the claimed accessExclusive fix is absent".** True of the
  reviewed commit only: the branch was rebased over the round-1 push before
  the re-review ran. The fix commits are restored on top of the rebase;
  nothing to change.

- **Verified, redirected to the plan/export plumbing — `schema export`
  bypasses the desired-side intent gates.** The chain is real:
  `buildSchemaExport` → `reconstructManagedView` → `resolveView` →
  `buildFactBase` (twice), and `buildFactBase` constructs a fresh
  `FactBase` whose `.diagnostics` is always `[]` (the constructor cannot
  carry them), so by the time `export-sql-files` calls `plan()` the
  desired-side `INTENT_UNKEYED` / `INTENT_UNSUPPORTED` gates read empty
  diagnostics and pass. Consequence: exporting a database that holds an
  unreplayable intent (partitioned pgmq queue, sub-partitioned partman set)
  silently emits an incomplete bare schema instead of failing loudly. NOT
  new to the partman PR — the `INTENT_UNKEYED` gate on main has the same
  hole for pg_cron — and the fix (preserve diagnostics across managed-view
  reconstruction, or evaluate the gate on the pre-projection base) is
  fact-base/plan plumbing shared with the gate that shipped on the pgmq
  side of this stack. Fix it there as its own slice, with an export-path
  regression test.

- **Deferred — arg-backed payload changes on a MATERIALIZED partition set
  do not converge (Codex round 2 raised the `p_default_table` true→false
  corner).** Every intent `payloadAttrs` entry is `"replace"` (drop +
  create), so any arg-backed change replays `DELETE FROM part_config` +
  `create_parent(...)` against a parent whose partitions (and default
  partition) already exist physically. For `defaultTable` specifically the
  replay cannot converge: `create_parent(p_default_table := false)` does
  not remove the existing default partition, and the next capture recomputes
  `defaultTable` from `pg_partitioned_table.partdefid`, so the diff
  reappears (the proof loop reports the drift — the failure is loud, not
  silent). This is one corner of a class: the intent-rule interface has no
  in-place ALTER hook, and the handler's `create()` sees only the desired
  fact, so a faithful transition (`DETACH`/`DROP` of the default partition
  under the data-loss gate) cannot be expressed today. Needs either an
  alter-capable intent rule or a planner-level transition gate — the same
  planner-machinery family as the two-round drop above. Until then the
  supported path for repartitioning a live set is partman's own tooling,
  not a pg-delta replay.

### Round 3

- **Fixed — the changeset's migration snippet called `resolveProfile(profile)`.**
  The real signature is `await resolveProfile(pool, profile)` (async, pool
  first), so a typed caller following the note verbatim failed to compile and
  an untyped one threw at runtime. Snippet corrected in the changeset.

- **Deferred — switching `templateTable` from partman's auto-created template
  to a user-supplied one orphans the old auto template.** A second instance of
  the materialized-set replace class above: the replacement replays
  `DELETE FROM part_config` + `create_parent(p_template_table := …)` without
  touching the old `template_<schema>_<name>` table, which the next capture no
  longer recognises as the configured auto template — it surfaces as an
  ordinary (empty) user table, the proof reports the drift loudly, and the
  second sync round drops it under the normal gate, exactly like the two-round
  deregister path. A faithful one-shot transition needs the same in-place
  ALTER hook / planner transition gate as the `p_default_table` corner, so it
  lands with that machinery, not piecemeal here.

## CLI-2219 cross-review triage — legacy-artifact detection after the `_relocatable` rename

The CLI-2219 fix moved `relocatable` out of the extension fact's hashed
payload (now `_relocatable` metadata). Cross-review confirmed three legacy-
artifact symptoms, all deferred per the established alpha re-capture posture
(precedent: the ENGINE_VERSION 0.2.0 search_path change invalidated every
fact hash with only a "regenerate your artifacts" note; snapshots carry no
engine-version stamp and FORMAT_VERSION describes the document shape, which
is unchanged). All three are documented in the release's changeset note;
none is silent data corruption — but none points the user at re-capture
either, which is the gap to close if pre-fix artifacts turn out to persist
in the wild:

- **Legacy snapshot vs fresh extract** — `plan()` throws the (now
  misleading) guardrail-3 `no rule for attribute 'relocatable'` error for
  every extension the snapshot carries; `pgdelta drift` reports false
  `.relocatable` drift. A decode-time key migration in `snapshot.ts` is
  feasible but must run AFTER digest verification (migrating first changes
  the recomputed rootHash and rejects the file as corrupt) and would be the
  first kind-aware code in the deliberately kind-free core — do it only if a
  consumer that persists v1 snapshots and cannot cheaply re-capture shows up
  (the mgmt-api incident path extracts both sides live).
- **Legacy baseline** — `subtractBaseline` matches on content hash, so a
  pre-fix baseline silently stops subtracting every extension fact (they
  leak back into exports/plans with no diagnostic). No baselines are shipped
  in-repo (the supabase policy's `baseline:` is commented out), so exposure
  is user-supplied only. A fail-loud guard in the same family as the
  documented `redactSecrets`-mismatch check (e.g. flag a baseline whose
  extension facts carry hashed keys the current extractor never emits) would
  convert this to an actionable error.
- **Two legacy snapshots planned against each other** — both sides lack
  `_relocatable`, so a non-relocatable extension's schema move loses the
  replace route and plans `ALTER … SET SCHEMA` (rejected loudly by Postgres
  at apply; `prove` also fails it pre-mutation).

### PR #435 review triage (Codex)

- **Deferred — a relocatability flip BETWEEN plan and apply is invisible to
  the fingerprint gate.** With `_relocatable` outside the hashed surface, an
  out-of-band `ALTER EXTENSION UPDATE` in the plan→apply window whose new
  version changes nothing catalog-visible except relocatability no longer
  moves `physicalSource.rootHash`, so the apply gate accepts the stale plan.
  This is the same trade the engine already makes for `version` itself (never
  hashed, by design): an update that changes any member definition still
  moves the fingerprint and is caught. The residual failure modes are loud or
  pre-approved — a stale `ALTER … SET SCHEMA` is rejected by Postgres and
  aborts the apply (re-plan resolves it), and executing the plan's
  DROP+CREATE against a now-relocatable extension still converges and only
  carries the dataLoss hazard the operator already accepted at plan time.
  Revalidating planner decision inputs at apply would need a general
  "plan-bound preconditions" channel (per-kind checks in apply are
  architecture-hostile); if that machinery ever lands, extension
  relocatability is its first customer.

- **Deferred — `_relocatable` in a snapshot is outside the digest (round 2,
  same family).** The snapshot digest folds `rootHash`, which excludes all
  `_`-prefixed metadata by the hash.ts contract — so an edited or corrupted
  `_relocatable` (like `_position` or `_configGucs` before it) passes
  `deserializeSnapshot()`. The digest is an integrity guard against
  ACCIDENTAL corruption, not authentication: it is stored in the same file,
  so a deliberate editor can recompute it regardless of what it covers.
  There is also nothing to independently validate against at decode time —
  the flag is control-file state of a database the snapshot may have
  outlived — and re-hashing it reintroduces CLI-2219. Blast radius of a
  wrong value is the same as the plan-to-apply drift entry above: a stale
  ALTER … SET SCHEMA is rejected loudly by Postgres, and an unnecessary
  replace converges with its dataLoss hazard surfaced at plan approval. If a
  "plan-bound decision inputs" channel lands (previous entry), snapshot-side
  authentication of those inputs belongs to the same machinery.

## PR #434 review triage — extension precheck identifier case

- **Deferred — preserve quoted-identifier case in extension shadow prechecks.**
  `findMatchingStatements` keeps quoted identifier text but discards the quote
  delimiters, so case-sensitive user objects such as
  `"Vault"."create_secret"()` or `"Cron"."schedule"()` become indistinguishable
  from the lowercase extension APIs and can trigger a false capability refusal.
  The case requires exact homographs and is unusual enough not to expand PR
  #434. A shared fix must retain quote delimiters for every shadow precheck,
  accept exact lowercase quoted API names, and keep PostgreSQL's case-folding
  behavior for unquoted names.

## PR #450 review triage (Codex) — pg-topo `privilege` payload

PR #450 adds `StatementNode.privilege` from GrantStmt / AlterDefaultPrivilegesStmt
so consumers can read default-ACL direction, roles, schema, and object kind
without regex on `sql`. Four Codex P2s were deferred; they are real AST gaps,
not the contract this PR promised.

- **Deferred — map every privilege `objtype`.** `OBJECT_DATABASE` / tablespace /
  large object / parameter fall through to `objectKind: ""`. This PR maps the
  ADP / table kinds the consumer asked for (`tables`, `sequences`, `functions`,
  …). Exhaustive cluster-object coverage is a later payload expansion.

- **Deferred — `CURRENT_USER` / `CURRENT_ROLE` / `SESSION_USER`.**
  `roleNameFromRoleSpec` already drops these (same hole on `requires[]`).
  Hosted dumps name roles (`postgres`, `anon`). Do not change the shared
  helper just to populate the new field.

- **Deferred — column-scoped privileges.** `GRANT SELECT (email)` stores
  `AccessPriv.cols`; the payload keeps `privileges: ["select"]`. Default ACL
  and privilege-offer do not need column lists; exposing them is a shape change.

- **Deferred — `WITH GRANT OPTION` / `REVOKE GRANT OPTION FOR`.** The AST
  `grant_option` flag is dropped, so those statements look like a plain
  grant/revoke. The consumer asked for GRANT vs REVOKE of the privilege
  itself, not grant-option bookkeeping.

## PR #455 review triage (Codex) — alter-after-dependency order

PR #455 orders an in-place ALTER after the in-place ALTER of a direct
dependency (SET DEFAULT vs ADD VALUE). Pairwise reciprocal depends (two
domains whose defaults reference each other) were fixed in-PR so the new
edge does not turn a valid fact cycle into an unsortable action graph.
The stacked follow-up (transitive walk + skip an alter-after-dep edge
that would close an action-graph cycle) **fixed** the three later
Codex P2s:

- **Fixed — n-cycles of in-place-altered facts.** Closing edge of a
  3-domain default ring is dropped when the other two already give a
  path; `topoSort` no longer throws.
- **Fixed — transitive `depends` (column default → unchanged domain →
  enum ADD VALUE).** The alter-after-dep walk continues through
  unchanged facts until it hits an in-place alterer.
- **Fixed — OWNED BY sandwich cycle.** `q ALTER → d ALTER` is skipped
  because `d ALTER → ADD c → q ALTER` already exists; apply order stays
  ALTER DOMAIN, ADD COLUMN, ALTER SEQUENCE.

## PR #462 review triage (Codex) — lock-table split-to-fit

PR #462 adds `estimateLockTableBudget` plus optional `splitPlan({ maxLocks })`
so a large empty-target baseline can commit in chunks. Apply does not
refuse; a single action that still exceeds the budget stays in its own
segment (Postgres may still fail mid-statement). The estimator is
deliberately conservative and only looks at action `produces` /
`destroys` / `consumes` plus a busy-backend reserve — not `pg_locks`
occupancy, toast existence, or fact-base closures. Codex asked to close
those gaps in-PR; they are real estimator limits, not defects in the
CLI-2304 path (thousands of CREATE TABLE/INDEX/SEQUENCE on an empty
target). Parked:

- **Deferred — view/matview dependency locks (P1).** `CREATE VIEW` does
  not put `pg_depend` edges on `consumes`. On an empty-target baseline
  the referenced tables are usually produced in the same segment (and
  PostgreSQL reuses that lock entry). The miss is incremental: many
  views over *already-existing* relations. Carrying extract-time
  depends into the estimate is a planner contract change. Split cannot
  help a single action that under-counts those deps.
- **Deferred — extension member closure (P1).** `CREATE EXTENSION`
  produces only the `extension` fact; members are created in the same
  statement and cannot be split. Stamp a member-lock estimate at plan
  time if a later caller wants a better pack, but one action still
  applies as one statement.
- **Deferred — deduct `pg_locks` occupancy (P1).**
  `max_locks_per_transaction × busy backends` is the documented
  capacity formula, not a live occupancy. Querying `pg_locks` is
  racy, can be large, and needs extra privilege. The approved design
  keeps the GUC × backend reserve.
- **Deferred — dedupe lock identities in a segment (P2).** Summing
  per-action overcounts ALTERs of the same relation (PostgreSQL
  reuses the lock entry). Over-estimate can split more than needed.
  Union-by-identity needs stable lock keys on every action.
- **Deferred — charge TOAST only when it exists (P2).** Fixed-width
  and partitioned parents have no toast pair. Overcount can force
  chunking on a fit-able plan. Needs a catalog toast/persistence
  bit at extract time.
- **Deferred — honor `newSegmentBefore` on `commitBoundaryAfter`
  (P2).** `splitPlan` can mark ADD VALUE when the running estimate plus
  that action exceeds `maxLocks`, but `segmentActions` closes after the
  boundary and never reads the mark. ADD VALUE stays with the preceding
  run (typically ~2 extra slots). Order and the required COMMIT after
  ADD VALUE are unchanged. Honoring the mark is a `segmentActions`
  contract change, not a packer fix.

## CLI-2296 — batched transactional apply

`apply()` can send each transactional segment as one or more bounded
simple-protocol batches (`BEGIN` + preamble + actions, 500 statements /
1 MiB) with `COMMIT` as its own round trip so `inDoubt` stays “lost
COMMIT only”. This is **opt-in** (`batchTransactional` /
`--batch-transactional`); the default remains one query per action.
Failure attribution prefers `error.position` through join offsets when
Postgres sends it; otherwise CommandComplete count, with walk-off
blaming the last action. No replay. Non-transactional segments are
unchanged. Lock-table exhaustion is still #462 / `splitPlan` /
`--split-to-fit` — batching does not widen that budget.

Fixed in-PR: UTF-8 byte cap (not UTF-16 `length`); do not count
`EmptyQueryResponse` as a slot; strip trailing `;` before join so a
planner `CREATE …;` does not emit `;;`; put `;` on its own line so a
trailing `--` cannot swallow the next action; map `error.position`
through Postgres-character join offsets (not only when `completed === 0`);
when CommandComplete walks off the end of the batch (multi-statement
`action.sql` and no position), blame the last action instead of `BEGIN`;
queue `actionStart` before submit and set `actionEnd.ms` to the batch
duration; settle `CountingQuery` via `callback` so a client
`query_timeout` cannot hang; reject empty / transaction-control action
SQL before connecting so a later-segment invariant failure cannot
commit earlier segments and then throw without an `ApplyReport`.

Deferred:

- **CommandComplete → action (not slot) when `POSITION` is absent.**
  Without a SQL parser we cannot know how many completions one
  `action.sql` emits. `POSITION` is the primary path; completions are
  1:1 best-effort, and walk-off-end blames the last action instead of
  `BEGIN`. A `;` heuristic would be another regex over SQL.
- **CodeQL `js/polynomial-redos` on `/;+\s*$/`.** End-anchored strip of
  trailing semicolons. Dismissed: planner SQL is not a `;` bomb, and
  the match cannot slide over the rest of the string.

## PR #470 review triage (Codex) — partition replace + index attach

PR #470 recreates partitions/views/publicationRel across a parent-table
replace and emits child indexes plus `ALTER INDEX … ATTACH PARTITION`.
Codex round 1 on `36f77e2a`; round 2 on parent-index rename; round 3
on unchanged children of a `def` replace, child rename, and
snapshot `attachedTo`. Apply holes in this PR's attach path were
in-scope; unusual desired states, snapshot-format compat, and
resolver contract stay deferred.

- **Fixed — fold attached child index drops into parent-index replace
  (P1).** `dropRootRedirect` ran only over `removed`. A parent-index
  `def` replace also replaces attached children; both entered
  `replaceIds` and the plan emitted `DROP INDEX child`. PostgreSQL
  refuses that while the parent still requires the child. Redirect
  now covers `replaceIds` and the parent replace `destroys` those
  children. Unit test in `partition-index-attach.test.ts`.
- **Fixed — recreate attached children when the parent index identity
  changes (P1).** `renames` off plans a parent-index rename as
  `DROP INDEX old` + `CREATE INDEX new`. Drop cascades attached
  children; `attachedTo` was an in-place ATTACH against a ghost.
  `replaceWhen` is now `from != null`, and the drop pass lists
  replaced children in that DROP's `destroys` (direct redirect
  only). Unit + corpus
  `partitioned-table-operations--parent-index-rename`.
- **Fixed — recreate unchanged children of a replaced parent index
  (P1).** `dropRootRedirect` only walks facts already in `removed` /
  `replaceIds`. A parent-index `def` change (`WITH (fillfactor=…)`,
  tablespace, …) can leave the child payload identical, so the child
  was neither removed nor replaced. `DROP INDEX parent` still
  cascades it; the plan recreated only the parent. Expansion now
  promotes surviving facts whose `dropRootRedirect` ancestor is
  destroyed (kind knowledge stays in the rule table) and walks that
  to a fixed point so a leaf attached through a middle partitioned
  index is included regardless of fact order. Unit tests plus corpus
  `partitioned-table-operations--parent-index-fillfactor`.
- **Deferred — synthesize publicationRel→table via pg_depend (P1).**
  The edge is extract-time from `pg_publication_rel` (same catalog
  relationship pg_depend records). The resolver's `pubrel` CTE
  currently *folds* those rows onto the publication id on purpose
  (`seed-assumed-schemas`: a shell publication must not inherit member
  replay requirements). Un-folding `pg_publication_rel` onto
  `publicationRel` is a resolver + seed contract change, not a bug in
  the membership rebuild this PR landed.
- **Deferred — alsoProduces vs renamed/custom child indexes (P1).**
  `PARTITION OF` after a parent index clones a default-named child.
  `alsoProduces` suppresses the desired child CREATE when
  `attachedTo` is set. A desired child with a different name or
  reloptions than that clone would drift. Corpus and pg_dump-healthy
  trees use the inherited name. Custom names need a follow-up that
  only alsoProduces when identity/payload match the clone, or that
  emits RENAME/ALTER after inherit.
- **Deferred — attachedTo → null / re-parent ATTACH (P2).** There is
  no `ALTER INDEX … DETACH PARTITION` grammar we emit. Detach is
  `replaceWhen`. Re-ATTACH to a different parent while the old parent
  **survives** still has no redirect (old parent is not removed) and
  emits `DROP INDEX child`, which PostgreSQL rejects while attached.
  Same class as detach; not a schema-first dump path (you drop or
  replace the parent index). The rename case (old parent gone) is
  the P1 above.
- **Deferred — consume parent indexes only when the new partition has
  an attached child (P1).** Unconditional consume forces `CREATE INDEX
  ON ONLY` before `PARTITION OF`, which clones children. Desired SQL
  that is `PARTITION OF` then `ON ONLY` with *no* child facts (an
  incomplete parent) would then fail proof. This PR's corpus and
  pg_dump-style trees include the child facts; the incomplete parent
  is the state we force-valid and do not round-trip as a goal.
- **Deferred — rename attached child while the parent index survives
  (P1).** `renames` off plans a child rename as `DROP INDEX old_child`
  + `CREATE INDEX new_child`. The parent is not removed, so there is
  no redirect, and PostgreSQL rejects the child DROP while attached.
  Same class as custom child names / `alsoProduces`: schema-first
  dumps keep the inherited name. `ALTER INDEX RENAME` is a larger
  project (`pg_get_indexdef` embeds the name).
- **Deferred — legacy snapshots missing `attachedTo` (P2).** Format
  is still v1. An old snapshot without the key vs live extract with
  `attachedTo: null` is a set-delta (`from` absent). `replaceWhen:
  (from) => from != null` treats `undefined` as replace, so every
  standalone index would drop+recreate; `to === null` would also
  throw in `attachedTo.alter` if that path ran. Upgrade by
  re-extracting. Coercing missing `attachedTo` to `null` at snapshot
  load is a format-compat follow-up, not this PR.

## PR #475 review triage — overlay default grants

Identity-sequence inject on live-OFF → dest-ON is **fixed** (#475): overlay
`REVOKE ALL` wipes sort with CREATE SCHEMA in the plan (schema-stratum
weight on wipe creates only), so `--layout ordered` follows that order,
by-object files sort by plan `firstAt`, and grouped splits `adp_wipes.sql`
(after `schema.sql`, before extensions) from late `default_privileges.sql`
(after objects). Whole-file hoist of GRANT ADP was wrong: it created
predating identity sequences under a later `GRANT USAGE`. Create-time ADP
hygiene uses the resolved default owner when that owner edge was pruned, so
a table that predated a schema ADP still gets `REVOKE ALL` in its own file.
Recorded here so a later review does not re-open P2c as the same leak.
The remaining gap — a source identity sequence granted `USAGE` only through
a positive `GRANT USAGE ON SEQUENCES` default lost it on load, because the
fact base had no create-order to interleave the GRANT between two `CREATE
TABLE`s — is closed by modeling the sequence's grants as `acl` satellites of
the identity column (https://github.com/supabase/pg-toolbelt/issues/477): the
explicit `GRANT ON SEQUENCE` now rides in the table's file.

Deferred from the same review (not blocking):

- **Explicit `plan()` overlay target.** Export vs policy-only is inferred
  from whether `options.assumedDefaultGrants` is non-empty. A public-API
  discriminator (`fresh-baseline` vs `live`) would make that obvious; today's
  two callers (schema-export vs DB-to-DB policy) already pass the right
  channel.
- **ADP wipe merge-per-objtype.** Nine unconditional `REVOKE ALL` wipes per
  supabase-profile export (eighteen with auto-expose ON) are correct and
  no-op safe. `adp_wipes.sql` has a header; collapsing nine statements into
  three (one per objtype) can wait. `mergeCoTargetRevokes` is object-ACL
  only.
- **Alpine fixture `GRANT ALL`.** The round-trip cell uses DML to match its
  live SQL; full-set elision is covered in `assumed-default-grants` unit
  tests. Catalog `aclexplode` on identity sequences is in the new alpine
  cell, not a full-public dump on the DML fixture.
- **Kind-literal helper / `postgres`-only overlay pin.** Cleanup; load runs
  as `postgres`.
- **Grouped `_cluster/adp_wipes.sql` vs `roles.sql`.** Shipped overlay tuples
  name baseline roles (`anon`, …). A tuple whose creating role or grantee is
  created by the export would need the wipe after `CREATE ROLE`.
- **Overlay REVOKE elision vs dest GRANT OPTION.** When the desired privilege
  set equals `_ownerDefault`, compaction drops the leading `REVOKE`. Overlay
  tuples do not carry grant-option bits; a dest ADP that injected the same
  privileges `WITH GRANT OPTION` would survive a plain `GRANT`. Not the
  Supabase auto-expose injectee. Keep the revoke for overlay matches only if
  we start modeling grant options on the tuples.


## PR #484 review triage (Codex) — domain NOT NULL on PG 17+

PostgreSQL 17+ catalogs a domain NOT NULL as a `pg_constraint` row
(`contype = 'n'`). Both extractors (`types.ts` constraint facts,
`dependencies.ts` `dcon` CTE) skip those rows so NOT NULL is modeled only by
the domain's `notNull` attribute and hashes match across PG 14–18 (#482).

Deferred from the review (not blocking):

- **Comment on a domain NOT NULL constraint.** `COMMENT ON CONSTRAINT
  <domain>_not_null ON DOMAIN d` (PG 17+ only) lives on the skipped row, so
  it is neither diffed nor exported and a load of the export converges to
  the comment-less state. This is a narrow PG 17+ regression for a NOT NULL
  domain that exists on both sides: a comment-only change on that row used
  to plan `COMMENT ON CONSTRAINT …` and now plans nothing. (Creating such a
  domain from a PG 17+ source failed outright before #484, so the create
  path only narrowed.) The loss is not silent: extract emits an info
  `domain_not_null_comment_skipped` diagnostic for a commented `n` row. The
  constraint's name is not modeled either (deliberate: PG 14–16 cannot
  replay `ADD CONSTRAINT name NOT NULL`), so a faithful comment would need a
  `notNullComment` domain attribute rendered against the auto-generated name
  on PG 17+ only. Pick up if a user reports it.
- **PG 18 `NOT ENFORCED` on domain NOT NULL.** Not reachable: PG 18 rejects
  `specifying constraint enforceability not supported for domains` for every
  domain constraint form, and `NOT NULL constraints cannot be marked NOT
  ENFORCED` on `ALTER DOMAIN … ADD CONSTRAINT`. Every domain `n` row has
  `conenforced = true` and mirrors `typnotnull`.
- **Legacy snapshots carrying the `n` constraint fact (round 2).** A
  snapshot captured by an earlier alpha from a PG 17+ database with a
  NOT NULL domain serialized `constraint:<schema>.<domain>.<domain>_not_null`
  (`type: "n"`). Diffed against a fresh extraction it reads as a removed
  constraint: `drift` reports it, and a plan from that snapshot emits
  `ALTER DOMAIN … DROP CONSTRAINT <domain>_not_null`, which on PG 17+ makes
  the domain nullable. Recapture the snapshot. Snapshot compatibility across
  extractor changes is not a contract today — `FORMAT_VERSION` has stayed at 1
  through every extraction change since the rewrite, and legacy stamps are
  tolerated rather than rejected (`cli/profile.ts`). The durable fix is
  general: an extractor-version stamp on snapshots that `drift`/`plan` check
  and refuse with recapture guidance, not a per-kind normalizer for this row.

## PR #478 review triage (Codex) — identity-sequence privileges

PR #478 models grants on an identity column's backing sequence as `acl`
satellites of the column (target = the sequence). Four rounds fixed real
gaps (inlined columns of a replaced partitioned parent, the owner's default
row, in-place `ADD IDENTITY`, owner resolution through the table in the
REVOKE elision). Deferred from round five (not blocking):

- **Creating role for foreign-owned CREATE.** Hygiene passes the desired
  owner as the role whose default privileges fire on create; for a table
  owned by a role other than the applier, PostgreSQL applies the applier's
  defaults before `OWNER TO`. This is the contract every kind's hygiene uses
  (`ownerOf(fact.id) ?? defaultOwner` in `action-emitter.ts`), not specific
  to identity sequences, which follow their table. Fixing it means threading
  the applier role through hygiene for all kinds in one change.
- **Identity lifecycle statement noise (jgoux, P3).** A plain ADD IDENTITY
  is one statement again (the alter's materialized sequence counts as
  co-created). Still verbose: the owner's `REVOKE ALL` before DROP IDENTITY
  (an acl drop is not folded into an alter's `alsoDestroys`) and the three
  extra statements around an identity-sequence rename (the renamed sequence
  keeps its ACL, so it must not count as created). Both converge.
- **Policy filtering an identity `set` delta but not the sequence acl.** An
  operation-level policy that drops a column's plain→identity set delta while
  admitting the sequence's `acl` adds would leave `GRANT ON SEQUENCE` for a
  sequence the projected target never creates. Same shape as a column-level
  grant whose column add is filtered; `projectTarget` prunes orphaned
  subtrees, not satellites coupled to a parent's attribute value. No shipped
  policy filters at that grain.

## Issue #487 follow-up — enum retype through an indirect enum source

An enum → enum column retype now casts through `text` / `text[]`. The hop
requires BOTH the column's released (source) and consumed (desired) type
edges to land on an enum `type` fact. Deferred:

- **Domain over an enum, or an extension-member enum, as the source or
  target type.** The edge resolves to the `domain` / `extension` fact (no
  `variant`), so the hop is skipped and the retype emits the direct cast,
  failing with 42846 — e.g. enum → a domain over another enum still emits
  `c::d_widget`. Resolving it needs the domain's base type or the member's
  variant at plan time.
- **User-defined enum → enum cast (PR #490 Codex, round 2).** The hop
  applies to every enum → enum retype, so an explicit
  `CREATE CAST (a_enum AS b_enum)` is bypassed. For a cast mapping
  `'legacy'` → `'active'`:
  - a target enum that also has `'legacy'` now silently keeps `'legacy'`;
  - a target without it now fails at apply, where it used to succeed.

  The proof does not catch the silent case: once the column's type
  signature changes it only compares row counts (`proof/prove.ts`,
  `contentMode: "count"`). Casts are unmodeled (`extract/unmodeled.ts`
  reports them; no fact reaches the planner), so honouring one needs cast
  facts in the plan-time view. Deferred: before #490 every enum → enum
  retype without such a cast failed outright, and the case needs a
  hand-written cross-enum cast. Enum → non-enum already keeps the direct
  cast.

## supabase/cli#6761 — view / matview column-level grants

Column grants on views and materialized views (`pg_attribute.attacl`, relkind
`v`/`m`) are now extracted as `acl` facts with a `column` qualifier, parented
on the view (view columns are not facts). Previously tracked as
supabase/pg-toolbelt#359, which was closed as a duplicate of #332 item 4
(view column **comments**) and so left the grant half untracked.

Deferred:

- **Object-level `REVOKE ALL` wipes same-role column grants** — FIXED
  (https://github.com/supabase/pg-toolbelt/issues/491). PostgreSQL revokes
  matching column privileges with any table-level revoke. The `acl` rule now
  declares the same-grantee column acls as `implicitlyDestroys` of the
  object-level acl; the emitter attaches them to the leading REVOKE's
  `destroys` (so the graph orders every column GRANT after it) and
  replacement expansion recreates the surviving column acls. Corpus:
  `privilege-operations--column-grant-under-default-privileges`,
  `privilege-operations--object-grant-change-keeps-column-grants`,
  `privilege-operations--object-grant-removed-keeps-column-grants`.
- **Column rename + object-level grant change in one plan** (renames
  `auto` / `prompt` only; predates #491). An accepted column rename cancels
  both column-acl ids out of the add / remove sets, so the implicit-wipe
  survivor check skips them, and the wipe's reproduce edge orders the
  object-level `REVOKE ALL` before the `RENAME COLUMN`: the renamed column's
  grant is lost. Fix direction: treat a wiped desired-side column acl produced
  by an accepted rename as a survivor and re-grant it after both the rename
  and the wipe. Pinned by the `test.failing` case in
  `src/plan/column-grant-revoke-order.test.ts`.
- **Extension-member relations.** Column grants on extension-owned views stay
  invisible, like extension-owned table columns today (`columnsFamily` also
  filters `notExtensionMember`). A correct fix needs a column-aware
  initial-privileges delta: `memberAclDeltaJson` hardcodes
  `pg_init_privs.objsubid = 0`. Tables and views should be fixed together.
- **View / matview column comments** (#332 item 4) need their own
  representation; out of scope here.

## Issue #483 review triage — table NOT NULL dangling edges on PG 18

PG 18 catalogs a table column's NOT NULL as a `pg_constraint` row
(`contype = 'n'`), the same change PG 17 made for domains (#482). The fix
excludes those rows from the `tcon` branch of the dependency resolver and
shares one predicate with the domain-side `dcon` exclusion, so the two cannot
drift. Diagnostics only — the edge was already dropped before reaching the fact
base, and the `depend-edges-oracle` snapshot is unchanged across PG 14–18.

Deferred from the review (not blocking, pre-existing):

- **`conislocal = false` constraints dangle the same way, on every version.**
  `relations.ts` extracts only `contype IN ('p','u','f','c','x') AND
  conislocal`, but the resolver's `tcon` branch resolves non-local rows too, so
  an inherited or partition-child constraint produces the identical
  `constraint:… -[depends]-> column:…` dangling edge and warning. Confirmed on
  postgres:17-alpine with an `INHERITS` child:

  ```
  dangling_edge: edge constraint:app.c.p_id_check -[depends]-> column:app.c.id references a fact not in the base
  ```

  The review's probe saw the same for partition-child PK/CHECK rows on PG 18.
  Not introduced or worsened by this change, but a user with inheritance or
  partitions still sees warning noise after it. The mechanical fix is the same
  shape (`AND con.conislocal` in `tcon`), but whether a non-local constraint
  should instead resolve to its PARENT constraint is a modeling decision — an
  inherited constraint is a real dependency of the child's column, just not one
  the engine keys separately today. Needs a deliberate call, not a one-line
  filter. Pick up if a user reports it, or alongside any other inheritance work.

Codex round 1 (PR #485), both P2, both on the `tcon` filter:

- **Commented table NOT NULL rows — FIXED here.** A `COMMENT ON CONSTRAINT
  <table>_<col>_not_null ON <table>` is accepted on PG 18, and with the row
  skipped as a fact the comment had nowhere to live. Extraction now emits an
  info `table_not_null_comment_skipped`, mirroring the domain side. Verified on
  postgres:18-alpine that the comment is accepted and that an UNcommented row
  still extracts in silence.
- **`NOT ENFORCED` on a table NOT NULL — DECLINED, not reachable.** The finding
  claims such a constraint leaves the column nullable while the row persists.
  PostgreSQL 18 rejects the syntax outright:

  ```
  ERROR:  NOT NULL constraints cannot be marked NOT ENFORCED
  ```

  Every contype 'n' row observed has `conenforced = true`, so the row is always
  equivalent to `attnotnull`. This mirrors the same conclusion already recorded
  for domains above.

  What IS reachable is `NOT VALID`: `ALTER TABLE … ADD CONSTRAINT c NOT NULL col
  NOT VALID` succeeds on PG 18 with `convalidated = false`, while `attnotnull`
  is still set — so pg-delta renders a plain, validating `NOT NULL`, which fails
  at apply if the table holds NULL rows. A user-chosen name for the constraint
  is lost the same way. That is a genuine fidelity gap, out of scope for a
  diagnostics-only PR, and tracked separately.

## SUPABASE-API-8S4 — objects dropped mid-extraction

Extraction now retries on a fresh snapshot when concurrent DDL drops an
object after the snapshot was taken: on XX000 `cache lookup failed …` /
`could not open relation with OID …`, and on a NULL result from the required
`def` deparsers (constraint, index, view, trigger, rule, routine, domain
constraint). After 3 attempts it throws `ConcurrentCatalogChangeError`.

Deferred (not blocking):

- **Optional expressions still NULL silently.** `pg_get_expr` returns NULL
  (PG 17 probe) for a relation dropped after the snapshot, and the column
  default (`relations.ts` `default_expr`), partition bound / key, policy
  `USING` / `WITH CHECK`, and publication `WHERE` sites treat NULL as "absent".
  The stale fact describes a relation that no longer exists, so the effect is
  limited to a result that is already out of date. Closing it needs each query
  to select whether the source expression exists (e.g. `ad.adbin IS NOT NULL`)
  so a NULL deparse can be told apart from a real absence and retried.
- **Concurrent DDL on a surviving table records wrong definitions.** Not
  detected by the retry, and worse than stale: the table still exists. A
  column dropped just before the constraints query makes
  `pg_get_constraintdef` render the placeholder name
  (`CHECK (("?dropped?column?" > 0))`, `FOREIGN KEY ("........pg.dropped.3........") …`);
  a type dropped with `CASCADE` just before the columns query makes
  `format_type` return `???`. Reproduced on PG 14, 17 and 18; predates the
  retry. Candidate fix: treat those markers in deparse output as a concurrent
  change and retry.
- **Non-transient `cache lookup failed`.** A corrupt catalog or a buggy
  extension deparser raises the same XX000 text; it now costs 3 attempts and
  ends in `ConcurrentCatalogChangeError` with the original error as `cause`.

## Inherited-object dependency edges — review triage

The pg_depend resolver now skips partition/inheritance-derived objects
(inherited columns, cloned constraints and FK clones, copied defaults,
cloned triggers) as dependents, and resolves the referenceable ones
(inherited columns, cloned PK/UNIQUE/EXCLUDE) to the parent's modeled fact
plus the child relation, removing the `dangling_edge` flood on partitioned
tables. Deferred:

- **Deferred — partition-level default overrides are unmodeled.** A
  partition (or legacy child) whose inherited column carries its own
  `ALTER … SET DEFAULT` differing from the parent is invisible to diff and
  proof. The old `dangling_edge` warning fired for *every* copied default,
  so it never isolated overrides; a real signal needs a dedicated
  attribute-level check (compare child `pg_attrdef` to the parent's).
- **Deferred — multi-level legacy inheritance.** A view over a
  grandchild's inherited column still dangles: legacy ancestry is resolved
  one `pg_inherits` hop (partitions use `pg_partition_root()` at any depth).
  A recursive walk was avoided because its row estimate pushes the resolver
  over `jit_above_cost` on small catalogs.
- **Deferred — replacing a partition of an FK-referenced partitioned
  table.** PostgreSQL refuses `DROP TABLE <partition>` while an FK
  references the partitioned parent (the per-partition FK clone depends on
  it), so a partition bound change on such a table fails at apply. Needs a
  `DETACH PARTITION` (or FK drop/re-add) strategy in the planner; unrelated
  to edge resolution.
- **Deferred — same-name column from several legacy parents.** A child
  column merged from two parents that both define it locally resolves to
  the first parent (`inhseqno`) only, so a view over it depends on that
  parent's column alone. Rare; a fan-out to every defining parent would fix
  it.
- **Deferred (pre-existing) — replacing a directly published partition.**
  The publication's pg_depend edge on a leaf partition is attributed to the
  publication, but publications are not `rebuildable`
  (`src/plan/rules/publications.ts`), so a partition drop + recreate can
  lose its publication membership. Needs a corpus case and a publication
  membership re-add on table replace.

## PR #500 review triage (Codex) — pg-topo range types

#500 replaces #288, which grew to ~15k lines by encoding PostgreSQL catalog
knowledge (built-in opclasses, support routines, callback signatures) into
pg-topo. pg-topo stays a best-effort, catalog-independent sorter; the items
below are recorded instead of fixed. None of them was handled on `main`
before #500 either (the whole statement was `UNKNOWN`).

- **Unqualified built-in support functions.** `subtype_diff = float8mi`
  reports `UNRESOLVED_DEPENDENCY` for `function:public:float8mi`, because
  unqualified function refs default to `public` and `isBuiltInObjectRef`
  only recognizes `pg_catalog`-qualified functions. Aggregates have the same
  gap (`sfunc = int4pl`). It is a warning only; ordering is unaffected, and
  writing `pg_catalog.float8mi` silences it. A real fix needs either a
  built-in function list or a general "unqualified, no local producer → no
  diagnostic" rule for support-function options, shared with aggregates.
- **Overloaded `subtype_diff` / `canonical` names.** The requirement carries
  no signature, so it matches every overload. An overload that itself takes
  the range type (`app.diff(app.r, app.r)` next to `app.diff(int4, int4)`)
  forms a false cycle. Attaching `(subtype, subtype)` to `subtype_diff` fixes
  it if a real schema hits it.
- **Shell types.** `create type app.r;` (`DefineStmt` without a definition)
  is still unsupported, so a range whose C `canonical` function takes the
  shell type reports `CYCLE_DETECTED`.
- **Implicit multirange types.** The range does not provide its multirange
  type (`<name>` with `range` → `multirange`, else `<name>_multirange`, or
  `multirange_type_name`) or its constructors, so using it reports
  `UNRESOLVED_DEPENDENCY`.
- **`collation` / `subtype_opclass` options.** Not tracked as dependencies;
  a custom collation or opclass could sort after the range.

## PR #537 review triage (Codex) — benchmark gate

Recorded after six Codex rounds on the benchmark gate
(`.github/workflows/pg-delta-benchmark*.yml`, `packages/pg-delta/scripts/bench/`).
Earlier rounds fixed every finding that could let a real regression pass;
these are narrower and deferred.

- **Label removed while the verdict re-run is in flight.** The accept
  workflow only re-runs a *completed* benchmark run. If `perf-accepted` is
  removed during the ~10 s window in which a label-triggered verdict is
  running, that attempt can finish green with the stale waiver. The next
  push re-measures and re-judges. A fix would wait for the in-flight
  attempt, or queue a follow-up re-run, before exiting.
- **Pool footprint is not gated.** The `connections` metric counts
  `Client.connect` calls inside a timed sample. Pools are warmed by setup
  and warmup, so a change that makes extraction hold more concurrent
  clients reuses them and reports 0 on both sides. Extraction concurrency
  is an explicit option (default 1), so this needs a deliberate change, and
  such a change shows up in wall time. A fix would record the summed
  `pool.totalCount` after warmup as its own metric, or sample from cold
  pools.
- **Fork PRs.** The accept workflow skips forks, because a `pull_request`
  token from a fork is read-only. The waiver still works: a maintainer adds
  the label, then re-runs the failed `Verdict` job by hand (it reads labels
  live). Automating this would need a `pull_request_target` or
  `workflow_run` relay; that wasn't worth the security surface for a
  non-required check.

## PR #534 review triage (Codex) — row-type function cycles not covered

#534 fixes the row-type function cycle (#533) when the table is dropped,
replaced, or replaced while the function is kept. Two narrower shapes still
cycle; both reproduce on `main` before #534 too.

- **Surviving index rebuilt by a table replace.** The table is replaced, the
  expression index survives but stops calling `f(t)`, and `f` is dropped. The
  index is not a removed fact (its own replace is trimmed in favour of the
  table's), so it rides the table's DROP and never gets an explicit drop before
  `DROP FUNCTION`. A fix has to emit an explicit drop of the OLD index ahead of
  the table replace while the table's recreate pass still creates the new one —
  a new emitter path, not a drop-root change.
- **Extension-owned row-type function.** An extension member function that
  takes a user table's row type, called by an index on that table, with the
  extension and table dropped together. The member is reference-only (removed
  through `DROP EXTENSION`), so it has no drop root and the bridge pass skips
  it. It needs extension members mapped to their extension's drop root. No
  shipped extension defines such a function; it takes a custom extension.

## PR #550 — export round-trip gate known gaps

- **Sub-partitioned partition with its own partitioned-index options**
  (`corpus/partitioned-table-operations--subpartition-index-own-options`, both
  sides, all layouts; pinned in `KNOWN_GAPS` of
  `tests/export-roundtrip-corpus.test.ts`). `CREATE TABLE … PARTITION OF` for a
  partition that is itself partitioned materializes its attached index as a
  partitioned index with the parent index's reloptions, and Postgres rejects
  `ALTER INDEX … SET/RESET` on partitioned indexes. Restoring the child's own
  options needs a different create shape (create the partition standalone,
  build its index, then `ATTACH PARTITION`). Plain leaf partitions are fixed in
  #550 via `ALTER INDEX … SET/RESET` after `PARTITION OF`.
- **Second and later `INHERITS` parents diff as a table replace**
  (`inheritsAlso: "replace"`, same as `parentTable`). Before #550 they were not
  extracted at all. An in-place `ALTER TABLE … INHERIT / NO INHERIT` path would
  avoid the rebuild for both attributes.

## PR #555 review triage — rename settling gaps

#555 lets a renamed table whose checks Postgres respells be renamed rather
than dropped and recreated. These narrower gaps are deferred.

- **A column renamed along with its table is left behind.**
  `s.t1 (a int)` → `s.t2 (b int)` is planned as `ALTER TABLE … RENAME` alone.
  The next plan renames the column in auto mode, and in prompt mode refuses a
  `DROP COLUMN` unless the column rename is accepted too. A fix would pair the
  columns as constraints are, accepted with the table in prompt mode.
- **A constraint name another relation still holds.** `s.t1` → `s.t2` beside
  `s.z`, whose key is named `t2_pkey` and renamed in the same plan: a key's name
  is also its index's, unique among the schema's relations, and no action id
  says so. The child rename waits for the next plan, so one apply does not
  converge and the case has no corpus scenario. A name held only by a relation
  that is not extracted (a partition's inherited key) is not seen, so that
  rename fails the apply and rolls back its transaction segment, the table
  rename included, where on `main` the table rename applied and the follow-up
  plan failed. A fix would record every relation name a schema holds and order
  the rename after whatever frees the name.
- **Identical unnamed checks on a renamed table.** Two checks with the same
  text are equally alike, so neither is paired and the next plan drops and
  re-adds them, revalidating under lock, as on `main`. Any pairing would do; a
  fix would take them in name order.
- **A child table's check merged with its parent's.** Postgres renames such a
  check only through the parent's, so a rename leaves it alone. When the files
  give the child its own generated name instead, the next plan's
  `RENAME CONSTRAINT` fails, as on `main`. A child created in the same plan as
  its parent's rename, declaring the check by its new name, is created before
  the parent's `RENAME CONSTRAINT`, which then meets that name and fails the
  plan; on `main` that plan applied, left the child two checks, and every later
  plan failed. A fix would order the create after its parent's constraint
  renames. A child of two parents whose merged check comes from one parent,
  while the other's same-named check is `NO INHERIT` and renamed alike, takes
  that rename as its own and waits for the next plan; recording `NO INHERIT`
  would tell them apart. A check merged from two parents cannot be renamed
  through either (`cannot rename inherited constraint`), as on `main`. A
  merged check whose child keeps only the inherited copy plans
  `DROP CONSTRAINT` on the child, which Postgres refuses, as on `main`; with
  its parent renamed too, `main` passed by recreating the child and losing its
  rows.
- **A parent renamed together with its children.** A child or partition
  renamed in the same plan as its parent still names the old parent, so it is
  not paired and is dropped and recreated, losing its rows, as on `main`. A fix
  would pair children after following their parent's rename.
- **Generated names that are not facts.** A renamed partition keeps the key
  names it inherits (`t1_pkey`), so a later table taking that name fails with
  `relation already exists`, and on PG 18 `NOT NULL` constraints keep the old
  name too, as on `main`.
- **A domain rename with a column using it.** The domain rename and the
  column's `ALTER COLUMN … TYPE` form a dependency cycle, on `main` too.
- **Respelled unnamed checks nothing tells apart.** Unnamed checks pair by
  shape, then by text, by what they read, then by their generated name. Two
  that are both respelled, read the same columns, and are declared in another
  order are paired the wrong way round, so when the target holds the nested
  spelling the table is still dropped and recreated, as on `main`. A fix would
  try each pairing in such a group against the settled texts.
- **A rename beside an owner the applier cannot set.** The first plan treats
  every owner as settable, so a non-superuser applying a table rename together
  with a schema owner change now gets `dependency cycle` instead of
  `capability: cannot set owner`. A rename beside `ALTER SCHEMA … OWNER` is the
  same cycle a superuser already hits on `main`; ordering the rename after its
  schema's alter would fix both.
- **A table rebuilt instead of renamed keeps its first printout.** When the
  rename is not applied (a sibling really changed, or prompt mode without
  `--accept-rename` plus `--allow-data-loss`), the new table is created from
  text Postgres re-stores in another spelling, as any new object is (see the
  `settle-desired.ts` header). The SQL means the same and the next sync
  converges, but the settled desired state differs from what is applied, so a
  proof of that plan fails. A fix would settle new objects to their stable text.
- **Old names tried one at a time.** Each pass re-settles and re-plans, so a
  new name with k same-shape old names costs up to k + 2 settles. When a later
  pass makes an exact rename ambiguous, every counterpart is dropped, including
  ones an earlier pass had landed. Both need several same-shape tables spelled
  differently.

## PR #580 review triage — trigger def change after a dependency drop

#580 plans a changed trigger definition as `CREATE OR REPLACE TRIGGER`. One
case still drops and recreates it, deferred.

- **A function or column the old definition used is dropped in the same
  plan.** Switching `EXECUTE FUNCTION f_old` to `f_new` while dropping
  `f_old`, or dropping a column the old `UPDATE OF` or `WHEN` used, plans
  `DROP TRIGGER` + `CREATE TRIGGER`, so it still takes ACCESS EXCLUSIVE and
  table ownership. The forced-rebuild walk in
  `src/plan/phases/replacement-expansion.ts` marks the trigger for replace
  from its source-side edge before any alter exists, so `releases` on the
  OR REPLACE spec alone cannot help. A fix would skip a dependent in that walk
  when its in-place def alter no longer needs the dropped object, and give the
  alter `releases` of its source-side deps so it runs before the drop.

## PR #584 review triage — assumed-schema seed gaps

#584 omits a seed candidate whose dependency was pruned from the managed view.
Neighbouring shapes still replay a candidate the shadow cannot create. Each
behaves the same on `main` before #584 unless noted.

- **Assumed table or view with a managed satellite.** A managed in-view child
  (e.g. its ACL) makes the candidate a shell, so pass (1) never checks its own
  `depends` edges and a view reading a pruned or managed relation is still
  replayed. Narrowing shells to `publicationRel` is not enough: the omitted
  candidate's managed ACL then plans a spurious `REVOKE`. A fix needs the diff to
  treat satellites of a seed-omitted candidate as reference-only too.
- **Assumed extension installed in a pruned custom schema.** The install-schema
  pass treats a schema absent from the view as ambient, which holds only for
  `public` and `pg_catalog` in the template0 shadow. A policy-pruned custom
  install schema (e.g. an excluded `extensions`) is never created there, so the
  seed's `CREATE EXTENSION … SCHEMA extensions` fails at replay. A fix treats a
  pruned install schema as ambient only when the shadow template ships it.
- **Publication shell with a kept membership on a managed column.** A MANAGED
  `publicationRel` makes its publication a shell, and a shell skips every
  outgoing edge, including the column-list and row-filter edges a kept
  membership folds onto it. If `p` publishes `platform.t (id, later)` and a
  managed `app.t`, with `platform.t.later` managed, the seed emits `CREATE
  PUBLICATION p FOR TABLE platform.t (id, later)` before `later` exists. A fix
  skips only the edges from memberships the seed leaves out. The same
  happens through a pruned partition membership: #593 waives its root's
  column edges, which a kept sibling partition's column list shares.
- **Extension member provenance.** Extract folds member references onto the
  extension id, so the seed cannot tell an `ALTER EXTENSION … ADD` member from
  one the install script creates. #593 seeds an extension whose folded edges
  reach pruned non-extension facts and omits every candidate that uses it.
  A candidate using only stock members (a `public.hstore` column) is omitted,
  as on `main`; an extension whose own install script needs a pruned plain
  object is now seeded and fails `CREATE EXTENSION` (`main` omitted it), though
  no assumed extension does this. A fix needs member provenance from extract.
- **Extension `requires` has no edge.** Extract emits no edge for an
  extension's `requires` list, so an assumed `A` that requires `B` reaches `B`
  only through folded member edges. If `A`'s only edge into `B` is to one of
  `B`'s tables, pass (1) accepts it while `B` is still a candidate. When the
  install-schema pass then drops `B` (its schema is managed), the cascade does
  not check an extension's member edges, so `A` stays seeded and `CREATE
  EXTENSION A` fails without `B`. `main` fails the same way when `A` has no added member; #593 also seeds
  `A` when it has an added member on a pruned type, which `main` omitted. A fix
  emits a `requires` edge from extract.
- **Assumed schema whose own schema fact is not excluded.** A filter matching
  only `{ schema: [...] }` (the #578 repro's policy) excludes the objects in an
  assumed schema but not the schema itself, so the schema stays managed while
  its tables are reference-only. The seed then throws `FactBase: fact table:…
  references missing parent schema:…` (same on `main`). Matching
  `{ name: [...] }` too avoids it; a fix should report the policy mistake
  instead of the raw error.

## PR #587 review triage — default-first and unrelated commits

#587 runs `SET DEFAULT` before `SET NOT NULL` on the same column through a
soft edge (`addSoftEdges` in `src/plan/internal.ts`). The edge is dropped
whenever it could reorder what main applies. These gaps are deferred.

- **Any commit in the plan turns default-first off.** The edge is kept only
  when the whole plan runs in one transaction, so an enum `ADD VALUE` or a
  concurrent index, related or not, brings back `SET NOT NULL` first. With a
  commit, the delay changes what is committed before a failure: it can move
  the `newSegmentBefore` mark of an `ADD VALUE` onto `SET DEFAULT`, or run
  `SET DEFAULT` and unrelated statements before a failing concurrent index. A
  narrower check would compare the full segment layout with and without the
  edge and keep it only when they match. The opt-in lock-budget split
  (`splitPlan`, `apply --split-to-fit` / `--max-locks`) adds commits after
  planning and can still separate the pair; its extra commits are already
  documented as unsafe.
- **A default that can run a user function keeps `SET NOT NULL` first.** Such
  a `SET DEFAULT` (a function call, or a domain whose CHECK calls one) is an
  evaluator, so the tie-break sinks it below every definition. The edge would
  sink `SET NOT NULL` and its dependents with it, past an evaluator that reads
  one of them (an `ADD COLUMN` whose plpgsql default reads a view over the
  column), so it is skipped. A fix would check that no evaluator outside the
  edge's reach reads what the edge delays.
- **A retyped column re-sets its default before a new type it casts to.**
  `column.type.alter` re-emits `SET DEFAULT` with no `consumes`, so
  `integer DEFAULT 1` to `text DEFAULT 'calm'::mood` with a new `mood` fails at
  apply, as on main. Adding `dependencyConsumes` to that spec would order it
  after `CREATE TYPE`.
- **Default-first is off whenever `SET NOT NULL` reaches a new column.** This
  holds even when the table's new columns are already chained, as in
  `t(s text)` to `t(s text NOT NULL DEFAULT 'new', g ... AS (upper(s)), h text)`.
  Checking only that each delayed column reaches the next one declared is not
  enough: an earlier evaluator column has no chain edge, so a delayed later
  column it reads could be added after it. A narrower check must also keep the
  unreached earlier columns ahead of the delayed ones.
- **Columns appended through inheritance are grouped by the table the action
  names.** A parent's recursive `ADD COLUMN` and an inheriting table's own
  `ADD COLUMN` both append to the child, so delaying one can swap them there.
  Main gets this right only through the tie-break's table-name order. A fix
  counts a parent's new column against each inheriting table in
  `columnCreatesByTable`.

## PR #607 review triage — generated columns in inheritance trees

#607 orders a replaced column's parent `DROP COLUMN` before a redeclaring
`INHERITS` child's, and the child's `ADD COLUMN` before the parent's. It also
refuses a `STORED`/`VIRTUAL` change when a partition or `INHERITS` child
overrides the generation expression on a column it does not declare
(`_generatedOverride`), on either side: an export drops the override, so the
desired side alone cannot tell a removed override from a lost one. That also
refuses a plan that drops the override, its child, or the generation
(`VIRTUAL` to plain) on purpose. Left as they
are on main:

- **A partition's own generation expression is not extracted** (nor an
  `INHERITS` child's `SET EXPRESSION` on an inherited column). Its column is
  not local, so it is no fact. A from-empty create and a parent expression
  change (`generatedExpr: "replace"`) both leave the partition with the
  parent's expression, and the next plan reports 0 actions. A fix extracts the
  override, renders it in `PARTITION OF (... WITH OPTIONS ...)`, and restores
  it after a parent replace (`SET EXPRESSION`, PG 17+). The #607 guard then
  goes away.
- **Replacing only the child's redeclared column fails.** A child-only
  expression change emits `DROP COLUMN` on the child while the parent keeps
  the column ("cannot drop inherited column"). `SET EXPRESSION` (PG 17+) is the
  in-place form.
- **Child-only state on an inherited column is lost when the parent's column
  is replaced.** `ALTER TABLE ONLY child ALTER COLUMN v SET NOT NULL` on a
  column the child does not declare is no fact, so replacing the parent's
  column drops it and the next plan reports 0 actions. Any parent
  column replace does this (an expression change on main too). The override
  guard compares generation expressions only. Since #738 a retype of a column
  the generated column reads also replaces it (`p.a` int → bigint under
  `v numeric GENERATED ALWAYS AS (a::numeric) STORED`), where main failed the
  retype loudly at apply.
- **A table rename in the same plan drops the add-side order.** The create
  rule looks the desired parent table up on the source, so a renamed parent
  reads as new and the tie-break orders the two `ADD COLUMN`s.
- **A child default that depends on the parent's column fails at plan time.**
  With `x serial` on the parent and `DEFAULT nextval('parent_x_seq')` on a
  redeclaring child, dropping `x` from both needs the parent's `DROP COLUMN`
  first (inheritance) and the child's first (its default depends on the
  sequence the parent's column owns). #607's order turns main's apply failure
  ("cannot drop inherited column") into a guardrail-4 cycle. Adding `x` to
  both, with a child default that calls a function reading the parent's `x`,
  cycles the same way (main: "column already exists" at apply). A fix handles
  the child's default as its own step, or refuses the shape by name.
- **A dropped child whose column type carries the dependency still fails.**
  With `x s.d` on both tables and `ALTER DOMAIN s.d SET DEFAULT s.f()` where
  `s.f` reads the child, dropping the child and the parent's `x` emits a
  standalone `DROP COLUMN` on the child before the parent's ("cannot drop
  inherited column"), on main too.
- **A column rename with a kind change bypasses the override guard.** With
  `renames: "auto"` (or a confirmed prompt) the pair is no rename candidate,
  so it plans as `DROP COLUMN v` + `ADD COLUMN w`, and a partition's own
  expression resets to the parent's while the proof passes. A rename with an
  expression change does the same on main; extracting the override (first
  item) covers both.

## Redeclared inherited columns

An inheritance child can declare a column it also inherits (`attislocal` and
`attinhcount > 0`). The corpus could not hold such a child before, so CI never
saw these shapes. Each gap below is now a corpus scenario pinned with its
expected error, in `tests/expected-red.ts` (engine) and `KNOWN_GAPS` of
`tests/export-roundtrip-corpus.test.ts` (export, every layout). A fix that
makes one pass, or makes it fail differently, fails the suite until the pin is
updated.

- **Creating the child** (`table-ops--inherits-redeclared-column`,
  `-parent-default`, `-multi-parent`; reverse direction and export of side
  `a`). The child renders as `CREATE TABLE c () INHERITS (p)` followed by
  `ADD COLUMN` for its local columns, and Postgres rejects the ADD for an
  inherited name. Suggested fix: write all of an INHERITS child's local
  columns into its `CREATE TABLE`, with their defaults (two parents with
  conflicting defaults only accept the child's default inline), plus
  `DEFAULT NULL` when a parent has a default and the child has none (otherwise
  Postgres copies the parent default and the proof reports drift). The child
  create must also run after any same-plan change to the matching parent
  columns.
- ~~**Parent and kept child change the column together**~~ ✅ resolved in
  #607 (`-add-with-parent`, `-drop-with-parent`; forward, no longer pinned).
  The column rule now orders the child's ADD before the parent's (Postgres
  merges the parent ADD into the child column), and the child's DROP after
  the parent's. Each scenario names the tables so the name tie-break alone
  would pick the wrong order.
- **An existing child starts or stops redeclaring**
  (`-on-existing-child`, both directions). Neither `ADD COLUMN` nor
  `DROP COLUMN` on the child expresses it; the only DDL is recreating the
  child (or `NO INHERIT` + `INHERIT`, which leaves the column local).
- **Not covered by a scenario.** A redeclared generated column (PG 14 and 15
  reject a child generation expression on an inherited generated column), and
  a partition with its own generation expression.

## PR #680 review triage — pg-topo `grant … on all … in schema`

PR #680 makes `GRANT` / `REVOKE … ON ALL … IN SCHEMA` depend on its schemas
and marks them with `privilege.allInSchema`. The review identified these
pre-existing issues on main:

- **Tie the grant to the objects it covers** (Coly010) — ✅ fixed for the
  cycles-last fallback, the rest deferred. pg-topo infers no dependency from the
  grant to the same-schema objects it covers; the default `privileges` phase
  usually puts it after them. The fallback now does too: object grants and
  revokes in that phase that nothing depends on go after the cyclic tail, unless
  one that cannot move comes after them on the same family of objects (tables
  and sequences, routines, or types and domains; any other kind counts as every
  family). pg-topo drops a dependency inferred only from an executable PL/pgSQL
  body expression when it would close a cycle, unless a statement that runs code
  at load depends on that cyclic component (a populated `CREATE TABLE AS` or
  materialized view, a `SELECT`, `UPDATE` or `DO`, or a routine or type a
  `CREATE INDEX`, a `CREATE TABLE` with a stored generated column or an EXCLUDE
  constraint, or an `ALTER TABLE` that adds a column, changes a column type or
  generation expression, or adds a CHECK or EXCLUDE constraint requires, outside
  its own component); such a component keeps the dependencies it already
  selected and reports its cycle. For example, plpgsql `app.is_even` /
  `app.is_odd` calling each other, or a column default or inline CHECK calling a
  plpgsql function that reads the table, now sort with no cycle, and `revoke
  execute on all functions in schema app from public;` or `grant select on all
  tables in schema app` runs after the objects it covers. By design: a phase
  annotation out of `privileges`, or a `-- pg-topo:provides` that another
  statement requires, keeps that grant, and same-family grants placed before it,
  in fallback order. Still open: dependencies extracted from `language sql`
  bodies stay hard and can still form cycles; `check_function_bodies = off` lets
  PostgreSQL create string-form SQL routines before objects their bodies need,
  and pg-delta's loader sets it. PostgreSQL resolves `BEGIN ATOMIC` dependencies
  at `CREATE`, and PL/pgSQL declaration types such as `%TYPE` and `%ROWTYPE` at
  `CREATE` when body checking is on; these must stay hard dependencies once
  pg-topo extracts them. Callers must still handle `CYCLE_DETECTED` before
  running `ordered`; the Supabase CLI's declarative sync starts in input or
  manifest order and uses pg-topo's statement order only for load hints and
  diagnostics. Coly's own example (`app.u` and `app.v` referencing each other
  inline) cannot be created in any order.
- **Deferred from #687 review (Coly010).** A dropped PL/pgSQL body dependency
  leaves no trace in `graph.edges` or the diagnostics; `schema lint` renders
  every non-cycle pg-topo diagnostic outside its error codes as a warning, so
  reporting one needs an info severity first. A component a load-time statement
  reaches keeps all its edges, which also reports a cycle when that statement
  only reads a table whose default calls a recursive routine, or is a `CREATE
  TABLE` or `ALTER TABLE` that names such a routine in a default beside an
  expression that runs or adds a CHECK (even `NOT VALID`) calling it; ordering
  just the statement after the dropped dependency's producer would avoid that.
  The guard misses what pg-topo does not extract: `DO` body calls, index
  expressions and predicates, `SET EXPRESSION` and inline `CREATE TABLE`
  `EXCLUDE` expressions, partition bound expressions (`PARTITION OF … FOR
  VALUES`, `ATTACH PARTITION`), casts to user types, and the link from `VALIDATE
  CONSTRAINT` to its `ADD`; it also misses annotated statements pg-topo does not
  classify, such as `INSERT` or `CALL`, and a cycle a routine in the table's own
  component calls into, such as a generated column calling a function that reads
  the table and also calls a recursive pair, or a phase annotation that moves
  the table into the component it calls. In the cycle fallback a `GRANT CREATE
  ON SCHEMA` can move after an `ALTER … OWNER` that needs it, which fails for a
  non-superuser loader.
- **Deferred — shared schema-name handling.** A quoted `"Public"` counts as
  the built-in `public`, `pg_catalog` / `information_schema` warn as missing,
  `create schema authorization app` does not provide `schema:app`, external
  schema providers match case-insensitively, and `" app "` is trimmed to
  `app`. Each behaves the same for `grant usage on schema` and `alter default
  privileges` on main.

## PR #738 review triage — retype under a generated column

#738 drops and re-adds a generated column around a retype of a column it
reads. Left as it is on main:

- **`REPLICA IDENTITY USING INDEX` is not restored after its index is
  rebuilt.** A unique index on the rebuilt generated column is recreated, but
  the table's replica identity did not change, so its rule never runs and the
  proof reports `replicaIdentityIndex` drift. A generated column expression
  change does the same on main. A fix re-emits `REPLICA IDENTITY USING INDEX`
  after a designated index is recreated, on the shared rebuild path.

## CLI-3336 / PR #750 (issue #693) review triage — stored generated column to plain

#750 changes a STORED generated column that becomes plain in place with
`DROP EXPRESSION`, which keeps its values. A same-plan enum value-set rebuild
of its type or of a column it reads, and a new table inheriting it from any
ancestor, run after that `DROP EXPRESSION` on a required edge
(`ActionSpec.afterRequired`): unlike a
plain `after` edge, a commit boundary or a new table's column order does not
drop it, and a cycle fails the plan. A column the plan replaces has no
`DROP EXPRESSION`, so neither the rebuild nor the new table waits for it and
it keeps main's order. The rebuild also drops and recreates the views,
materialized views, rules, policies, triggers and SQL-body (`BEGIN ATOMIC` /
`RETURN`) routines on a column it retypes (#619), and casts a table's columns
of the enum in one `ALTER TABLE`, so a CHECK or index over two of them is
rebuilt once, after every cast. Left as a replace, as on main:

- **A column that is also retyped is replaced.** `g text GENERATED ALWAYS AS
  (a::text) STORED` → `g integer` drops and re-adds `g`, so its values are
  lost. In place, the retype and a new default follow the old expression's
  dependencies: a default on an enum created in the same plan runs before
  `CREATE TYPE`, and an int → enum retype hops through `text` when the old
  expression read an enum, bypassing a user-defined cast. Keeping values needs
  the default ordered after the retype, and the hop decided from the column's
  declared source type.
- **A column with an explicit collation is replaced.** `g text COLLATE s.co
  GENERATED ALWAYS AS (a) STORED` → `g text COLLATE s.co` drops and re-adds
  `g`. In place, a same-plan redefinition of `s.co` drops it while the column
  still uses it; a plain column with a redefined collation fails the same way
  on main.
- **A PG 14 expression that pins other objects is replaced.** PG 14 records a
  generation expression's dependencies on the column, and `DROP EXPRESSION`
  removes only those on its table's columns: `g int GENERATED ALWAYS AS
  (s.f(a)) STORED` → `g int` with `s.f` dropped in the same plan would drop
  `g` with it, and so would a later plain `DROP TYPE` of the enum in `g
  s.mood GENERATED ALWAYS AS ('a'::s.mood) STORED`. `_exprPins` keeps main's
  replace, its own type included. A same-type `ALTER COLUMN … TYPE` after
  `DROP EXPRESSION` clears an own-type (or own-collation) row and keeps the
  values, as the enum rebuild's cast does; any other row makes that `ALTER`
  fail (`found
  unexpected dependency for column`), and no DDL removes those on PG 14.
  Unpinned built-in objects count too: `to_tsvector('english', a)` pins the
  `english` configuration, and an ICU collation pins its collation.
- **A tree more than one level deep is replaced.** `p (a int, g int
  GENERATED ALWAYS AS (a + 1) STORED) PARTITION BY RANGE (a)`, `m PARTITION
  OF p DEFAULT PARTITION BY RANGE (a)`, `h PARTITION OF m DEFAULT` → `g int`
  drops and re-adds `g` (`_deepTree`), and so does a three-level INHERITS
  tree, even when the plan drops `h`. Before 14.24, 15.19, 16.15, 17.11 and
  18.6, `DROP EXPRESSION` on `p` fails with `must be applied to child tables
  too` (reproduced on 15.13, 16.9, 17.5, 17.10 and 18.4). Keeping values on
  fixed minors needs extraction to flag only affected minors from
  `ctx.serverVersionNum`, as subscriptions carry `_serverMajor`.
- **An expression change stays a replace on PG 17+.** `g int GENERATED ALWAYS
  AS (a + 1) STORED` → `(a + 2)` plans `DROP COLUMN` + `ADD COLUMN`.
  `SET EXPRESSION` is PG 17+ only, and column facts carry no server major.
- **Inheritance shapes keep main's lossy replace.** `p (a int, g int GENERATED
  ALWAYS AS (a + 1) STORED)`, `c (g int) INHERITS (p)` → `g int` on both
  drops and re-adds both columns (`_redeclared`). So does a child's or
  partition's own expression on an inherited column (`_generatedOverride`):
  - PG 17+ INHERITS: `p (g int GENERATED ALWAYS AS (1) STORED)`, `c (x int)
    INHERITS (p)`, `ALTER TABLE c ALTER COLUMN g SET EXPRESSION AS (x + 1)` →
    `p (g int)`, `c () INHERITS (p)`.
  - PG 16+ partition: `p (a int, v int GENERATED ALWAYS AS (a * 2) STORED)
    PARTITION BY RANGE (a)`, `p1 PARTITION OF p (v WITH OPTIONS GENERATED
    ALWAYS AS (a * 3) STORED) FOR VALUES FROM (0) TO (100)` → `v int` on both.

  If the column is NOT NULL, the replace re-adds it with no default and fails
  on a populated table, as on main. `DROP EXPRESSION` recurses through the
  tree, so keeping values needs each child's ADD / DROP / retype ordered after
  the ancestor's `DROP EXPRESSION`, and the child expression's `pg_depend`
  inputs in that action's releases (a column the child does not declare is no
  fact today).
- **Retyping an input while its reader becomes plain replaces the reader.**
  `s.t (a int, v int GENERATED ALWAYS AS (a * 2) STORED)` → `(a bigint, v
  int)` plans `DROP COLUMN v`, `ADD COLUMN v integer`, then the retype of `a`
  (#738 `rebuildsDependents`), so `v` loses its values. `DROP EXPRESSION`
  before the retype would keep them. No corpus scenario covers this shape.

Fail at apply, because a plain column fails the same way on main:

- **A generated reader of a column whose enum is rebuilt.** `s.t (g s.mood,
  h bool GENERATED ALWAYS AS (g IS NULL) STORED)` with `s.mood` shrinking:
  `cannot alter type of a column used by a generated column`, on main too.
  The rebuild leaves `h` alone: replacing it around the retype would empty it
  when it becomes plain in the same plan, and reset a child's own expression.
- **`NOT NULL DEFAULT` over stored NULLs.** `g int GENERATED ALWAYS AS (a +
  1) STORED` with a NULL `a` row → `g int NOT NULL DEFAULT 0`: the NULL
  stays, so `SET NOT NULL` fails. Main applies by re-adding `g` as `0` on
  every row, which its own data proof rejects. Keeping the non-NULL values
  needs an explicit `UPDATE … SET g = DEFAULT WHERE g IS NULL` before `SET
  NOT NULL`, a data write the planner does not emit today.
- **A blocker whose `DROP` waits on a later alter.** The rebuild orders a
  blocker's `DROP` before its cast only, and nothing but emission order keeps
  the old enum's `DROP TYPE` after the cast. `u.g z_flag GENERATED ALWAYS AS
  (CASE WHEN s.f() THEN 'n'::z_flag ELSE 'm'::z_flag END) STORED` becoming
  plain, with `s.f()` a SQL-body function reading a column whose enum shrinks
  and `z_flag` gaining a value, runs `DROP TYPE` before the cast; main fails
  it too (`used by a function or procedure`). A required edge from each cast
  to the rebuild's `DROP TYPE` fixes it.
- **An enum replaced by a same-named domain.** `s."switch" AS ENUM
  ('a','b')`, `s.t (x int, g s."switch" GENERATED ALWAYS AS
  ('a'::s."switch") STORED)` → `CREATE DOMAIN s."switch" AS text`, `g
  s."switch"`: `DROP TYPE` runs while the column still uses it (`cannot drop
  type s.switch because other objects depend on it`). The column's type text
  does not change, so nothing replaces it.

- **A constraint across two tables' columns of a rebuilt enum.** `s.t (g
  s.mood GENERATED ALWAYS AS ('a'::s.mood) STORED REFERENCES s.p (h))`, or a
  leaf's `CHECK (g = h)` with `h` inherited from its parent, with `s.mood`
  shrinking and `g` becoming plain: each table's cast is its own statement,
  so the constraint compares the old type with the new (`operator does not
  exist` / `cannot be implemented`). Main applies by re-adding `g` empty; two
  plain columns fail on main too. Keeping values needs the rebuild to drop
  and re-add such constraints around all of its casts.

Fail at plan time:

- **A renamed policy or generated column on a retyped column.** Main fails at
  apply (`used in a policy definition` / `used by a generated column`); here
  the rebuild's ordering makes it a plan-time cycle. A renamed view cycles on
  main too.
