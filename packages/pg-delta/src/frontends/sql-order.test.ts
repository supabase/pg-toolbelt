/**
 * Unit tests for the statement-reordering assist (`orderForShadow`).
 *
 * The assist is advisory: it splits the user's SQL files into one-statement
 * units and topologically pre-sorts them so the parser-free shadow loader
 * ([`load-sql-files.ts`](./load-sql-files.ts)) converges in fewer rounds. It is
 * NEVER trusted for correctness — Postgres elaborates the shadow (principle P1)
 * — so the only hard guarantees it must keep are structural:
 *
 * - one statement per output `SqlFile`;
 * - a zero-padded ordinal name prefix so a caller that lex-sorts by name
 *   keeps topo order;
 * - every input statement preserved exactly once — including statements
 *   pg-topo cannot classify (`UNKNOWN`) and statements trapped in a cycle;
 * - statement text carried verbatim;
 * - deterministic output for the same input.
 *
 * No Docker required (pg-topo is a pure WASM parser; no shadow DB is loaded).
 */
import { describe, expect, test } from "bun:test";
import {
  __setPgTopoImporterForTests,
  analyzeForShadow,
  attachReorderPredecessors,
  canReorder,
  deferPrivilegeStatements,
  classesByFileFromAnalyzed,
  orderForShadow,
  preorderFilesByKind,
  ReorderParseError,
  ReorderUnavailableError,
  skippedEdgeWarnings,
  splitAndReorderFile,
  type OrderedSqlFile,
} from "./sql-order.ts";
import type { SqlFile } from "./load-sql-files.ts";

const file = (name: string, sql: string): SqlFile => ({ name, sql });

const ORDINAL_PREFIX = /^\d+__/;

