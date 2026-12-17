/**
 * ActionGraph building blocks — the graph construction, deterministic tie-break,
 * compaction passes, and safety report that the `finalizeActions` phase
 * (./phases/action-graph.ts) composes. They depend only on explicit inputs plus
 * module imports (encodeId, the rule table), never on planner-local state.
 *
 * `plan()` itself is now a thin orchestrator over four named phases
 * (./phases/{change-set,replacement-expansion,action-emitter,action-graph}.ts):
 * rename discovery and role-identity normalization, replacement expansion, and
 * the cohesive action-emission algorithm (with its producer/destroyer
 * bookkeeping, kept local to the ActionEmitter phase) each live behind a phase
 * boundary, so their invariants are testable in isolation.
 */
import type { Fact, FactBase } from "../core/fact.ts";
import {
  encodeId,
  EVALUATED_CHILD_DESCENT,
  EVALUATED_EXPRESSION_KINDS,
  ROUTINE_KINDS,
  type StableId,
} from "../core/stable-id.ts";
import { type ApplierCapability, canSetOwner } from "../policy/capability.ts";
import type { AssumedDefaultGrant } from "../policy/policy.ts";
import { extensionMemberClosure } from "../policy/view.ts";
import type { Action, SafetyReport } from "./plan.ts";
import { isMetadataKind, retypeBlockers, ruleFlag } from "./rule-flags.ts";
import { defaultRulesForId, type FoldHint, type RulesForId } from "./rules.ts";
import { renderGrantSql, renderRevokeAllSql } from "./rules/helpers.ts";
import { SCHEMA_WEIGHT, schemaCreateSql } from "./rules/schemas.ts";

/** Overlay ADP wipes sort with CREATE SCHEMA so dest auto-expose is cleared
 *  before CREATE EXTENSION and relation creates. GRANT ADP keeps the
 *  defaultPrivilege weight. */
const OVERLAY_WIPE_WEIGHT = SCHEMA_WEIGHT;

const ROUTINE_KIND_SET = new Set<string>(ROUTINE_KINDS);
const EVALUATED_KIND_SET = new Set<string>(EVALUATED_EXPRESSION_KINDS);
/** parent kind -> child kinds the evaluator reachability walk descends into. */
const EVALUATED_DESCENT = ((): ReadonlyMap<string, ReadonlySet<string>> => {
  const byParent = new Map<string, Set<string>>();
  for (const [parent, child] of EVALUATED_CHILD_DESCENT) {
    const children = byParent.get(parent) ?? new Set<string>();
    children.add(child);
    byParent.set(parent, children);
  }
  return byParent;
})();

/**
 * Build the action dependency graph (edges as `[fromIndex, toIndex]`) and check
 * requirements. Build order comes from the DESIRED state's edges, teardown
 * order from the SOURCE state's edges; a consumer of an id that neither this
 * plan produces nor the target already has is a missing requirement (it throws,
 * stage-5 deliverable 6). Reads only the emitted actions + the producer/
 * destroyer indexes + the two fact bases.
 */
