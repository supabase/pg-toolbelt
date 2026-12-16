---
name: review-splinter-sync
description: Review a "chore(pg-checks) vendor splinter <version>" PR opened by the Sync splinter workflow, and any follow-up that adds a splinter rule to pg-checks' RULES
---

# Reviewing a splinter sync PR

The daily `Sync splinter` workflow (`.github/workflows/sync-splinter.yml`) opens
one PR per splinter release, from the `supabase-releaser` app, on branch
`chore/sync-splinter-<version>`. It has already run `check-types`, `test` and
`test:integration` for `packages/pg-checks` before opening the PR. Your job is
to say what the release changes for pg-checks users, and whether to merge.

## 1. Know what each file is

| File | What it is | Shipped to npm? |
|---|---|---|
| `packages/pg-checks/src/vendor/splinter.sql` | The release's `splinter.sql`, byte for byte. Every lint is a `( … )` branch joined by `union all`, so a new lint is a new `union all ( … )` at the end. Read by tests and by `scripts/sync-splinter.ts` only. | No (`package.json` `files` excludes it) |
| `packages/pg-checks/src/vendor/splinter.ts` | Generated. `SPLINTER_VERSION` plus `RULE_SQL`: one branch per rule in `RULES` (`src/policy.ts`). This is the only splinter SQL pg-checks runs. | Yes |
| `.changeset/sync-splinter-<version>.md` | `patch` changeset. | n/a |

A lint that is in `splinter.sql` but not in `RULES` never runs. New upstream
lints therefore change nothing until someone adds them to `RULES`.

## 2. Find out what the release changed

From `packages/pg-checks` on the PR branch:

```bash
BASE=origin/main bun -e '
import { splitSplinter } from "./scripts/splinter-shape.ts";
import { RULES } from "./src/policy.ts";
import { execFileSync } from "node:child_process";
const old = splitSplinter(execFileSync("git", ["show", `${process.env.BASE}:packages/pg-checks/src/vendor/splinter.sql`], { encoding: "utf8" })).rules;
const cur = splitSplinter(await Bun.file("src/vendor/splinter.sql").text()).rules;
const o = new Map(old.map((r) => [r.name, r.sql])), n = new Map(cur.map((r) => [r.name, r.sql]));
console.log("added:", [...n.keys()].filter((k) => !o.has(k)));
console.log("removed:", [...o.keys()].filter((k) => !n.has(k)));
console.log("changed:", [...n.keys()].filter((k) => o.has(k) && o.get(k) !== n.get(k)).map((k) => (RULES.includes(k) ? `${k} (CHECKED)` : k)));
'
```

Then sort the PR into one of these:

- **Only `SPLINTER_VERSION` changed in `splinter.ts`.** No rule pg-checks runs
  changed, so no user-visible behavior changes. Check CI and merge.
- **A `(CHECKED)` rule changed.** This changes what warns or blocks for every
  user. Read that rule's diff line by line and say in the review what it now
  flags that it did not before (and the reverse). Rows from a checked rule at
  `error` roll the migration back, so a broader rule is a breaking change for
  some projects, and the `patch` changeset is then probably wrong.
- **A checked rule was removed or renamed.** The sync should have failed
  (`rule … is missing`). If the PR exists anyway, stop and flag it.
- **New lints were added.** List them in the review with one line each on what
  they detect. Adding them to `RULES` is a separate decision (section 4), not
  part of merging the sync PR.

## 3. Verify the PR itself

1. **Generator output matches.** With a local splinter checkout that has the
   tag, a bare `bun run sync-splinter` re-vendors `SPLINTER_VERSION`, and
   `git status` must stay clean. `scripts/splinter-shape.test.ts` checks the
   same thing against the committed files.
2. **Unit tests:** `bun run test` (from `packages/pg-checks`).
3. **Integration tests run the full file.** `tests/rule-sql.test.ts` executes
   the whole released `splinter.sql` on supabase/postgres 15 and 17 and filters
   to `RULES`, so a new lint that breaks on those images fails CI even though it
   is unchecked. Locally:
   `DOCKER_HOST=unix://$HOME/.orbstack/run/docker.sock PGCHECKS_PG=17 bun run test:integration`.
   CI covers 15 and 17. Say which you ran.
4. **Hard-coded versions.** `grep -rn "<old version>" packages/pg-checks` must
   only hit `CHANGELOG.md`, or the release-format note at the top of
   `scripts/splinter-shape.ts`. The README and the sync script derive the
   version from `SPLINTER_VERSION`.

Pushing to the bot branch is safe: the workflow never overwrites a branch that
already exists or reopens a PR.

## 4. Adding a new splinter rule to `RULES`

Every rule absent from a project's policy resolves to `warn`, so adding a rule
turns it on for every project, inside the same check as the other rules.
Before proposing it:

1. **Benchmark the warn read.** All checked rules run in one query under a
   shared `statement_timeout` (2000 ms by default). If it times out, the
   project gets a read error instead of findings, so *every* warning is lost.
   Measure the read built by `buildAfterCommitRead(resolvePolicy({}), { exposedSchemas: ["public"] })`
   with and without the new rule on supabase/postgres 17, with a catalog shaped
   for the rule's worst case (for function-body lints: 100 PL/pgSQL functions of
   5 KB and 20 KB in `public`, several `text` params). Report the numbers. If
   the new rule costs hundreds of ms, do not ship it at `warn`: hold it, and
   file the cost upstream on `supabase/splinter` with the repro and numbers.
   (Lints 0031/0032 were held back this way: 5 ms became ~800 ms with 100
   functions of 5 KB, and the read timed out with 100 of 20 KB. See
   supabase/splinter#227.)
2. **The rule must be `SECURITY` and read no `splinter.*` setting.** The sync
   enforces both. The `do $$` preamble is not vendored.
3. **Payload.** `src/check.test.ts` caps the all-rules read at half the
   released file. Update the sizes in the README.
4. **Code and tests to touch:** `RULES` in `src/policy.ts`; a case in
   `fixesFor` (`src/fix.ts`; its switch is exhaustive, so `check-types` fails
   without one); a fixture object in `tests/rule-sql.test.ts` (that test
   requires a finding for every rule); a row and its expected fix kinds in
   the fix test of `src/findings.test.ts`; the rule list in the README; then regenerate
   `splinter.ts` with a bare `bun run sync-splinter`. Changeset: `minor`.
5. **Run every suggested fix on real Postgres.** Splinter's SQL can match more
   than its comments say. For example 0031/0032 do not filter
   `pg_proc.prokind`, so they flag procedures, and
   `revoke … on function` fails on a procedure (`ON ROUTINE` covers both).
   Remember that functions are executable by `PUBLIC` by default.

## 5. Problems in splinter's own SQL

Never edit `src/vendor/*`. The vendored copy must match the tag. Problems in a
lint's SQL (false positives, false negatives, cost) go to
`supabase/splinter` as an issue or PR, marked "upstream only" in the review.

Reproduce before you report. A reviewer's claim about a lint (a crash, a regex
that errors on some input) is a hypothesis until you have run it on the
supabase/postgres image. One such claim, that non-ASCII parameter names crash
0031, did not reproduce on Postgres 14 or 18.

When you patch splinter SQL in a script to try a variant, use a replacement
function, `sql.replace(a, () => b)`: a replacement string treats `$'` and `$&`
as patterns, and splinter's SQL is full of `'$' || …`.

## 6. Report

Lead with the verdict (merge, or what must change). Then: what changed for
pg-checks users (usually nothing), the new upstream lints with one line each,
what you ran (unit, integration and which PG versions, generator check), and
any upstream-only findings with links.