describe("orderForShadow — split + topological pre-sort", () => {
  test("reorders an intra-file VIEW-before-TABLE into TABLE-before-VIEW", async () => {
    // a single file authored in the wrong internal order
    const files = [
      file(
        "schema.sql",
        "create view public.v as select id from public.t;\n" +
          "create table public.t(id int primary key);",
      ),
    ];

    const ordered = await orderForShadow(files);

    // split into one statement per SqlFile
    expect(ordered).toHaveLength(2);
    for (const out of ordered) {
      expect(out.sql.match(/;/g) ?? []).toHaveLength(1);
    }

    // the TABLE now precedes the VIEW
    expect(ordered[0]?.sql.toLowerCase()).toContain("create table public.t");
    expect(ordered[1]?.sql.toLowerCase()).toContain("create view public.v");
  });

  test("ordinal name prefix makes lexicographic name sort equal topo order", async () => {
    const files = [
      file(
        "schema.sql",
        "create view public.v as select id from public.t;\n" +
          "create table public.t(id int primary key);",
      ),
    ];

    const ordered = await orderForShadow(files);

    // every name is ordinal-prefixed and references the original file
    for (const out of ordered) {
      expect(out.name).toMatch(ORDINAL_PREFIX);
      expect(out.name).toContain("schema.sql");
    }

    // re-sorting by name (what the loader does each round) preserves topo order
    const byName = [...ordered].sort((a, b) => (a.name < b.name ? -1 : 1));
    expect(byName.map((f) => f.sql)).toEqual(ordered.map((f) => f.sql));

    // ordinals are zero-padded to a consistent width so the sort is stable
    const prefixes = ordered.map((f) => f.name.match(/^(\d+)__/)?.[1] ?? "");
    const widths = new Set(prefixes.map((p) => p.length));
    expect(widths.size).toBe(1);
  });

  test("carries provenance back to the original file + statement index", async () => {
    const files = [
      file(
        "schema.sql",
        "create view public.v as select id from public.t;\n" +
          "create table public.t(id int primary key);",
      ),
    ];

    const ordered: OrderedSqlFile[] = await orderForShadow(files);

    for (const out of ordered) {
      expect(out.provenance.filePath).toBe("schema.sql");
      expect(typeof out.provenance.statementIndex).toBe("number");
    }
    // the TABLE was authored second in the file → statementIndex 1
    const table = ordered.find((f) => /create table/i.test(f.sql));
    expect(table?.provenance.statementIndex).toBe(1);
  });

  test("preserves every statement exactly once, including UNKNOWN classes", async () => {
    const files = [
      file("a.sql", "create table public.t(id int primary key);"),
      // pg-topo classifies VACUUM as UNKNOWN — it must still be carried through
      file("b.sql", "vacuum public.t;"),
    ];

    const ordered = await orderForShadow(files);

    expect(ordered).toHaveLength(2);
    const sqls = ordered.map((f) => f.sql.trim().toLowerCase()).sort();
    expect(sqls).toEqual([
      "create table public.t(id int primary key);",
      "vacuum public.t;",
    ]);
  });

  test("preserves cycle members instead of dropping them", async () => {
    // inline mutual FK across two files → a shadow-load cycle. The assist cannot
    // resolve it, but must still emit both statements so the loader can surface
    // its real Postgres error (and, later, the mutual-FK hint).
    const files = [
      file(
        "a.sql",
        "create table public.a(id int primary key, b_id int references public.b(id));",
      ),
      file(
        "b.sql",
        "create table public.b(id int primary key, a_id int references public.a(id));",
      ),
    ];

    const ordered = await orderForShadow(files);

    expect(ordered).toHaveLength(2);
    const names = ordered.map((f) => f.provenance.filePath).sort();
    expect(names).toEqual(["a.sql", "b.sql"]);
  });

  test("carries statement text verbatim", async () => {
    const sql = "create   table  public.t (  id   int  primary key );";
    const files = [file("a.sql", sql)];

    const ordered = await orderForShadow(files);

    expect(ordered).toHaveLength(1);
    // whitespace/formatting is preserved exactly (modulo the trailing splitter)
    expect(ordered[0]?.sql).toContain("create   table  public.t");
  });

  test("carries non-ASCII statements verbatim (#369)", async () => {
    // Regression for supabase/pg-toolbelt#369: pg-topo sliced statements by
    // UTF-8 byte offsets applied to UTF-16 string indices, so any non-ASCII
    // content swapped the authored text for a deparse that renders
    // COMMENT ON TRIGGER/POLICY targets as the invalid dotted form
    // (`COMMENT ON TRIGGER public.t.tr`) — which then fails in the shadow.
    const table = "CREATE TABLE public.t (id integer PRIMARY KEY);";
    const trigger = "COMMENT ON TRIGGER tr ON public.t IS '→→→';";
    const policy = "COMMENT ON POLICY p ON public.t IS '→→→';";
    const files = [file("schema.sql", `${table}\n${trigger}\n${policy}\n`)];

    const ordered = await orderForShadow(files);

    expect(ordered).toHaveLength(3);
    const sqls = ordered.map((f) => f.sql);
    expect(sqls).toContain(trigger);
    expect(sqls).toContain(policy);
  });

  test("is deterministic for the same input", async () => {
    const files = [
      file("schema.sql", "create schema app;"),
      file("view.sql", "create view app.v as select id from app.t;"),
      file("table.sql", "create table app.t(id int primary key);"),
    ];

    const first = await orderForShadow(files);
    const second = await orderForShadow(files);

    expect(second.map((f) => f.name)).toEqual(first.map((f) => f.name));
    expect(second.map((f) => f.sql)).toEqual(first.map((f) => f.sql));
  });

  test("returns an empty list for empty input", async () => {
    expect(await orderForShadow([])).toEqual([]);
  });
});

