/** Dependency edges: inheritance / partition edges and the authoritative
 *  pg_depend resolver (target-architecture §3.2, milestone A set-based form). */
import { encodeId, type StableId } from "../core/stable-id.ts";
import {
  type CatalogFamily,
  type CollectContext,
  type ExtractContext,
  type Row,
  SYSTEM_SCHEMAS,
} from "./scope.ts";

/**
 * pg_constraint rows the engine models as an ATTRIBUTE rather than as a
 * constraint fact, and therefore must never resolve to a dependency endpoint.
 *
 * PostgreSQL catalogs NOT NULL as a `pg_constraint` row (`contype = 'n'`):
 * for domains since PG17, for table columns since PG18. pg-delta keeps NOT
 * NULL on the payload instead — `pg_type.typnotnull` on the domain fact
 * (`src/extract/types.ts`) and `pg_attribute.attnotnull` on the column fact
 * (`src/extract/relations.ts`, whose constraint query takes only
 * `contype IN ('p','u','f','c','x')`). Resolving such a row here would build
 * an edge to a fact that does not exist: the FactBase drops it and warns
 * `dangling_edge`, once per NOT NULL column on PG18 (issues #482, #483).
 *
 * The exclusion belongs on BOTH constraint branches (`tcon`, `dcon`) and is
 * shared so they cannot drift — the two catalogs gained the row in different
 * releases, but the modeling reason is identical.
 */
const NOT_NULL_IS_NOT_A_FACT = `con.contype <> 'n'`;

// ── inheritance / partition edges (child depends on parent) ──────────
const INHERITANCE_SQL = `
    SELECT cn.nspname AS child_schema, cc.relname AS child_name,
           pn.nspname AS parent_schema, pc.relname AS parent_name
    FROM pg_inherits i
    JOIN pg_class cc ON cc.oid = i.inhrelid
    JOIN pg_namespace cn ON cn.oid = cc.relnamespace
    JOIN pg_class pc ON pc.oid = i.inhparent
    JOIN pg_namespace pn ON pn.oid = pc.relnamespace
    WHERE cc.relkind IN ('r', 'p')
      AND cn.nspname NOT IN ${SYSTEM_SCHEMAS}`;

export const inheritanceEdgesFamily: CatalogFamily = {
  name: "inheritance",
  statements: () => [INHERITANCE_SQL],
  apply: (ctx, rowSets) => {
    const { edges } = ctx;
    for (const row of rowSets[0]!) {
      edges.push({
        from: {
          kind: "table",
          schema: String(row["child_schema"]),
          name: String(row["child_name"]),
        },
        to: {
          kind: "table",
          schema: String(row["parent_schema"]),
          name: String(row["parent_name"]),
        },
        kind: "depends",
      });
    }
  },
};

/**
 * The SQL half of the pg_depend resolver. It touches ONLY `ctx.q` — nothing in
 * this query depends on the facts extracted so far — so the scheduler
 * (./extract.ts) issues it as its own round trip, first in pull order (it is by
 * far the most expensive query in the extractor), and post-processes its rows
 * after the per-family merge via `applyDependencyRows`.
 */
