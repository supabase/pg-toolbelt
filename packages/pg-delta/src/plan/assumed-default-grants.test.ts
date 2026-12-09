/**
 * Overlay assumedDefaultGrants: REVOKE injectees the desired ACL does not keep.
 * No Docker — hand-built fact bases.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { buildFactBase, type Fact, FactBase } from "../core/fact.ts";
import type { Payload } from "../core/hash.ts";
import type { StableId } from "../core/stable-id.ts";
import type { AssumedDefaultGrant } from "../policy/policy.ts";
import { plan } from "./plan.ts";

const schemaPublic: StableId = { kind: "schema", name: "public" };
const fnId: StableId = {
  kind: "function",
  schema: "public",
  name: "get_account",
  args: [],
};
const tableId: StableId = { kind: "table", schema: "public", name: "t" };

const overlayFn: AssumedDefaultGrant[] = (
  ["anon", "authenticated", "service_role"] as const
).map((grantee) => ({
  creatingRole: "postgres",
  schema: "public",
  objtype: "f",
  grantee,
}));

const overlayTable: AssumedDefaultGrant[] = (
  ["anon", "authenticated", "service_role"] as const
).map((grantee) => ({
  creatingRole: "postgres",
  schema: "public",
  objtype: "r",
  grantee,
}));

const assumedRoles = ["anon", "authenticated", "postgres", "service_role"];

const schemaFact: Fact = { id: schemaPublic, payload: {} };

const tablePayload = (): Payload => ({
  persistence: "p",
  rowSecurity: false,
  forceRowSecurity: false,
  replicaIdentity: "d",
  replicaIdentityIndex: null,
  partitionKey: null,
  partitionBound: null,
  parentTable: null,
});

const tableOwnerDefault = [
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "TRUNCATE",
  "REFERENCES",
  "TRIGGER",
];

function acl(
  target: StableId,
  grantee: string,
  privileges: string[],
  ownerDefault?: string[],
): Fact {
  return {
    id: { kind: "acl", target, grantee },
    parent: target,
    payload: {
      privileges,
      grantable: [],
      ...(ownerDefault !== undefined ? { _ownerDefault: ownerDefault } : {}),
    },
  };
}

const fnFact: Fact = {
  id: fnId,
  parent: schemaPublic,
  payload: {
    def: `CREATE FUNCTION "public"."get_account"() RETURNS integer LANGUAGE sql IMMUTABLE AS $$SELECT 1$$`,
  },
};

const source = buildFactBase([schemaFact], []);

describe("assumedDefaultGrants overlay", () => {
  test("absent overlay grantee gets a REVOKE ALL, merged with PUBLIC", () => {
    const desired = buildFactBase(
      [
        schemaFact,
        fnFact,
        acl(fnId, "PUBLIC", []),
        acl(fnId, "authenticated", ["EXECUTE"]),
        acl(fnId, "postgres", ["EXECUTE"], ["EXECUTE"]),
        acl(fnId, "service_role", ["EXECUTE"]),
      ],
      [{ from: fnId, to: { kind: "role", name: "postgres" }, kind: "owner" }],
    );
    const p = plan(source, desired, {
      assumedRoles,
      assumedDefaultGrants: overlayFn,
    });
    const sql = p.actions.map((a) => a.sql).join("\n");
    expect(sql).toContain(
      `REVOKE ALL ON FUNCTION "public"."get_account"() FROM PUBLIC, "anon"`,
    );
    // the owner's full default (`_ownerDefault`) on the co-created function is
    // implicit and elided; only the third-party grantees are granted
    expect(sql).toContain(
      `GRANT EXECUTE ON FUNCTION "public"."get_account"() TO "authenticated", "service_role"`,
    );
    expect(sql).not.toMatch(/TO "authenticated", "postgres"/);
    expect(sql).not.toMatch(
      /REVOKE ALL ON FUNCTION "public"\."get_account"\(\) FROM "authenticated"/,
    );
    expect(sql).toContain(
      `ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" REVOKE ALL ON FUNCTIONS FROM "anon"`,
    );
  });

  test("without overlay, absence of anon is not a revoke", () => {
    const desired = buildFactBase(
      [
        schemaFact,
        fnFact,
        acl(fnId, "PUBLIC", []),
        acl(fnId, "authenticated", ["EXECUTE"]),
        acl(fnId, "postgres", ["EXECUTE"], ["EXECUTE"]),
        acl(fnId, "service_role", ["EXECUTE"]),
      ],
      [{ from: fnId, to: { kind: "role", name: "postgres" }, kind: "owner" }],
    );
    const p = plan(source, desired, { assumedRoles });
    const sql = p.actions.map((a) => a.sql).join("\n");
    expect(sql).not.toContain(`FROM "anon"`);
    expect(sql).toContain(
      `REVOKE ALL ON FUNCTION "public"."get_account"() FROM PUBLIC`,
    );
  });

  test("SELECT-only holder keeps wipe-then-grant; absent overlay grantee is revoked", () => {
    const desired = buildFactBase(
      [
        schemaFact,
        {
          id: tableId,
          parent: schemaPublic,
          payload: tablePayload(),
        },
        acl(tableId, "authenticated", ["SELECT"]),
        acl(tableId, "postgres", tableOwnerDefault, tableOwnerDefault),
      ],
      [
        {
          from: tableId,
          to: { kind: "role", name: "postgres" },
          kind: "owner",
        },
      ],
    );
    const p = plan(source, desired, {
      assumedRoles,
      assumedDefaultGrants: overlayTable,
    });
    const sql = p.actions.map((a) => a.sql).join("\n");
    expect(sql).toMatch(
      /REVOKE ALL ON TABLE "public"\."t" FROM "authenticated"/,
    );
    expect(sql).toContain(
      `GRANT SELECT ON TABLE "public"."t" TO "authenticated"`,
    );
    expect(sql).toMatch(/REVOKE ALL ON TABLE "public"\."t" FROM .*"anon"/);
  });

  test("subset desired ADP still wipes then GRANTs", () => {
    const dpSelect: Fact = {
      id: {
        kind: "defaultPrivilege",
        role: "postgres",
        schema: "public",
        objtype: "r",
        grantee: "anon",
      },
      payload: { privileges: ["SELECT"], grantable: [] },
    };
    const desired = buildFactBase(
      [
        schemaFact,
        {
          id: tableId,
          parent: schemaPublic,
          payload: tablePayload(),
        },
        dpSelect,
        acl(tableId, "anon", ["SELECT"]),
        acl(tableId, "postgres", tableOwnerDefault, tableOwnerDefault),
      ],
      [
        {
          from: tableId,
          to: { kind: "role", name: "postgres" },
          kind: "owner",
        },
      ],
    );
    const p = plan(source, desired, {
      assumedRoles,
      assumedDefaultGrants: overlayTable,
    });
    const sql = p.actions.map((a) => a.sql).join("\n");
    expect(sql).toContain(
      `ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" REVOKE ALL ON TABLES FROM "anon"`,
    );
    expect(sql).toContain(
      `ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT SELECT ON TABLES TO "anon"`,
    );
    expect(sql).toMatch(/REVOKE ALL ON TABLE "public"\."t" FROM "anon"/);
    expect(sql).toContain(`GRANT SELECT ON TABLE "public"."t" TO "anon"`);
  });

  const policyOverlayDesired = buildFactBase(
    [
      schemaFact,
      fnFact,
      acl(fnId, "PUBLIC", []),
      acl(fnId, "authenticated", ["EXECUTE"]),
      acl(fnId, "postgres", ["EXECUTE"], ["EXECUTE"]),
      acl(fnId, "service_role", ["EXECUTE"]),
    ],
    [{ from: fnId, to: { kind: "role", name: "postgres" }, kind: "owner" }],
  );

  test("policy overlay does not REVOKE overlay roles absent from the source extract", () => {
    const p = plan(source, policyOverlayDesired, {
      assumedRoles,
      policy: { id: "overlay-policy", assumedDefaultGrants: overlayFn },
    });
    const sql = p.actions.map((a) => a.sql).join("\n");
    expect(sql).not.toMatch(
      /REVOKE ALL ON FUNCTION "public"\."get_account"\(\) FROM .*"anon"/,
    );
    expect(sql).not.toContain("ALTER DEFAULT PRIVILEGES");
  });

  test("overlay ADP wipe creates sort before extensions and tables; GRANT ADP stays after", () => {
    const ext: StableId = { kind: "extension", name: "pg_trgm" };
    const dpSelect: Fact = {
      id: {
        kind: "defaultPrivilege",
        role: "postgres",
        schema: "public",
        objtype: "r",
        grantee: "anon",
      },
      payload: { privileges: ["SELECT"], grantable: [] },
    };
    const desired = buildFactBase(
      [
        schemaFact,
        { id: ext, payload: { schema: "public", _relocatable: true } },
        { id: tableId, parent: schemaPublic, payload: tablePayload() },
        dpSelect,
        acl(tableId, "anon", ["SELECT"]),
        acl(tableId, "postgres", tableOwnerDefault, tableOwnerDefault),
      ],
      [
        {
          from: tableId,
          to: { kind: "role", name: "postgres" },
          kind: "owner",
        },
      ],
    );
    const p = plan(source, desired, {
      assumedRoles,
      assumedDefaultGrants: overlayTable,
    });
    const idx = (re: RegExp): number =>
      p.actions.findIndex((a) => re.test(a.sql));
    const wipeAt = idx(
      /ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" REVOKE ALL ON TABLES FROM "anon"/,
    );
    const grantAt = idx(
      /ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT SELECT ON TABLES TO "anon"/,
    );
    const extAt = idx(/CREATE EXTENSION/);
    const tableAt = idx(/CREATE TABLE/);
    expect(wipeAt).toBeGreaterThanOrEqual(0);
    expect(grantAt).toBeGreaterThanOrEqual(0);
    expect(extAt).toBeGreaterThanOrEqual(0);
    expect(tableAt).toBeGreaterThanOrEqual(0);
    expect(wipeAt).toBeLessThan(extAt);
    expect(wipeAt).toBeLessThan(tableAt);
    expect(grantAt).toBeGreaterThan(tableAt);
  });

  test("policy overlay REVOKEs overlay roles present in the source extract; ADP wipes stay options-only", () => {
    const dest = buildFactBase(
      [
        schemaFact,
        { id: { kind: "role", name: "anon" }, payload: {} },
        { id: { kind: "role", name: "authenticated" }, payload: {} },
        { id: { kind: "role", name: "service_role" }, payload: {} },
        { id: { kind: "role", name: "postgres" }, payload: {} },
      ],
      [],
    );
    // Database scope drops role facts from the resolved view; overlay
    // hygiene must still see them on the raw extract.
    const p = plan(dest, policyOverlayDesired, {
      assumedRoles,
      scope: "database",
      policy: { id: "overlay-policy", assumedDefaultGrants: overlayFn },
    });
    const sql = p.actions.map((a) => a.sql).join("\n");
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION "public"\."get_account"\(\) FROM .*"anon"/,
    );
    expect(sql).not.toContain("ALTER DEFAULT PRIVILEGES");
  });
});

describe("projected-ADP hygiene under default-owner projection", () => {
  const app: StableId = { kind: "schema", name: "app" };
  const t1: StableId = { kind: "table", schema: "app", name: "t1" };
  const t2: StableId = { kind: "table", schema: "app", name: "t2" };
  const postgres: StableId = { kind: "role", name: "postgres" };
  const authenticated: StableId = { kind: "role", name: "authenticated" };
  const adp: StableId = {
    kind: "defaultPrivilege",
    role: "postgres",
    schema: "app",
    objtype: "r",
    grantee: "authenticated",
  };

  test("predating table gets a hygiene REVOKE when owner edges were pruned", () => {
    const desired = buildFactBase(
      [
        { id: postgres, payload: {} },
        { id: authenticated, payload: {} },
        { id: app, payload: {} },
        { id: t1, parent: app, payload: tablePayload() },
        { id: t2, parent: app, payload: tablePayload() },
        {
          id: adp,
          parent: app,
          payload: { privileges: ["SELECT"], grantable: [] },
        },
        acl(t2, "authenticated", ["SELECT"]),
      ],
      [
        { from: app, to: postgres, kind: "owner" },
        { from: t1, to: postgres, kind: "owner" },
        { from: t2, to: postgres, kind: "owner" },
      ],
    );
    const p = plan(buildFactBase([], []), desired, {
      assumedRoles: ["postgres", "authenticated"],
      scope: "database",
      defaultOwner: "postgres",
    });
    const sql = p.actions.map((a) => a.sql).join("\n");
    expect(sql).toContain(
      `REVOKE ALL ON TABLE "app"."t1" FROM "authenticated"`,
    );
    expect(sql).not.toContain(
      `REVOKE ALL ON TABLE "app"."t2" FROM "authenticated"`,
    );
  });

  // https://github.com/supabase/pg-toolbelt/issues/629: the profile prunes the
  // owner edge to `postgres` and passes no run-level defaultOwner, but the
  // applier is known, and it is the role whose default privileges fire.
  test("pruned owner edge and no defaultOwner: the applier's default privileges still get a hygiene REVOKE", () => {
    const desired = buildFactBase(
      [
        { id: authenticated, payload: {} },
        { id: app, payload: {} },
        { id: t1, parent: app, payload: tablePayload() },
        {
          id: { ...adp, schema: null },
          payload: { privileges: ["SELECT"], grantable: [] },
        },
      ],
      [],
    );
    const p = plan(buildFactBase([], []), desired, {
      assumedRoles: ["postgres", "authenticated"],
      capability: { role: "postgres", isSuperuser: false, memberOf: [] },
    });
    expect(p.actions.map((a) => a.sql).join("\n")).toContain(
      `REVOKE ALL ON TABLE "app"."t1" FROM "authenticated"`,
    );
  });

  test("hygiene scans projected facts once, not once per created table", () => {
    const facts = spyOn(FactBase.prototype, "facts");
    const planTables = (n: number) => {
      const desired = buildFactBase(
        [
          { id: postgres, payload: {} },
          { id: authenticated, payload: {} },
          { id: app, payload: {} },
          {
            id: adp,
            parent: app,
            payload: { privileges: ["SELECT"], grantable: [] },
          },
          ...Array.from(
            { length: n },
            (_, i): Fact => ({
              id: { kind: "table", schema: "app", name: `t${i}` },
              parent: app,
              payload: tablePayload(),
            }),
          ),
        ],
        [{ from: app, to: postgres, kind: "owner" }],
      );
      facts.mockClear();
      const p = plan(buildFactBase([], []), desired, {
        assumedRoles: ["postgres", "authenticated"],
        scope: "database",
        defaultOwner: "postgres",
      });
      return {
        calls: facts.mock.calls.length,
        sql: p.actions.map((a) => a.sql).join("\n"),
      };
    };
    try {
      const one = planTables(1);
      const many = planTables(20);
      expect(many.calls).toBe(one.calls);
      expect(many.sql).toContain(
        `REVOKE ALL ON TABLE "app"."t19" FROM "authenticated"`,
      );
    } finally {
      facts.mockRestore();
    }
  });
});

// https://github.com/supabase/pg-toolbelt/issues/628: the table is CREATEd by
// the applier and then handed to another owner, so the applier's default
// privileges fire on it, not the new owner's.
describe("default-privilege hygiene keys on the creating role", () => {
  const t: StableId = { kind: "table", schema: "public", name: "t" };
  const applier: StableId = { kind: "role", name: "applier" };
  const owner: StableId = { kind: "role", name: "owner" };
  const reader: StableId = { kind: "role", name: "reader" };
  const adpOf = (role: string): Fact => ({
    id: {
      kind: "defaultPrivilege",
      role,
      schema: null,
      objtype: "r",
      grantee: "reader",
    },
    payload: { privileges: ["SELECT"], grantable: [] },
  });
  const desiredWith = (adpRole: string) =>
    buildFactBase(
      [
        schemaFact,
        { id: applier, payload: {} },
        { id: owner, payload: {} },
        { id: reader, payload: {} },
        { id: t, parent: schemaPublic, payload: tablePayload() },
        acl(t, "owner", tableOwnerDefault, tableOwnerDefault),
        adpOf(adpRole),
      ],
      [{ from: t, to: owner, kind: "owner" }],
    );
  const capability = { role: "applier", isSuperuser: true, memberOf: [] };
  const plannedSql = (adpRole: string) =>
    plan(buildFactBase([schemaFact], []), desiredWith(adpRole), {
      capability,
    })
      .actions.map((a) => a.sql)
      .join("\n");

  test("the applier's default privilege is revoked from a table created for another owner", () => {
    expect(plannedSql("applier")).toContain(
      `REVOKE ALL ON TABLE "public"."t" FROM "reader"`,
    );
  });

  test("the new owner's default privilege never fires, so nothing is revoked for it", () => {
    expect(plannedSql("owner")).not.toContain(`FROM "reader"`);
  });
});