describe("orderForShadow — must not silently drop unparseable statements", () => {
  test("throws ReorderParseError when pg-topo cannot parse an input (would shrink the file set)", async () => {
    // pg-topo returns an empty statement list for a whole-content PARSE_ERROR,
    // so the offending file vanishes from the ordered output. The convenience
    // API discards diagnostics, so a raw `orderForShadow` caller would silently
    // build an INCOMPLETE desired state — the invariant: no caller may receive a
    // silently-shrunk file set.
    const files = [
      file("good.sql", "create table public.t(id int primary key);"),
      file("bad.sql", "this is definitely not valid sql !!!;"),
    ];

    let thrown: unknown;
    try {
      await orderForShadow(files);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ReorderParseError);
    expect((thrown as Error).message).toContain("bad.sql");
    // points the caller at the graceful-degradation escape hatch
    expect((thrown as Error).message).toMatch(/analyzeForShadow|raw/i);
    expect((thrown as ReorderParseError).diagnostics.length).toBeGreaterThan(0);
  });

  test("does not throw when every statement parses", async () => {
    const ordered = await orderForShadow([
      file("t.sql", "create table public.t(id int primary key);"),
      file("v.sql", "create view public.v as select id from public.t;"),
    ]);
    expect(ordered).toHaveLength(2);
  });
});

describe("orderForShadow — degradation when pg-topo is absent", () => {
  test("throws a typed ReorderUnavailableError with an install hint", async () => {
    __setPgTopoImporterForTests(() => {
      throw new Error("Cannot find module '@supabase/pg-topo'");
    });
    try {
      let thrown: unknown;
      try {
        await orderForShadow([file("a.sql", "create table public.t(id int);")]);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ReorderUnavailableError);
      expect((thrown as Error).message).toContain("@supabase/pg-topo");
      expect((thrown as Error).message).toMatch(/install|add/i);
    } finally {
      __setPgTopoImporterForTests(null);
    }
  });

  test("canReorder() reports false when absent, true when present", async () => {
    __setPgTopoImporterForTests(() => {
      throw new Error("Cannot find module '@supabase/pg-topo'");
    });
    expect(await canReorder()).toBe(false);

    __setPgTopoImporterForTests(null);
    expect(await canReorder()).toBe(true);
  });
});

describe("analyzeForShadow — skipped ordering edges", () => {
  const files = [
    file(
      "a.sql",
      [
        "create function public.f() returns int language sql as 'select 1';",
        "-- pg-topo:provides table:public.marker",
        "revoke all on function public.f() from anon;",
      ].join("\n"),
    ),
    file(
      "b.sql",
      "-- pg-topo:depends_on public.marker\ngrant execute on all functions in schema public to anon;",
    ),
  ];

  test("names the original files in the diagnostic message", async () => {
    const { diagnostics } = await analyzeForShadow(files);

    const skipped = diagnostics.filter((d) => d.code === "CYCLE_EDGE_SKIPPED");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.message).toContain("a.sql:1");
    expect(skipped[0]?.message).toContain("b.sql:0");
    expect(skipped[0]?.message).not.toContain("<input:");
  });

  test("turns each skipped edge into a plan warning", async () => {
    const { diagnostics } = await analyzeForShadow(files);

    const warnings = skippedEdgeWarnings(diagnostics);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toStartWith("pg-topo [CYCLE_EDGE_SKIPPED] ");
    expect(warnings[0]).toContain("may re-open function:public:f");
  });

  test("returns no warnings for other diagnostics", () => {
    expect(
      skippedEdgeWarnings([
        { code: "UNKNOWN_STATEMENT_CLASS", message: "unknown" },
      ]),
    ).toEqual([]);
  });
});

describe("analyzeForShadow — cycle surfacing (D6)", () => {
  test("reports cycle members mapped back to real provenance", async () => {
    // inline mutual FK across two files → a shadow-load cycle pg-topo detects
    const files = [
      file(
        "a.sql",
        "create table public.a(id int primary key, b_id int references public.b(id));",
      ),
      file(
        "b.sql",
        "create table public.b(id int primary key, a_id int references public.a(id));",
      ),
    ];

    const { files: ordered, cycles } = await analyzeForShadow(files);

    // files are still the full single-statement set (Slice 1 contract intact)
    expect(ordered).toHaveLength(2);

    // a cycle is surfaced, with members mapped to the ORIGINAL file names
    expect(cycles.length).toBeGreaterThan(0);
    const memberFiles = cycles
      .flatMap((c) => c.members.map((m) => m.filePath))
      .sort();
    expect(memberFiles).toEqual(["a.sql", "b.sql"]);
    // members carry their statement index; none reference the synthetic <input:i>
    for (const cycle of cycles) {
      for (const member of cycle.members) {
        expect(member.filePath).not.toMatch(/^<input:\d+>$/);
        expect(typeof member.statementIndex).toBe("number");
      }
    }
  });

  test("reports no cycles for an acyclic schema", async () => {
    const { cycles } = await analyzeForShadow([
      file("t.sql", "create table public.t(id int primary key);"),
      file("v.sql", "create view public.v as select id from public.t;"),
    ]);
    expect(cycles).toEqual([]);
  });
});

