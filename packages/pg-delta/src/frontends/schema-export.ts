/**
 * Library frontend: build a declarative schema export (SQL files + manifest
 * metadata) from a live pool. No fs / argv / process I/O — callers write the
 * returned files themselves (see CLI `writeExportFiles`).
 */
import type { Pool } from "pg";
import type { Diagnostic } from "../core/diagnostic.ts";
import type { ExtractResult } from "../extract/extract.ts";
import { buildFactBase, retainOwnerRoleDangling } from "../core/fact.ts";
import {
  type IntegrationProfile,
  resolveProfile,
  type ResolveProfileOptions,
} from "../integrations/profile.ts";
import { flattenPolicy } from "../policy/policy.ts";
import { reconstructManagedView } from "../policy/reconstruct.ts";
import type { ManagementScope } from "../policy/view.ts";
import {
  defaultPublicSchemaGrant,
  exportSqlFiles,
  publicSchemaGrantees,
  revokedPublicSchemaGrantees,
  type ExportGrouping,
  type ExportPathStyle,
} from "./export-sql-files.ts";
import type { ExportManifest } from "./export-manifest.ts";
import type { SqlFile } from "./load-sql-files.ts";
import type { SqlFormatOptions } from "./sql-format/index.ts";

export type { ManagementScope };

export interface BuildSchemaExportOptions {
  /** Integration profile to resolve against the pool (default: caller must pass
   *  one — typically `rawProfile` or `supabaseProfile`). */
  profile: IntegrationProfile;
  /** Management scope of the export. Default: `"database"`. */
  scope?: ManagementScope;
  /** Secret redaction mode. Default: `true`. */
  redactSecrets?: boolean;
  /** Extra resolveProfile options (restrictToApplier, baselineDir, …). */
  resolveOptions?: Omit<ResolveProfileOptions, "redactSecrets">;
  layout?: "by-object" | "ordered" | "grouped";
  /** Root-segment style of the emitted paths. Default: `"flat"`
   *  (`<schema>/tables/t.sql` + `_cluster/roles.sql`); `"nested"` reproduces
   *  the historical `schemas/<schema>/…` + `cluster/…` tree. */
  pathStyle?: ExportPathStyle;
  grouping?: ExportGrouping;
  /** Pretty-print options; omit for raw renderer output. */
  format?: SqlFormatOptions;
  /** Default owner whose OWNER TO stays implicit under database scope.
   *  Exception (PG15+): schema `public` pre-exists in a fresh database, owned
   *  by `pg_database_owner`, so its OWNER TO <defaultOwner> is exported.
   *  - a role name → that role
   *  - `null` → verbose (every OWNER TO)
   *  - omit → profile defaultOwner, else `datdba` */
  defaultOwner?: string | null;
  /** Soft warnings (e.g. default-owner vs connection-role mismatch). */
  onWarning?: (message: string) => void;
}

export interface SchemaExportResult {
  files: SqlFile[];
  diagnostics: Diagnostic[];
  /** Metadata to stamp into `.pgdelta-export.json` (or pass to planSchemaFiles). */
  manifest: ExportManifest & {
    redactSecrets: boolean;
    scope: ManagementScope;
  };
  /** The profile and resolve options the export resolved, so a reload of
   *  it (`verifyExportRoundTrip`) resolves the same baseline and policy. */
  profileInputs: Pick<BuildSchemaExportOptions, "profile" | "resolveOptions">;
  /** The profile extract the export was rendered from. Pass it to
   *  `planSchemaFiles` as `targetExtract` (or to `verifyExportRoundTrip`) to
   *  skip re-extracting the same, unchanged source. */
  sourceExtract: ExtractResult;
}

/**
 * Extract, project (policy → scope), and render declarative SQL files for a
 * live database — the same pipeline as `pgdelta schema export`, without writing
 * to disk.
 */
