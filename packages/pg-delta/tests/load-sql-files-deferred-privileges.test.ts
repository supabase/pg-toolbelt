/**
 * `deferredFiles`: privilege units held back until every other file applied,
 * released early only when the load stalls.
 */
import { describe, expect, test } from "bun:test";
import { loadSqlFiles } from "../src/frontends/load-sql-files.ts";
import { createTestDb } from "./containers.ts";

const suffix = () => Math.random().toString(36).slice(2, 8);

async function ensureRole(
  pool: { query: (sql: string) => Promise<unknown> },
  role: string,
) {
  await pool.query(
    `DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role}; END IF; END $$;`,
  );
}

describe("loadSqlFiles — deferredFiles", () => {
  test("deferred grant applies after a file that failed in round 1 converges", async () => {
    const shadow = await createTestDb("dfr_conv");
    const role = `dfr_role_${suffix()}`;
    try {
      await ensureRole(shadow.pool, role);
      const files = [
        { name: "00_t.sql", sql: "create table s.t(id int);" },
        { name: "01_schema.sql", sql: "create schema s;" },
      ];
      const deferredFiles = [
        {
          name: "99_grants.sql#0",
          sql: `grant select on all tables in schema s to ${role};`,
        },
      ];

      await loadSqlFiles(files, shadow.pool, {
        connectionReuse: "keep",
        deferredFiles,
      });

      const { rows } = await shadow.pool.query(
        `select has_table_privilege($1, 's.t', 'SELECT') as ok`,
        [role],
      );
      expect(rows[0]?.ok).toBe(true);
    } finally {
      await shadow.drop();
    }
  }, 60_000);

  test("deferred grant is released when the load stalls on a file that needs it", async () => {
    const shadow = await createTestDb("dfr_stall");
    const role = `dfr_role_${suffix()}`;
    try {
      await ensureRole(shadow.pool, role);
      const files = [
        { name: "00_schema.sql", sql: "create schema s;" },
        {
          name: "01_needs_grant.sql",
          sql: `set local role ${role};\ncreate table s.t2(id int);`,
        },
      ];
      const deferredFiles = [
        {
          name: "99_grants.sql#0",
          sql: `grant usage, create on schema s to ${role};`,
        },
      ];

      await loadSqlFiles(files, shadow.pool, {
        connectionReuse: "keep",
        deferredFiles,
      });

      const { rows } = await shadow.pool.query(
        `select to_regclass('s.t2') is not null as present`,
      );
      expect(rows[0]?.present).toBe(true);
    } finally {
      await shadow.drop();
    }
  }, 60_000);

  test("deferred revoke runs after a later file's bulk grant", async () => {
    const shadow = await createTestDb("dfr_order");
    const role = `dfr_role_${suffix()}`;
    try {
      await ensureRole(shadow.pool, role);
      const files = [
        {
          name: "00_fn.sql",
          sql: "create function public.secret() returns int language sql as 'select 1';",
        },
        {
          name: "01_bulk.sql",
          sql: `grant execute on all functions in schema public to ${role};`,
        },
      ];
      const deferredFiles = [
        {
          name: "00_fn.sql#1",
          sql: `revoke all on function public.secret() from public, ${role};`,
        },
      ];

      await loadSqlFiles(files, shadow.pool, {
        connectionReuse: "keep",
        deferredFiles,
      });

      const { rows } = await shadow.pool.query(
        `select has_function_privilege($1, 'public.secret()', 'EXECUTE') as ok`,
        [role],
      );
      expect(rows[0]?.ok).toBe(false);
    } finally {
      await shadow.drop();
    }
  }, 60_000);

  test("a flagged bulk grant is not released ahead of the files it covers", async () => {
    const shadow = await createTestDb("dfr_bulk");
    const owner = `dfr_owner_${suffix()}`;
    const reader = `dfr_reader_${suffix()}`;
    try {
      await ensureRole(shadow.pool, owner);
      await ensureRole(shadow.pool, reader);
      const files = [
        { name: "00_schema.sql", sql: "create schema s;" },
        {
          name: "02_table.sql",
          sql: `set local role ${owner};\ncreate table s.t(id int);`,
        },
      ];
      const deferredFiles = [
        {
          name: "01_grants.sql#0",
          sql: `grant create on schema s to ${owner};`,
        },
        {
          name: "03_grants.sql#0",
          sql: `grant select on all tables in schema s to ${reader};`,
          holdUntilLoaded: true,
        },
      ];

      await loadSqlFiles(files, shadow.pool, {
        connectionReuse: "keep",
        deferredFiles,
      });

      const { rows } = await shadow.pool.query(
        `select has_table_privilege($1, 's.t', 'select') as ok`,
        [reader],
      );
      expect(rows[0]?.ok).toBe(true);
    } finally {
      await shadow.drop();
    }
  }, 60_000);
});
