/** Cluster-level role state: roles, role memberships, and default privileges. */
import { type CatalogFamily, USER_SCHEMA_FILTER } from "./scope.ts";

// ── roles (cluster-level) ────────────────────────────────────────────
const ROLES_SQL = `
    SELECT r.rolname AS name, r.rolsuper, r.rolinherit, r.rolcreaterole,
           r.rolcreatedb, r.rolcanlogin, r.rolreplication, r.rolbypassrls,
           COALESCE((SELECT array_agg(cfg ORDER BY cfg)
                     FROM pg_db_role_setting s, unnest(s.setconfig) cfg
                     WHERE s.setrole = r.oid AND s.setdatabase = 0),
                    '{}')::text[] AS config
    FROM pg_roles r
    WHERE r.rolname NOT LIKE 'pg\\_%'
    ORDER BY r.rolname`;

// ── role memberships (cluster-level; multi-grantor rows deduped) ─────
const MEMBERSHIPS_SQL = `
    SELECT r1.rolname AS role, r2.rolname AS member,
           bool_or(m.admin_option) AS admin
    FROM pg_auth_members m
    JOIN pg_roles r1 ON r1.oid = m.roleid
    JOIN pg_roles r2 ON r2.oid = m.member
    WHERE r1.rolname NOT LIKE 'pg\\_%' AND r2.rolname NOT LIKE 'pg\\_%'
    GROUP BY 1, 2
    ORDER BY 1, 2`;

// ── default privileges ───────────────────────────────────────────────
// `pg_default_acl` stores the RESULTING default ACL, so a revoked built-in
// default (e.g. `ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM
// PUBLIC`) shows up only as the ABSENCE of that grantee's row — there is no
// explicit "no privileges" entry. Mirror `aclJson` (scope.ts): when the
// object kind grants PUBLIC (functions EXECUTE, types USAGE) or the owner a
// built-in default, and the stored acl has dropped it, synthesize an empty
// grantee row carrying `revoked_default` (the built-in privileges that were
// removed) so the diff can plan the REVOKE — and, in reverse, restore the
// default with a GRANT. The "has a PUBLIC/owner default" test is derived from
// acldefault() itself, so it stays correct across kinds and PG versions.
// `defaclobjtype` uses 'S' for sequences where acldefault() wants 's'.
// Model each fact as a DEVIATION from what the row starts from, not the raw
// stored ACL. The two row shapes start differently (SetDefaultACL):
//   • GLOBAL (defaclnamespace = 0) starts from acldefault() and REPLACES it at
//     CREATE. A grant to another role materializes the owner self-entry
//     (`{owner=arwdDxtm/owner,r2=r/owner}`), and the stored acl is used
//     VERBATIM, so a grantee at its built-in default is no fact, a deviating
//     one is a fact (with `revoked_default` = the built-in privileges it lost),
//     and an ABSENT grantee that has a built-in default is an empty marker
//     (e.g. `REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`). The one exception is a
//     BARE global self-revoke with nothing else granted: the stored row is
//     EMPTY, the created table's relacl degenerates to NULL and the owner keeps
//     its privileges → no-op → no marker. (Verified on postgres:17.)
//   • PER-SCHEMA starts EMPTY and is MERGED into the global default at CREATE,
//     so it can only add: every stored grantee is a fact (a grant to PUBLIC
//     included) and nothing is ever "revoked" by it. The grantor's own entry at
//     its acldefault() privileges is the exception: CREATE re-adds it anyway,
//     so a row with it and a row without it are the same state (no fact).
// The built-in default is derived from acldefault() (kind/version-robust);
// `defaclobjtype` uses 'S' for sequences where acldefault() wants 's'.
const defaclCode = `CASE d.defaclobjtype WHEN 'S' THEN 's' ELSE d.defaclobjtype END`;
const DEFAULT_PRIVILEGES_SQL = `
    SELECT dr.rolname AS role, n.nspname AS schema, d.defaclobjtype AS objtype,
           acl.grantee_name AS grantee, acl.privileges, acl.grantable,
           acl.revoked_default
    FROM pg_default_acl d
    JOIN pg_roles dr ON dr.oid = d.defaclrole
    LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace,
    LATERAL (
      WITH stored AS (
        SELECT e.grantee AS grantee_oid,
               COALESCE(g.rolname, 'PUBLIC') AS grantee_name,
               array_agg(e.privilege_type ORDER BY e.privilege_type) AS privileges,
               array_agg(e.privilege_type ORDER BY e.privilege_type)
                 FILTER (WHERE e.is_grantable) AS grantable
        FROM aclexplode(d.defaclacl) e
        LEFT JOIN pg_roles g ON g.oid = e.grantee
        GROUP BY 1, 2
      ),
      -- A per-schema row starts EMPTY (SetDefaultACL) and is merged into the
      -- global default at CREATE: its only "default" is the grantor's own
      -- entry, which CREATE re-adds whether or not the row stores it.
      def AS (
        SELECT x.grantee AS grantee_oid,
               array_agg(x.privilege_type ORDER BY x.privilege_type) AS privileges
        FROM aclexplode(acldefault(${defaclCode}, d.defaclrole)) x
        WHERE d.defaclnamespace = 0 OR x.grantee = d.defaclrole
        GROUP BY 1
      )
      -- present grantees whose privileges DEVIATE from the built-in default;
      -- revoked_default lists the built-in privileges this row took away, so a
      -- partial revoke (FOR ROLE r REVOKE SELECT ON TABLES FROM r) can be
      -- rendered as that REVOKE instead of a GRANT of what remains.
      SELECT s.grantee_name, s.privileges, s.grantable,
             CASE WHEN d.defaclnamespace = 0 THEN
               (SELECT array_agg(p ORDER BY p) FROM unnest(dd.privileges) p
                 WHERE p <> ALL (s.privileges))
             END AS revoked_default
      FROM stored s
      LEFT JOIN def dd ON dd.grantee_oid = s.grantee_oid
      WHERE s.privileges IS DISTINCT FROM dd.privileges
         OR s.grantable IS NOT NULL
      UNION ALL
      -- grantees that HAVE a built-in default but are ABSENT (revoked); only a
      -- GLOBAL row can revoke. The grantor's OWN self-entry is a special case:
      -- on a BARE global row with an EMPTY stored acl the created table's relacl
      -- degenerates to NULL and the owner keeps its privileges → no-op, no
      -- marker. A global row that still carries OTHER grantees is used VERBATIM
      -- at creation, so the owner's absence is a genuine customization → emit
      -- the marker.
      SELECT CASE WHEN dd.grantee_oid = 0 THEN 'PUBLIC'
                  ELSE (SELECT rolname FROM pg_roles WHERE oid = dd.grantee_oid) END,
             ARRAY[]::text[], NULL::text[], dd.privileges
      FROM def dd
      WHERE NOT EXISTS (SELECT 1 FROM stored s WHERE s.grantee_oid = dd.grantee_oid)
        AND d.defaclnamespace = 0
        AND (dd.grantee_oid <> d.defaclrole OR EXISTS (SELECT 1 FROM stored s2))
    ) acl
    -- A per-schema row is a satellite of its schema: keep only the GLOBAL rows
    -- and those on schemas the schema family extracts. A row on a system or
    -- per-backend temp schema (IN SCHEMA pg_temp_N, owned by a live session)
    -- would key a fact on a schema no target has and no plan produces.
    WHERE d.defaclnamespace = 0 OR (${USER_SCHEMA_FILTER})
    ORDER BY 1, 2, 3, 4`;