export function buildActionGraph(
  actions: readonly Action[],
  producerOf: ReadonlyMap<string, number>,
  destroyerOf: ReadonlyMap<string, number>,
  source: FactBase,
  desired: FactBase,
  // role names the active policy assumes exist at apply time but does not manage
  // (e.g. Supabase anon/authenticated). Treated like pg_*/PUBLIC by the
  // missing-requirement guard: a kept `GRANT … TO <role>` whose role object is
  // filtered out of the view is a valid grant target, not a stranded reference.
  assumedRoleNames: ReadonlySet<string> = new Set(),
  // schema names the active policy assumes exist at apply time but does not
  // manage (e.g. Supabase's `extensions`). Same idea as assumedRoleNames: a kept
  // `CREATE EXTENSION … SCHEMA <schema>` whose schema object is filtered out of
  // the view is a valid dependency target, not a stranded reference.
  assumedSchemaNames: ReadonlySet<string> = new Set(),
  // encoded ids of PLATFORM-PROVISIONED members of assumed schemas — objects
  // owned (in the raw extract, before the owner edge to the policy-excluded
  // role is pruned) by an assumed role other than the resolved default owner,
  // e.g. Supabase's `supabase_functions.http_request()` (the DB-webhook trigger
  // function, owned by `supabase_functions_admin`). The platform guarantee that
  // makes their schema assumed extends to them, so a kept dependent (a user
  // webhook trigger) is valid even when the target lacks the object — unlike a
  // USER-created object in an assumed schema, which stays a plan-time failure
  // (see `isAmbient`). Computed by plan() (plan.ts); affects ONLY whether the
  // missing-requirement guard fires, never ordering/edges.
  assumedPresentIds: ReadonlySet<string> = new Set(),
  // OUT-param (optional): collects the indices of EVALUATOR actions — actions
  // that make PostgreSQL RUN a user expression while the statement applies.
  //
  // INVARIANT the tie-break then enforces: *no user expression evaluates before
  // all ready definitions are applied.* Definition-time DDL only needs its
  // DIRECT references (pg_depend records those completely, and the
  // check_function_bodies=off preamble covers opaque bodies at CREATE FUNCTION
  // time); execution-time DDL needs the TRANSITIVE closure of the routine call
  // graph, which Postgres does NOT record for quoted SQL/PLpgSQL bodies. So an
  // `ADD COLUMN … DEFAULT wrapper()` whose wrapper's opaque body calls a helper
  // must not overtake that still-ready helper's CREATE FUNCTION.
  //
  // An action qualifies iff it materializes an EVALUATED_EXPRESSION_KINDS fact
  // from which a user routine is REACHABLE through the recorded structure —
  // `depends` edges plus the EVALUATED_CHILD_DESCENT parent→child pairs — i.e.
  // *applying it can execute a user routine*. Reachability, not a direct edge:
  //   - a matview's evaluated expression is a whole QUERY, so a matview selecting
  //     from a plain VIEW that calls an opaque wrapper records an edge only to
  //     the view, yet populating it expands the view and runs the wrapper;
  //   - `ADD COLUMN col <domain> DEFAULT …` records only `column -> domain`, yet
  //     coercing the default into the domain runs the domain's CHECKs, which are
  //     CHILDREN of the domain fact.
  // `DEFAULT 0` / `DEFAULT now()` still reach nothing, so churn stays small.
  //
  // Over-marking is SAFE (an action sunk unnecessarily is only cosmetically
  // later); under-marking reintroduces the bug, so any new rule that inlines an
  // evaluated expression must have its fact kind listed in
  // EVALUATED_EXPRESSION_KINDS.
  //
  // Collected here rather than in a second pass so it rides the edge walk this
  // function already performs.
  evaluatorActions?: Set<number>,
  // action index → encoded `destroys` ids the statement removes only as a SIDE
  // EFFECT of acting on its own subject (an object-level `REVOKE ALL` wiping
  // the grantee's column acls). They yield the destroy-before-reproduce edge
  // ONLY — no teardown edges: a recreated acl leader that wipes a column acl of
  // the relation being rebuilt must not be pinned before that relation's DROP
  // (it consumes the re-CREATE, so DROP → CREATE → leader → DROP would cycle).
  implicitDestroys: ReadonlyMap<number, ReadonlySet<string>> = new Map(),
  // action index → encoded ids it should follow (`ActionSpec.after`). Lifts
  // this alterer's "alter before dependent create" and alter-after-dependency
  // edges for those ids; the reverse soft edges go to `softEdges` and the
  // lifted ones to `liftedEdges`, for the caller to add last with
  // `addSoftEdges`. Those in `requiredAfter` go straight to the edges, minus
  // the ids this plan creates, drops or replaces.
  softAfter: ReadonlyMap<number, ReadonlySet<string>> = new Map(),
  softEdges: Array<[before: number, after: number]> = [],
  liftedEdges: Array<[before: number, after: number]> = [],
  requiredAfter: ReadonlySet<number> = new Set(),
): Array<[number, number]> {
  const edges: Array<[number, number]> = [];
  // a required `after` follows only an id altered in place: one this plan
  // creates, drops or replaces has no such alter, so it is left out and keeps
  // its usual edges
  const followed = new Map<number, ReadonlySet<string>>();
  for (const [index, keys] of softAfter) {
    const kept = requiredAfter.has(index)
      ? new Set(
          [...keys].filter((k) => !producerOf.has(k) && !destroyerOf.has(k)),
        )
      : keys;
    if (kept.size > 0) followed.set(index, kept);
  }

  // Memoized "can applying this fact's expression execute a user routine?" —
  // reachability in the DESIRED state over `depends` edges PLUS the parent→child
  // descents declared in EVALUATED_CHILD_DESCENT (a domain's CHECKs are CHILDREN
  // of the domain, not edges out of it, yet coercing a value into that domain
  // RUNS them). Stops at the first ROUTINE_KINDS endpoint. The fact graph
  // legitimately contains CYCLES (function <-> table), so the walk carries a
  // visited set.
  //
  // The memo is shared across the whole classification pass, so total work stays
  // O(V+E) over the traversed subgraph in BOTH outcomes:
  //  - routine-free: a completed walk proves every node it reached is
  //    routine-free, so the answer is memoized for the ENTIRE explored set (the
  //    hot path — most facts reach no routine);
  //  - routine found: only the nodes on the DISCOVERY PATH from the root to the
  //    node that saw the routine are provably true, so exactly those are
  //    memoized (`discoveredFrom` is the DFS-tree parent link, and a DFS-tree
  //    path is a real path in the graph). Memoizing the whole visited set would
  //    be WRONG — a sibling branch may reach nothing. Without this, N evaluators
  //    sharing one deep chain re-traverse it each time (quadratic).
  const routineReachable = new Map<string, boolean>();
  const reachesRoutine = (root: StableId, rootKey: string): boolean => {
    const memoized = routineReachable.get(rootKey);
    if (memoized !== undefined) return memoized;
    const visited = new Set<string>([rootKey]);
    // node key -> key it was first reached from (undefined for the root)
    const discoveredFrom = new Map<string, string | undefined>([
      [rootKey, undefined],
    ]);
    const stack: Array<[StableId, string]> = [[root, rootKey]];
    // key of the node whose successors saw the routine, once one does
    let hitAt: string | undefined;
    // true when `next` settles the question (it IS a routine, or is already
    // memoized as reaching one); otherwise enqueues it when still unexplored.
    const consider = (next: StableId, fromKey: string): boolean => {
      if (ROUTINE_KIND_SET.has(next.kind)) return true;
      const key = encodeId(next);
      const known = routineReachable.get(key);
      if (known === true) return true;
      if (known === false || visited.has(key)) return false;
      visited.add(key);
      discoveredFrom.set(key, fromKey);
      stack.push([next, key]);
      return false;
    };
    while (stack.length > 0 && hitAt === undefined) {
      const [current, currentKey] = stack.pop() as [StableId, string];
      for (const edge of desired.outgoingEdges(current)) {
        if (edge.kind !== "depends") continue;
        if (consider(edge.to, currentKey)) {
          hitAt = currentKey;
          break;
        }
      }
      if (hitAt !== undefined) break;
      const descendInto = EVALUATED_DESCENT.get(current.kind);
      if (descendInto === undefined) continue;
      for (const child of desired.childrenOf(current)) {
        if (!descendInto.has(child.id.kind)) continue;
        if (consider(child.id, currentKey)) {
          hitAt = currentKey;
          break;
        }
      }
    }
    if (hitAt === undefined) {
      for (const key of visited) routineReachable.set(key, false);
      return false;
    }
    for (
      let key: string | undefined = hitAt;
      key !== undefined;
      key = discoveredFrom.get(key)
    ) {
      routineReachable.set(key, true);
    }
    return true;
  };

  // cache encoded -> StableId for ids we encounter
  const parseKeyCache = new Map<string, StableId>();
  const remember = (id: StableId): string => {
    const key = encodeId(id);
    parseKeyCache.set(key, id);
    return key;
  };

  // A reference target that is present-at-apply but kept out of the managed
  // view: built-in roles (pg_*/PUBLIC), policy-declared assumed roles, an
  // assumed SCHEMA object, or an object WITHIN an assumed schema (e.g. a
  // Supabase extension member in `extensions`). Such a target satisfies a
  // `consumes` / `depends` requirement without being produced by the plan.
  const isAmbient = (id: StableId): boolean => {
    if (id.kind === "role") {
      const name = (id as { name: string }).name;
      if (name.startsWith("pg_") || name === "PUBLIC") return true;
      if (assumedRoleNames.has(name)) return true;
    }
    if (
      id.kind === "schema" &&
      assumedSchemaNames.has((id as { name: string }).name)
    ) {
      return true;
    }
    const schema = (id as { schema?: string }).schema;
    if (schema === undefined || !assumedSchemaNames.has(schema)) return false;
    // A PLATFORM-PROVISIONED member of an assumed schema (system-role-owned,
    // e.g. `supabase_functions.http_request()`) is present at apply time by the
    // same guarantee that makes its schema assumed — even when the desired view
    // keeps it reference-only and the target lacks it (the platform provisions
    // webhooks infra outside the plan). See the parameter doc above.
    if (assumedPresentIds.has(encodeId(id))) return true;
    // Any OTHER object in an assumed schema is ambient only when it is genuinely
    // external to the managed view (e.g. an extension member, hard-pruned from
    // both sides). If the DESIRED view KEEPS it (reference-only) yet it is absent
    // from the target (`!source.has`, checked by the caller), the desired side is
    // referencing something the target lacks — a user-created object nothing will
    // provision — so fail at plan time instead of exempting it and letting apply
    // fail against a missing relation (review P2).
    return !desired.has(id);
  };

  // Extension-member closures (member object OR non-satellite descendant →
  // owning extension ids), computed ONCE per side. A member is reference-only
  // (never produced/dropped by a standalone action) but is present-at-apply VIA
  // its extension, so it can satisfy a consume/depends requirement — but ONLY
  // when an owning extension is actually produced by this plan or already on the
  // target. A member whose CREATE EXTENSION a policy filtered away is NOT
  // present, so the guard must still fire (surfacing the missing reference at
  // plan time, not apply time). Distinct from the assumed-schema `isAmbient`
  // case, which never exempts a kept-but-absent object.
  const desiredMemberClosure = extensionMemberClosure(desired);
  const sourceMemberClosure = extensionMemberClosure(source);
  const memberExtensionPresent = (memberKey: string): boolean => {
    const exts =
      desiredMemberClosure.get(memberKey) ?? sourceMemberClosure.get(memberKey);
    return (
      exts !== undefined &&
      exts.some((ext) => producerOf.has(encodeId(ext)) || source.has(ext))
    );
  };

  // alter actions indexed by the fact they alter
  const alterersOf = new Map<string, number[]>();
  actions.forEach((action, index) => {
    if (action.verb !== "alter") return;
    // a rename is ordered by what it produces; as an alterer it would pull a
    // dependent's teardown (an owned server's DROP) ahead of itself and cycle
    if (action.change.kind === "rename") return;
    const key = encodeId(action.subject);
    const list = alterersOf.get(key) ?? [];
    list.push(index);
    alterersOf.set(key, list);
  });

  const alterAfterDep: Array<[before: number, after: number]> = [];
  actions.forEach((action, index) => {
    for (const id of action.releases) {
      const destroyer = destroyerOf.get(remember(id));
      if (destroyer !== undefined && destroyer !== index) {
        edges.push([index, destroyer]);
      }
    }
    // When a member's extension is REPLACED (both produced and destroyed in
    // this plan, DROP ordered before CREATE), a member-consuming action can
    // order against only ONE side — demanding both is unsatisfiable (the
    // pg_net member cycle, guardrail 4). An action that tears down a real
    // (non-metadata) object belongs to the OLD incarnation and must precede
    // the DROP; everything else (creates, alters, metadata satellite changes
    // — REVOKE / COMMENT are idempotent) targets the NEW incarnation the
    // re-CREATE materializes.
    const isTeardown = action.destroys.some((d) => !isMetadataKind(d.kind));
    for (const id of action.consumes) {
      const key = remember(id);
      const producer = producerOf.get(key);
      const destroyer = destroyerOf.get(key);
      // A drop consuming a replaced fact (an explicit DROP INDEX / DROP
      // CONSTRAINT on a table being replaced) removes something from the old
      // incarnation: it orders before the DROP, never after the re-CREATE.
      const tearsDownReplaced =
        action.verb === "drop" &&
        isTeardown &&
        producer !== undefined &&
        destroyer !== undefined;
      if (producer !== undefined && producer !== index && !tearsDownReplaced)
        edges.push([producer, index]);
      // consumer-before-destroyer applies only when the id is NOT being
      // re-produced; consumers of a replaced fact use the new one. A consumed
      // extension MEMBER of a replaced extension IS re-produced — by the
      // CREATE EXTENSION (`producerOf` never tracks members) — so a build-up
      // consumer uses the new incarnation and must not be pinned before the
      // DROP (unsatisfiable with its member-closure producer edge below).
      if (
        destroyer !== undefined &&
        destroyer !== index &&
        (producer === undefined || tearsDownReplaced)
      ) {
        const memberReproduced =
          !isTeardown &&
          (desiredMemberClosure.get(key) ?? []).some((ext) =>
            producerOf.has(encodeId(ext)),
          );
        if (!memberReproduced) edges.push([index, destroyer]);
      }
      // A consumed EXTENSION MEMBER is reference-only (its object is never a
      // create/drop action — CREATE/DROP EXTENSION materializes/removes it). A
      // customization on it (a GRANT/COMMENT/SECURITY LABEL, whose satellite fact
      // consumes the member as its parent) is sequenced relative to the
      // extension: AFTER `CREATE EXTENSION` (the member appears with it) and
      // BEFORE `DROP EXTENSION` (the member vanishes with it — REVOKE it while it
      // still exists).
      for (const ext of desiredMemberClosure.get(key) ?? []) {
        const extKey = encodeId(ext);
        const extProducer = producerOf.get(extKey);
        if (extProducer === undefined || extProducer === index) continue;
        // replace: a teardown action orders against the DROP, not the CREATE
        if (isTeardown && destroyerOf.has(extKey)) continue;
        edges.push([extProducer, index]);
      }
      for (const ext of sourceMemberClosure.get(key) ?? []) {
        const extKey = encodeId(ext);
        const extDestroyer = destroyerOf.get(extKey);
        if (extDestroyer === undefined || extDestroyer === index) continue;
        // replace: a build-up action orders against the CREATE, not the DROP
        if (!isTeardown && producerOf.has(extKey)) continue;
        edges.push([index, extDestroyer]);
      }
      // the id must exist on the target before apply (source) or be
      // produced by this plan; "it's in the desired state" is not enough —
      // a policy filter can hide the delta that would have created it. Ambient
      // targets (built-in/assumed roles, assumed schemas, objects within them)
      // and extension members whose extension is actually present/produced
      // satisfy the requirement.
      if (
        producer === undefined &&
        !source.has(id) &&
        !isAmbient(id) &&
        !memberExtensionPresent(key)
      ) {
        throw new Error(
          `missing requirement: action "${action.sql}" consumes ${key}, which neither exists on the target nor is produced by this plan${desired.has(id) ? " — a filter may be hiding its creation" : ""}`,
        );
      }
    }
    // An in-place ALTER of a dependent runs AFTER in-place alterers of what
    // its subject depends on — including through unchanged facts (a column
    // default over a domain whose base enum is ADD VALUEd). Candidates are
    // applied after this loop so produces/consumes edges already exist; an
    // edge that would close an action-graph cycle is dropped (the remaining
    // path is the runnable order). A mutual pair of altered facts is skipped
    // here so both directions do not force an order; either apply works.
    if (action.verb === "alter" && desired.has(action.subject)) {
      const subject = action.subject;
      const subjectKey = encodeId(subject);
      const seen = new Set<string>([subjectKey]);
      const queue: StableId[] = [subject];
      while (queue.length > 0) {
        const current = queue.shift() as StableId;
        const fromSubject = encodeId(current) === subjectKey;
        for (const edge of desired.outgoingEdges(current)) {
          const targetKey = remember(edge.to);
          if (seen.has(targetKey)) continue;
          seen.add(targetKey);
          if (producerOf.has(targetKey)) continue;
          const alterers = alterersOf.get(targetKey) ?? [];
          if (alterers.length > 0) {
            if (
              fromSubject &&
              desired
                .outgoingEdges(edge.to)
                .some((back) => encodeId(back.to) === subjectKey)
            ) {
              continue;
            }
            for (const alterer of alterers) {
              if (alterer === index) continue;
              const altererConsumesSubject = (
                actions[alterer] as Action
              ).consumes.some((c) => encodeId(c) === subjectKey);
              const altererFollowsSubject =
                followed.get(alterer)?.has(subjectKey) === true;
              if (altererConsumesSubject) continue;
              if (altererFollowsSubject) liftedEdges.push([alterer, index]);
              else alterAfterDep.push([alterer, index]);
            }
            continue;
          }
          queue.push(edge.to);
        }
      }
    }
    // An alter materializes nothing, so its expression fact is CONSUMED, not
    // produced: `VALIDATE CONSTRAINT` (NOT VALID → VALID) rescans every row and
    // `SET DEFAULT` / a generated-expression change re-evaluate the expression.
    // Same classification, over the consumed ids (see the `evaluatorActions`
    // parameter doc). Runs before the produces walk below so both paths feed
    // one set.
    if (evaluatorActions !== undefined && action.verb === "alter") {
      for (const id of action.consumes) {
        if (!EVALUATED_KIND_SET.has(id.kind) || !desired.has(id)) continue;
        if (reachesRoutine(id, encodeId(id))) {
          evaluatorActions.add(index);
          break;
        }
      }
    }
    // PostgreSQL keeps the owner across a rename: the rename neither creates
    // nor tears down the owner edge. So an owner edge on a renamed subtree must
    // not order anything through the rename, on the build side or the teardown
    // side, or a table rename and an owner-role rename deadlock each other.
    const isRename = action.change?.kind === "rename";
    // build order from the DESIRED state's dependency edges
    const producesKeys = new Set(action.produces.map((id) => encodeId(id)));
    for (const id of action.produces) {
      remember(id);
      if (!desired.has(id)) continue;
      // Evaluator classification (see the `evaluatorActions` parameter doc): the
      // reachability walk is memoized across the pass, and the kind gate keeps
      // it off every non-expression fact.
      if (
        evaluatorActions !== undefined &&
        !evaluatorActions.has(index) &&
        EVALUATED_KIND_SET.has(id.kind) &&
        reachesRoutine(id, encodeId(id))
      ) {
        evaluatorActions.add(index);
      }
      for (const edge of desired.outgoingEdges(id)) {
        if (edge.kind === "owner" && isRename) continue;
        const targetKey = remember(edge.to);
        const producer = producerOf.get(targetKey);
        if (producer !== undefined && producer !== index) {
          edges.push([producer, index]);
        } else if (producer === undefined) {
          // the dependency is kept but altered in place: create the dependent
          // against its FINAL state (e.g. a view recreated after an enum's
          // value-set migration). Skip alterers that consume what this action
          // produces — there the alter needs the create first (REPLICA
          // IDENTITY USING a new index).
          for (const alterer of alterersOf.get(targetKey) ?? []) {
            if (alterer === index) continue;
            const altererConsumesProduct = (
              actions[alterer] as Action
            ).consumes.some((c) => producesKeys.has(encodeId(c)));
            const follows = followed.get(alterer);
            const altererFollowsProduct =
              follows !== undefined &&
              [...producesKeys].some((k) => follows.has(k));
            if (altererConsumesProduct) continue;
            if (altererFollowsProduct) liftedEdges.push([alterer, index]);
            else edges.push([alterer, index]);
          }
          // A produced fact's DEPENDS edge must resolve to something this plan
          // produces or the target already has — "it's in the desired view" is
          // NOT enough: a policy filter can hide the delta that would create the
          // dependency, leaving a CREATE that references a missing object (P0-1).
          // (An altered-in-place dependency is in `source`, so this never fires
          // for it; built-in endpoints resolve to no edge at all.)
          if (
            edge.kind === "depends" &&
            !source.has(edge.to) &&
            !isAmbient(edge.to) &&
            !memberExtensionPresent(targetKey)
          ) {
            throw new Error(
              `missing requirement: action "${action.sql}" produces ${encodeId(id)}, ` +
                `which depends on ${targetKey} — neither produced by this plan nor ` +
                `present on the target${desired.has(edge.to) ? " (a filter may be hiding its creation)" : ""}`,
            );
          }
        }
      }
    }
    // teardown order from the SOURCE state's dependency edges
    const destroysKeys = new Set(action.destroys.map((id) => encodeId(id)));
    for (const id of action.destroys) {
      const key = remember(id);
      // replace: destroy before re-produce. This applies even to ids with no
      // source fact — DROP IDENTITY implicitly destroys the backing sequence
      // (alsoDestroys), which a CREATE SEQUENCE of the same name re-produces
      const reproducer = producerOf.get(key);
      if (reproducer !== undefined && reproducer !== index)
        edges.push([index, reproducer]);
      // a side-effect wipe tears nothing down: reproduce edge only
      if (implicitDestroys.get(index)?.has(key) === true) continue;
      if (!source.has(id)) continue;
      // `incomingEdgesByEncoded` IS the reverse index of this filter: an edge is
      // indexed under its `to` endpoint exactly when that endpoint is present
      // (guaranteed by the `source.has(id)` guard above), in the same relative
      // order as `source.edges`. Scanning every edge per (action × destroyed id)
      // made this O(actions × destroys × |edges|).
      for (const edge of source.incomingEdgesByEncoded(key)) {
        if (edge.kind === "owner" && isRename) continue;
        const dependentKey = remember(edge.from);
        const dependentDestroyer = destroyerOf.get(dependentKey);
        if (dependentDestroyer !== undefined && dependentDestroyer !== index) {
          edges.push([dependentDestroyer, index]);
        } else if (dependentDestroyer === undefined && desired.has(edge.from)) {
          if (producerOf.has(key)) continue;
          // the desired state no longer carries this dependency: whatever
          // alters the dependent (e.g. ALTER PUBLICATION … SET delisting a
          // dropped table) releases it — order those alters first
          const stillRequired = desired
            .outgoingEdges(edge.from)
            .some((e) => encodeId(e.to) === key);
          if (!stillRequired) {
            for (const alterer of alterersOf.get(dependentKey) ?? []) {
              if (alterer !== index) edges.push([alterer, index]);
            }
            continue;
          }
          // a surviving fact depends on something this plan destroys, and
          // nothing recreates the dependency: fail loudly (stage-5 deliverable 6)
          throw new Error(
            `missing requirement: ${dependentKey} survives but depends on ${key}, which this plan drops without recreating`,
          );
        }
      }
      // a dependent's teardown precedes in-place alters of its dependencies
      // (drop the view before migrating the enum its definition references);
      // an alterer that releases something this action destroys is the
      // opposite shape — releases ordering wins there
      for (const edge of source.outgoingEdges(id)) {
        const depKey = remember(edge.to);
        if (destroyerOf.has(depKey)) continue;
        for (const alterer of alterersOf.get(depKey) ?? []) {
          if (alterer === index) continue;
          const altererReleasesOurDestroy = (
            actions[alterer] as Action
          ).releases.some((r) => destroysKeys.has(encodeId(r)));
          if (!altererReleasesOurDestroy) edges.push([index, alterer]);
        }
      }
      // child teardown precedes parent teardown
      const fact = source.get(id);
      if (fact?.parent !== undefined) {
        const parentKey = remember(fact.parent);
        const parentDestroyer = destroyerOf.get(parentKey);
        if (parentDestroyer !== undefined && parentDestroyer !== index) {
          // a metadata satellite whose parent MEMBER an extension replace
          // re-materializes: the removal targets the NEW incarnation (its
          // consumes order it after the re-CREATE), so pinning it before the
          // parent's DROP would close the replace cycle. The old satellite
          // needs no explicit teardown — it dies with DROP EXTENSION.
          const parentReproduced =
            isMetadataKind(id.kind) &&
            (desiredMemberClosure.get(parentKey) ?? []).some((ext) =>
              producerOf.has(encodeId(ext)),
            );
          if (!parentReproduced) edges.push([index, parentDestroyer]);
        }
      }
    }
  });

  // a column an alter retypes (the enum value-set rebuild's ALTER COLUMN …
  // TYPE) sheds what blocks a retype before, and gets it back after; the
  // constraints and indexes on it PostgreSQL rebuilds itself
  actions.forEach((action, index) => {
    if (
      action.verb !== "alter" ||
      ruleFlag(action.subject.kind, "retypesColumns") !== true
    )
      return;
    const subjectKey = encodeId(action.subject);
    for (const id of action.consumes) {
      const key = encodeId(id);
      // a column this plan recreates can come back with its dependents in
      // one statement, which cannot be split around the cast
      if (
        key === subjectKey ||
        producerOf.has(key) ||
        !source.outgoingEdges(id).some((e) => encodeId(e.to) === subjectKey)
      )
        continue;
      const blockers = retypeBlockers(id.kind);
      for (const e of source.incomingEdgesByEncoded(key)) {
        const destroyer = destroyerOf.get(encodeId(e.from));
        if (destroyer !== undefined && blockers.has(e.from.kind))
          edges.push([destroyer, index]);
      }
      for (const e of desired.incomingEdgesByEncoded(key)) {
        const producer = producerOf.get(encodeId(e.from));
        if (producer !== undefined && blockers.has(e.from.kind))
          edges.push([index, producer]);
      }
    }
  });

  for (const [index, keys] of followed) {
    const out = requiredAfter.has(index) ? edges : softEdges;
    for (const key of keys) {
      const producer = producerOf.get(key);
      if (producer !== undefined) out.push([producer, index]);
      for (const alterer of alterersOf.get(key) ?? []) {
        if (alterer !== index) out.push([alterer, index]);
      }
    }
  }
  if (alterAfterDep.length > 0) {
    // one adjacency map for every check, kept current as edges are accepted
    const adj = new Map<number, number[]>();
    const link = (u: number, v: number): void => {
      const list = adj.get(u) ?? [];
      list.push(v);
      adj.set(u, list);
    };
    for (const [u, v] of edges) link(u, v);
    for (const [before, after] of alterAfterDep) {
      if (reachesIn(adj, after, before)) continue;
      edges.push([before, after]);
      link(before, after);
    }
  }
  return edges;
}