export async function buildSchemaExport(
  pool: Pool,
  options: BuildSchemaExportOptions,
): Promise<SchemaExportResult> {
  const exportScope: ManagementScope = options.scope ?? "database";
  const redactSecrets = options.redactSecrets ?? true;
  const layout = options.layout ?? "by-object";

  const ctx = await resolveProfile(pool, options.profile, {
    ...options.resolveOptions,
    redactSecrets,
  });

  const sourceExtract = await ctx.extract(pool, { redactSecrets });
  const { factBase, diagnostics, pgVersion } = sourceExtract;

  const assumed = ctx.planOptions.policy
    ? flattenPolicy(ctx.planOptions.policy)
    : undefined;

  let resolvedDefaultOwner: string | null = null;
  if (exportScope === "database") {
    if (options.defaultOwner === null) {
      resolvedDefaultOwner = null;
    } else if (
      options.defaultOwner !== undefined &&
      options.defaultOwner !== ""
    ) {
      resolvedDefaultOwner = options.defaultOwner;
    } else {
      const profileDefault = assumed?.defaultOwner;
      if (profileDefault !== undefined) {
        resolvedDefaultOwner = profileDefault;
      } else {
        const r = await pool.query<{ owner: string }>(
          `SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = current_database()`,
        );
        resolvedDefaultOwner = r.rows[0]?.owner ?? null;
      }
    }
  }

  // reconstruct BEFORE onWarning: resolveProfile keeps the caller-owned policy
  // by reference, so a warning callback that mutates filters must not run until
  // the managed view is already sealed (pre-V1 order: resolveView then warn).
  const projection = {
    policy: ctx.planOptions.policy,
    capability: ctx.planOptions.capability,
    baseline: ctx.planOptions.baseline,
    scope: exportScope,
    ...(resolvedDefaultOwner !== null
      ? { defaultOwner: resolvedDefaultOwner }
      : {}),
  };
  let scopedView = reconstructManagedView(factBase, projection);
  /* a default grant on `public` the source lacks is revoked if the projection
     keeps it; probe without the baseline, which may hold that very grant */
  const lacking = revokedPublicSchemaGrantees(
    factBase,
    assumed?.assumedDefaultGrants,
  );
  const managed =
    lacking.length === 0
      ? []
      : publicSchemaGrantees(
          reconstructManagedView(
            buildFactBase(
              [...factBase.facts(), ...lacking.map(defaultPublicSchemaGrant)],
              [...factBase.edges],
            ),
            { ...projection, baseline: undefined },
          ),
        );
  const revokedPublicGrantees = lacking.filter((grantee) =>
    managed.includes(grantee),
  );
  /* a baseline can subtract `public` itself; the REVOKE needs it in the view */
  const publicSchema = factBase.get({ kind: "schema", name: "public" });
  if (
    publicSchema !== undefined &&
    revokedPublicGrantees.length > 0 &&
    !scopedView.has(publicSchema.id)
  ) {
    scopedView = buildFactBase(
      [...scopedView.facts(), publicSchema],
      [...scopedView.edges],
      scopedView.source,
      scopedView.referenceOnly,
      { allowDangling: retainOwnerRoleDangling },
    );
  }
  /* the owner edge to the default owner is dropped (by the scope projection,
     or by a policy excluding that role, e.g. supabase rule 7b) because the
     applier creates the object; on PG15+ `public` pre-exists in a fresh
     database, owned by pg_database_owner, so restore the edge. PG14's `public`
     belongs to the bootstrap superuser, which a non-superuser default owner
     cannot take over on load, so it stays implicit there */
  const publicOwner =
    publicSchema === undefined ||
    resolvedDefaultOwner === null ||
    Number.parseInt(pgVersion, 10) < 15
      ? undefined
      : factBase
          .outgoingEdges(publicSchema.id)
          .find(
            (e) =>
              e.kind === "owner" &&
              e.to.kind === "role" &&
              e.to.name === resolvedDefaultOwner,
          );
  let publicOwnerReattached = false;
  if (
    publicOwner !== undefined &&
    scopedView.has(publicOwner.from) &&
    !scopedView.outgoingEdges(publicOwner.from).some((e) => e.kind === "owner")
  ) {
    publicOwnerReattached = true;
    scopedView = buildFactBase(
      [...scopedView.facts()],
      [...scopedView.edges, publicOwner],
      scopedView.source,
      scopedView.referenceOnly,
      { allowDangling: retainOwnerRoleDangling },
    );
  }
  if (exportScope === "database" && resolvedDefaultOwner !== null) {
    const cu = (await pool.query<{ u: string }>(`SELECT current_user AS u`))
      .rows[0]?.u;
    if (cu !== undefined && cu !== resolvedDefaultOwner) {
      options.onWarning?.(
        `the resolved default owner "${resolvedDefaultOwner}" differs from the export ` +
          `connection role "${cu}"; ownership of its objects will be left implicit ` +
          `(no OWNER TO${publicOwnerReattached ? ", except for schema public" : ""}). ` +
          `Apply this directory connecting as "${resolvedDefaultOwner}", or re-export with ` +
          `defaultOwner "${cu}" / defaultOwner null (verbose).`,
      );
    }
  }
  const scopeAssumedRoles =
    exportScope === "database"
      ? factBase
          .facts()
          .filter((f) => f.id.kind === "role")
          .map((f) => (f.id as { name: string }).name)
      : [];
  const assumedSchemas = assumed?.assumedSchemas ?? [];
  const assumedRoles = [...(assumed?.assumedRoles ?? []), ...scopeAssumedRoles];
  const assumedDefaultGrants = assumed?.assumedDefaultGrants ?? [];

  const files = exportSqlFiles(scopedView, {
    layout,
    ...(options.pathStyle !== undefined
      ? { pathStyle: options.pathStyle }
      : {}),
    ...(options.grouping !== undefined ? { grouping: options.grouping } : {}),
    ...(options.format !== undefined ? { format: options.format } : {}),
    ...(assumedSchemas.length > 0 ? { assumedSchemas } : {}),
    ...(assumedRoles.length > 0 ? { assumedRoles } : {}),
    ...(assumedDefaultGrants.length > 0 ? { assumedDefaultGrants } : {}),
    revokedPublicGrantees,
    ...(resolvedDefaultOwner !== null
      ? { defaultOwner: resolvedDefaultOwner }
      : {}),
    ...(ctx.planOptions.intentRules !== undefined
      ? { intentRules: ctx.planOptions.intentRules }
      : {}),
    ...(options.onWarning !== undefined
      ? { onWarning: options.onWarning }
      : {}),
  });

  const exportProfileId = ctx.planOptions.profile?.id;
  const loadOrder = files.map((file) => file.name.split(/[\\/]/).join("/"));
  const manifest: SchemaExportResult["manifest"] = {
    redactSecrets,
    scope: exportScope,
    loadOrder,
    ...(exportProfileId !== undefined ? { profile: exportProfileId } : {}),
    ...(ctx.baseline !== undefined
      ? { baselineDigest: ctx.baseline.digest }
      : {}),
    ...(exportScope === "database"
      ? { defaultOwner: resolvedDefaultOwner }
      : {}),
  };

  return {
    files,
    diagnostics,
    manifest,
    profileInputs: {
      profile: options.profile,
      ...(options.resolveOptions !== undefined
        ? { resolveOptions: options.resolveOptions }
        : {}),
    },
    sourceExtract,
  };
}
