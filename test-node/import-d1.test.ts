// From a D1 export to the SQLite file of this server (src/node/import-d1.ts).
//
// The two fixtures are real exports of one local V1 database (migrations 0001..0009, two accounts, items, a note):
//   fixtures/d1-export.sql     `wrangler d1 export DB --local --table <each table>`: D1's own format. Made with
//                              --table because D1 refuses to export a database that has an FTS5 table whole.
//   fixtures/sqlite3-dump.sql  `sqlite3 <the same database> .dump`: what `--compatibility sqlite3_cli_only` writes.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { NodeD1Database } from "../src/node/d1";
import { ImportError, classify, exportTables, importD1, main, splitStatements } from "../src/node/import-d1";
import { applyMigrations, readMigrations } from "../src/node/migrate";

const MIGRATIONS = readMigrations("migrations");
const D1 = readFileSync("test-node/fixtures/d1-export.sql", "utf8");
const CLI = readFileSync("test-node/fixtures/sqlite3-dump.sql", "utf8");
const dir = mkdtempSync(join(tmpdir(), "ke-test-import-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let seq = 0;
/** A place for one import: the export text in a file, and a path for the database that is not there yet. */
function place(text: string): { sql: string; out: string } {
  const sql = join(dir, `export-${++seq}.sql`);
  writeFileSync(sql, text);
  return { sql, out: join(dir, `out-${seq}.sqlite`) };
}
function run(text: string, options = {}) {
  const { sql, out } = place(text);
  return { report: importD1(sql, out, MIGRATIONS, options), out };
}
function query<T = Record<string, unknown>>(path: string, sql: string): T[] {
  const db = new NodeD1Database(path);
  try {
    return db.execute<T>(sql, []).results;
  } finally {
    db.close();
  }
}
const schema = (path: string) => query(path, "SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name");
const leftovers = () => readdirSync(dir).filter((n) => /importing|-wal|-shm/.test(n));

describe("import: the statements of an export", () => {
  it("are split at the semicolons that end them, not the ones inside text, names or comments", () => {
    const text = [
      "PRAGMA defer_foreign_keys=TRUE;",
      "-- a comment; with a semicolon",
      "CREATE TABLE t (",
      "  a TEXT, -- trailing; comment",
      "  b TEXT /* block; comment",
      "  over lines */",
      ");",
      `INSERT INTO "t" ("a","b") VALUES('it''s; here','x');`,
      'INSERT INTO "odd;name" VALUES(1); INSERT INTO [odd;too] VALUES(`a;b`);',
      "INSERT INTO t VALUES(replace('line\\none; two','\\n',char(10)),NULL)",
    ].join("\n");
    const got = splitStatements(text);
    expect(got.map((s) => s.line)).toEqual([1, 3, 8, 9, 9, 10]);
    expect(got[0]!.sql).toBe("PRAGMA defer_foreign_keys=TRUE");
    expect(got[1]!.sql.startsWith("CREATE TABLE t (")).toBe(true);
    expect(got[2]!.sql).toBe(`INSERT INTO "t" ("a","b") VALUES('it''s; here','x')`);
    expect(got[3]!.sql).toBe('INSERT INTO "odd;name" VALUES(1)');
    expect(got[4]!.sql).toBe("INSERT INTO [odd;too] VALUES(`a;b`)");
    expect(got[5]!.sql).toBe("INSERT INTO t VALUES(replace('line\\none; two','\\n',char(10)),NULL)");
  });

  it("a comment before a statement is not part of it; text of only comments holds no statement", () => {
    expect(splitStatements("/* WARNING: one */\nPRAGMA foreign_keys=OFF;\n")).toEqual([{ sql: "PRAGMA foreign_keys=OFF", line: 2 }]);
    expect(splitStatements("-- nothing\n/* at all */\n  \n;;")).toEqual([]);
  });

  it("the body of a trigger stays with its trigger", () => {
    const got = splitStatements("CREATE TRIGGER tr AFTER INSERT ON t BEGIN UPDATE t SET a = 1; DELETE FROM u; END;\nINSERT INTO t VALUES(1);");
    expect(got.map((s) => s.sql)).toEqual(["CREATE TRIGGER tr AFTER INSERT ON t BEGIN UPDATE t SET a = 1; DELETE FROM u; END", "INSERT INTO t VALUES(1)"]);
  });

  it("text that never closes is an error with its line", () => {
    expect(() => splitStatements("INSERT INTO t VALUES(1);\nINSERT INTO t VALUES('open);\n")).toThrow(/line 2: a quoted text that never ends/);
  });

  it("are told apart by what they do and the table they name", () => {
    const of = (sql: string) => {
      const c = classify(sql);
      return c.name === undefined ? c.kind : `${c.kind} ${c.name}`;
    };
    expect(of("PRAGMA defer_foreign_keys=TRUE")).toBe("pragma");
    expect(of("BEGIN TRANSACTION")).toBe("transaction");
    expect(of("COMMIT")).toBe("transaction");
    expect(of("ANALYZE sqlite_schema")).toBe("statistics");
    expect(of("DELETE FROM sqlite_sequence")).toBe("sequence-reset");
    expect(of('CREATE TABLE IF NOT EXISTS "d1_migrations"(\n id INTEGER)')).toBe("create-table d1_migrations");
    expect(of("CREATE TABLE users (\n  id TEXT)")).toBe("create-table users");
    expect(of("CREATE TABLE IF NOT EXISTS 'notes_fts_data'(id INTEGER PRIMARY KEY, block BLOB)")).toBe("create-table notes_fts_data");
    expect(of("CREATE VIRTUAL TABLE notes_fts USING fts5(a)")).toBe("create-virtual notes_fts");
    expect(of("CREATE UNIQUE INDEX IF NOT EXISTS items_x ON items (a)")).toBe("create-other items_x");
    expect(of('INSERT INTO "users" ("id") VALUES(\'a\')')).toBe("insert users");
    expect(of("INSERT INTO sqlite_schema(type,name)VALUES('table','x')")).toBe("insert sqlite_schema");
    expect(of("INSERT INTO d1_migrations VALUES(1,'0001_init.sql','x')")).toBe("insert d1_migrations");
    for (const sql of ["UPDATE users SET email = 'x'", "DELETE FROM users", "DROP TABLE users", "ALTER TABLE users ADD COLUMN x", "INSERT OR REPLACE INTO users VALUES(1)", "ATTACH 'x' AS y", "SELECT 1"]) {
      expect(of(sql)).toBe("other");
    }
  });
});

describe("import: a D1 export made with --table", () => {
  const { report, out } = run(D1);

  it("reads where production stood from the export, and applies the migrations after it", () => {
    expect(report.appliedBefore).toEqual(MIGRATIONS.slice(0, 9).map((m) => m.name));
    expect(report.appliedNow).toEqual(["0013_claims_live_user_expiry_assistant.sql"]);
    const rows = query<{ id: number; name: string; applied_at: string }>(out, "SELECT id, name, applied_at FROM d1_migrations ORDER BY id");
    expect(rows.map((r) => r.name)).toEqual(MIGRATIONS.map((m) => m.name));
    // The first nine keep the time production applied them at.
    expect(rows[0]!.applied_at).toBe("2026-12-04 03:56:21");
  });

  it("ends with exactly the schema a new database gets, indexes and full-text table included, though the export has neither", () => {
    expect(D1).not.toMatch(/CREATE (UNIQUE )?INDEX/);
    expect(D1).not.toMatch(/CREATE VIRTUAL|"notes_fts/);
    const fresh = join(dir, "fresh.sqlite");
    const db = new NodeD1Database(fresh);
    applyMigrations(db, MIGRATIONS);
    db.close();
    expect(schema(out)).toEqual(schema(fresh));
    expect(schema(out).filter((e: any) => e.type === "index" && e.sql).length).toBe(27);
  });

  it("has every row of the export: one per INSERT, table by table", () => {
    const inserts: Record<string, number> = {};
    for (const s of splitStatements(D1)) {
      const c = classify(s.sql);
      if (c.kind === "insert") inserts[c.name!] = (inserts[c.name!] ?? 0) + 1;
    }
    expect(Object.keys(inserts).length).toBeGreaterThan(10);
    for (const [table, n] of Object.entries(inserts)) {
      expect(`${table} ${report.rows[table]}`).toBe(`${table} ${table === "d1_migrations" ? n + 1 : n}`);
    }
    expect(report.rows.users).toBe(2);
    expect(report.rows.items).toBe(6);
    // Tables with no rows are listed too.
    expect(report.rows.digests).toBe(0);
    expect(Object.keys(report.rows).length).toBe(34);
  });

  it("keeps text as it was: quotes, a semicolon, new lines, a backslash, Chinese, an emoji", () => {
    const [item] = query<{ title: string; body: string }>(out, "SELECT title, body FROM items WHERE title LIKE '引号%'");
    expect(item!.title).toBe("引号 ' 和 \"双引号\"");
    expect(item!.body).toBe("It's a \"quoted\" line; with a semicolon\nINSERT INTO users VALUES('x');\n第二行：中文和表情 🙂\nback\\slash and a tab\there\n-- not a comment");
    const [note] = query<{ title: string; body: string }>(out, "SELECT title, body FROM notes");
    expect(note!.title).toBe("A note; with 'quotes'");
    expect(note!.body).toBe("# 标题\n\nsearchable-word-zebra and more.\n");
  });

  it("writes the full-text table again from the notes, and it finds them", () => {
    expect(report.rebuilt).toEqual({ notes_fts: 1 });
    const found = query<{ note_id: string }>(out, "SELECT note_id FROM notes_fts WHERE notes_fts MATCH '\"zebra\"'");
    expect(found.map((r) => r.note_id)).toEqual(query<{ id: string }>(out, "SELECT id FROM notes").map((r) => r.id));
    expect(query(out, "SELECT note_id FROM notes_fts WHERE notes_fts MATCH '\"giraffe\"'")).toEqual([]);
  });

  it("says what it did not run, and leaves one file and nothing beside it", () => {
    expect(report.skipped).toEqual({ "PRAGMA of the exporting connection": 1, "CREATE statements (the schema comes from the migrations)": 33 });
    expect(report.schemaDifferences).toEqual([]);
    expect(existsSync(out)).toBe(true);
    expect(leftovers()).toEqual([]);
    expect(query<{ journal_mode: string }>(out, "PRAGMA journal_mode")[0]!.journal_mode).toBe("wal");
    expect(query(out, "PRAGMA foreign_key_check")).toEqual([]);
  });

  it("counters of AUTOINCREMENT columns are integers and never below the rows", () => {
    const counters = query<{ name: string; seq: number; t: string }>(out, "SELECT name, seq, typeof(seq) AS t FROM sqlite_sequence ORDER BY name");
    expect(counters).toEqual([{ name: "admin_audit", seq: 4, t: "integer" }, { name: "d1_migrations", seq: 10, t: "integer" }]);
    // A counter the export says is ahead of the rows (rows were deleted) stays ahead.
    const ahead = run(`${D1}\nDELETE FROM sqlite_sequence;\nINSERT INTO "sqlite_sequence" ("name","seq") VALUES('admin_audit',40);\nINSERT INTO "sqlite_sequence" ("name","seq") VALUES('d1_migrations',9);\n`);
    expect(query(ahead.out, "SELECT name, seq, typeof(seq) AS t FROM sqlite_sequence ORDER BY name")).toEqual([{ name: "admin_audit", seq: 40, t: "integer" }, { name: "d1_migrations", seq: 10, t: "integer" }]);
  });
});

describe("import: the sqlite3 dump of the same database", () => {
  const cli = run(CLI);
  const d1 = run(D1);

  it("gives the same database, table for table and row for row", () => {
    const tables = Object.keys(d1.report.rows).filter((t) => t !== "d1_migrations");
    expect(Object.keys(cli.report.rows)).toEqual(Object.keys(d1.report.rows));
    for (const t of tables) {
      const columns = t === "notes_fts" ? "note_id, user_id, title, body" : "*";
      const all = (path: string) => query(path, `SELECT ${columns} FROM "${t}"`).map((r) => JSON.stringify(r)).sort();
      expect([t, all(cli.out)]).toEqual([t, all(d1.out)]);
    }
    expect(schema(cli.out)).toEqual(schema(d1.out));
  });

  it("without running its transaction, its PRAGMAs, or its copy of the full-text table", () => {
    expect(cli.report.skipped).toEqual({
      "BEGIN and COMMIT of the export": 2,
      "CREATE statements (the schema comes from the migrations)": 65,
      "PRAGMA of the exporting connection": 3,
      "full-text table and its shadow tables (written again from notes)": 7,
      "sqlite_sequence (taken over at the end)": 3,
      "virtual table registered through sqlite_schema": 1,
    });
    expect(cli.report.schemaDifferences).toEqual([]);
  });
});

describe("import: what is not the application's is left out", () => {
  it("tables of D1 itself and the planner's statistics", () => {
    const extra = [
      "CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID;",
      `INSERT INTO "_cf_KV" ("key","value") VALUES('x',X'00');`,
      "CREATE TABLE _cf_METADATA (key INTEGER PRIMARY KEY, value BLOB);",
      `INSERT INTO "_cf_METADATA" ("key","value") VALUES(2,X'01');`,
      "ANALYZE sqlite_schema;",
      `INSERT INTO "sqlite_stat1" ("tbl","idx","stat") VALUES('users','sqlite_autoindex_users_1','2 1');`,
    ].join("\n");
    const { report, out } = run(`${D1}\n${extra}\n`);
    expect(report.skipped["tables of D1 itself (_cf_...)"]).toBe(2);
    expect(report.skipped["planner statistics (sqlite_stat, ANALYZE)"]).toBe(2);
    expect(query(out, "SELECT name FROM sqlite_schema WHERE name LIKE '\\_cf\\_%' ESCAPE '\\' OR name LIKE 'sqlite_stat%'")).toEqual([]);
    expect(report.rows.users).toBe(2);
  });
});

describe("import: an output that is already there", () => {
  it("is refused and left as it was; --overwrite replaces it, and the result is the same each time", () => {
    const { sql, out } = place(D1);
    const first = importD1(sql, out, MIGRATIONS);
    query(out, "DELETE FROM items");
    expect(() => importD1(sql, out, MIGRATIONS)).toThrow(/already there; nothing was changed/);
    expect(query<{ n: number }>(out, "SELECT count(*) AS n FROM items")[0]!.n).toBe(0);
    const again = importD1(sql, out, MIGRATIONS, { overwrite: true });
    expect(again.rows).toEqual(first.rows);
    expect(query<{ n: number }>(out, "SELECT count(*) AS n FROM items")[0]!.n).toBe(6);
    expect(leftovers()).toEqual([]);
  });

  it("a write-ahead log left beside a missing file is refused too", () => {
    const { sql, out } = place(D1);
    writeFileSync(`${out}-wal`, "x");
    expect(() => importD1(sql, out, MIGRATIONS)).toThrow(/-wal already there/);
    rmSync(`${out}-wal`);
  });
});

describe("import: what stops it, with nothing written", () => {
  function fails(text: string, message: RegExp, options = {}): void {
    const { sql, out } = place(text);
    expect(() => importD1(sql, out, MIGRATIONS, options)).toThrow(message);
    expect(() => importD1(sql, out, MIGRATIONS, options)).toThrow(ImportError);
    expect(existsSync(out)).toBe(false);
    expect(leftovers()).toEqual([]);
  }

  it("no d1_migrations rows", () => {
    fails(D1.split("\n").filter((l) => !l.startsWith('INSERT INTO "d1_migrations"')).join("\n"), /no rows of d1_migrations/);
  });

  it("a migration this code does not have, or one skipped in the middle", () => {
    fails(`${D1}\nINSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(10,'0099_from_the_future.sql','2026-12-04 03:56:23');`, /migrations this code does not: 0099_from_the_future\.sql/);
    fails(D1.split("\n").filter((l) => !l.includes("'0005_login_code_lang.sql'")).join("\n"), /skipped migrations that come before its last one: 0005_login_code_lang\.sql/);
  });

  it("a statement that is not one of an export", () => {
    fails(`${D1}\nUPDATE users SET email = 'x';\n`, /line 409: not a statement of an export: UPDATE users/);
    fails(`${D1}\nDROP TABLE users;\n`, /not a statement of an export: DROP TABLE users/);
  });

  it("a table no migration makes", () => {
    fails(`${D1}\nCREATE TABLE extra (id TEXT);\nINSERT INTO "extra" ("id") VALUES('a');\n`, /the table extra is in the export and in no migration/);
  });

  it("a table that is not as the migrations make it, unless that is allowed", () => {
    const changed = D1.replace("timezone TEXT NOT NULL DEFAULT 'UTC',", "timezone TEXT NOT NULL DEFAULT 'GMT',");
    expect(changed).not.toBe(D1);
    fails(changed, /line 16: users is not as the migrations make it/);
    const { report } = run(changed, { allowSchemaDifference: true });
    expect(report.schemaDifferences).toHaveLength(1);
    expect(report.rows.users).toBe(2);
  });

  it("spacing, IF NOT EXISTS and quotes around a name are not a difference", () => {
    const respaced = D1.replace("CREATE TABLE users (\n  id TEXT PRIMARY KEY,", 'CREATE TABLE IF NOT EXISTS "users"(id   TEXT PRIMARY KEY,');
    expect(respaced).not.toBe(D1);
    expect(run(respaced).report.schemaDifferences).toEqual([]);
  });

  it("a table left out of --table", () => {
    const statements = splitStatements(D1).filter((s) => classify(s.sql).name !== "devices");
    fails(statements.map((s) => `${s.sql};`).join("\n"), /the table devices is not in the export: its rows are missing/);
  });

  it("a row that cannot be inserted, with its line", () => {
    const line = D1.split("\n").find((l) => l.startsWith('INSERT INTO "users"'))!;
    fails(`${D1}\n${line}\n`, /line 409: UNIQUE constraint failed: users\.\w+\n {2}INSERT INTO "users"/);
  });

  it("a row that points to a row that is not there (today's schema declares no foreign key; this one does)", () => {
    const migrations = [{ name: "0001_family.sql", queries: ["CREATE TABLE parent (id TEXT PRIMARY KEY);\nCREATE TABLE child (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES parent(id))"] }];
    const head = `PRAGMA defer_foreign_keys=TRUE;\nINSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(1,'0001_family.sql','2026-12-04 03:56:21');\n`;
    // The child comes before its parent, as it may in an export: that is fine.
    const whole = place(`${head}INSERT INTO "child" ("id","parent_id") VALUES('c1','p1');\nINSERT INTO "parent" ("id") VALUES('p1');\n`);
    expect(importD1(whole.sql, whole.out, migrations).rows).toEqual({ child: 1, d1_migrations: 1, parent: 1 });
    const orphan = place(`${head}INSERT INTO "child" ("id","parent_id") VALUES('c1','p1');\n`);
    expect(() => importD1(orphan.sql, orphan.out, migrations)).toThrow(/1 rows break a foreign key:\n {2}child row 1 points to a row of parent that is not there/);
    expect(existsSync(orphan.out)).toBe(false);
    expect(leftovers()).toEqual([]);
  });
});

describe("import: an export that is already at the last migration", () => {
  it("applies nothing more", () => {
    const upToDate = `${D1}\nINSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(10,'0013_claims_live_user_expiry_assistant.sql','2026-12-04 05:00:00');\n`;
    const { report } = run(upToDate);
    expect(report.appliedBefore).toHaveLength(10);
    expect(report.appliedNow).toEqual([]);
    expect(report.rows.d1_migrations).toBe(10);
  });
});

describe("import: the tables to export", () => {
  it("are the ones of the fixture: every table but the full-text one and its shadow tables", () => {
    const tables = exportTables(MIGRATIONS);
    expect(tables).toHaveLength(33);
    expect(tables).toContain("d1_migrations");
    expect(tables.filter((t) => t.startsWith("notes_fts") || t.startsWith("sqlite_") || t.startsWith("_cf_"))).toEqual([]);
    const inFixture = new Set(splitStatements(D1).map((s) => classify(s.sql)).filter((c) => c.kind === "create-table").map((c) => c.name));
    expect([...inFixture].sort()).toEqual([...tables].sort());
    const lines: string[] = [];
    expect(main(["--print-tables"], (l) => void lines.push(l))).toBe(0);
    expect(lines).toEqual([tables.map((t) => `--table ${t}`).join(" ")]);
  });
});

describe("import: the command line", () => {
  it("0 when done, with the rows of every table printed; 2 when not started; 1 when the import failed", () => {
    const { sql, out } = place(D1);
    const lines: string[] = [];
    const print = (line: string) => void lines.push(line);
    expect(main([sql, out, "--migrations", "migrations"], print)).toBe(0);
    const text = lines.join("\n");
    expect(text).toMatch(/migrations applied in the export \(9\): 0001_init\.sql \.\. 0009_always_my_language\.sql/);
    expect(text).toMatch(/migrations applied now \(1\): 0013_claims_live_user_expiry_assistant\.sql/);
    expect(text).toMatch(/integrity check: ok\nforeign key check: ok/);
    expect(text).toMatch(/^ +6 {2}items$/m);
    expect(text).toMatch(/^ +0 {2}digests$/m);
    expect(text).toMatch(/^ +53 {2}in all/m);

    lines.length = 0;
    expect(main([sql, out], print)).toBe(2);
    expect(lines.join("\n")).toMatch(/already there/);
    expect(main([sql, out, "--overwrite"], print)).toBe(0);
    expect(main([join(dir, "missing.sql"), join(dir, "never.sqlite")], print)).toBe(2);
    expect(main([sql], print)).toBe(2);
    expect(main([sql, out, "--no-such-option"], print)).toBe(2);

    const bad = place(`${D1}\nDROP TABLE users;\n`);
    lines.length = 0;
    expect(main([bad.sql, bad.out], print)).toBe(1);
    expect(lines.join("\n")).toMatch(/^import failed: line 409/);
    expect(existsSync(bad.out)).toBe(false);
  });
});