/** True when `from` can reach `to` following `[before, after]` action edges. */
function actionReaches(
  edges: readonly [before: number, after: number][],
  from: number,
  to: number,
): boolean {
  const adj = new Map<number, number[]>();
  for (const [u, v] of edges) {
    const list = adj.get(u) ?? [];
    list.push(v);
    adj.set(u, list);
  }
  return reachesIn(adj, from, to);
}

/** Push each candidate `[before, after]`, in order, unless it could change
 *  what the plan does; a skipped candidate gets back the edges its
 *  `ActionSpec.after` lifted (`lifted`), so the plan keeps its previous order.
 *  The edge delays `after` and everything it reaches, so a candidate is
 *  skipped when:
 *  - the plan commits more than once (`singleTransaction`), since a reorder
 *    changes what is committed before a failure;
 *  - it closes a cycle;
 *  - `before` is an evaluator (`evaluatorActions`), which would sink `after`
 *    and its dependents below definitions another evaluator may read;
 *  - `after` reaches a new column of a table gaining several
 *    (`columnsByTable`), which could then be added after one declared behind
 *    it. */
export function addSoftEdges(
  edges: Array<[before: number, after: number]>,
  candidates: readonly [before: number, after: number][],
  lifted: readonly [before: number, after: number][],
  singleTransaction: boolean,
  evaluatorActions: ReadonlySet<number>,
  columnsByTable: readonly (readonly number[])[],
): void {
  if (candidates.length === 0) return;
  const adj = new Map<number, number[]>();
  const link = (u: number, v: number): void => {
    const list = adj.get(u) ?? [];
    list.push(v);
    adj.set(u, list);
  };
  for (const [u, v] of edges) link(u, v);
  const push = (u: number, v: number): void => {
    edges.push([u, v]);
    link(u, v);
  };
  for (const [before, after] of candidates) {
    const skip =
      !singleTransaction ||
      reachesIn(adj, after, before) ||
      evaluatorActions.has(before) ||
      columnsByTable.some((columns) =>
        columns.some((c) => reachesIn(adj, after, c)),
      );
    if (!skip) {
      push(before, after);
      continue;
    }
    for (const [u, v] of lifted) {
      if (u === after && v === before && !reachesIn(adj, v, u)) push(u, v);
    }
  }
}

