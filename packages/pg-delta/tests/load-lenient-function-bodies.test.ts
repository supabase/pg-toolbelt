/**
 * Regression coverage: a USER routine whose body fails the post-load
 * `check_function_bodies = on` re-validation must NOT be a fatal load error by
 * default. Postgres itself accepts the function under `check_function_bodies =
 * off` (which pg-delta's own apply executor emits in every plan preamble,
 * `src/plan/plan.ts`), so refusing to READ back a function pg-delta would
 * happily WRITE is an asymmetry that blocks round-tripping any real schema that
 * relies on check-off (legacy forward refs, tolerated casts, …).
 *
 * The loader now classifies a phase-2 body-validation failure three ways:
 *   1. seeded/reference-only routine, unchanged → WARNING, distinct code
 *      `invalid_seeded_routine_body` (covered in load-seeded-schema-validation).
 *   2. routine in a seeded schema but NOT an unchanged seed → FATAL, code
 *      `invalid_routine_body` (Codex #329 hardening — covered there too).
 *   3. USER routine (schema not seeded) → WARNING by default (code
 *      `invalid_routine_body`), FATAL only under `strictFunctionBodies: true`.
 *
 * Routine bodies are validated by calling the language validator on the stored
 * routine, never by replaying its DDL, so what the loading role owns or may
 * create does not matter; a routine it cannot EXECUTE is reported as
 * `routine_body_not_validated` instead. This file covers class 3 (the mission)
 * and the strict opt-in, those validation semantics, and an end-to-end
 * export → apply round-trip against a fresh database with default (lenient)
 * settings.
 *
 * Stock alpine image; Docker required.
 */
import { describe, expect, test } from "bun:test";
import pg from "pg";
import type { Diagnostic } from "../src/core/diagnostic.ts";
import type { StableId } from "../src/core/stable-id.ts";
import { extract } from "../src/extract/extract.ts";
import { exportSqlFiles } from "../src/frontends/export-sql-files.ts";
import {
  loadSqlFiles,
  ShadowLoadError,
} from "../src/frontends/load-sql-files.ts";
import { queryText } from "./apply-test-helpers.ts";
import { createTestDb, sharedCluster, type TestDb } from "./containers.ts";

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (error: unknown) => error,
  );
}

// A user-schema function that loads fine under check-off but fails strict
// re-validation (references a table that does not exist). `public` is NOT a
// seeded schema, so this is class 3.
const LEGACY_FN_SQL =
  "CREATE FUNCTION public.legacy() RETURNS int LANGUAGE sql AS 'SELECT x FROM nonexistent';";

// Enough valid user routines to span several re-validation round trips. The
// catalog query orders routines by name, so `m*` sorts after `legacy` and
// before `zz_legacy`.
const MANY_FNS_SQL = Array.from(
  { length: 450 },
  (_, i) =>
    `CREATE FUNCTION public.m${i}() RETURNS int LANGUAGE sql AS 'SELECT ${i}';`,
).join("\n");

// Many valid routines that each carry their own `SET search_path = ''`, as
// many real projects do on every function (bodies fully qualified).
const MANY_CONFIG_FNS_SQL = `CREATE TABLE public.base (a int);
${Array.from(
  { length: 450 },
  (_, i) =>
    `CREATE FUNCTION public.c${i}() RETURNS int LANGUAGE sql SET search_path = '' AS 'SELECT count(*)::int + ${i} FROM public.base';`,
).join("\n")}`;

// LEGACY_FN_SQL first, then the valid routines, then a second broken routine
// created last: sorted by name, `legacy` lands in the first validation chunk
// and `zz_legacy` in a later one.
const BROKEN_FIRST_AND_LAST_SQL = `${LEGACY_FN_SQL}
${MANY_FNS_SQL}
CREATE FUNCTION public.zz_legacy() RETURNS int LANGUAGE sql AS 'SELECT y FROM nonexistent';`;

/** Record the SQL of every query sent on each client `pool` opens from now on. */
function recordQueries(pool: pg.Pool): string[] {
  const queries: string[] = [];
  pool.on("connect", (client) => {
    const query = client.query.bind(client) as (...args: unknown[]) => unknown;
    (client as { query: unknown }).query = (...args: unknown[]) => {
      queries.push(queryText(args[0]));
      return query(...args);
    };
  });
  return queries;
}