describe("analyzeForShadow — pg-topo diagnostics (lint)", () => {
  test("surfaces an UNKNOWN_STATEMENT_CLASS diagnostic mapped to its file", async () => {
    const { diagnostics } = await analyzeForShadow([
      file("t.sql", "create table public.t(id int primary key);"),
      file("vacuum.sql", "vacuum public.t;"),
    ]);
    const unknown = diagnostics.find(
      (d) => d.code === "UNKNOWN_STATEMENT_CLASS",
    );
    expect(unknown).toBeDefined();
    expect(unknown?.location?.filePath).toBe("vacuum.sql");
  });

  test("has no error-class diagnostics for a clean acyclic schema", async () => {
    const { diagnostics } = await analyzeForShadow([
      file("t.sql", "create table public.t(id int primary key);"),
      file("v.sql", "create view public.v as select id from public.t;"),
    ]);
    expect(
      diagnostics.some(
        (d) => d.code === "CYCLE_DETECTED" || d.code === "PARSE_ERROR",
      ),
    ).toBe(false);
  });
});

describe("kind pre-order (file-kind / statement-kind escalate)", () => {
  test("policy-only aaa.sql / _cluster/aaa.sql sorts after CREATE TABLE", async () => {
    const files = [
      file(
        "_cluster/aaa.sql",
        "CREATE POLICY p ON public.t FOR ALL USING (true);",
      ),
      file("aaa.sql", "CREATE POLICY q ON public.t FOR ALL USING (true);"),
      file("public/tables/t.sql", "CREATE TABLE public.t (id int);"),
    ];
    const analyzed = await analyzeForShadow(files);
    const ordered = preorderFilesByKind(
      files,
      classesByFileFromAnalyzed(analyzed),
    );
    expect(ordered.map((f) => f.name)).toEqual([
      "public/tables/t.sql",
      "_cluster/aaa.sql",
      "aaa.sql",
    ]);
  });

  test("publication-only _cluster/publications.sql sorts after the table file", async () => {
    const files = [
      file(
        "_cluster/publications.sql",
        "ALTER PUBLICATION p ADD TABLE public.t;",
      ),
      file("public/tables/t.sql", "CREATE TABLE public.t (id int);"),
    ];
    const analyzed = await analyzeForShadow(files);
    const ordered = preorderFilesByKind(
      files,
      classesByFileFromAnalyzed(analyzed),
    );
    expect(ordered.map((f) => f.name)).toEqual([
      "public/tables/t.sql",
      "_cluster/publications.sql",
    ]);
  });

  test("mixed CREATE TABLE + CREATE POLICY is not forced last", async () => {
    const files = [
      file(
        "public/tables/t.sql",
        "CREATE TABLE public.t (id int);\nCREATE POLICY p ON public.t FOR ALL USING (true);",
      ),
      file("zzz.sql", "CREATE TABLE public.u (id int);"),
    ];
    const analyzed = await analyzeForShadow(files);
    const ordered = preorderFilesByKind(
      files,
      classesByFileFromAnalyzed(analyzed),
    );
    expect(ordered.map((f) => f.name)).toEqual([
      "public/tables/t.sql",
      "zzz.sql",
    ]);
  });

  test("filename last-resort only when a file has no classes", () => {
    const files = [
      file("_cluster/publications.sql", "-- unparsed"),
      file("public/tables/t.sql", "-- unparsed"),
    ];
    const empty = new Map<string, string[]>();
    expect(preorderFilesByKind(files, empty).map((f) => f.name)).toEqual([
      "_cluster/publications.sql",
      "public/tables/t.sql",
    ]);
    expect(
      preorderFilesByKind(files, empty, { filenameFallback: true }).map(
        (f) => f.name,
      ),
    ).toEqual(["public/tables/t.sql", "_cluster/publications.sql"]);
  });

  test("splitAndReorderFile puts CREATE TABLE before ALTER PUBLICATION", async () => {
    const mixed = file(
      "mixed.sql",
      "ALTER PUBLICATION p ADD TABLE public.t;\nCREATE TABLE public.t (id int);",
    );
    const analyzed = await analyzeForShadow([mixed]);
    const split = splitAndReorderFile(mixed, analyzed);
    expect(
      split.map((f) => f.sql.toLowerCase().replace(/\s+/g, " ").trim()),
    ).toEqual([
      "create table public.t (id int);",
      "alter publication p add table public.t;",
    ]);
  });

  test("splitAndReorderFile puts CREATE POLICY before ALTER PUBLICATION", async () => {
    const mixed = file(
      "mixed.sql",
      "ALTER PUBLICATION p ADD TABLE public.t;\nCREATE POLICY q ON public.t FOR ALL USING (true);",
    );
    const analyzed = await analyzeForShadow([mixed]);
    const split = splitAndReorderFile(mixed, analyzed);
    expect(
      split.map((f) => f.sql.toLowerCase().replace(/\s+/g, " ").trim()),
    ).toEqual([
      "create policy q on public.t for all using (true);",
      "alter publication p add table public.t;",
    ]);
  });

  test("splitAndReorderFile leaves the file intact when classify is incomplete", async () => {
    const mixed = file(
      "mixed.sql",
      "CREATE TABLE public.t (id int);\nCREATE TABEL public.u (id int;",
    );
    const analyzed = await analyzeForShadow([mixed]);
    expect(splitAndReorderFile(mixed, analyzed)).toEqual([mixed]);
  });

  test("attachReorderPredecessors points ALTER PUBLICATION at the prior CREATE TABLE", async () => {
    const earlier = file("other.sql", "CREATE TABLE public.u (id int);");
    const mixed = file(
      "mixed.sql",
      "ALTER PUBLICATION p ADD TABLE public.t;\nCREATE TABLE public.t (id int);",
    );
    const analyzed = await analyzeForShadow([earlier, mixed]);
    const [enriched] = attachReorderPredecessors(
      [
        {
          file: "mixed.sql",
          line: 1,
          excerpt: "ALTER PUBLICATION p ADD TABLE public.t;",
        },
      ],
      analyzed,
      new Map([
        [earlier.name, earlier.sql],
        [mixed.name, mixed.sql],
      ]),
    );
    expect(enriched?.after?.file).toBe("mixed.sql");
    expect(enriched?.after?.line).toBe(2);
    expect(enriched?.after?.excerpt?.toLowerCase()).toContain("create table");
    expect(enriched?.after?.file).not.toBe("other.sql");
  });

  test("attachReorderPredecessors omits after when the statement cannot be matched", async () => {
    const mixed = file(
      "mixed.sql",
      "CREATE TABLE public.t (id int);\nALTER PUBLICATION p ADD TABLE public.t;",
    );
    const analyzed = await analyzeForShadow([mixed]);
    const [enriched] = attachReorderPredecessors(
      [{ file: "mixed.sql", line: 99, excerpt: "CREATE WIDGET no.such;" }],
      analyzed,
      new Map([[mixed.name, mixed.sql]]),
    );
    expect(enriched?.after).toBeUndefined();
  });

  test("attachReorderPredecessors names the other file for a late ALTER PUBLICATION", async () => {
    const table = file(
      "public/tables/t.sql",
      "CREATE TABLE public.t (id int);",
    );
    const pub = file(
      "_cluster/publications.sql",
      "ALTER PUBLICATION p ADD TABLE public.t;",
    );
    const analyzed = await analyzeForShadow([pub, table]);
    const [enriched] = attachReorderPredecessors(
      [
        {
          file: "_cluster/publications.sql",
          line: 1,
          excerpt: "ALTER PUBLICATION p ADD TABLE public.t;",
        },
      ],
      analyzed,
      new Map([
        [table.name, table.sql],
        [pub.name, pub.sql],
      ]),
    );
    expect(enriched?.after?.file).toBe("public/tables/t.sql");
    expect(enriched?.after?.excerpt?.toLowerCase()).toContain("create table");
  });

  test("splitAndReorderFile matches remainder statements exactly", async () => {
    const full = file(
      "schemas.sql",
      "CREATE SCHEMA a;\nCREATE SCHEMA app;\nALTER PUBLICATION p ADD TABLE public.t;",
    );
    const analyzed = await analyzeForShadow([full]);
    const remainder = file(
      "schemas.sql",
      "CREATE SCHEMA app;\nALTER PUBLICATION p ADD TABLE public.t;",
    );
    const split = splitAndReorderFile(remainder, analyzed);
    expect(
      split.map((f) => f.sql.toLowerCase().replace(/\s+/g, " ").trim()),
    ).toEqual([
      "create schema app;",
      "alter publication p add table public.t;",
    ]);
  });
});