function reachesIn(
  adj: ReadonlyMap<number, readonly number[]>,
  from: number,
  to: number,
): boolean {
  if (from === to) return true;
  const seen = new Set<number>([from]);
  const queue = [from];
  while (queue.length > 0) {
    const cur = queue.shift() as number;
    for (const next of adj.get(cur) ?? []) {
      if (next === to) return true;
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return false;
}

/**
 * Deterministic tie-break key for an action at index `i`: drops first
 * (descending kind weight), then creates/alters by STRATUM (definitions before
 * evaluators), then ascending weight, then by subject id, then by emission
 * index (zero-padded so "10" sorts after "9" — multi-spec sequences like the
 * enum value-set migration rely on it).
 */
export function actionTieKey(
  actions: readonly Action[],
  i: number,
  // id-keyed resolver so an `extensionIntent` action ties on its DECLARED late
  // weight (via the profile's intent rules) rather than the accidental 99
  // catch-fallback. Defaults to the no-intent resolver for direct callers/tests.
  rulesForId: RulesForId = defaultRulesForId,
  // Optional per-action override for the SUBJECT segment of the key. The
  // ordering phase uses it to sort a table's ADD COLUMN creates by declared
  // column position (pg_attribute.attnum) instead of column NAME, so from-empty
  // CREATEs (and the folds that collapse them into the CREATE parens) render
  // columns in declared order. Returns undefined to fall back to the encoded
  // subject id (every other action is unaffected).
  subjectKeyOf?: (subject: StableId, action: Action) => string | undefined,
  // Evaluator action indices (buildActionGraph's out-param). Purely a TIE-BREAK
  // input: no graph edge is added, so genuine function<->table cycles stay
  // plannable via the existing default-split machinery.
  evaluatorActions?: ReadonlySet<number>,
  // Overlay wipe CREATEs (export-only). Indexed on the pre-topo action list,
  // same shape as evaluatorActions. Only the wipe's leading statement: the
  // GRANT of a wipe-then-grant has the same subject and must stay late.
  overlayWipeActions?: ReadonlySet<number>,
): string {
  const action = actions[i] as Action;
  const subject = placementOf(action);
  const weight = (() => {
    if (overlayWipeActions?.has(i) === true) return OVERLAY_WIPE_WEIGHT;
    try {
      return rulesForId(subject).weight;
    } catch {
      return 99;
    }
  })();
  const phase = action.verb === "drop" ? "0" : "1";
  const w = action.verb === "drop" ? 99 - weight : weight;
  // Drops never execute a user body, so the teardown phase is forced to the
  // definition stratum and stays byte-identical to a stratum-free key.
  const stratum =
    action.verb !== "drop" && evaluatorActions?.has(i) === true ? "1" : "0";
  const subjectKey = subjectKeyOf?.(subject, action) ?? encodeId(subject);
  return `${phase}|${stratum}|${String(w).padStart(2, "0")}|${subjectKey}|${String(i).padStart(6, "0")}`;
}

/**
 * The object a statement is placed with, in the plan's tie-break and in the
 * export's in-file order: its subject, except that
 *  - a default-privilege cleanup goes with the object it cleans. It then lands
 *    straight after that object's create — before the object's GRANTs, which
 *    would otherwise be split by it and stop merging, and before any OWNER TO,
 *    after which an applier that is not a member of the new owner can no
 *    longer revoke;
 *  - an identity add goes with the sequence it creates, which sorts before
 *    the table: past the table's OWNER TO, an applier that can SET ROLE to
 *    the new owner without inheriting it no longer owns the table.
 */
export function placementOf(action: Action): StableId {
  const { subject, change } = action;
  if (change?.kind === "defaultPrivileges" && isAclId(subject))
    return subject.target;
  // an identity add produces, and a drop destroys, only its backing sequence
  if (change?.kind === "attribute" && change.name === "identity") {
    const [sequence] = [...action.produces, ...action.destroys];
    if (sequence !== undefined) return sequence;
  }
  return subject;
}

/**
 * Compaction (§3.6): fold `ADD COLUMN` clauses into their bare `CREATE TABLE`.
 * Safe iff every graph predecessor of the folded action sits at or before the
 * target — i.e. no edge crosses the merge. Purely cosmetic: produces/consumes
 * merge, so ordering semantics and the proof are unchanged. Mutates the target
 * actions in place (as the inline version did) and returns the kept actions.
 */
export function compactColumnFolds(
  orderedActions: readonly Action[],
  order: readonly number[],
  edges: ReadonlyArray<[number, number]>,
  foldHints: ReadonlyArray<FoldHint | undefined>,
  acceptsFolds: readonly boolean[],
  positionOf: readonly number[],
  foldConstraints?: { exclude?: ReadonlySet<string> },
): Action[] {
  const predecessorsOf = new Map<number, number[]>();
  for (const [a, b] of edges) {
    const list = predecessorsOf.get(b) ?? [];
    list.push(a);
    predecessorsOf.set(b, list);
  }
  const targetPosOf = new Map<string, number>();
  orderedActions.forEach((action, pos) => {
    for (const id of action.produces) {
      const key = encodeId(id);
      if (!targetPosOf.has(key)) targetPosOf.set(key, pos);
    }
  });
  // CREATE TABLE's transformIndexConstraints drops a UNIQUE whose key list
  // equals a PRIMARY KEY — or another UNIQUE — in the same statement. ALTER
  // TABLE ADD CONSTRAINT UNIQUE does not. Refuse those folds so one pass
  // still converges. Occupied keys: NUL-joined attnames (C-string names) in a
  // Set per CREATE. PKs are pre-seeded (a UNIQUE may sort before the PK);
  // UNIQUEs are added only after they fold so the first still inlines.
  const occupiedIndexKeysByFoldInto = new Map<string, Set<string>>();
  for (let pos = 0; pos < orderedActions.length; pos++) {
    const hint = foldHints[order[pos] as number];
    if (hint?.constraintType !== "p") continue;
    const sig = indexKeySig(hint.indexKeyColumns);
    if (sig === undefined) continue;
    occupyIndexKey(occupiedIndexKeysByFoldInto, encodeId(hint.foldInto), sig);
  }
  const foldedPos = new Set<number>();
  const effectivePosOf = new Map<number, number>(); // orig idx -> post-fold pos
  for (let pos = 0; pos < orderedActions.length; pos++) {
    const origIndex = order[pos] as number;
    const hint = foldHints[origIndex];
    if (hint === undefined) continue;
    const action = orderedActions[pos] as Action;
    if (action.newSegmentBefore || action.transactionality !== "transactional")
      continue;
    // Constraint fold hints (CONSTRAINT name <def> clauses) apply in two modes:
    //  - `foldConstraints` (export-only, output loaded by the retry/reorder
    //    loader): every constraint hint, minus the caller's `exclude` set
    //    (cycle-participating FKs stay as ALTERs so the raw file loader keeps
    //    converging via the .fk.sql split), under the LENIENT crossing rule
    //    below — the loader reorders files to satisfy cross-relation refs.
    //  - regular diff plans (apply EXECUTOR runs actions in graph order):
    //    only hints the rule declared `executorSafe` (self-contained
    //    PK/UNIQUE/CHECK), under the STRICT column-style crossing veto. An FK
    //    folded into a CREATE TABLE that precedes the referenced table's
    //    CREATE would fail, so FK hints stay inert here.
    const isConstraintFold = action.subject.kind === "constraint";
    let uniqueSigToOccupy: string | undefined;
    if (isConstraintFold) {
      if (foldConstraints === undefined) {
        if (hint.executorSafe !== true) continue;
      } else if (foldConstraints.exclude?.has(encodeId(action.subject))) {
        continue;
      }
      if (hint.constraintType === "u") {
        uniqueSigToOccupy = indexKeySig(hint.indexKeyColumns);
        if (
          uniqueSigToOccupy !== undefined &&
          occupiedIndexKeysByFoldInto
            .get(encodeId(hint.foldInto))
            ?.has(uniqueSigToOccupy)
        ) {
          continue;
        }
      }
    }
    const targetPos = targetPosOf.get(encodeId(hint.foldInto));
    if (targetPos === undefined || targetPos >= pos) continue;
    const targetOrig = order[targetPos] as number;
    if (!acceptsFolds[targetOrig] || foldedPos.has(targetPos)) continue;
    const target = orderedActions[targetPos] as Action;
    if (target.verb !== "create" || target.newSegmentBefore) continue;
    // Column folds and EXECUTOR-mode constraint folds: ANY predecessor landing
    // after the target vetoes the fold (apply-executor safety — no edge may
    // cross the merge).
    //
    // EXPORT-mode constraint folds are loaded by the retry/reorder loader, not
    // the apply executor, so a crossing to another RELATION is tolerated: a
    // VALIDATED FK's referenced table (or a backing index / type on some other
    // relation) may be created by a LATER file and the loader reorders files to
    // satisfy it. The one crossing an export constraint fold must NOT tolerate
    // is a SAME-TABLE column of its own fold target that was deferred to a
    // later `ADD COLUMN` (its column fold crossed a domain-type edge, or a
    // dependency edge of a generated column) — folding the constraint inline
    // would reference a column the CREATE TABLE does not yet declare, and no
    // file reordering can repair that. An inlined column shares the target's
    // effective position, so it never counts as "after" and passes naturally.
    const lenientCrossing = isConstraintFold && foldConstraints !== undefined;
    const foldTarget = hint.foldInto;
    const foldTargetKey = encodeId(foldTarget);
    const crossesEdge = (predecessorsOf.get(origIndex) ?? []).some((p) => {
      const pPos = effectivePosOf.get(p) ?? (positionOf[p] as number);
      if (pPos <= targetPos) return false;
      if (!lenientCrossing) return true;
      const predAction = orderedActions[positionOf[p] as number] as Action;
      // A same-table index (e.g. the unique index a self-referencing FK
      // targets) is emitted in the same file after the CREATE, so it is
      // equally unrepairable by file reordering.
      if (foldTarget.kind === "table") {
        const sameTableColumn = predAction.produces.some(
          (id) =>
            id.kind === "column" &&
            id.schema === foldTarget.schema &&
            id.table === foldTarget.name,
        );
        // ADD COLUMN and CREATE INDEX both consume the table they belong to.
        const sameTableDependent = predAction.consumes.some(
          (id) => encodeId(id) === foldTargetKey,
        );
        if (sameTableColumn || sameTableDependent) return true;
      }
      // A predecessor that itself needs the target (a CHECK calling a function
      // over the table's row type) closes a cycle no file reordering can fix.
      return actionReaches(edges, targetOrig, p);
    });
    if (crossesEdge) continue;
    // fold: splice the clause into the CREATE's column list
    target.sql = target.sql.endsWith("()")
      ? `${target.sql.slice(0, -2)}(${hint.clause})`
      : `${target.sql.slice(0, -1)}, ${hint.clause})`;
    target.produces.push(...action.produces);
    for (const id of action.consumes) {
      if (!target.consumes.some((c) => encodeId(c) === encodeId(id)))
        target.consumes.push(id);
    }
    if (action.dataLoss === "destructive") target.dataLoss = "destructive";
    target.rewriteRisk = target.rewriteRisk || action.rewriteRisk;
    foldedPos.add(pos);
    effectivePosOf.set(origIndex, targetPos);
    if (uniqueSigToOccupy !== undefined) {
      occupyIndexKey(
        occupiedIndexKeysByFoldInto,
        encodeId(hint.foldInto),
        uniqueSigToOccupy,
      );
    }
  }
  return foldedPos.size > 0
    ? orderedActions.filter((_, pos) => !foldedPos.has(pos))
    : [...orderedActions];
}

function indexKeySig(keys: readonly string[] | undefined): string | undefined {
  if (keys === undefined || keys.length === 0) return undefined;
  return keys.join("\0");
}

function occupyIndexKey(
  occupied: Map<string, Set<string>>,
  foldInto: string,
  sig: string,
): void {
  const set = occupied.get(foldInto);
  if (set) set.add(sig);
  else occupied.set(foldInto, new Set([sig]));
}

/**
 * Compaction (§3.6), redundant-drop elision: a replace renders as drop + create,
 * but some kinds' create is self-resetting — `acl`'s `grantActions` leads with
 * its own `REVOKE ALL … FROM grantee`, byte-identical to the replace's drop. The
 * drop is then a redundant (idempotent) statement. This is GENERAL to every ACL
 * privilege change, so it is prettified here in the cosmetic pass rather than
 * special-cased per kind in the planner (correctness first, prettify later).
 *
 * Purely cosmetic + provably safe via LOCAL checks (no graph walk): remove a
 * `drop` D whose subject id I a `create` P re-produces with the SAME sql, when
 * removing D cannot lose an ordering constraint —
 *   - every OTHER id D destroys (side-effect wipes: an object-level acl REVOKE
 *     also wipes the grantee's column acls) is destroyed by P too, so P carries
 *     the same reproduce-only ordering for them;
 *   - D.consumes ⊆ P.consumes, so every producer that had to precede D also has
 *     to precede P (which remains);
 *   - nothing `releases` a destroyed id (a releaser would order before D);
 *   - no destroyed id has children, so no child-teardown is ordered before D.
 * Those exhaust the edge kinds that can point INTO a drop, so P inherits all of
 * D's predecessors and the byte-identical statement reproduces D's effect.
 */
export function elideRedundantDrops(
  actions: readonly Action[],
  source: FactBase,
): Action[] {
  // first create that produces each id, with its sql + consume/destroy sets
  const producerOf = new Map<
    string,
    { index: number; sql: string; consumes: Set<string>; destroys: Set<string> }
  >();
  actions.forEach((action, index) => {
    if (action.verb !== "create") return;
    for (const id of action.produces) {
      const key = encodeId(id);
      if (!producerOf.has(key)) {
        producerOf.set(key, {
          index,
          sql: action.sql,
          consumes: new Set(action.consumes.map(encodeId)),
          destroys: new Set(action.destroys.map(encodeId)),
        });
      }
    }
  });
  const releasedIds = new Set<string>();
  for (const action of actions)
    for (const id of action.releases) releasedIds.add(encodeId(id));

  const remove = new Set<number>();
  actions.forEach((action, index) => {
    if (action.verb !== "drop" || action.destroys.length === 0) return;
    const id = action.subject;
    const key = encodeId(id);
    const producer = producerOf.get(key);
    if (producer === undefined || producer.index === index) return;
    if (producer.sql !== action.sql) return; // not a byte-identical reproduce
    for (const destroyed of action.destroys) {
      const destroyedKey = encodeId(destroyed);
      if (destroyedKey !== key && !producer.destroys.has(destroyedKey)) return; // P does not carry D's other destroy edges
      if (releasedIds.has(destroyedKey)) return; // a releaser is ordered before this drop
      if (source.childrenOf(destroyed).length > 0) return; // child-teardown precedes it
    }
    if (!action.consumes.every((c) => producer.consumes.has(encodeId(c))))
      return; // P would not inherit all of D's producer-predecessors
    remove.add(index);
  });

  return remove.size > 0
    ? actions.filter((_, index) => !remove.has(index))
    : [...actions];
}

/**
 * Compaction (§3.6): trim a redundant explicit DROP POLICY. The Bug-1 fix makes
 * policy drops never fold (suppressible:false), so an explicit DROP POLICY is
 * always emitted before the table drop. That is load-bearing when the policy
 * references a SEPARATELY-dropped object (a view in its USING subquery, a role):
 * PostgreSQL refuses to drop that object while the policy references it. But when
 * the policy only references its own table (or undropped objects), PostgreSQL's
 * implicit DROP TABLE cascade already removes the policy, so the explicit drop is
 * redundant.
 *
 * Cosmetic + safe via LOCAL checks: remove a `drop` of a single policy P on table
 * T when (a) some drop destroys T (DROP TABLE removes its policies by cascade),
 * and (b) P is not load-bearing — every object P depends on that is ALSO being
 * dropped lies within T's own drop subtree, so eliding P loses no ordering
 * another drop relies on. A wrong "keep" is merely verbose; a wrong "elide" would
 * surface as an unappliable plan in the corpus proof.
 */
export function elideCascadeSubsumedPolicyDrops(
  actions: readonly Action[],
  source: FactBase,
): Action[] {
  const droppedIds = new Set<string>();
  for (const action of actions)
    if (action.verb === "drop")
      for (const id of action.destroys) droppedIds.add(encodeId(id));

  const inSubtree = (x: StableId, rootKey: string): boolean => {
    let cur: StableId | undefined = x;
    while (cur !== undefined) {
      if (encodeId(cur) === rootKey) return true;
      cur = source.get(cur)?.parent;
    }
    return false;
  };

  const remove = new Set<number>();
  actions.forEach((action, index) => {
    if (action.verb !== "drop" || action.destroys.length !== 1) return;
    const id = action.subject;
    if (id.kind !== "policy") return;
    const table = source.get(id)?.parent;
    if (table === undefined) return;
    const tableKey = encodeId(table);
    if (!droppedIds.has(tableKey)) return; // table survives → the drop is real
    const loadBearing = source
      .outgoingEdges(id)
      .some(
        (e) => droppedIds.has(encodeId(e.to)) && !inSubtree(e.to, tableKey),
      );
    if (!loadBearing) remove.add(index);
  });

  return remove.size > 0
    ? actions.filter((_, index) => !remove.has(index))
    : [...actions];
}

/** The single privilege PostgreSQL grants to PUBLIC on a freshly-created object
 *  of each kind (Table 5.2, "Summary of Access Privileges"). Kinds absent here
 *  (table, view, sequence, schema, …) get NO PUBLIC default, so any PUBLIC grant
 *  on them is intentional and must be kept. Version-stable — unlike the owner's
 *  full default set (PG17 added MAINTAIN), so we never encode that. */
const PUBLIC_DEFAULT_PRIVILEGE: Partial<Record<StableId["kind"], string>> = {
  type: "USAGE",
  domain: "USAGE",
  language: "USAGE",
  function: "EXECUTE",
  procedure: "EXECUTE",
  aggregate: "EXECUTE",
};

/** Order-insensitive equality of two privilege lists (both arrive sorted from
 *  extraction, but compare as sets to stay robust to ordering). */
function samePrivilegeSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((priv) => set.has(priv));
}

function isStrictSubset(
  privs: readonly string[],
  full: readonly string[],
): boolean {
  const set = new Set(full);
  if (!privs.every((p) => set.has(p))) return false;
  return !samePrivilegeSet(privs, full);
}

function ownerDefaultPrivileges(
  desired: FactBase,
  target: StableId,
  ownerOf: StableId = target,
): string[] | undefined {
  const ownerEdge = desired
    .outgoingEdges(ownerOf)
    .find((e) => e.kind === "owner");
  if (ownerEdge !== undefined && ownerEdge.to.kind === "role") {
    const ownerAcl = desired.get({
      kind: "acl",
      target,
      grantee: (ownerEdge.to as { kind: "role"; name: string }).name,
    });
    const d = ownerAcl?.payload["_ownerDefault"];
    if (Array.isArray(d)) return d as string[];
  }
  for (const child of desired.childrenOf(target)) {
    if (child.id.kind !== "acl") continue;
    const d = child.payload["_ownerDefault"];
    if (Array.isArray(d)) return d as string[];
  }
  return undefined;
}

function overlayMatches(
  grants: readonly AssumedDefaultGrant[],
  target: StableId,
  grantee: string,
): AssumedDefaultGrant[] {
  const objtype = ruleFlag(target.kind, "defaclObjtype");
  if (objtype === undefined) return [];
  const targetSchema =
    target.kind === "schema"
      ? null
      : ((target as { schema?: string }).schema ?? null);
  return grants.filter(
    (g) =>
      g.grantee === grantee &&
      g.objtype === objtype &&
      (g.schema === null || g.schema === targetSchema),
  );
}

/**
 * The `defaultPrivilege` facts of a desired state, folded by `objtype` so
 * `adpCustomizesObjtype` is an O(1) lookup instead of a full fact scan.
 * `allSchemas` records an ADP whose `schema` is null (cluster-wide for that
 * role — matches ANY target schema); `schemas` the schema-scoped ones.
 */
type AdpIndex = ReadonlyMap<
  string,
  { allSchemas: boolean; schemas: ReadonlySet<string> }
>;

/** One pass over `desired`, applying the same role filter the predicate did:
 *  ADP is keyed by the CREATING role, so with a known `capability` only that
 *  role's ADP counts; without one (corpus/raw) any role's does. */
function buildAdpIndex(
  desired: FactBase,
  capability: ApplierCapability | undefined,
): AdpIndex {
  const index = new Map<
    string,
    { allSchemas: boolean; schemas: Set<string> }
  >();
  for (const fact of desired.facts()) {
    if (fact.id.kind !== "defaultPrivilege") continue;
    const d = fact.id;
    if (capability !== undefined && d.role !== capability.role) continue;
    let entry = index.get(d.objtype);
    if (entry === undefined) {
      entry = { allSchemas: false, schemas: new Set<string>() };
      index.set(d.objtype, entry);
    }
    if (d.schema === null) entry.allSchemas = true;
    else entry.schemas.add(d.schema);
  }
  return index;
}

/** True when an ADP customizes this objtype. Create-time ACL is then not the
 *  built-in default, and ADP vs object CREATE order is not guaranteed, so the
 *  explicit REVOKE/GRANT group stays load-bearing. */
function adpCustomizesObjtype(adp: AdpIndex, target: StableId): boolean {
  const objtype = ruleFlag(target.kind, "defaclObjtype");
  if (objtype === undefined) return false; // kind has no default-ACL mechanism
  const entry = adp.get(objtype);
  if (entry === undefined) return false;
  if (entry.allSchemas) return true;
  const targetSchema =
    target.kind === "schema"
      ? null
      : ((target as { schema?: string }).schema ?? null);
  // a schema-scoped ADP never matches a schema-less target (the old predicate's
  // `d.schema !== targetSchema` with targetSchema === null).
  return targetSchema !== null && entry.schemas.has(targetSchema);
}

/**
 * Objects this plan brings into existence (acl satellites excluded): whatever a
 * create produces, plus a non-fact id an alter materializes without destroying
 * anything (an ADD IDENTITY's backing sequence). An alter that also destroys
 * (an identity-sequence rename) keeps the renamed object's ACL, so it stays out.
 */
function materializedObjects(
  actions: readonly Action[],
  desired: FactBase,
): Set<string> {
  const created = new Set<string>();
  for (const action of actions) {
    const fresh =
      action.verb === "create" ||
      (action.verb === "alter" && action.destroys.length === 0);
    if (!fresh) continue;
    for (const id of action.produces) {
      if (id.kind === "acl") continue;
      if (action.verb === "alter" && desired.has(id)) continue;
      created.add(encodeId(id));
    }
  }
  return created;
}

/**
 * An identity column's backing sequence is not a fact: its acl satellites hang
 * off the column and target the sequence. The column's CREATE materializes the
 * sequence, so such an acl counts as co-created when the column is.
 */
function identitySequenceColumn(
  aclId: Extract<StableId, { kind: "acl" }>,
  fact: Fact,
): StableId | undefined {
  if (aclId.target.kind !== "sequence") return undefined;
  if (fact.parent === undefined || fact.parent.kind !== "column")
    return undefined;
  return fact.parent;
}

/**
 * Whether `grantee` owns the object: the owner edge names it, or the acl row
 * carries `_ownerDefault`, which extract writes only on the owner's row (the
 * edge is absent when database scope prunes it to the implicit default owner).
 */
function isOwnerGrant(
  desired: FactBase,
  ownerOf: StableId,
  grantee: string,
  payload: Fact["payload"],
): boolean {
  if (payload["_ownerDefault"] !== undefined) return true;
  const ownerEdge = desired
    .outgoingEdges(ownerOf)
    .find((e) => e.kind === "owner");
  return (
    ownerEdge !== undefined &&
    ownerEdge.to.kind === "role" &&
    ownerEdge.to.name === grantee
  );
}

function tableOf(column: StableId): StableId {
  const { schema, table } = column as { schema: string; table: string };
  return { kind: "table", schema, name: table };
}

/**
 * Compaction (§3.6), default-ACL elision: a freshly `CREATE`d object already
 * carries PostgreSQL's built-in default privileges, so the `acl` rule's
 * REVOKE-ALL+GRANT pair that merely re-materializes those defaults is a no-op on
 * a co-created target. `grantActions` emits them unconditionally (pg_dump's
 * model), which bloats every create. This prettifies that away — mirroring the
 * old engine's `filterPublicBuiltInDefaults` + owner-privilege filtering, but as
 * a late cosmetic pass so the diff/extract semantics are untouched.
 *
 * An `acl` create group is elidable iff its target object is itself created in
 * THIS plan AND the grant reproduces the grantee's EFFECTIVE create-time default
 * (the built-in default, OR what `ALTER DEFAULT PRIVILEGES` made it — see
 * effectiveDefaultPrivileges):
 *   - grantee is the target's owner — compared to `_ownerDefault` (the version-
 *     correct built-in owner set captured at extract);
 *   - grantee is PUBLIC — compared to the kind's built-in PUBLIC default.
 * In both cases an active ADP that reduced the default (e.g. revoked the PUBLIC
 * EXECUTE) makes the group load-bearing, so it is kept. Anything else (non-
 * default grant, third-party grantee, grant option, an ACL on a pre-existing
 * object) is kept verbatim.
 *
 * Safe + cosmetic via LOCAL checks: it only drops an `acl` group whose effect PG
 * guarantees on create, and the acl fact id is consumed by nothing outside its
 * own REVOKE/GRANT actions, so removing the whole group strands no consumer and
 * the proven end-state is unchanged. NEVER suppresses a REVOKE the desired state
 * needs (a revoked default is simply absent from the fact base — there is no acl
 * create action to elide, and this pass never adds or removes anything else).
 */
export function elideDefaultAclCreates(
  actions: readonly Action[],
  desired: FactBase,
  capability?: ApplierCapability,
): Action[] {
  // ADP lookup table, built ONCE. The predicate below used to re-scan
  // `desired.facts()` (a freshly materialized array) per acl-create action,
  // which is O(aclCreates x facts) — the dominant cost of a from-empty plan on a
  // large catalog.
  const adp = buildAdpIndex(desired, capability);

  const createdObjects = materializedObjects(actions, desired);

  const elidable = new Set<string>();
  for (const action of actions) {
    if (action.verb !== "create") continue;
    const aclId = action.produces.find((id) => id.kind === "acl");
    if (aclId === undefined || aclId.kind !== "acl") continue;
    const fact = desired.get(aclId);
    if (fact === undefined) continue;
    const identityColumn = identitySequenceColumn(aclId, fact);
    if (
      !createdObjects.has(encodeId(aclId.target)) &&
      (identityColumn === undefined ||
        !createdObjects.has(encodeId(identityColumn)))
    )
      continue;
    const payload = fact.payload as {
      privileges?: string[];
      grantable?: string[];
      // non-semantic metadata (`_` prefix): the owner's create-time default
      // privilege set, captured at extract. Excluded from the hash/diff (hash.ts)
      // so it never causes cross-version/snapshot drift; read here only to decide
      // elision.
      _ownerDefault?: string[];
    };
    if ((payload.grantable ?? []).length > 0) continue; // grant option is never default
    const privileges = payload.privileges ?? [];

    // The group is a no-op (elidable) IFF the co-created object already grants
    // this grantee EXACTLY the desired privileges at CREATE time, i.e. the
    // desired ACL equals the BUILT-IN default. An ALTER DEFAULT PRIVILEGES
    // customizing this objtype breaks that assumption (the effective default
    // differs, and ADP-vs-CREATE order is not guaranteed in a from-empty plan),
    // so the explicit REVOKE/GRANT is load-bearing — keep it (review P2).
    if (adpCustomizesObjtype(adp, aclId.target)) continue;

    if (aclId.grantee === "PUBLIC") {
      const def = PUBLIC_DEFAULT_PRIVILEGE[aclId.target.kind];
      if (def !== undefined && privileges.length === 1 && privileges[0] === def)
        elidable.add(encodeId(aclId));
      continue;
    }
    // owner grant: PostgreSQL grants the owner the full built-in default on a
    // fresh create. The set is version-dependent (PG17 added MAINTAIN), so we
    // compare against `_ownerDefault` — the owner's create-time set captured from
    // acldefault() at extract (non-semantic `_` metadata). A strict subset means
    // the owner revoked a default; eliding would leave the full default in place.
    // `_ownerDefault` rides only on the owner's row, so it also identifies the
    // owner when database scope pruned the edge to the implicit default owner.
    if (
      isOwnerGrant(
        desired,
        identityColumn === undefined ? aclId.target : tableOf(identityColumn),
        aclId.grantee,
        payload,
      ) &&
      payload._ownerDefault !== undefined &&
      samePrivilegeSet(privileges, payload._ownerDefault)
    )
      elidable.add(encodeId(aclId));
  }

  if (elidable.size === 0) return [...actions];
  // every action of an elidable group either produces the acl id (the REVOKE) or
  // consumes it (the GRANTs); nothing else touches the id, so this drops exactly
  // the group.
  return actions.filter(
    (action) =>
      !action.produces.some((id) => elidable.has(encodeId(id))) &&
      !action.consumes.some((id) => elidable.has(encodeId(id))),
  );
}

/**
 * Compaction (§3.6), co-create ownership fold: a freshly `CREATE`d object is
 * emitted applier-owned, followed by an `ALTER … OWNER TO <owner>` (move 6 —
 * create no longer sets the owner). Two cosmetic cleanups on that pair:
 *
 *  1. SCHEMA (always-on, syntactic): `CREATE SCHEMA s` + `ALTER SCHEMA s OWNER
 *     TO r` collapse into `CREATE SCHEMA s AUTHORIZATION r`. AUTHORIZATION is the
 *     canonical single-statement form even for a foreign owner and carries the
 *     IDENTICAL applier-capability requirement as the two-statement form, so the
 *     fold never changes whether apply succeeds — it runs regardless of
 *     capability.
 *  2. EVERY OTHER ownable kind (only when applier-known): drop the owner ALTER
 *     when the desired owner IS the applier (`capability.role`). On a
 *     creates-as-applier object that is a genuine no-op (already applier-owned on
 *     create). A foreign owner keeps its ALTER.
 *
 * Detected STRUCTURALLY (no SQL parsing — guardrail): the owner ALTER has
 * `verb === "alter"`, produces/destroys/releases nothing, consumes exactly the
 * created object id + one role id, the kind has an `ownerAlterPrefix` rule, and
 * the desired graph carries an `owner` edge object → role. `canSetOwner` already
 * fail-fasts at emit time, so every surviving owner ALTER here is one the applier
 * could run; Rule 2's "keep when owner ≠ applier" only fires for the
 * capability-undefined and superuser-applier cases.
 *
 * The fold also re-checks `canSetOwner` locally (when capability is known): both
 * the schema AUTHORIZATION form and the two-statement form carry the same
 * capability requirement, so an applier that cannot set the owner can run
 * NEITHER. Folding such a pair would be harmless against a converging plan (it
 * fails identically either way), but the local check keeps the pass
 * self-contained — correct even if a future caller runs it without the emit-time
 * fail-fast — instead of silently depending on that upstream guard.
 */
export function foldCoCreateOwnership(
  actions: readonly Action[],
  desired: FactBase,
  capability?: ApplierCapability,
): Action[] {
  // ids created in THIS plan (acl satellites excluded), with their create action.
  const createActionOf = new Map<string, Action>();
  for (const action of actions) {
    if (action.verb !== "create") continue;
    for (const id of action.produces)
      if (id.kind !== "acl") createActionOf.set(encodeId(id), action);
  }
  if (createActionOf.size === 0) return [...actions];

  const drop = new Set<number>();
  actions.forEach((action, index) => {
    if (action.change?.kind !== "owner") return;
    if (action.releases.length > 0) return; // owner CHANGE, not a fresh-create set
    if (action.newSegmentBefore || action.transactionality !== "transactional")
      return;
    const objId = action.subject;
    const ownerName = action.change.to;
    const owner: StableId = { kind: "role", name: ownerName };
    const createAction = createActionOf.get(encodeId(objId));
    if (createAction === undefined) return; // not co-created → real owner change
    if (ruleFlag(objId.kind, "ownerAlterPrefix") === undefined) return;
    const hasOwnerEdge = desired
      .outgoingEdges(objId)
      .some(
        (e) =>
          e.kind === "owner" && e.to.kind === "role" && e.to.name === ownerName,
      );
    if (!hasOwnerEdge) return;
    // local appliability check (#2): never collapse an owner ALTER the known
    // applier could not execute. Capability-undefined keeps the unrestricted
    // (superuser/CI) behavior — fold regardless.
    if (capability !== undefined && !canSetOwner(capability, ownerName)) return;

    if (objId.kind === "schema") {
      // Rule 1 — syntactic fold into CREATE SCHEMA … AUTHORIZATION. Compare the
      // create against the canonical bare render; only fold the exact shape.
      if (
        createAction.newSegmentBefore ||
        createAction.transactionality !== "transactional"
      )
        return;
      const schemaName = (objId as { kind: "schema"; name: string }).name;
      if (createAction.sql !== schemaCreateSql(schemaName)) return;
      createAction.sql = schemaCreateSql(schemaName, ownerName);
      if (!createAction.consumes.some((c) => encodeId(c) === encodeId(owner)))
        createAction.consumes.push(owner);
      drop.add(index);
      return;
    }

    // Rule 2 — no-op elision only when the applier IS the owner.
    if (capability !== undefined && capability.role === ownerName)
      drop.add(index);
  });

  return drop.size > 0
    ? actions.filter((_, index) => !drop.has(index))
    : [...actions];
}

/**
 * Compaction (§3.6), co-create REVOKE elision: `grantActions` emits ACL via
 * pg_dump's REVOKE-first model (`REVOKE ALL … FROM g` then `GRANT … TO g`). On a
 * freshly co-created object whose grantee has no conflicting create-time default
 * privilege, the leading `REVOKE ALL` is cosmetic — the object starts with no
 * third-party grants, so the GRANT alone converges. This drops that REVOKE while
 * keeping every GRANT.
 *
 * Distinct from `elideDefaultAclCreates` (which drops WHOLE owner/PUBLIC default
 * groups): this runs AFTER it and only trims the REVOKE off the REMAINING
 * third-party groups, keeping the load-bearing GRANT.
 *
 * Guarded — keep the REVOKE when it is load-bearing:
 *  - target not co-created, or the group has no GRANT → untouched;
 *  - REVOKE-only group (empty privileges) → untouched (a revoked default);
 *  - explicit acl carries a grant option → untouched (REVOKE also clears those);
 *  - a potentially-active `defaultPrivilege` in desired would grant this grantee
 *    a privilege or grant option NOT in the explicit acl → untouched (strict-
 *    superset guard). With known capability "potentially active" means
 *    `default.role === capability.role` (creates-as-applier); without capability,
 *    any matching default (objtype + schema scope + grantee) is treated active.
 *  - overlay match whose privileges are a strict subset of `_ownerDefault` (or
 *    `_ownerDefault` is missing) → untouched (dest injectee may be a superset).
 */
export function elideCoCreateRevokeBeforeGrant(
  actions: readonly Action[],
  desired: FactBase,
  capability?: ApplierCapability,
  assumedDefaultGrants: readonly AssumedDefaultGrant[] = [],
): Action[] {
  const createdObjects = materializedObjects(actions, desired);
  if (createdObjects.size === 0) return [...actions];

  // index default-privilege facts once (small set) for the superset guard.
  const defaults = desired
    .facts()
    .filter((f) => f.id.kind === "defaultPrivilege");

  const defaultGrantsOutside = (
    target: StableId,
    grantee: string,
    explicit: Set<string>,
  ): boolean => {
    // which pg_default_acl objtype this kind maps to is declared per-kind in the
    // rule table (`defaclObjtype`, shared with the emitter's hygiene pass);
    // absent → no default ACLs, so no default can ever fire on it.
    const objtype = ruleFlag(target.kind, "defaclObjtype");
    if (objtype === undefined) return false; // kind has no default mechanism
    const targetSchema =
      target.kind === "schema"
        ? null
        : ((target as { schema?: string }).schema ?? null);
    for (const fact of defaults) {
      const d = fact.id as Extract<StableId, { kind: "defaultPrivilege" }>;
      if (d.objtype !== objtype || d.grantee !== grantee) continue;
      if (d.schema !== null && d.schema !== targetSchema) continue;
      if (capability !== undefined && d.role !== capability.role) continue;
      const payload = fact.payload as {
        privileges?: string[];
        grantable?: string[];
      };
      if ((payload.grantable ?? []).length > 0) return true; // grant option
      for (const priv of payload.privileges ?? [])
        if (!explicit.has(priv)) return true; // extra privilege
    }
    return false;
  };

  // index, once, the acl ids that a GRANT consumes. The REVOKE leader PRODUCES
  // the acl id (and consumes only its target), while every GRANT CONSUMES it
  // (emitCreate spec index > 0), so any acl id appearing in a `consumes` belongs
  // to a GRANT. Keeps the "group still has a GRANT" test O(1) per acl group.
  const aclIdsWithGrant = new Set<string>();
  for (const action of actions)
    for (const id of action.consumes)
      if (id.kind === "acl") aclIdsWithGrant.add(encodeId(id));

  const dropRevoke = new Set<number>();
  actions.forEach((action, index) => {
    if (action.verb !== "create") return;
    const aclId = action.produces.find((id) => id.kind === "acl");
    if (aclId === undefined || aclId.kind !== "acl") return; // not a REVOKE leader
    const fact = desired.get(aclId);
    if (fact === undefined) return;
    const identityColumn = identitySequenceColumn(aclId, fact);
    if (
      !createdObjects.has(encodeId(aclId.target)) &&
      (identityColumn === undefined ||
        !createdObjects.has(encodeId(identityColumn)))
    )
      return; // not co-created
    const payload = fact.payload as {
      privileges?: string[];
      grantable?: string[];
    };
    const privileges = payload.privileges ?? [];
    if (privileges.length === 0) return; // REVOKE-only group
    if ((payload.grantable ?? []).length > 0) return; // explicit grant option
    const aclKey = encodeId(aclId);
    if (!aclIdsWithGrant.has(aclKey)) return; // no GRANT → REVOKE is the whole effect
    // the OWNER starts with the full create-time default, so its leading
    // REVOKE is load-bearing whenever the owner's grant is a strict subset —
    // and that is the ONLY owner case reaching here, because a full-default
    // owner group was already dropped wholesale by elideDefaultAclCreates.
    // Stripping it would leave PostgreSQL's full default in place (review P2).
    // An identity sequence is owned through its table.
    const ownerTarget =
      identityColumn === undefined ? aclId.target : tableOf(identityColumn);
    if (isOwnerGrant(desired, ownerTarget, aclId.grantee, fact.payload)) return;
    if (defaultGrantsOutside(aclId.target, aclId.grantee, new Set(privileges)))
      return; // REVOKE is load-bearing
    const matches = overlayMatches(
      assumedDefaultGrants,
      aclId.target,
      aclId.grantee,
    );
    if (matches.length > 0) {
      const fullSet = ownerDefaultPrivileges(
        desired,
        aclId.target,
        ownerTarget,
      );
      if (fullSet === undefined || isStrictSubset(privileges, fullSet)) return; // dest injectee may be a superset of desired ADP / object ACL
    }
    dropRevoke.add(index);
  });

  // the kept GRANTs still consume the now-unproduced acl ids; the downstream
  // mergeCoTargetGrants pass reads them (they carry privileges/column identity)
  // and performs the cosmetic strip as its final tidy step.
  return dropRevoke.size > 0
    ? actions.filter((_, index) => !dropRevoke.has(index))
    : [...actions];
}

type AclId = Extract<StableId, { kind: "acl" }>;
export const isAclId = (id: StableId): id is AclId => id.kind === "acl";

/**
 * Compaction (§3.6), same-object REVOKE ALL merge: hygiene and REVOKE-only
 * groups emit one statement per grantee. Combine identical `REVOKE ALL ON
 * <target>` leaders (no paired GRANT) into one `FROM` list, grouped by
 * segment + target (not adjacency) so a create-time PUBLIC REVOKE and a
 * later hygiene REVOKE on the same object still merge. PUBLIC stays
 * unquoted. Does not fold a subset-holder's REVOKE+GRANT pair.
 */
export function mergeCoTargetRevokes(actions: readonly Action[]): Action[] {
  const aclIdsWithGrant = new Set<string>();
  for (const action of actions)
    for (const id of action.consumes)
      if (isAclId(id)) aclIdsWithGrant.add(encodeId(id));

  const revokeAllOf = (
    action: Action,
  ): { target: StableId; grantee: string } | undefined => {
    const aclId = action.produces.find(isAclId);
    if (aclId !== undefined) {
      if (aclId.column !== undefined) return undefined;
      if (aclIdsWithGrant.has(encodeId(aclId))) return undefined;
      // a leader that also wipes column acls keeps its own destroy edges
      if (action.destroys.length > 0) return undefined;
      if (action.sql !== renderRevokeAllSql(aclId.target, [aclId.grantee]))
        return undefined;
      return { target: aclId.target, grantee: aclId.grantee };
    }
    // default-privilege cleanup: its subject is the grant being wiped
    const subject = action.subject;
    if (action.change?.kind !== "defaultPrivileges" || !isAclId(subject))
      return undefined;
    // one that also wipes column grants keeps its own destroy edges
    if (action.destroys.length > 0) return undefined;
    // The cleanup of an identity column's backing sequence is ordered after
    // the column, not the sequence, so it cannot join a group led by the
    // sequence's own REVOKE: leave it as is.
    const targetKey = encodeId(subject.target);
    if (!action.consumes.some((c) => encodeId(c) === targetKey))
      return undefined;
    if (action.sql !== renderRevokeAllSql(subject.target, [subject.grantee]))
      return undefined;
    return { target: subject.target, grantee: subject.grantee };
  };

  let segment = 0;
  const groups = new Map<
    string,
    Array<{ index: number; target: StableId; grantee: string }>
  >();
  actions.forEach((action, index) => {
    if (action.newSegmentBefore) segment++;
    const parsed = revokeAllOf(action);
    if (parsed === undefined) return;
    const key = `${segment}\0${encodeId(parsed.target)}`;
    const list = groups.get(key) ?? [];
    list.push({ index, target: parsed.target, grantee: parsed.grantee });
    groups.set(key, list);
  });

  const drop = new Set<number>();
  const replacement = new Map<number, Action>();
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const grantees: string[] = [];
    const seen = new Set<string>();
    const publicFirst = members.some((m) => m.grantee === "PUBLIC");
    if (publicFirst) {
      grantees.push("PUBLIC");
      seen.add("PUBLIC");
    }
    for (const m of members) {
      if (seen.has(m.grantee)) continue;
      seen.add(m.grantee);
      grantees.push(m.grantee);
    }
    const first = members[0]!;
    const memberActions = members.map((m) => actions[m.index] as Action);
    // A cleanup sorts first, but the statement also does a create's revoke:
    // stamp it as that create so a reader skipping cleanups still sees it.
    const lead =
      memberActions.find((a) => a.verb === "create") ?? memberActions[0]!;
    const consumes: StableId[] = [];
    const produces: StableId[] = [];
    const seenC = new Set<string>();
    const seenP = new Set<string>();
    for (const action of memberActions) {
      for (const c of action.consumes) {
        const k = encodeId(c);
        if (seenC.has(k)) continue;
        seenC.add(k);
        consumes.push(c);
      }
      // a cleanup produces nothing; list its grant so every revoked one is named
      for (const p of [...action.produces, action.subject]) {
        const k = encodeId(p);
        if (seenP.has(k)) continue;
        seenP.add(k);
        produces.push(p);
      }
    }
    const { change: _change, ...firstAction } = memberActions[0]!;
    replacement.set(first.index, {
      ...firstAction,
      verb: lead.verb,
      subject: lead.subject,
      ...(lead.change !== undefined ? { change: lead.change } : {}),
      sql: renderRevokeAllSql(first.target, grantees),
      consumes,
      produces,
    } as Action);
    for (const m of members.slice(1)) drop.add(m.index);
  }

  if (drop.size === 0) return [...actions];
  return actions.flatMap((action, index) => {
    if (drop.has(index)) return [];
    return [replacement.get(index) ?? action];
  });
}