export async function fetchDependencyRows(
  ctx: Pick<ExtractContext, "q">,
): Promise<readonly Row[]> {
  const { q } = ctx;
  // ── dependency edges from pg_depend (the authoritative source, P1) ───
  // Resolve each pg_depend endpoint to a StableId, set-based. The old form ran
  // a ~160-line correlated CASE scalar subquery TWICE per pg_depend row
  // (dependent + referenced) — ~86% of total extraction time on a large catalog
  // (milestone A profile). Here, each resolver branch is a derived table built
  // ONCE over its catalog; the distinct endpoint set is hash-joined to them and
  // a classid CASE picks the right one (the classid gate on every join also
  // prevents cross-catalog OID collisions). The json_build_object shapes are
  // byte-identical to the old resolver, so toId() below is unchanged — only the
  // evaluation strategy differs (the depend-edges oracle test pins the result).
  return await q(`
    WITH RECURSIVE dep AS (
      SELECT d.classid, d.objid, d.objsubid,
             d.refclassid, d.refobjid, d.refobjsubid
      FROM pg_depend d
      WHERE d.deptype IN ('n', 'a')
        -- sequence OWNED BY is carried as payload + ALTER SEQUENCE … OWNED BY
        -- (pg_dump's model); the auto edge would cycle with the column default
        AND NOT (d.deptype = 'a'
                 AND d.classid = 'pg_class'::regclass
                 AND d.refclassid = 'pg_class'::regclass
                 AND d.refobjsubid > 0
                 AND EXISTS (SELECT 1 FROM pg_class sc
                             WHERE sc.oid = d.objid AND sc.relkind = 'S'))
    ),
    endpoints AS (
      SELECT classid, objid, objsubid FROM dep
      UNION
      SELECT refclassid, refobjid, refobjsubid FROM dep
    ),
    -- "Derived" objects are never facts: what PostgreSQL clones from a parent
    -- onto an inheritance/partition child (inherited columns, non-local
    -- constraints incl. FK clones, their defaults, cloned triggers), plus an
    -- identity sequence, folded into its column.
    --  - dependent: the edge is skipped; its deps mirror the owner's, and
    --    re-pointing them would make parent objects depend on the partition.
    --  - referenced: the kinds other objects can depend on (inherited column,
    --    cloned PK/UNIQUE/EXCLUDE, identity sequence) resolve to the modeled
    --    owner; an inherited column / cloned constraint also yields
    --    an edge to the child relation itself (anchor) — pg_depend records only
    --    column-level deps, so without it a partition replace would not
    --    rebuild a view or FK over it. Other derived kinds keep their own id.
    -- Only a depended-on column no parent declares recurses: a recursive
    -- CTE's row estimate pushes the plan cost into JIT territory, which
    -- extraction cannot turn off for a non-superuser on PG 15+.
    proot AS (
      SELECT c.oid, pg_partition_root(c.oid) AS root
      FROM pg_class c WHERE c.relispartition
    ),
    -- inherited column -> the same-named local column it comes from
    colanc1 AS (
      SELECT DISTINCT ON (att.attrelid, att.attnum)
             att.attrelid AS oid, att.attnum AS subid, pa.attrelid AS ancrel
      FROM pg_attribute att
      LEFT JOIN proot pr ON pr.oid = att.attrelid
      LEFT JOIN pg_inherits i ON pr.oid IS NULL AND i.inhrelid = att.attrelid
      JOIN pg_attribute pa ON pa.attrelid = COALESCE(pr.root, i.inhparent)
                          AND pa.attname = att.attname
                          AND pa.attislocal AND NOT pa.attisdropped
      WHERE NOT att.attislocal AND att.attnum > 0 AND NOT att.attisdropped
      ORDER BY att.attrelid, att.attnum, i.inhseqno
    ),
    -- an unresolved column something depends on walks up while one parent
    -- alone provides it, to the ancestor declaring it; a column merged from
    -- several parents stays unresolved, as PostgreSQL keeps it until all
    -- of them drop it
    inhcol AS MATERIALIZED (
      SELECT i.inhrelid, pa.attrelid, pa.attname, pa.attislocal,
             count(*) OVER (PARTITION BY i.inhrelid, pa.attname) AS providers
      FROM pg_inherits i
      JOIN pg_class ic ON ic.oid = i.inhrelid AND NOT ic.relispartition
      JOIN pg_attribute pa ON pa.attrelid = i.inhparent
                          AND pa.attnum > 0 AND NOT pa.attisdropped
    ),
    colwalk AS (
      SELECT DISTINCT att.attrelid AS oid, att.attnum AS subid, att.attname,
             att.attrelid AS cur, false AS local
      FROM dep d
      JOIN pg_attribute att ON att.attrelid = d.refobjid
                           AND att.attnum = d.refobjsubid
      LEFT JOIN colanc1 ca ON ca.oid = att.attrelid AND ca.subid = att.attnum
      WHERE d.refclassid = 'pg_class'::regclass AND d.refobjsubid > 0
        AND NOT att.attislocal AND NOT att.attisdropped AND ca.oid IS NULL
        AND NOT EXISTS (SELECT 1 FROM proot pr WHERE pr.oid = att.attrelid)
      UNION ALL
      SELECT w.oid, w.subid, w.attname, ic.attrelid, ic.attislocal
      FROM colwalk w
      JOIN inhcol ic ON ic.inhrelid = w.cur AND ic.attname = w.attname
      WHERE NOT w.local AND ic.providers = 1
    ),
    colanc AS (
      SELECT oid, subid, ancrel FROM colanc1
      UNION ALL
      SELECT oid, subid, cur FROM colwalk WHERE local
    ),
    -- one derived table per resolver branch, each built once over its catalog
    rel AS (
      SELECT rc.oid, rc.relkind, json_build_object('kind',
               CASE rc.relkind
                 WHEN 'r' THEN 'table' WHEN 'p' THEN 'table'
                 WHEN 'f' THEN 'foreignTable'
                 WHEN 'v' THEN 'view' WHEN 'm' THEN 'materializedView'
                 WHEN 'i' THEN 'index' WHEN 'I' THEN 'index'
                 WHEN 'S' THEN 'sequence' END,
               'schema', rn.nspname, 'name', rc.relname) AS id
      FROM pg_class rc JOIN pg_namespace rn ON rn.oid = rc.relnamespace
      WHERE rc.relkind IN ('r','p','f','v','m','i','I','S')
    ),
    col AS (
      SELECT att.attrelid AS oid, att.attnum AS subid,
             json_build_object('kind','column','schema',rn.nspname,
                               'table',rc.relname,'name',att.attname) AS id,
             NOT att.attislocal AS derived,
             orel.id AS anchor
      FROM pg_attribute att
      JOIN pg_class oc ON oc.oid = att.attrelid AND oc.relkind IN ('r','p','f')
      LEFT JOIN rel orel ON NOT att.attislocal AND orel.oid = att.attrelid
      LEFT JOIN colanc ca ON ca.oid = att.attrelid AND ca.subid = att.attnum
      JOIN pg_class rc ON rc.oid = COALESCE(ca.ancrel, att.attrelid)
      JOIN pg_namespace rn ON rn.oid = rc.relnamespace
      WHERE att.attnum > 0 AND NOT att.attisdropped
    ),
    tcon AS (
      SELECT con.oid, json_build_object('kind','constraint','schema',cn.nspname,
                               'table',cc.relname,'name',mc.conname) AS id,
             NOT con.conislocal AS derived,
             orel.id AS anchor
      FROM pg_constraint con
      LEFT JOIN rel orel ON NOT con.conislocal AND orel.oid = con.conrelid
      -- a partition's cloned PK/UNIQUE/EXCLUDE resolves to the root constraint
      -- backed by the root of its (attached) index
      LEFT JOIN proot pi ON pi.oid = con.conindid AND NOT con.conislocal
                        AND con.contype IN ('p','u','x')
      LEFT JOIN pg_constraint rcon ON rcon.conindid = pi.root
                                  AND rcon.contype = con.contype
      JOIN pg_constraint mc ON mc.oid = COALESCE(rcon.oid, con.oid)
      JOIN pg_class cc ON cc.oid = mc.conrelid
      JOIN pg_namespace cn ON cn.oid = cc.relnamespace
      WHERE con.conrelid <> 0 AND ${NOT_NULL_IS_NOT_A_FACT}
    ),
    cbi AS (
      -- a constraint-backed index resolves to its constraint, not the index
      SELECT con.conindid AS oid, tcon.id, tcon.derived, tcon.anchor
      FROM pg_constraint con JOIN tcon ON tcon.oid = con.oid
      WHERE con.contype IN ('p','u','x') AND con.conindid <> 0
    ),
    idseq AS (
      SELECT s.oid, col.id
      FROM pg_class s
      JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = s.oid
                      AND d.refclassid = 'pg_class'::regclass AND d.deptype = 'i'
      JOIN col ON col.oid = d.refobjid AND col.subid = d.refobjsubid
      WHERE s.relkind = 'S'
    ),
    proc AS (
      -- prokind 'w' (window functions) is extracted as a function fact
      -- (src/extract/routines.ts: only 'p' -> procedure, everything else ->
      -- function), so it MUST be resolvable here -- otherwise a pg_depend edge
      -- into a user window function resolves to NULL and is silently dropped,
      -- and a view/rule that uses it is never rebuilt against it (issue #333).
      -- The kind CASE already maps 'w' to 'function' via ELSE.
      SELECT pp.oid, json_build_object(
               'kind', CASE pp.prokind WHEN 'a' THEN 'aggregate' WHEN 'p' THEN 'procedure' ELSE 'function' END,
               'schema', pn.nspname, 'name', pp.proname,
               'args', ARRAY(SELECT format_type(t.t, NULL)
                             FROM unnest(pp.proargtypes) WITH ORDINALITY AS t(t, ord)
                             ORDER BY t.ord)::text[]) AS id
      FROM pg_proc pp JOIN pg_namespace pn ON pn.oid = pp.pronamespace
      WHERE pp.prokind IN ('f','p','a','w')
    ),
    dcon AS (
      SELECT con.oid, json_build_object('kind','constraint','schema',dn.nspname,
                               'table',dt.typname,'name',con.conname) AS id
      FROM pg_constraint con
      JOIN pg_type dt ON dt.oid = con.contypid
      JOIN pg_namespace dn ON dn.oid = dt.typnamespace
      WHERE con.contypid <> 0 AND ${NOT_NULL_IS_NOT_A_FACT}
    ),
    typ AS (
      -- Resolve array types (typcategory 'A') to their ELEMENT type: a column or
      -- argument of an array type records its pg_depend edge against the implicit
      -- array type (e.g. _user_defined_filter), but the managed fact is the
      -- element type. Mapping the array oid to the element's stable id keeps the
      -- depends-on-element ordering correct for array-of-composite/domain/enum
      -- columns and arguments (regression: realtime.subscription has a
      -- user_defined_filter array column; without this the table/function was
      -- ordered before the type). An array of a base type (e.g. int4) resolves to
      -- a pg_catalog element that the typtype filter drops below -- harmless, as
      -- builtins are unmanaged.
      SELECT tt.oid,
        CASE
          WHEN base.typrelid <> 0::oid AND rc.oid IS NOT NULL THEN
            json_build_object(
              'kind', CASE rc.relkind
                        WHEN 'v' THEN 'view'
                        WHEN 'm' THEN 'materializedView'
                        WHEN 'f' THEN 'foreignTable'
                        ELSE 'table'
                      END,
              'schema', rn.nspname,
              'name', rc.relname)
          ELSE json_build_object(
            'kind', CASE base.typtype WHEN 'd' THEN 'domain' ELSE 'type' END,
            'schema', tn.nspname,
            'name', base.typname)
        END AS id
      FROM pg_type tt
      JOIN pg_type base
        ON base.oid = CASE
             WHEN tt.typtype = 'b' AND tt.typcategory = 'A' AND tt.typelem <> 0
             THEN tt.typelem ELSE tt.oid END
      JOIN pg_namespace tn ON tn.oid = base.typnamespace
      LEFT JOIN pg_class rc ON rc.oid = base.typrelid
                           AND rc.relkind IN ('r', 'p', 'f', 'v', 'm')
      LEFT JOIN pg_namespace rn ON rn.oid = rc.relnamespace
      WHERE base.typtype IN ('d', 'e', 'c', 'r')
    ),
    -- a composite type's pg_class (relkind c) endpoint resolves to the composite
    -- TYPE fact. pg_depend records a composite attribute's type dependency as
    -- (classid=pg_class, objid=composite pg_class, objsubid=attnum) -> pg_type,
    -- but the col CTE excludes relkind c. Attributing the edge to the top-level
    -- type (not the folded typeAttribute child) keeps the create/teardown
    -- ordering of a composite-uses-domain/type chain correct and independent of
    -- child-drop folding.
    comptype AS (
      SELECT cc.oid, json_build_object('kind','type','schema',cn.nspname,
                               'name',cc.relname) AS id
      FROM pg_class cc JOIN pg_namespace cn ON cn.oid = cc.relnamespace
      WHERE cc.relkind = 'c'
    ),
    extm AS (
      -- a reference INTO an extension-member object resolves to the extension,
      -- not the member fact (4b Stage 3): the member is observed but projected
      -- out by default, so a member-targeted edge would be pruned with it and
      -- lose the dependent's ordering on the extension. One join keyed by
      -- (classid, objid) replaces the old per-branch nested pg_depend lookups;
      -- an object belongs to at most one extension, so (classid, objid) is
      -- unique here and the join never multiplies dep rows (the old form's
      -- LIMIT 1 was guarding the same single-membership invariant).
      SELECT ed.classid, ed.objid,
             json_build_object('kind','extension','name',ext.extname) AS id
      FROM pg_depend ed JOIN pg_extension ext ON ext.oid = ed.refobjid
      WHERE ed.refclassid = 'pg_extension'::regclass AND ed.deptype = 'e'
    ),
    coll AS (
      SELECT cl.oid, json_build_object('kind','collation','schema',cln.nspname,
                               'name',cl.collname) AS id
      FROM pg_collation cl JOIN pg_namespace cln ON cln.oid = cl.collnamespace
    ),
    pol AS (
      SELECT po.oid, json_build_object('kind','policy','schema',pn.nspname,
                               'table',pc.relname,'name',po.polname) AS id
      FROM pg_policy po
      JOIN pg_class pc ON pc.oid = po.polrelid
      JOIN pg_namespace pn ON pn.oid = pc.relnamespace
    ),
    evt AS (
      SELECT et.oid, json_build_object('kind','eventTrigger','name',et.evtname) AS id
      FROM pg_event_trigger et
    ),
    pub AS (
      SELECT pb.oid, json_build_object('kind','publication','name',pb.pubname) AS id
      FROM pg_publication pb
    ),
    pubrel AS (
      SELECT pr.oid, json_build_object('kind','publication','name',pb.pubname) AS id
      FROM pg_publication_rel pr JOIN pg_publication pb ON pb.oid = pr.prpubid
    ),
    fdw AS (
      SELECT fd.oid, json_build_object('kind','fdw','name',fd.fdwname) AS id
      FROM pg_foreign_data_wrapper fd
    ),
    srv AS (
      SELECT fs.oid, json_build_object('kind','server','name',fs.srvname) AS id
      FROM pg_foreign_server fs
    ),
    adef AS (
      SELECT ad.oid, json_build_object('kind','default','schema',dn.nspname,
                               'table',dc.relname,'name',da.attname) AS id,
             NOT da.attislocal AS derived
      FROM pg_attrdef ad
      JOIN pg_class dc ON dc.oid = ad.adrelid
      JOIN pg_namespace dn ON dn.oid = dc.relnamespace
      JOIN pg_attribute da ON da.attrelid = ad.adrelid AND da.attnum = ad.adnum
    ),
    rw AS (
      -- A pg_rewrite endpoint resolves two different ways (issue #333):
      --  - the '_RETURN' rule of a view/matview IS the relation's definition,
      --    so its deps are attributed to the owning view/matview -- rebuilding
      --    the relation recreates the rule. Only views/matviews carry a
      --    '_RETURN' rule, so the relkind CASE only ever sees 'v'/'m' here.
      --  - ANY other (user-created) rule is its OWN rule fact
      --    (src/extract/relations.ts extracts every rulename <> '_RETURN' on any
      --    relkind), so its deps must be attributed to the RULE fact, not the
      --    owning relation. This is what lets a rule on a PLAIN TABLE (relkind
      --    'r'/'p') be rebuilt against a function it references before that
      --    function is dropped. CONSTRAINT: a user rule ON A VIEW (not
      --    '_RETURN') likewise resolves to the rule fact, exactly like a rule on
      --    a table -- never folded into the view's '_RETURN' definition.
      SELECT r.oid,
        CASE WHEN r.rulename = '_RETURN'
          THEN json_build_object(
                 'kind', CASE vc.relkind WHEN 'm' THEN 'materializedView' ELSE 'view' END,
                 'schema', vn.nspname, 'name', vc.relname)
          ELSE json_build_object(
                 'kind', 'rule', 'schema', vn.nspname,
                 'table', vc.relname, 'name', r.rulename)
        END AS id
      FROM pg_rewrite r
      JOIN pg_class vc ON vc.oid = r.ev_class
      JOIN pg_namespace vn ON vn.oid = vc.relnamespace
    ),
    trg AS (
      SELECT tg.oid, json_build_object('kind','trigger','schema',tn.nspname,
                               'table',tc.relname,'name',tg.tgname) AS id,
             tg.tgparentid <> 0 AS derived
      FROM pg_trigger tg
      JOIN pg_class tc ON tc.oid = tg.tgrelid
      JOIN pg_namespace tn ON tn.oid = tc.relnamespace
      WHERE NOT tg.tgisinternal
    ),
    nsp AS (
      SELECT ns.oid, json_build_object('kind','schema','name',ns.nspname) AS id
      FROM pg_namespace ns
    ),
    -- MATERIALIZED: resolved is referenced twice (rd + rr joins); force a single
    -- evaluation over the distinct endpoint set.
    resolved AS MATERIALIZED (
      SELECT e.classid, e.objid, e.objsubid,
        CASE
          WHEN e.classid = 'pg_class'::regclass AND e.objsubid = 0
            THEN COALESCE(cbi.id, comptype.id, idseq.id, rel.id)
          WHEN e.classid = 'pg_class'::regclass AND e.objsubid > 0
            -- a real column; a composite type's attribute resolves to its type;
            -- else a view/matview column resolves to its relation
            THEN COALESCE(col.id, comptype.id, CASE WHEN rel.relkind IN ('v','m') THEN rel.id END)
          WHEN e.classid = 'pg_proc'::regclass THEN COALESCE(extm.id, proc.id)
          WHEN e.classid = 'pg_constraint'::regclass THEN COALESCE(tcon.id, dcon.id)
          WHEN e.classid = 'pg_type'::regclass THEN COALESCE(extm.id, typ.id)
          WHEN e.classid = 'pg_opclass'::regclass THEN extm.id
          WHEN e.classid = 'pg_opfamily'::regclass THEN extm.id
          WHEN e.classid = 'pg_operator'::regclass THEN extm.id
          -- a table's access method (e.g. orioledb): built-in heap stays NULL
          WHEN e.classid = 'pg_am'::regclass THEN extm.id
          WHEN e.classid = 'pg_collation'::regclass THEN coll.id
          WHEN e.classid = 'pg_policy'::regclass THEN pol.id
          WHEN e.classid = 'pg_event_trigger'::regclass THEN evt.id
          WHEN e.classid = 'pg_publication'::regclass THEN pub.id
          WHEN e.classid = 'pg_publication_rel'::regclass THEN pubrel.id
          WHEN e.classid = 'pg_foreign_data_wrapper'::regclass
            THEN COALESCE(extm.id, fdw.id)
          WHEN e.classid = 'pg_foreign_server'::regclass THEN srv.id
          WHEN e.classid = 'pg_attrdef'::regclass THEN adef.id
          WHEN e.classid = 'pg_rewrite'::regclass THEN rw.id
          WHEN e.classid = 'pg_trigger'::regclass THEN trg.id
          WHEN e.classid = 'pg_namespace'::regclass THEN nsp.id
          ELSE NULL
        END AS id,
        CASE
          WHEN e.classid = 'pg_class'::regclass AND e.objsubid = 0
            THEN COALESCE(cbi.derived, idseq.oid IS NOT NULL)
          WHEN e.classid = 'pg_class'::regclass AND e.objsubid > 0 THEN col.derived
          WHEN e.classid = 'pg_constraint'::regclass THEN tcon.derived
          WHEN e.classid = 'pg_attrdef'::regclass THEN adef.derived
          WHEN e.classid = 'pg_trigger'::regclass THEN trg.derived
        END AS derived,
        CASE
          WHEN e.classid = 'pg_class'::regclass AND e.objsubid = 0 THEN cbi.anchor
          WHEN e.classid = 'pg_class'::regclass AND e.objsubid > 0 THEN col.anchor
          WHEN e.classid = 'pg_constraint'::regclass THEN tcon.anchor
        END AS anchor
      FROM endpoints e
      LEFT JOIN rel    ON rel.oid    = e.objid AND e.classid = 'pg_class'::regclass
      LEFT JOIN cbi    ON cbi.oid    = e.objid AND e.classid = 'pg_class'::regclass AND e.objsubid = 0
      LEFT JOIN col    ON col.oid    = e.objid AND col.subid = e.objsubid AND e.classid = 'pg_class'::regclass
      LEFT JOIN proc   ON proc.oid   = e.objid AND e.classid = 'pg_proc'::regclass
      LEFT JOIN tcon   ON tcon.oid   = e.objid AND e.classid = 'pg_constraint'::regclass
      LEFT JOIN dcon   ON dcon.oid   = e.objid AND e.classid = 'pg_constraint'::regclass
      LEFT JOIN typ    ON typ.oid    = e.objid AND e.classid = 'pg_type'::regclass
      LEFT JOIN comptype ON comptype.oid = e.objid AND e.classid = 'pg_class'::regclass
      LEFT JOIN idseq  ON idseq.oid  = e.objid AND e.classid = 'pg_class'::regclass AND e.objsubid = 0
      LEFT JOIN extm   ON extm.classid = e.classid AND extm.objid = e.objid
      LEFT JOIN coll   ON coll.oid   = e.objid AND e.classid = 'pg_collation'::regclass
      LEFT JOIN pol    ON pol.oid    = e.objid AND e.classid = 'pg_policy'::regclass
      LEFT JOIN evt    ON evt.oid    = e.objid AND e.classid = 'pg_event_trigger'::regclass
      LEFT JOIN pub    ON pub.oid    = e.objid AND e.classid = 'pg_publication'::regclass
      LEFT JOIN pubrel ON pubrel.oid = e.objid AND e.classid = 'pg_publication_rel'::regclass
      LEFT JOIN fdw    ON fdw.oid    = e.objid AND e.classid = 'pg_foreign_data_wrapper'::regclass
      LEFT JOIN srv    ON srv.oid    = e.objid AND e.classid = 'pg_foreign_server'::regclass
      LEFT JOIN adef   ON adef.oid   = e.objid AND e.classid = 'pg_attrdef'::regclass
      LEFT JOIN rw     ON rw.oid     = e.objid AND e.classid = 'pg_rewrite'::regclass
      LEFT JOIN trg    ON trg.oid    = e.objid AND e.classid = 'pg_trigger'::regclass
      LEFT JOIN nsp    ON nsp.oid    = e.objid AND e.classid = 'pg_namespace'::regclass
    )
    SELECT rd.id AS dependent, ref.id AS referenced
    FROM dep
    JOIN resolved rd ON rd.classid = dep.classid
                    AND rd.objid = dep.objid
                    AND rd.objsubid = dep.objsubid
    JOIN resolved rr ON rr.classid = dep.refclassid
                    AND rr.objid = dep.refobjid
                    AND rr.objsubid = dep.refobjsubid
    CROSS JOIN LATERAL (VALUES (rr.id), (rr.anchor)) AS ref(id)
    WHERE rd.derived IS NOT TRUE AND ref.id IS NOT NULL`);
}