export const rolesAndGrantsFamily: CatalogFamily = {
  name: "roles",
  statements: () => [ROLES_SQL, MEMBERSHIPS_SQL, DEFAULT_PRIVILEGES_SQL],
  apply: (ctx, rowSets) => {
    const { facts } = ctx;

    for (const row of rowSets[0]!) {
      facts.push({
        id: { kind: "role", name: String(row["name"]) },
        payload: {
          superuser: Boolean(row["rolsuper"]),
          inherit: Boolean(row["rolinherit"]),
          createRole: Boolean(row["rolcreaterole"]),
          createDb: Boolean(row["rolcreatedb"]),
          login: Boolean(row["rolcanlogin"]),
          replication: Boolean(row["rolreplication"]),
          bypassRls: Boolean(row["rolbypassrls"]),
          config: (row["config"] as string[]).map(String),
        },
      });
    }

    for (const row of rowSets[1]!) {
      facts.push({
        id: {
          kind: "membership",
          role: String(row["role"]),
          member: String(row["member"]),
        },
        payload: { admin: Boolean(row["admin"]) },
      });
    }

    for (const row of rowSets[2]!) {
      const revokedDefault =
        (row["revoked_default"] as string[] | null) ?? null;
      facts.push({
        id: {
          kind: "defaultPrivilege",
          role: String(row["role"]),
          schema: row["schema"] == null ? null : (row["schema"] as string),
          objtype: String(row["objtype"]),
          grantee: String(row["grantee"]),
        },
        payload: {
          privileges: (row["privileges"] as string[]).map(String),
          grantable: ((row["grantable"] as string[] | null) ?? []).map(String),
          // non-semantic metadata (excluded from hash/diff): the built-in default
          // privileges this global row revoked from the grantee, so the create
          // can REVOKE them and the drop can restore them.
          ...(revokedDefault != null
            ? { _revokedDefault: revokedDefault.map(String) }
            : {}),
        },
      });
    }
  },
};