/**
 * Compaction (§3.6), multi-grantee GRANT merge: `grantActions` emits one GRANT
 * per grantee (pg_dump's model). On a freshly co-created object the leading
 * REVOKEs are elided (elideCoCreateRevokeBeforeGrant, above), leaving the
 * same-target GRANTs CONSECUTIVE in the final order — the acl stable-id encodes
 * `(target).grantee`, so the deterministic tie-break already groups them. When
 * consecutive GRANTs differ only in grantee (same target, same privilege set,
 * no grant option, no column qualifier), merge them into the idiomatic
 * `GRANT … TO a, b, c` a human would write.
 *
 * Safe + cosmetic via LOCAL checks — consecutiveness is the ordering proof:
 * nothing sits between the merged members, so placing the merge at the first
 * member's position preserves every predecessor/successor constraint each
 * member had (and nothing in the graph ever consumes an acl id outside its own
 * REVOKE/GRANT group, so no third action can be forced between them). Guards:
 *  - only actions whose SQL equals the canonical single-grantee render
 *    (renderGrantSql) are candidates — never parse SQL, only re-render;
 *  - a group whose REVOKE leader survives (pre-existing target, grant-option
 *    or subset-default groups) is left intact, keeping the pg_dump pairing;
 *  - a `newSegmentBefore` boundary on a later member breaks the run
 *    (compaction never folds across a commit boundary);
 *  - privileges must match as a SET (extraction emits them sorted).
 *
 * Runs LAST in the compaction chain so it sees final adjacency. Its tail also
 * performs the cosmetic consumes-tidy relocated from
 * elideCoCreateRevokeBeforeGrant: acl ids no remaining action produces are
 * stripped from consumes (the graph is not re-consulted post-compaction, but
 * keep the artifact clean).
 */