/** The statements that called a language validator on stored routines. */
function validatorStatements(queries: string[]): string[] {
  return queries.filter((q) => /validator\(/.test(q));
}

/** The statements of the post-load validation phase: everything the loader
 *  sends between enabling `check_function_bodies` and releasing its session,
 *  restricted to what validation itself issues. */
function validationPhaseStatements(queries: string[]): string[] {
  const start = queries.findIndex((q) =>
    q.startsWith("SET check_function_bodies = on"),
  );
  const end = queries.findIndex((q, i) => i > start && q.startsWith("RESET"));
  return queries
    .slice(start + 1, end)
    .filter((q) => /^(BEGIN|ROLLBACK)|set_config|validator\(/.test(q.trim()));
}

/** A pool connected to `shadow`'s database as the non-superuser `role`. */
function loaderPoolFor(shadow: TestDb, role: string): pg.Pool {
  const pool = new pg.Pool({
    connectionString: shadow.uri.replace(
      "postgres://test:test@",
      `postgres://${role}:loader@`,
    ),
    max: 2,
  });
  pool.on("error", () => {});
  return pool;
}

describe("loadSqlFiles — lenient user-routine body validation", () => {
  test("a user routine that fails strict re-lint loads with a WARNING by default", async () => {
    const shadow = await createTestDb("lenientdefault");
    try {
      const result = await loadSqlFiles(
        [{ name: "01_fn.sql", sql: LEGACY_FN_SQL }],
        shadow.pool,
      );

      const warning = result.diagnostics.find(
        (d) => d.code === "invalid_routine_body",
      );
      expect(warning).toBeDefined();
      expect(warning?.severity).toBe("warning");
      expect(warning?.message).toContain("public.legacy:");
      expect(warning?.message).toContain("nonexistent");

      // the function is present in the loaded fact base (it was created).
      expect(
        result.factBase.has({
          kind: "function",
          schema: "public",
          name: "legacy",
          args: [],
        }),
      ).toBe(true);
    } finally {
      await shadow.drop();
    }
  }, 60_000);

  test("strictFunctionBodies: true restores the fatal gate for a user routine", async () => {
    const shadow = await createTestDb("lenientstrict");
    try {
      const err = await captureError(
        loadSqlFiles([{ name: "01_fn.sql", sql: LEGACY_FN_SQL }], shadow.pool, {
          strictFunctionBodies: true,
        }),
      );
      expect(err).toBeInstanceOf(ShadowLoadError);
      const detail = (err as ShadowLoadError).details.find(
        (d) => d.code === "invalid_routine_body",
      );
      expect(detail).toBeDefined();
      expect(detail?.severity).toBe("error");
      expect(detail?.message).toContain("public.legacy:");
    } finally {
      await shadow.drop();
    }
  }, 60_000);

  test("re-validation sends many routines in a few round trips", async () => {
    const shadow = await createTestDb("revalbatch");
    const queries = recordQueries(shadow.pool);
    try {
      const result = await loadSqlFiles(
        [{ name: "01_fns.sql", sql: MANY_FNS_SQL }],
        shadow.pool,
      );
      expect(
        result.diagnostics.filter((d) => d.code === "invalid_routine_body"),
      ).toEqual([]);
      expect(validatorStatements(queries).length).toBeGreaterThan(0);
      expect(validatorStatements(queries).length).toBeLessThan(10);
    } finally {
      await shadow.drop();
    }

    // Routines carrying their own SET clause are batched too, not validated one
    // by one in a transaction each.
    const configShadow = await createTestDb("revalbatchconfig");
    const configQueries = recordQueries(configShadow.pool);
    try {
      const result = await loadSqlFiles(
        [{ name: "01_fns.sql", sql: MANY_CONFIG_FNS_SQL }],
        configShadow.pool,
      );
      expect(
        result.diagnostics.filter((d) => d.code.includes("routine_body")),
      ).toEqual([]);
      expect(validationPhaseStatements(configQueries).length).toBeGreaterThan(
        0,
      );
      expect(validationPhaseStatements(configQueries).length).toBeLessThan(20);
    } finally {
      await configShadow.drop();
    }
  }, 60_000);

  test("a valid routine the loading role does not own costs no diagnostic and no extra round trips", async () => {
    const shadow = await createTestDb("revalunowned");
    const owner = `reval_owner_${shadow.name}`;
    const loader = `reval_loader_${shadow.name}`;
    // Like a Supabase shadow's platform routines: created before the load and
    // owned by a role the (non-superuser) loading role is not a member of.
    await shadow.pool.query(
      `CREATE ROLE "${owner}";
       CREATE ROLE "${loader}" LOGIN PASSWORD 'loader' NOSUPERUSER;
       GRANT ALL ON DATABASE "${shadow.name}" TO "${loader}";
       GRANT ALL ON SCHEMA public TO "${loader}";
       CREATE FUNCTION public.platform_fn() RETURNS int LANGUAGE sql AS 'SELECT 1';
       ALTER FUNCTION public.platform_fn() OWNER TO "${owner}";`,
    );
    const loaderPool = loaderPoolFor(shadow, loader);
    const queries = recordQueries(loaderPool);
    try {
      const result = await loadSqlFiles(
        [{ name: "01_fns.sql", sql: MANY_FNS_SQL }],
        loaderPool,
      );
      expect(
        result.diagnostics.filter((d) => d.code.includes("routine_body")),
      ).toEqual([]);
      expect(validatorStatements(queries).length).toBeLessThan(10);
    } finally {
      await loaderPool.end();
      await shadow.drop();
      await shadow.cluster.adminPool.query(
        `DROP ROLE IF EXISTS "${loader}"; DROP ROLE IF EXISTS "${owner}";`,
      );
    }
  }, 60_000);

  test("a valid routine in a schema the loading role cannot create in is not reported", async () => {
    const shadow = await createTestDb("revalnocreate");
    const loader = `reval_loader_${shadow.name}`;
    await shadow.pool.query(
      `CREATE ROLE "${loader}" LOGIN PASSWORD 'loader' NOSUPERUSER;
       GRANT ALL ON DATABASE "${shadow.name}" TO "${loader}";
       REVOKE CREATE ON SCHEMA public FROM PUBLIC;
       GRANT USAGE ON SCHEMA public TO "${loader}";
       CREATE FUNCTION public.owned_fn() RETURNS int LANGUAGE sql AS 'SELECT 1';
       ALTER FUNCTION public.owned_fn() OWNER TO "${loader}";`,
    );
    const loaderPool = loaderPoolFor(shadow, loader);
    try {
      const result = await loadSqlFiles(
        [{ name: "01_app.sql", sql: "CREATE SCHEMA app;" }],
        loaderPool,
      );
      expect(
        result.diagnostics.filter((d) => d.code.includes("routine_body")),
      ).toEqual([]);
    } finally {
      await loaderPool.end();
      await shadow.drop();
      await shadow.cluster.adminPool.query(`DROP ROLE IF EXISTS "${loader}"`);
    }
  }, 60_000);

  test("a routine's own SET search_path applies while it is validated and never leaks into the session", async () => {
    const shadow = await createTestDb("revalproconfig");
    const sql = `CREATE SCHEMA s;
CREATE TABLE s.t (a int);
CREATE FUNCTION s.ok() RETURNS int LANGUAGE sql SET search_path = s AS 'SELECT a FROM t LIMIT 1';
CREATE FUNCTION s.bad() RETURNS int LANGUAGE sql SET search_path = s AS 'SELECT a FROM missing';`;
    const pool = new pg.Pool({ connectionString: shadow.uri, max: 1 });
    pool.on("error", () => {});
    try {
      const before = (await pool.query(`SHOW search_path`)).rows[0];
      const result = await loadSqlFiles([{ name: "01_s.sql", sql }], pool);
      expect(
        result.diagnostics
          .filter((d) => d.code === "invalid_routine_body")
          .map((d) => d.message),
      ).toEqual(['s.bad: relation "missing" does not exist']);
      expect((await pool.query(`SHOW search_path`)).rows[0]).toEqual(before);
    } finally {
      await pool.end();
      await shadow.drop();
    }
  }, 60_000);

  describe("a routine the loading role cannot execute", () => {
    async function withSecretRoutine<T>(
      run: (loaderPool: pg.Pool) => Promise<T>,
    ): Promise<T> {
      const shadow = await createTestDb("revalsecret");
      const loader = `reval_loader_${shadow.name}`;
      await shadow.pool.query(
        `CREATE ROLE "${loader}" LOGIN PASSWORD 'loader' NOSUPERUSER;
         GRANT ALL ON DATABASE "${shadow.name}" TO "${loader}";
         GRANT ALL ON SCHEMA public TO "${loader}";
         CREATE FUNCTION public.secret_fn() RETURNS int LANGUAGE sql AS 'SELECT 1';
         REVOKE EXECUTE ON FUNCTION public.secret_fn() FROM PUBLIC;`,
      );
      const loaderPool = loaderPoolFor(shadow, loader);
      try {
        return await run(loaderPool);
      } finally {
        await loaderPool.end();
        await shadow.drop();
        await shadow.cluster.adminPool.query(`DROP ROLE IF EXISTS "${loader}"`);
      }
    }
    const files = [{ name: "01_app.sql", sql: "CREATE SCHEMA app;" }];
    const subject: StableId = {
      kind: "function",
      schema: "public",
      name: "secret_fn",
      args: [],
    };

    test("is reported as not validated, a warning by default", async () => {
      await withSecretRoutine(async (loaderPool) => {
        const result = await loadSqlFiles(files, loaderPool);
        const notValidated = result.diagnostics.filter(
          (d) => d.code === "routine_body_not_validated",
        );
        expect(notValidated).toHaveLength(1);
        expect(notValidated[0]?.severity).toBe("warning");
        expect(notValidated[0]?.subject).toEqual(subject);
        expect(notValidated[0]?.message).toStartWith("public.secret_fn:");
        expect(notValidated[0]?.context?.["sqlstate"]).toBe("42501");
        expect(
          result.diagnostics.filter((d) => d.code === "invalid_routine_body"),
        ).toEqual([]);
      });
    }, 60_000);

    test("is an error under strictFunctionBodies", async () => {
      await withSecretRoutine(async (loaderPool) => {
        const err = await captureError(
          loadSqlFiles(files, loaderPool, { strictFunctionBodies: true }),
        );
        expect(err).toBeInstanceOf(ShadowLoadError);
        expect((err as ShadowLoadError).message).toBe(
          "1 routine body could not be validated",
        );
        const detail = (err as ShadowLoadError).details[0];
        expect(detail?.code).toBe("routine_body_not_validated");
        expect(detail?.severity).toBe("error");
        expect(detail?.subject).toEqual(subject);
        expect(detail?.context?.["sqlstate"]).toBe("42501");
      });
    }, 60_000);
  });

  test("a routine in a seeded schema that cannot be validated fails the load even without strict mode", async () => {
    const shadow = await createTestDb("revalseeded");
    const loader = `reval_loader_${shadow.name}`;
    await shadow.pool.query(
      `CREATE ROLE "${loader}" LOGIN PASSWORD 'loader' NOSUPERUSER;
       GRANT ALL ON DATABASE "${shadow.name}" TO "${loader}";
       GRANT ALL ON SCHEMA public TO "${loader}";
       CREATE SCHEMA platform;
       GRANT ALL ON SCHEMA platform TO "${loader}";
       CREATE FUNCTION platform.secret_fn() RETURNS int LANGUAGE sql AS 'SELECT 1';
       REVOKE EXECUTE ON FUNCTION platform.secret_fn() FROM PUBLIC;`,
    );
    const loaderPool = loaderPoolFor(shadow, loader);
    try {
      // Empty seed set: the routine is not an unchanged seed.
      const err = await captureError(
        loadSqlFiles(
          [{ name: "01_app.sql", sql: "CREATE SCHEMA app;" }],
          loaderPool,
          { seededSchemas: ["platform"], seededRoutines: new Map() },
        ),
      );
      expect(err).toBeInstanceOf(ShadowLoadError);
      const detail = (err as ShadowLoadError).details.find(
        (d) => d.code === "routine_body_not_validated",
      );
      expect(detail?.severity).toBe("error");
      expect(detail?.message).toStartWith("platform.secret_fn:");
    } finally {
      await loaderPool.end();
      await shadow.drop();
      await shadow.cluster.adminPool.query(`DROP ROLE IF EXISTS "${loader}"`);
    }
  }, 60_000);

  test("a SECURITY DEFINER routine whose body needs access only its owner has is not validated, not invalid", async () => {
    const shadow = await createTestDb("revaldefiner");
    const owner = `reval_owner_${shadow.name}`;
    const loader = `reval_loader_${shadow.name}`;
    // The owner alone may use `priv`; parse analysis checks schema USAGE as the
    // loading role, so the body cannot be checked from here.
    await shadow.pool.query(
      `CREATE ROLE "${owner}";
       CREATE ROLE "${loader}" LOGIN PASSWORD 'loader' NOSUPERUSER;
       GRANT ALL ON DATABASE "${shadow.name}" TO "${loader}";
       GRANT ALL ON SCHEMA public TO "${loader}";
       CREATE SCHEMA priv;
       CREATE TABLE priv.t (a int);
       ALTER SCHEMA priv OWNER TO "${owner}";
       ALTER TABLE priv.t OWNER TO "${owner}";
       CREATE FUNCTION public.definer_fn() RETURNS int LANGUAGE sql SECURITY DEFINER
         AS 'SELECT count(*)::int FROM priv.t';
       ALTER FUNCTION public.definer_fn() OWNER TO "${owner}";`,
    );
    const loaderPool = loaderPoolFor(shadow, loader);
    try {
      const result = await loadSqlFiles(
        [{ name: "01_app.sql", sql: "CREATE SCHEMA app;" }],
        loaderPool,
        { mode: "isolatedCluster", assumedSchemas: ["priv"] },
      );
      const notValidated = result.diagnostics.filter(
        (d) => d.code === "routine_body_not_validated",
      );
      expect(notValidated).toHaveLength(1);
      expect(notValidated[0]?.severity).toBe("warning");
      expect(notValidated[0]?.context?.["sqlstate"]).toBe("42501");
      expect(notValidated[0]?.subject).toEqual({
        kind: "function",
        schema: "public",
        name: "definer_fn",
        args: [],
      });
      expect(
        result.diagnostics.filter((d) => d.code === "invalid_routine_body"),
      ).toEqual([]);
    } finally {
      await loaderPool.end();
      await shadow.drop();
      await shadow.cluster.adminPool.query(
        `DROP ROLE IF EXISTS "${loader}"; DROP ROLE IF EXISTS "${owner}";`,
      );
    }
  }, 60_000);

  test("a foreign-owned SECURITY DEFINER routine whose SET search_path hides a schema only its owner can use is not validated, not invalid", async () => {
    const shadow = await createTestDb("revaldefsp");
    const owner = `reval_owner_${shadow.name}`;
    const loader = `reval_loader_${shadow.name}`;
    // Postgres drops `priv` from the loader's search_path (no USAGE), so the
    // validator says 42P01 for `t`: a privilege artifact, not a bad body.
    await shadow.pool.query(
      `CREATE ROLE "${owner}";
       CREATE ROLE "${loader}" LOGIN PASSWORD 'loader' NOSUPERUSER;
       GRANT ALL ON DATABASE "${shadow.name}" TO "${loader}";
       GRANT ALL ON SCHEMA public TO "${loader}";
       CREATE SCHEMA priv;
       CREATE TABLE priv.t (a int);
       ALTER SCHEMA priv OWNER TO "${owner}";
       ALTER TABLE priv.t OWNER TO "${owner}";
       CREATE FUNCTION public.definer_sp_fn() RETURNS int LANGUAGE sql SECURITY DEFINER
         SET search_path = priv
         AS 'SELECT count(*)::int FROM t';
       ALTER FUNCTION public.definer_sp_fn() OWNER TO "${owner}";`,
    );
    const loaderPool = loaderPoolFor(shadow, loader);
    try {
      const result = await loadSqlFiles(
        [{ name: "01_app.sql", sql: "CREATE SCHEMA app;" }],
        loaderPool,
        { mode: "isolatedCluster", assumedSchemas: ["priv"] },
      );
      const notValidated = result.diagnostics.filter(
        (d) => d.code === "routine_body_not_validated",
      );
      expect(notValidated).toHaveLength(1);
      expect(notValidated[0]?.severity).toBe("warning");
      expect(notValidated[0]?.context?.["sqlstate"]).toBe("42P01");
      expect(notValidated[0]?.subject).toEqual({
        kind: "function",
        schema: "public",
        name: "definer_sp_fn",
        args: [],
      });
      expect(
        result.diagnostics.filter((d) => d.code === "invalid_routine_body"),
      ).toEqual([]);
    } finally {
      await loaderPool.end();
      await shadow.drop();
      await shadow.cluster.adminPool.query(
        `DROP ROLE IF EXISTS "${loader}"; DROP ROLE IF EXISTS "${owner}";`,
      );
    }
  }, 60_000);

  test("a broken sql-standard body is reported with its subject, SQLSTATE and message in lenient and strict mode", async () => {
    const sql = `CREATE TABLE public.t (a int, b text);
CREATE FUNCTION public.f() RETURNS SETOF public.t LANGUAGE sql STABLE
BEGIN ATOMIC SELECT t.b, t.a FROM public.t; END;`;
    const shadow = await createTestDb("revalsetof");
    try {
      const result = await loadSqlFiles([{ name: "01.sql", sql }], shadow.pool);
      const warning = result.diagnostics.find(
        (d) => d.code === "invalid_routine_body",
      );
      expect(warning?.severity).toBe("warning");
      expect(warning?.subject).toEqual({
        kind: "function",
        schema: "public",
        name: "f",
        args: [],
      });
      expect(warning?.message).toStartWith("public.f: ");
      expect(warning?.context?.["sqlstate"]).toBe("42P13");

      const strict = await createTestDb("revalsetofstrict");
      try {
        const err = await captureError(
          loadSqlFiles([{ name: "01.sql", sql }], strict.pool, {
            strictFunctionBodies: true,
          }),
        );
        expect(err).toBeInstanceOf(ShadowLoadError);
        expect((err as ShadowLoadError).details).toEqual([
          { ...(warning as Diagnostic), severity: "error" },
        ]);
      } finally {
        await strict.drop();
      }
    } finally {
      await shadow.drop();
    }
  }, 60_000);

  test("exactly the broken overload is reported", async () => {
    const shadow = await createTestDb("revaloverload");
    try {
      const result = await loadSqlFiles(
        [
          {
            name: "01.sql",
            sql: `CREATE FUNCTION public.o(a int) RETURNS int LANGUAGE sql AS 'SELECT a';
CREATE FUNCTION public.o(a text) RETURNS int LANGUAGE sql AS 'SELECT x FROM nonexistent';`,
          },
        ],
        shadow.pool,
      );
      const diagnostics = result.diagnostics.filter(
        (d) => d.code === "invalid_routine_body",
      );
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]?.subject).toEqual({
        kind: "function",
        schema: "public",
        name: "o",
        args: ["text"],
      });
    } finally {
      await shadow.drop();
    }
  }, 60_000);

  test("a connection lost during validation fails the load instead of becoming a diagnostic", async () => {
    const shadow = await createTestDb("revalconnlost");
    const pool = new pg.Pool({ connectionString: shadow.uri, max: 1 });
    pool.on("error", () => {});
    const terminated: boolean[] = [];
    let validatorAttempts = 0;
    pool.on("connect", (client) => {
      client.on("error", () => {});
      const query = client.query.bind(client) as (
        ...args: unknown[]
      ) => unknown;
      (client as { query: unknown }).query = async (...args: unknown[]) => {
        if (/validator\(/.test(queryText(args[0]))) {
          validatorAttempts++;
          // Kill exactly this loader session, from the control pool.
          const { pid } = (
            (await query(`SELECT pg_backend_pid() AS pid`)) as {
              rows: { pid: number }[];
            }
          ).rows[0] as { pid: number };
          const res = await shadow.pool.query(
            `SELECT pg_terminate_backend($1) AS ok`,
            [pid],
          );
          terminated.push((res.rows[0] as { ok: boolean }).ok);
        }
        return query(...args);
      };
    });
    try {
      const err = await captureError(
        loadSqlFiles([{ name: "01_fn.sql", sql: LEGACY_FN_SQL }], pool),
      );
      expect(terminated).toEqual([true]);
      expect(validatorAttempts).toBe(1);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(ShadowLoadError);
      expect((err as { details?: unknown }).details).toBeUndefined();
    } finally {
      await pool.end().catch(() => {});
      await shadow.drop();
    }
  }, 60_000);

  test("a forward reference resolved by a later file passes validation", async () => {
    const shadow = await createTestDb("revalforward");
    try {
      const result = await loadSqlFiles(
        [
          {
            name: "01_fn.sql",
            sql: "CREATE FUNCTION public.f() RETURNS int LANGUAGE sql AS 'SELECT count(*)::int FROM public.later';",
          },
          { name: "02_table.sql", sql: "CREATE TABLE public.later (a int);" },
        ],
        shadow.pool,
      );
      expect(
        result.diagnostics.filter((d) => d.code.includes("routine_body")),
      ).toEqual([]);
    } finally {
      await shadow.drop();
    }
  }, 60_000);

  test("routines of an assumed schema that was not seeded are not validated, user routines still are", async () => {
    const shadow = await createTestDb("revalassumed");
    // A pre-provisioned platform schema holding a broken routine, created
    // before the load with body checks off.
    await shadow.pool.query(
      `CREATE SCHEMA plat;
       SET check_function_bodies = off;
       CREATE FUNCTION plat.broken() RETURNS int LANGUAGE sql AS 'SELECT x FROM nonexistent';
       RESET check_function_bodies;`,
    );
    try {
      const result = await loadSqlFiles(
        [
          {
            name: "01_fn.sql",
            sql: "CREATE FUNCTION public.user_broken() RETURNS int LANGUAGE sql AS 'SELECT x FROM nonexistent';",
          },
        ],
        shadow.pool,
        { mode: "isolatedCluster", assumedSchemas: ["plat"] },
      );
      expect(
        result.diagnostics
          .filter((d) => d.code.includes("routine_body"))
          .map((d) => d.message.split(":")[0]),
      ).toEqual(["public.user_broken"]);
    } finally {
      await shadow.drop();
    }
  }, 60_000);

  test("strict: broken routines in the first and a later round trip are each attributed", async () => {
    const shadow = await createTestDb("revalstrictlate");
    try {
      const err = await captureError(
        loadSqlFiles(
          [{ name: "01_fns.sql", sql: BROKEN_FIRST_AND_LAST_SQL }],
          shadow.pool,
          { strictFunctionBodies: true },
        ),
      );
      expect(err).toBeInstanceOf(ShadowLoadError);
      expect((err as ShadowLoadError).message).toMatchInlineSnapshot(
        `"2 routine bodies failed validation"`,
      );
      expect((err as ShadowLoadError).details).toMatchInlineSnapshot(`
        [
          {
            "code": "invalid_routine_body",
            "context": {
              "sqlstate": "42P01",
            },
            "message": "public.legacy: relation "nonexistent" does not exist",
            "severity": "error",
            "subject": {
              "args": [],
              "kind": "function",
              "name": "legacy",
              "schema": "public",
            },
          },
          {
            "code": "invalid_routine_body",
            "context": {
              "sqlstate": "42P01",
            },
            "message": "public.zz_legacy: relation "nonexistent" does not exist",
            "severity": "error",
            "subject": {
              "args": [],
              "kind": "function",
              "name": "zz_legacy",
              "schema": "public",
            },
          },
        ]
      `);
    } finally {
      await shadow.drop();
    }
  }, 60_000);

  test("export → load round-trip of a check-off function succeeds with default (lenient) settings and preserves the def", async () => {
    const cluster = await sharedCluster();
    const src = await cluster.createDb("lenient_rt_src");
    const shadow = await cluster.createDb("lenient_rt_shadow");
    try {
      // Author a function on the SOURCE the way Postgres allows it: with
      // check_function_bodies OFF, so a body that fails strict re-validation is
      // accepted. Extraction just reads catalogs, so the source captures fine.
      await src.pool.query(
        `SET check_function_bodies = off;
         CREATE FUNCTION public.legacy() RETURNS int LANGUAGE sql AS 'SELECT x FROM nonexistent';`,
      );
      const srcExtract = await extract(src.pool);
      const fb = srcExtract.factBase;
      const srcDef = (
        await src.pool.query(
          `SELECT pg_get_functiondef('public.legacy()'::regprocedure) AS def`,
        )
      ).rows[0] as { def: string };

      // export → apply against a FRESH database with DEFAULT (lenient) settings.
      const files = exportSqlFiles(fb, { layout: "by-object" }).filter(
        (f) => !/cluster[_/]roles/.test(f.name),
      );
      const loaded = await loadSqlFiles(files, shadow.pool);

      // fidelity: the loaded fact base hash-matches the source, AND the target's
      // re-extracted function definition is byte-identical.
      expect(loaded.factBase.rootHash).toBe(fb.rootHash);
      const targetDef = (
        await shadow.pool.query(
          `SELECT pg_get_functiondef('public.legacy()'::regprocedure) AS def`,
        )
      ).rows[0] as { def: string };
      expect(targetDef.def).toBe(srcDef.def);
    } finally {
      await Promise.all([src.drop(), shadow.drop()]);
    }
  }, 120_000);
});