describe("deferPrivilegeStatements", () => {
  const SECRET = file(
    "public/secret.sql",
    "create function public.secret() returns int language sql as 'select 1';\n" +
      "revoke all on function public.secret() from public, anon, authenticated;",
  );
  const ROLES = file(
    "roles.sql",
    "grant execute on all functions in schema public to authenticated;",
  );

  test("defers a bulk grant and a per-object revoke in pg-topo order, bulk grant first", async () => {
    const files = [SECRET, ROLES];
    const analyzed = await analyzeForShadow(files);

    const result = deferPrivilegeStatements(files, analyzed);

    expect(result.files).toHaveLength(1);
    expect(result.files[0]?.name).toBe("public/secret.sql");
    expect(result.files[0]?.sql).not.toMatch(/revoke/i);
    expect(result.files[0]?.sql).toMatch(/create function public\.secret/i);
    expect(result.deferred.map((f) => [f.name, f.sql])).toEqual([
      [
        "roles.sql#0",
        "grant execute on all functions in schema public to authenticated;",
      ],
      [
        "public/secret.sql#1",
        "revoke all on function public.secret() from public, anon, authenticated;",
      ],
    ]);
  });

  test("returns an untouched file unchanged", async () => {
    const plain = file("plain.sql", "create table public.t(id int);");
    const files = [plain, SECRET, ROLES];
    const analyzed = await analyzeForShadow(files);

    const result = deferPrivilegeStatements(files, analyzed);

    expect(result.files[0]).toBe(plain);
  });

  test("keeps a file whole when it sets a session setting", async () => {
    const files = [
      file(
        "a.sql",
        "set search_path = public;\n" +
          "create table public.t(id int);\n" +
          "grant select on public.t to authenticated;",
      ),
    ];
    const analyzed = await analyzeForShadow(files);

    const result = deferPrivilegeStatements(files, analyzed);

    expect(result.files).toEqual(files);
    expect(result.deferred).toEqual([]);
  });

  test("keeps a file whole when it sets a role", async () => {
    const files = [
      file(
        "a.sql",
        "set local role authenticated;\n" + "grant select on public.t to anon;",
      ),
    ];
    const analyzed = await analyzeForShadow(files);

    const result = deferPrivilegeStatements(files, analyzed);

    expect(result.files).toEqual(files);
    expect(result.deferred).toEqual([]);
  });

  test("defers a revoke out of an ALTER DEFAULT PRIVILEGES file and keeps the ADP statement and create", async () => {
    const files = [
      file(
        "a.sql",
        "alter default privileges in schema public grant select on tables to anon;\n" +
          "create function public.f() returns int language sql as 'select 1';\n" +
          "revoke all on function public.f() from public;",
      ),
    ];
    const analyzed = await analyzeForShadow(files);

    const result = deferPrivilegeStatements(files, analyzed);

    expect(result.files).toHaveLength(1);
    expect(result.files[0]?.sql).toMatch(/alter default privileges/i);
    expect(result.files[0]?.sql).toMatch(/create function public\.f/i);
    expect(result.files[0]?.sql).not.toMatch(/revoke/i);
    expect(result.deferred.map((f) => f.name)).toEqual(["a.sql#2"]);
  });

  test("a comment-only file does not switch deferral off", async () => {
    const files = [
      file("00_note.sql", "-- just a header comment\n"),
      SECRET,
      ROLES,
    ];
    const analyzed = await analyzeForShadow(files);

    const result = deferPrivilegeStatements(files, analyzed);

    expect(result.deferred).toHaveLength(2);
  });

  test("defers nothing when another file cannot be parsed by pg-topo", async () => {
    const files = [
      file("broken.sql", "create table public.t (id int,;"),
      SECRET,
      ROLES,
    ];
    const analyzed = await analyzeForShadow(files);

    const result = deferPrivilegeStatements(files, analyzed);

    expect(analyzed.diagnostics.some((d) => d.code === "PARSE_ERROR")).toBe(
      true,
    );
    expect(result.files).toEqual(files);
    expect(result.deferred).toEqual([]);
  });

  test("defers nothing when a file kept whole still holds a privilege statement", async () => {
    const files = [
      file(
        "00_bulk.sql",
        "grant execute on all functions in schema public to authenticated;",
      ),
      file(
        "01_secret.sql",
        "set local search_path = public;\n" +
          "create function public.secret() returns int language sql as 'select 1';\n" +
          "revoke all on function public.secret() from public, authenticated;",
      ),
    ];
    const analyzed = await analyzeForShadow(files);

    const result = deferPrivilegeStatements(files, analyzed);

    expect(result.files).toEqual(files);
    expect(result.deferred).toEqual([]);
  });

  test("does not defer role-membership grants", async () => {
    const files = [
      file(
        "a.sql",
        "create role some_role;\ncreate role other_role;\ngrant some_role to other_role;",
      ),
    ];
    const analyzed = await analyzeForShadow(files);

    const result = deferPrivilegeStatements(files, analyzed);

    expect(result.files).toEqual(files);
    expect(result.deferred).toEqual([]);
  });

  test("drops a file left with no statements after deferral", async () => {
    const files = [SECRET, ROLES];
    const analyzed = await analyzeForShadow(files);

    const result = deferPrivilegeStatements(files, analyzed);

    expect(result.files.map((f) => f.name)).toEqual(["public/secret.sql"]);
  });

  test("defers nothing when any file has a persistent session setting", async () => {
    const files = [
      file("a.sql", "set search_path = s1;"),
      file(
        "b.sql",
        "create table t(id int);\ngrant select on t to authenticated;",
      ),
      file("c.sql", "set search_path = s2;\ncreate table t(id int);"),
    ];
    const analyzed = await analyzeForShadow(files);

    const result = deferPrivilegeStatements(files, analyzed);

    expect(result.files).toEqual(files);
    expect(result.deferred).toEqual([]);
  });

  test("a SET LOCAL-only file stays whole while other files still defer", async () => {
    const local = file(
      "a.sql",
      "set local role authenticated;\ncreate table public.x(id int);",
    );
    const files = [local, SECRET, ROLES];
    const analyzed = await analyzeForShadow(files);

    const result = deferPrivilegeStatements(files, analyzed);

    expect(result.files[0]).toBe(local);
    expect(result.deferred.length).toBeGreaterThan(0);
  });

  test("flags bulk ON ALL ... IN SCHEMA units as holdUntilLoaded", async () => {
    const files = [SECRET, ROLES];
    const analyzed = await analyzeForShadow(files);

    const result = deferPrivilegeStatements(files, analyzed);

    expect(
      result.deferred.map((f) => [
        f.name,
        (f as { holdUntilLoaded?: boolean }).holdUntilLoaded,
      ]),
    ).toEqual([
      ["roles.sql#0", true],
      ["public/secret.sql#1", undefined],
    ]);
  });
});