export function mergeCoTargetGrants(
  actions: readonly Action[],
  desired: FactBase,
): Action[] {
  // acl ids still produced by a surviving REVOKE leader
  const producedAcl = new Set<string>();
  for (const action of actions) {
    if (action.verb !== "create") continue;
    for (const id of action.produces)
      if (isAclId(id)) producedAcl.add(encodeId(id));
  }

  interface Candidate {
    aclId: AclId;
    targetKey: string;
    privileges: string[];
  }
  const candidateOf = (action: Action): Candidate | undefined => {
    if (action.verb !== "create") return undefined;
    if (action.produces.length > 0 || action.destroys.length > 0) {
      return undefined;
    }
    if (action.releases.length > 0) return undefined;
    if (action.transactionality !== "transactional") return undefined;
    // a GRANT is the follow-up statement of its grant's create
    const aclId = action.subject;
    if (!isAclId(aclId)) return undefined;
    if (aclId.column !== undefined) return undefined; // column grants stay verbatim
    if (producedAcl.has(encodeId(aclId))) return undefined; // REVOKE leader kept
    const fact = desired.get(aclId);
    if (fact === undefined) return undefined;
    const payload = fact.payload as {
      privileges?: string[];
      grantable?: string[];
    };
    if ((payload.grantable ?? []).length > 0) return undefined;
    const privileges = payload.privileges ?? [];
    if (privileges.length === 0) return undefined;
    // canonical-render guard: only the exact plain single-grantee GRANT merges
    if (
      action.sql !== renderGrantSql(aclId.target, privileges, [aclId.grantee])
    )
      return undefined;
    return { aclId, targetKey: encodeId(aclId.target), privileges };
  };

  const out: Action[] = [];
  let i = 0;
  while (i < actions.length) {
    const action = actions[i] as Action;
    const first = candidateOf(action);
    if (first === undefined) {
      out.push(action);
      i++;
      continue;
    }
    const run = [first];
    let j = i + 1;
    while (j < actions.length) {
      const nextAction = actions[j] as Action;
      if (nextAction.newSegmentBefore) break;
      const next = candidateOf(nextAction);
      if (next === undefined || next.targetKey !== first.targetKey) break;
      if (!samePrivilegeSet(next.privileges, first.privileges)) break;
      run.push(next);
      j++;
    }
    if (run.length === 1) {
      out.push(action);
      i++;
      continue;
    }
    // merge at the first member's position: sql re-rendered with the grantee
    // list, consumes = union (roles, target, acl ids) so the artifact's
    // dependency metadata still names every input. The subject names only
    // the first grant, so produces lists them all.
    const consumes: StableId[] = [];
    const seen = new Set<string>();
    for (let k = i; k < j; k++) {
      for (const c of (actions[k] as Action).consumes) {
        const key = encodeId(c);
        if (seen.has(key)) continue;
        seen.add(key);
        consumes.push(c);
      }
    }
    out.push({
      ...action,
      sql: renderGrantSql(
        first.aclId.target,
        first.privileges,
        run.map((c) => c.aclId.grantee),
      ),
      produces: run.map((c) => c.aclId),
      consumes,
    });
    i = j;
  }

  // cosmetic tidy (relocated from elideCoCreateRevokeBeforeGrant): drop acl
  // ids nothing in the final list produces from consumes.
  const dangling = (c: StableId): boolean =>
    isAclId(c) && !producedAcl.has(encodeId(c));
  return out.map((action) => {
    if (!action.consumes.some(dangling)) return action;
    return {
      ...action,
      consumes: action.consumes.filter((c) => !dangling(c)),
    };
  });
}

/** Aggregate the per-action safety metadata (§3.7): destructive / rewrite /
 *  non-transactional counts and a histogram of documented lock classes. */
export function computeSafetyReport(actions: readonly Action[]): SafetyReport {
  const safetyReport: SafetyReport = {
    destructiveActions: actions.filter((a) => a.dataLoss === "destructive")
      .length,
    rewriteRiskActions: actions.filter((a) => a.rewriteRisk).length,
    nonTransactionalActions: actions.filter(
      (a) => a.transactionality === "nonTransactional",
    ).length,
    lockClasses: {},
  };
  for (const action of actions) {
    safetyReport.lockClasses[action.lockClass] =
      (safetyReport.lockClasses[action.lockClass] ?? 0) + 1;
  }
  return safetyReport;
}
