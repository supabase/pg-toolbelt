/**
 * DROP EXTENSION is destructive iff the extension owns a data-bearing persisted
 * member (table / materialized view): dropping it cascades to those members and
 * destroys their rows, yet the members are projected out of the diff (kept
 * reference-only) so nothing else raises the destructive flag. The drop rule
 * derives it from the member closure (src/plan/rules/schemas.ts). Docker
 * required (two real extracts prove the whole chain: the extractor emits the
 * `memberOfExtension` edge → resolveView keeps the member reference-only → the
 * drop rule flags data-loss).
 *
 * An extension whose members are only functions/types (citext) stays
 * non-destructive — the companion case that keeps the flag from over-firing.
 * So does relocating one: the column retype onto the moved type keeps it,
 * while a retype between two same-named member types in other schemas, or
 * between arrays whose generated names match, does not.
 */
import { describe, expect, test } from "bun:test";
import { extract } from "../src/extract/extract.ts";
import { plan } from "../src/plan/plan.ts";
import { createTestDb } from "./containers.ts";

describe("DROP EXTENSION data-loss (member closure, live extract)", () => {
  test("data-bearing extension member → destructive; functions-only → not", async () => {
    const source = await createTestDb("ext_drop_src");
    const desired = await createTestDb("ext_drop_dst");
    try {
      // hstore owns a user table with rows (added via ALTER EXTENSION … ADD
      // TABLE — the same pg_depend deptype 'e' membership a control file records);
      // citext owns only a type + functions.
      await source.pool.query("CREATE EXTENSION hstore");
      await source.pool.query("CREATE EXTENSION citext");
      await source.pool.query(
        "CREATE TABLE public.ext_data (id integer PRIMARY KEY)",
      );
      await source.pool.query("INSERT INTO public.ext_data VALUES (1), (2)");
      await source.pool.query(
        "ALTER EXTENSION hstore ADD TABLE public.ext_data",
      );

      const sourceFb = (await extract(source.pool)).factBase;
      const desiredFb = (await extract(desired.pool)).factBase;

      // desired has neither extension → the plan drops both.
      const thePlan = plan(sourceFb, desiredFb);

      const hstoreDrop = thePlan.actions.find(
        (a) => a.verb === "drop" && /DROP EXTENSION "hstore"/.test(a.sql),
      );
      const citextDrop = thePlan.actions.find(
        (a) => a.verb === "drop" && /DROP EXTENSION "citext"/.test(a.sql),
      );

      expect(hstoreDrop).toBeDefined();
      expect(citextDrop).toBeDefined();
      // owns a data-bearing member table → destructive
      expect(hstoreDrop!.dataLoss).toBe("destructive");
      expect(hstoreDrop!.destroys).toContainEqual({
        kind: "table",
        schema: "public",
        name: "ext_data",
      });
      // functions/type only → not destructive
      expect(citextDrop!.dataLoss).toBe("none");
      // the aggregate safety report reflects exactly the one destructive drop
      expect(thePlan.safetyReport.destructiveActions).toBe(1);
    } finally {
      await source.drop();
      await desired.drop();
    }
  }, 60_000);

  test("relocating an extension keeps a column of its type non-destructive", async () => {
    const source = await createTestDb("ext_reloc_src");
    const desired = await createTestDb("ext_reloc_dst");
    try {
      // A member domain over an array moves with the extension too.
      const setup = (schema: string) => `CREATE SCHEMA IF NOT EXISTS extensions;
        CREATE EXTENSION citext SCHEMA ${schema};
        CREATE DOMAIN ${schema}.tags AS text[];
        ALTER EXTENSION citext ADD DOMAIN ${schema}.tags;
        CREATE TABLE public.t (v ${schema}.citext, w ${schema}.tags)`;
      await source.pool.query(setup("public"));
      await desired.pool.query(setup("extensions"));

      const thePlan = plan(
        (await extract(source.pool)).factBase,
        (await extract(desired.pool)).factBase,
      );

      expect(thePlan.actions.some((a) => /SET SCHEMA/.test(a.sql))).toBe(true);
      const retypes = thePlan.actions.filter((a) => / TYPE /.test(a.sql));
      expect(retypes.map((a) => a.dataLoss)).toEqual(["none", "none"]);
      expect(thePlan.safetyReport.destructiveActions).toBe(0);
    } finally {
      await source.drop();
      await desired.drop();
    }
  }, 60_000);

  test("same-named extension member types in other schemas are not one type", async () => {
    const source = await createTestDb("ext_same_src");
    const desired = await createTestDb("ext_same_dst");
    const members = `CREATE EXTENSION hstore;
      CREATE SCHEMA wide; CREATE SCHEMA narrow;
      CREATE DOMAIN wide.amount AS numeric(10,2);
      CREATE DOMAIN narrow.amount AS numeric(10,0);
      ALTER EXTENSION hstore ADD DOMAIN wide.amount;
      ALTER EXTENSION hstore ADD DOMAIN narrow.amount;
      CREATE DOMAIN pg_catalog."hstore.amount" AS numeric(10,2);
      CREATE DOMAIN public.amount AS numeric(10,0);
      ALTER EXTENSION hstore ADD DOMAIN public.amount;`;
    try {
      await source.pool.query(
        `${members} CREATE TABLE public.t (v wide.amount, u pg_catalog."hstore.amount")`,
      );
      await desired.pool.query(
        `${members} CREATE TABLE public.t (v narrow.amount, u public.amount)`,
      );

      const thePlan = plan(
        (await extract(source.pool)).factBase,
        (await extract(desired.pool)).factBase,
      );

      // neither a member outside hstore's schema nor a user domain in
      // pg_catalog shares a key with an hstore member
      expect(thePlan.safetyReport.destructiveActions).toBe(2);
    } finally {
      await source.drop();
      await desired.drop();
    }
  }, 60_000);

  test("an extension array type is keyed by its element, not its generated name", async () => {
    const source = await createTestDb("ext_arr_src");
    const desired = await createTestDb("ext_arr_dst");
    // Created in opposite orders, amount[] (source) and amount_1[] (desired)
    // both get the generated array name _amount_1.
    const members = (first: string, second: string) => `CREATE EXTENSION hstore;
      CREATE DOMAIN _amount AS integer;
      CREATE DOMAIN ${first}; CREATE DOMAIN ${second};
      ALTER EXTENSION hstore ADD DOMAIN amount;
      ALTER EXTENSION hstore ADD DOMAIN amount_1;`;
    const wide = "amount AS numeric(10,2)";
    const narrow = "amount_1 AS numeric(10,0)";
    try {
      await source.pool.query(
        `${members(wide, narrow)} CREATE TABLE public.t (v amount[])`,
      );
      await desired.pool.query(
        `${members(narrow, wide)} CREATE TABLE public.t (v amount_1[])`,
      );

      const thePlan = plan(
        (await extract(source.pool)).factBase,
        (await extract(desired.pool)).factBase,
      );

      expect(thePlan.actions.find((a) => / TYPE /.test(a.sql))?.dataLoss).toBe(
        "destructive",
      );
    } finally {
      await source.drop();
      await desired.drop();
    }
  }, 60_000);
});
