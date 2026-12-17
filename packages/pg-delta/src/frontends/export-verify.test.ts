import { describe, expect, test } from "bun:test";
import { renderExportRoundTripWarning } from "./export-verify.ts";

describe("renderExportRoundTripWarning", () => {
  test("a mismatch lists the differences and asks for the defining files", () => {
    const text = renderExportRoundTripWarning(
      {
        status: "mismatch",
        ok: false,
        differences: [
          {
            id: {
              kind: "defaultPrivilege",
              role: "postgres",
              schema: "public",
              objtype: "r",
              grantee: "anon",
            },
            kind: "defaultPrivilege",
            verbs: ["drop"],
            changes: [],
          },
        ],
        driftDiagnostics: [],
      },
      {
        filesLabel: "supabase/schemas/",
        versionHint: "`supabase --version`",
        skipHint: "Skip this check: --no-verify",
      },
    );
    expect(text).toMatchInlineSnapshot(`
      "Warning: the exported schema does not reproduce your database (pg-delta export bug).
      Reloading supabase/schemas/ into a fresh shadow produced 1 difference(s):
        defaultPrivilege  postgres.public.r.anon  (missing after reload)
      Your database was not changed, but supabase/schemas/ may produce an unexpected migration on the next plan.

      Help us fix it: open an issue at
        https://github.com/supabase/pg-toolbelt/issues/new?labels=export-roundtrip
      with this output and \`supabase --version\`, and attach the files
      in supabase/schemas/ that define these objects, after removing anything sensitive.
      Skip this check: --no-verify"
    `);
  });

  test("a skipped check is one notice line", () => {
    expect(
      renderExportRoundTripWarning({
        status: "skipped",
        ok: false,
        differences: [],
        skipped: {
          code: "shadow_precheck",
          reason: "the shadow cannot run pg_cron",
        },
        driftDiagnostics: [],
      }),
    ).toBe(
      "Note: export round-trip check skipped: the shadow cannot run pg_cron",
    );
  });
});