/**
 * The row-processing half of the pg_depend resolver. This is the ONLY place in
 * the whole extractor that READS facts pushed by other families (`ctx.facts`,
 * for `defaultFactIds` below), so it must be deferred until after the per-family
 * merge — and run in its canonical position (last), so the edges and diagnostics
 * it appends land exactly where they always did.
 */
export function applyDependencyRows(
  ctx: CollectContext,
  dependRows: readonly Row[],
): void {
  const { edges, diagnostics } = ctx;
  const toId = (raw: unknown): StableId | undefined => {
    if (raw == null) return undefined;
    const o = raw as Record<string, string>;
    switch (o["kind"]) {
      case "schema":
        return { kind: "schema", name: o["name"] as string };
      case "eventTrigger":
      case "publication":
      case "fdw":
      case "server":
      case "extension":
        return { kind: o["kind"], name: o["name"] as string };
      case "table":
      case "view":
      case "materializedView":
      case "index":
      case "sequence":
      case "domain":
      case "type":
      case "collation":
      case "foreignTable":
        return {
          kind: o["kind"],
          schema: o["schema"] as string,
          name: o["name"] as string,
        };
      case "column":
      case "constraint":
      case "default":
      case "trigger":
      case "policy":
      case "rule":
        return {
          kind: o["kind"],
          schema: o["schema"] as string,
          table: o["table"] as string,
          name: o["name"] as string,
        };
      case "function":
      case "procedure":
      case "aggregate":
        return {
          kind: o["kind"],
          schema: o["schema"] as string,
          name: o["name"] as string,
          args: (o["args"] as unknown as string[]).map(String),
        };
      default:
        return undefined;
    }
  };

  // A pg_depend endpoint resolves to one of three things:
  //  - null JSON      → a built-in / unmodeled object (pg_catalog type, …):
  //                     legitimately skipped, NOT a gap.
  //  - structured obj → a user object the resolver recognized; toId must
  //                     produce its id. If toId returns undefined here the
  //                     resolver and the codec disagree — a real extraction
  //                     gap, surfaced as a diagnostic (stage-2 doctrine).
  //  - resolved id whose fact is absent → a dangling edge, already turned
  //                     into a diagnostic by the FactBase constructor.
  // A user object can never live in a system schema, so any endpoint resolving
  // into one is a built-in PostgreSQL guarantees — never extracted as a fact.
  // Resolving it to "skip" (like a null endpoint) keeps the edge set identical
  // (such an edge was already dropped as dangling by the FactBase constructor)
  // while removing the flood of system `dangling_edge` diagnostics that would
  // otherwise bury real user-facing warnings (review P1).
  const isSystemScopedId = (id: StableId): boolean => {
    const sysName = (n: string): boolean =>
      n === "pg_catalog" ||
      n === "information_schema" ||
      n.startsWith("pg_toast") ||
      n.startsWith("pg_temp");
    const schema = (id as { schema?: unknown }).schema;
    if (typeof schema === "string" && sysName(schema)) return true;
    if (id.kind === "schema") return sysName((id as { name: string }).name);
    return false;
  };
  const resolveEndpoint = (
    raw: unknown,
    role: string,
  ): StableId | undefined => {
    if (raw == null) return undefined; // built-in / unmodeled — skip quietly
    const id = toId(raw);
    if (id === undefined) {
      diagnostics.push({
        code: "unresolved_dependency",
        severity: "warning",
        message: `pg_depend ${role} ${JSON.stringify(raw)} was recognized by the resolver but the codec could not build its id — resolver/codec mismatch`,
      });
      return id;
    }
    if (isSystemScopedId(id)) return undefined; // built-in catalog object — skip quietly
    return id;
  };
  const seenEdges = new Set<string>();
  // Encoded ids of the `default` FACTS that actually exist. An ordinary column
  // default is its own fact (alsoProduced by the column's CREATE) and carries the
  // `default -> referenced` dep, so the column does NOT also need a shadow edge.
  // A GENERATED column has NO default fact — pg records its deps on the attrdef —
  // so the shadow edge is the only carrier and must be kept (review P2).
  const defaultFactIds = new Set(
    ctx.facts.filter((f) => f.id.kind === "default").map((f) => encodeId(f.id)),
  );
  for (const row of dependRows) {
    const from = resolveEndpoint(row["dependent"], "dependent");
    const to = resolveEndpoint(row["referenced"], "referenced");
    if (!from || !to) continue;
    const key = JSON.stringify([from, to]);
    if (seenEdges.has(key)) continue;
    seenEdges.add(key);
    edges.push({ from, to, kind: "depends" });
    // pg_attrdef dependencies resolve to `default` ids. For a GENERATED column
    // there is no `default` fact (PG records the deps on the attrdef), so shadow
    // the dep onto the column — it is the only carrier and drives ordering.
    // For an ORDINARY default the `default` FACT exists and carries the dep
    // itself (and is alsoProduced by the column's CREATE), so a column shadow is
    // redundant AND harmful: if a policy filters the default add, the column is
    // emitted without it, but buildActionGraph (unprojected) would still see the
    // column -> referenced edge and reject it as a missing requirement (P2).
    if (from.kind === "default" && !defaultFactIds.has(encodeId(from))) {
      const columnFrom: StableId = {
        kind: "column",
        schema: (from as { schema: string }).schema,
        table: (from as { table: string }).table,
        name: (from as { name: string }).name,
      };
      if (encodeId(columnFrom) === encodeId(to)) continue;
      const columnKey = JSON.stringify([columnFrom, to]);
      if (seenEdges.has(columnKey)) continue;
      seenEdges.add(columnKey);
      edges.push({ from: columnFrom, to, kind: "depends" });
    }
  }
}
