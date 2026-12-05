// From a D1 export to the SQLite file of this server (src/node/import-d1.ts).
//
// The two fixtures are real exports of one local V1 database (migrations 0001..0009, two accounts, items, a note):
//   fixtures/d1-export.sql     `wrangler d1 export DB --local --table <each table>`: D1's own format. Made with
//                              --table because D1 refuses to export a database that has an FTS5 table whole.
//   fixtures/sqlite3-dump.sql  `sqlite3 <the same database> .dump`: what `--compatibility sqlite3_cli_only` writes
//                              (wrangler 4.167 takes that option with --remote only, so not made by wrangler).
//   fixtures/d1-json/          one file for each table, written by wrangler itself:
//                              `wrangler d1 execute DB --local --json --command "SELECT * FROM <table>"`, on a local
//                              D1 that d1-export.sql was loaded into. The 33 tables and `sqlite_sequence`.
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { NodeD1Database } from "../src/node/d1";
import { ImportError, classify, exportTables, importD1, main, safe, splitStatements } from "../src/node/import-d1";
import { applyMigrations, readMigrations } from "../src/node/migrate";

// The fixtures are exports of a database that stood at 0001..0009, and production stood at 0013 when it was moved.
// The tests below are about that move, so they run with the files of that day: 0001..0009 and 0013. Files added
// since (the platform's series from 0100) are left out here; the last test of this file runs an import with every
// file the repository has today.
const TODAY = readMigrations("migrations");
const MIGRATIONS = TODAY.filter((m) => /^(000[1-9]|0013)_/.test(m.name));
/** The same files in a directory of their own, for the command line (it reads a directory). */
const MIGRATIONS_DIR = mkdtempSync(join(tmpdir(), "ke-test-import-migrations-"));
for (const m of MIGRATIONS) cpSync(join("migrations", m.name), join(MIGRATIONS_DIR, m.name));
afterAll(() => rmSync(MIGRATIONS_DIR, { recursive: true, force: true }));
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

describe("import: the whole database as `wrangler d1 export --compatibility sqlite3_cli_only` writes it", () => {
  // What V1's export of production looked like (2026-12-04): the format of `sqlite3 .dump`, every index and
  // d1_migrations in it, and at the end PRAGMA writable_schema=ON with an INSERT INTO sqlite_schema for notes_fts.
  it("the fixture has that shape: indexes, d1_migrations, the virtual table through sqlite_schema, its shadow tables", () => {
    const kinds = splitStatements(CLI).map((s) => classify(s.sql));
    expect(kinds.filter((k) => k.kind === "create-other").length).toBeGreaterThan(20);
    expect(kinds.some((k) => k.kind === "create-table" && k.name === "d1_migrations")).toBe(true);
    expect(kinds.some((k) => k.kind === "insert" && k.name === "sqlite_schema")).toBe(true);
    expect(kinds.filter((k) => k.kind === "create-table" && /^notes_fts_/.test(k.name!)).map((k) => k.name).sort()).toEqual([
      "notes_fts_config", "notes_fts_content", "notes_fts_data", "notes_fts_docsize", "notes_fts_idx",
    ]);
    expect(CLI).toMatch(/^PRAGMA writable_schema=ON;$/m);
  });

  it("of all of it only the INSERTs of the ordinary tables run: every row the export has is there, and no more", () => {
    const { report, out } = run(CLI);
    const ordinary = new Map<string, number>();
    let passedOver = 0;
    for (const s of splitStatements(CLI)) {
      const k = classify(s.sql);
      if (k.kind !== "insert") continue;
      if (/^(notes_fts|sqlite_)/.test(k.name!)) passedOver++;
      else ordinary.set(k.name!, (ordinary.get(k.name!) ?? 0) + 1);
    }
    expect(passedOver).toBeGreaterThan(5);
    for (const [table, n] of ordinary) {
      // d1_migrations also gets a row for each migration the import applies on top.
      expect([table, report.rows[table]]).toEqual([table, n + (table === "d1_migrations" ? report.appliedNow.length : 0)]);
    }
    for (const [table, n] of Object.entries(report.rows)) if (!ordinary.has(table) && table !== "notes_fts") expect([table, n]).toEqual([table, 0]);
    // The shadow tables hold what the full-text table written from the notes made, not the export's copy: the
    // export's notes_fts_data row 137438953473 came from production's index and is not carried over as it was.
    expect(report.rebuilt).toEqual({ notes_fts: report.rows.notes });
    expect(query(out, "SELECT note_id FROM notes_fts WHERE notes_fts MATCH 'zebra'")).toHaveLength(1);
    expect(query<{ integrity_check: string }>(out, "PRAGMA integrity_check")[0]!.integrity_check).toBe("ok");
    expect(query(out, "INSERT INTO notes_fts(notes_fts) VALUES('integrity-check')")).toEqual([]);
  });

  it("the indexes are the migrations', each held against the export's; one that production does not have is said", () => {
    const line = CLI.split("\n").find((l) => /^CREATE (UNIQUE )?INDEX /.test(l))!;
    const { sql, out } = place(CLI.replace(`${line}\n`, ""));
    // An index the export lacks is not a reason to stop: the migrations make it, and the import says nothing of it.
    const report = importD1(sql, out, MIGRATIONS);
    expect(report.schemaDifferences).toEqual([]);
    const name = classify(line).name!;
    expect(query(out, `SELECT name FROM sqlite_schema WHERE type = 'index' AND name = '${name}'`)).toHaveLength(1);
    // One that is not as the migrations make it stops the import.
    const changed = place(CLI.replace(line, line.replace(/\)\s*;$/, ", id);")));
    expect(changed.sql).not.toBe(sql);
    expect(() => importD1(changed.sql, changed.out, MIGRATIONS)).toThrow(new RegExp(`${name} is not as the migrations make it`));
    expect(existsSync(changed.out)).toBe(false);
  });
});

describe("import: the file it writes is for its owner only", () => {
  const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);
  it("0600 whatever the umask, for both forms, and again when an existing file is replaced", () => {
    const before = process.umask(0o022);
    try {
      const a = run(D1);
      expect(mode(a.out)).toBe("600");
      const b = place(CLI);
      writeFileSync(b.out, "x", { mode: 0o644 });
      importD1(b.sql, b.out, MIGRATIONS, { overwrite: true });
      expect(mode(b.out)).toBe("600");
      const out = join(dir, `out-json-mode-${++seq}.sqlite`);
      importD1("test-node/fixtures/d1-json", out, MIGRATIONS);
      expect(mode(out)).toBe("600");
      expect(leftovers()).toEqual([]);
    } finally {
      process.umask(before);
    }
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

  it("a migration this code does not have", () => {
    fails(`${D1}\nINSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(10,'0099_from_the_future.sql','2026-12-04 03:56:23');`, /migrations this code does not: 0099_from_the_future\.sql/);
  });

  it("rows of a migration the export does not name as applied: the table is not what the others make", () => {
    // 0005 adds login_codes.lang. Without its row the file counts as not run, and the export's table has a column too many.
    fails(D1.split("\n").filter((l) => !l.includes("'0005_login_code_lang.sql'")).join("\n"), /login_codes is not as the migrations make it/);
  });

  it("a statement that is not one of an export", () => {
    fails(`${D1}\nUPDATE users SET email = 'x';\n`, /line 409: not a statement of an export: UPDATE \.\.\.$/);
    fails(`${D1}\nDROP TABLE users;\n`, /not a statement of an export: DROP \.\.\.$/);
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
    fails(`${D1}\n${line}\n`, /^line 409: a row of users could not be inserted: UNIQUE constraint failed: users\.\w+$/);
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
    expect(main(["--print-tables", "--migrations", MIGRATIONS_DIR], (l) => void lines.push(l))).toBe(0);
    expect(lines).toEqual([tables.map((t) => `--table ${t}`).join(" ")]);
  });
});

describe("import: the command line", () => {
  it("0 when done, with the rows of every table printed; 2 when not started; 1 when the import failed", () => {
    const { sql, out } = place(D1);
    const lines: string[] = [];
    const print = (line: string) => void lines.push(line);
    expect(main([sql, out, "--migrations", MIGRATIONS_DIR], print)).toBe(0);
    const text = lines.join("\n");
    expect(text).toMatch(/migrations applied in the export \(9\): 0001_init\.sql, .*, 0009_always_my_language\.sql$/m);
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

// ---- the second form of an export: a directory with one JSON file for each table ----

const JSON_DIR = "test-node/fixtures/d1-json";
/** A copy of the fixture directory to change, and a path for the database. */
function jsonPlace(change: (at: string) => void = () => {}): { at: string; out: string } {
  const at = join(dir, `json-${++seq}`);
  cpSync(JSON_DIR, at, { recursive: true });
  change(at);
  return { at, out: join(dir, `out-${seq}.sqlite`) };
}
const wrangler = (rows: unknown[]): string => JSON.stringify([{ results: rows, success: true, meta: { duration: 0 } }], null, 2);
const rowsOf = (at: string, table: string): Record<string, unknown>[] => JSON.parse(readFileSync(join(at, `${table}.json`), "utf8"))[0].results;
/** Every row of every table with the storage class of every value, in the order of the rows. */
function everything(path: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const { name } of query<{ name: string }>(path, "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'notes_fts_%' ORDER BY name")) {
    const columns = query<{ name: string }>(path, `PRAGMA table_info("${name}")`).map((c) => `"${c.name}"`);
    out[name] = query(path, `SELECT ${columns.map((c) => `${c}, typeof(${c})`).join(", ")} FROM "${name}" ORDER BY rowid`).map((r) => JSON.stringify(r));
  }
  // SQLite's own table: its rows lie in the order the counters were first used, which is not data.
  out.sqlite_sequence?.sort();
  return out;
}

describe("import: a directory with one JSON file for each table", () => {
  const json = jsonPlace();
  const report = importD1(json.at, json.out, MIGRATIONS);
  const d1 = run(D1);

  it("gives the database the SQL export of the same data gives: every row, every value with its storage class, the schema, the counters", () => {
    expect(report.source).toBe("json");
    expect(report.files).toBe(34);
    expect(report.appliedBefore).toEqual(d1.report.appliedBefore);
    expect(report.appliedNow).toEqual(["0013_claims_live_user_expiry_assistant.sql"]);
    expect(report.rows).toEqual(d1.report.rows);
    expect(report.schemaDifferences).toEqual([]);
    const mine = everything(json.out);
    const theirs = everything(d1.out);
    // The tenth row of d1_migrations is written by each import at its own time.
    mine.d1_migrations = mine.d1_migrations!.slice(0, 9);
    theirs.d1_migrations = theirs.d1_migrations!.slice(0, 9);
    expect(mine).toEqual(theirs);
    expect(mine.users).toHaveLength(2);
    expect(schema(json.out)).toEqual(schema(d1.out));
    expect(existsSync(`${json.out}-wal`)).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it("whole numbers are stored as integers, not as the REAL a bound number would be", () => {
    expect(query(json.out, "SELECT typeof(created_at) AS a, typeof(storage_bytes) AS b, typeof(notify) AS c FROM users LIMIT 1")).toEqual([{ a: "integer", b: "integer", c: "integer" }]);
    expect(query(json.out, "SELECT typeof(seq) AS t FROM sqlite_sequence")).toEqual([{ t: "integer" }, { t: "integer" }]);
  });

  it("the full-text table is written from the notes and finds them; sqlite_sequence is taken over, not copied", () => {
    expect(report.rebuilt).toEqual({ notes_fts: 1 });
    expect(query(json.out, "SELECT note_id FROM notes_fts WHERE notes_fts MATCH 'zebra'")).toHaveLength(1);
    expect(report.skipped).toEqual({ "sqlite_sequence (taken over at the end)": 2 });
    expect(query(json.out, "SELECT name, seq FROM sqlite_sequence ORDER BY name")).toEqual([{ name: "admin_audit", seq: 4 }, { name: "d1_migrations", seq: 10 }]);
  });

  it("without sqlite_sequence.json the counters are those of the rows", () => {
    const p = jsonPlace((at) => rmSync(join(at, "sqlite_sequence.json")));
    importD1(p.at, p.out, MIGRATIONS);
    expect(query(p.out, "SELECT name, seq FROM sqlite_sequence ORDER BY name")).toEqual([{ name: "admin_audit", seq: 4 }, { name: "d1_migrations", seq: 10 }]);
  });

  it("a notes_fts.json is not imported; it is held against the rows written from the notes, and only counts are said", () => {
    const note = rowsOf(JSON_DIR, "notes")[0]!;
    const row = { note_id: note.id, user_id: note.user_id, title: note.title, body: note.body };
    const same = jsonPlace((at) => writeFileSync(join(at, "notes_fts.json"), wrangler([row])));
    const a = importD1(same.at, same.out, MIGRATIONS);
    expect(a.notes).toEqual(["notes_fts.json: its 1 rows are the rows written again from the source table"]);
    expect(a.rows.notes_fts).toBe(1);
    const other = jsonPlace((at) => writeFileSync(join(at, "notes_fts.json"), wrangler([{ ...row, body: "an older body" }, { ...row, note_id: "note_gone" }])));
    const b = importD1(other.at, other.out, MIGRATIONS);
    expect(b.notes).toEqual(["notes_fts.json: 2 of its 2 rows are not among the rows written again from the source table, and 1 of those are not in it (kept: the rows written again)"]);
    expect(b.rows.notes_fts).toBe(1);
    expect(query(other.out, "SELECT body FROM notes_fts")).toEqual([{ body: note.body }]);
  });

  it("bytes come as an array of numbers and are stored as a BLOB; lines before the JSON are passed over", () => {
    const migrations = [{ name: "0001_b.sql", queries: ["CREATE TABLE b (id TEXT PRIMARY KEY, data BLOB, ratio REAL, n INTEGER)"] }];
    const at = join(dir, `json-${++seq}`);
    mkdirSync(at);
    writeFileSync(join(at, "d1_migrations.json"), `a newer version of wrangler is available\n${wrangler([{ id: 1, name: "0001_b.sql", applied_at: "2026-12-04 03:56:21" }])}`);
    writeFileSync(join(at, "b.json"), wrangler([{ id: "x", data: [0, 255, 16], ratio: 2, n: 9007199254740991 }, { id: "y", data: null, ratio: 0.5, n: -1 }]));
    const out = join(dir, `out-${seq}.sqlite`);
    importD1(at, out, migrations);
    expect(query(out, "SELECT id, hex(data) AS data, typeof(data) AS kind, ratio, typeof(ratio) AS r, n, typeof(n) AS i FROM b ORDER BY id")).toEqual([
      { id: "x", data: "00FF10", kind: "blob", ratio: 2, r: "real", n: 9007199254740991, i: "integer" },
      { id: "y", data: "", kind: "null", ratio: 0.5, r: "real", n: -1, i: "integer" },
    ]);
  });

  it("the command line takes the directory where it takes the file, and prints the names to write files for", () => {
    const p = jsonPlace();
    const lines: string[] = [];
    expect(main([p.at, p.out, "--migrations", MIGRATIONS_DIR], (l) => void lines.push(l))).toBe(0);
    const text = lines.join("\n");
    expect(text).toMatch(/\(34 files, one for each table\)/);
    expect(text).toMatch(/schema: every file has the columns of its table, and no table is without its file/);
    expect(text).toMatch(/^ +53 {2}in all/m);
    lines.length = 0;
    expect(main(["--print-names", "--migrations", MIGRATIONS_DIR], (l) => void lines.push(l))).toBe(0);
    expect(lines).toEqual(exportTables(MIGRATIONS));
    expect(lines.map((n) => `${n}.json`).sort()).toEqual(readdirSync(JSON_DIR).filter((n) => n !== "sqlite_sequence.json").sort());
    const empty = join(dir, `json-${++seq}`);
    mkdirSync(empty);
    expect(main([empty, join(dir, "never.sqlite")], () => {})).toBe(2);
  });
});

describe("import: what stops a directory, with nothing written", () => {
  function fails(change: (at: string) => void, message: RegExp, options = {}): string {
    const { at, out } = jsonPlace(change);
    let said = "";
    try {
      importD1(at, out, MIGRATIONS, options);
    } catch (e) {
      expect(e).toBeInstanceOf(ImportError);
      said = (e as Error).message;
    }
    expect(said).toMatch(message);
    expect(existsSync(out)).toBe(false);
    expect(leftovers()).toEqual([]);
    return said;
  }
  const rewrite = (table: string, change: (rows: Record<string, unknown>[]) => unknown[]) => (at: string) =>
    writeFileSync(join(at, `${table}.json`), wrangler(change(rowsOf(at, table))));

  it("a table without its file; no d1_migrations.json", () => {
    fails((at) => rmSync(join(at, "devices.json")), /the table devices has no file devices\.json: its rows are missing/);
    fails((at) => rmSync(join(at, "d1_migrations.json")), /no rows of d1_migrations \(d1_migrations\.json\)/);
  });

  it("a file that holds wrangler's error instead of rows, half a file, two results", () => {
    fails((at) => writeFileSync(join(at, "items.json"), JSON.stringify({ error: { text: "no such table: items: SQLITE_ERROR" } })), /^items\.json: not the result of a query that succeeded \(it holds an error; the query was refused\)$/);
    fails((at) => writeFileSync(join(at, "items.json"), readFileSync(join(at, "items.json"), "utf8").slice(0, 300)), /^items\.json: not JSON/);
    fails((at) => writeFileSync(join(at, "items.json"), JSON.stringify([{ results: [], success: true }, { results: [], success: true }])), /^items\.json: 2 results; one is expected/);
  });

  it("a file for a table no migration makes", () => {
    fails((at) => writeFileSync(join(at, "extra.json"), wrangler([{ id: "a" }])), /^extra\.json: the table extra is in no migration/);
  });

  it("columns that are not the table's, unless that is allowed", () => {
    const more = rewrite("users", (rows) => rows.map((r) => ({ ...r, nickname: "n" })));
    fails(more, /users\.json has columns the migrations do not make: nickname \(left out\)/);
    const less = rewrite("users", (rows) => rows.map(({ always_my_language: _, ...r }) => r));
    fails(less, /users\.json lacks columns the migrations make: always_my_language \(they get their default\)/);
    const p = jsonPlace((at) => (more(at), rewrite("devices", (rows) => rows.map(({ name: _, ...r }) => r))(at)));
    expect(() => importD1(p.at, p.out, MIGRATIONS)).toThrow(/devices\.json lacks columns[^]*users\.json has columns/);
    const q = jsonPlace(less);
    const report = importD1(q.at, q.out, MIGRATIONS, { allowSchemaDifference: true });
    expect(report.schemaDifferences).toHaveLength(1);
    expect(query(q.out, "SELECT always_my_language AS v FROM users")).toEqual([{ v: 0 }, { v: 0 }]);
  });

  it("a number JSON cannot carry, a value SQLite does not store, a row unlike the others", () => {
    fails(rewrite("users", (rows) => [{ ...rows[0], created_at: 2 ** 60 }, rows[1]]), /^users\.json, row 1, column created_at: a whole number too large for JSON to carry exactly$/);
    fails(rewrite("users", (rows) => [rows[0], { ...rows[1], rules: { a: 1 } }]), /^users\.json, row 2, column rules: a value that is not text, a number, null or bytes$/);
    fails(rewrite("users", (rows) => [rows[0], { id: rows[1]!.id }]), /^users\.json, row 2: not the columns of the other rows$/);
  });

  it("a row that cannot be inserted: its file and number, and nothing of the row", () => {
    const said = fails(rewrite("users", (rows) => [...rows, rows[0]]), /^users\.json, row 3: could not be inserted: UNIQUE constraint failed: users\.\w+$/);
    expect(said).not.toMatch(/@|usr_/);
  });
});

describe("import: which migrations ran is read by name, not by the highest number", () => {
  // Production: 0001..0009 and 0013. 0010..0012 are on branches that merge later.
  const later = { name: "0010_later.sql", queries: ["ALTER TABLE users ADD COLUMN later TEXT NOT NULL DEFAULT 'set by 0010'"] };
  const WITH_0010 = [...MIGRATIONS.slice(0, 9), later, MIGRATIONS[9]!];
  const row13 = { id: 10, name: "0013_claims_live_user_expiry_assistant.sql", applied_at: "2026-12-04 05:00:00" };
  const sql13 = `${D1}\nINSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(10,'${row13.name}','${row13.applied_at}');\n`;
  const json13 = (at: string) => writeFileSync(join(at, "d1_migrations.json"), wrangler([...rowsOf(at, "d1_migrations"), row13]));

  it("an export that has 0013: nothing is left to apply, in either form, and 0013 is not run a second time", () => {
    const a = run(sql13);
    const p = jsonPlace(json13);
    const b = importD1(p.at, p.out, MIGRATIONS);
    for (const [report, out] of [[a.report, a.out], [b, p.out]] as const) {
      expect(report.appliedBefore).toHaveLength(10);
      expect(report.appliedNow).toEqual([]);
      expect(query(out, "SELECT name, applied_at FROM d1_migrations WHERE id = 10")).toEqual([{ name: row13.name, applied_at: row13.applied_at }]);
      expect(query(out, "SELECT count(*) AS n FROM sqlite_schema WHERE name = 'claims_live_user_expiry_assistant'")).toEqual([{ n: 1 }]);
    }
    expect(everything(a.out)).toEqual(everything(p.out));
  });

  it("an export that has 0013 and not a file with a smaller number: that file, and only it, is applied", () => {
    const p = jsonPlace(json13);
    const a = place(sql13);
    for (const [report, out] of [[importD1(a.sql, a.out, WITH_0010), a.out], [importD1(p.at, p.out, WITH_0010), p.out]] as const) {
      expect(report.appliedNow).toEqual(["0010_later.sql"]);
      expect(query(out, "SELECT name FROM d1_migrations ORDER BY id").map((r: any) => r.name)).toEqual([...MIGRATIONS.map((m) => m.name), "0010_later.sql"]);
      expect(query(out, "SELECT later FROM users")).toEqual([{ later: "set by 0010" }, { later: "set by 0010" }]);
    }
  });

  it("an export that stopped at 0009: both are applied, in the order of their names", () => {
    expect(run(D1).report.appliedNow).toEqual(["0013_claims_live_user_expiry_assistant.sql"]);
    const a = place(D1);
    expect(importD1(a.sql, a.out, WITH_0010).appliedNow).toEqual(["0010_later.sql", "0013_claims_live_user_expiry_assistant.sql"]);
  });
});

describe("import: nothing of a row is in what it says", () => {
  const SECRET = "fetch-key-5ecret";
  it("a statement that breaks off in the middle of a row", () => {
    const { sql, out } = place(`${D1}\nINSERT INTO "core_state" ("key","value") VALUES('fetch.settings','${SECRET}' oops '${SECRET}');\n`);
    let said = "";
    try {
      importD1(sql, out, MIGRATIONS);
    } catch (e) {
      said = (e as Error).message;
    }
    expect(said).toMatch(/^line 409: a row of core_state could not be inserted: /);
    expect(said).not.toContain(SECRET);
    expect(said).not.toContain("oops");
  });

  const WORD = "hunter2secret";
  it.each([
    ["a value written outside quotes", `VALUES('fetch.settings',${WORD},1)`, /^line 409: a row of core_state could not be inserted: no such column \(text not shown\)$/],
    ["bytes written wrong", `VALUES('fetch.settings',X'${WORD}',1)`, /^line 409: a row of core_state could not be inserted: unrecognized token \(text not shown\)$/],
    ["a number written wrong", `VALUES('fetch.settings',2${WORD},1)`, /^line 409: a row of core_state could not be inserted: unrecognized token \(text not shown\)$/],
    ["a value that reads as a call", `VALUES('fetch.settings',${WORD}(1),1)`, /^line 409: a row of core_state could not be inserted: no such function \(text not shown\)$/],
  ])("%s", (_, values, expected) => {
    const { sql, out } = place(`${D1}\nINSERT INTO "core_state" ("key","value","updated_at") ${values};\n`);
    let said = "";
    try {
      importD1(sql, out, MIGRATIONS);
    } catch (e) {
      said = (e as Error).message;
    }
    expect(said).toMatch(expected);
    expect(said).not.toContain(WORD);
    expect(existsSync(out)).toBe(false);
  });

  it("a column the statement names and the table does not have", () => {
    const { sql, out } = place(`${D1}\nINSERT INTO "core_state" ("key","${WORD}") VALUES('k','v');\n`);
    expect(() => importD1(sql, out, MIGRATIONS)).toThrow(/^line 409: a row of core_state could not be inserted: table core_state has no column named \(name not shown\)$/);
  });

  it("a row of d1_migrations with a value outside quotes, read before anything else", () => {
    const { sql, out } = place(`${D1}\nINSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(99,${WORD},'x');\n`);
    expect(() => importD1(sql, out, MIGRATIONS)).toThrow(/^line 409: no such column \(text not shown\)$/);
  });

  it("of SQLite's messages: whole only the shapes that name the schema, SQLite's own words of the ones that quote, the kind of any other", () => {
    const d1 = (message: string) => new Error(`D1_ERROR: ${message}: SQLITE_ERROR`);
    expect(safe(new Error("D1_ERROR: UNIQUE constraint failed: users.id: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_PRIMARYKEY)"))).toBe(
      "UNIQUE constraint failed: users.id: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_PRIMARYKEY)",
    );
    expect(safe(d1("3 values for 2 columns"))).toBe("3 values for 2 columns: SQLITE_ERROR");
    expect(safe(d1("table items has 9 columns but 8 values were supplied"))).toBe("table items has 9 columns but 8 values were supplied: SQLITE_ERROR");
    expect(safe(d1(`near "'${WORD}'": syntax error`))).toBe("near (text not shown): syntax error: SQLITE_ERROR");
    expect(safe(d1(`near "a\nb": syntax error`))).toBe("near (text not shown): syntax error: SQLITE_ERROR");
    expect(safe(d1(`no such column: "${WORD}" - should this be a string literal in single-quotes?`))).toBe("no such column (text not shown): SQLITE_ERROR");
    expect(safe(d1(`unrecognized token: "X'${WORD}'"`))).toBe("unrecognized token (text not shown): SQLITE_ERROR");
    expect(safe(d1(`hex literal too big: 0x${WORD}`))).toBe("hex literal too big (text not shown): SQLITE_ERROR");
    for (const unknown of [`wrong number of arguments to function ${WORD}()`, `${WORD}`, `CHECK constraint failed: length(body) < '${WORD}'`, `near "x": ${WORD}: more`]) {
      const said = safe(d1(unknown));
      expect(said).toBe("an error of SQLite (its message is not shown: it could carry text of the export): SQLITE_ERROR");
    }
    // Not through d1.ts: the driver's own error, and what is no error at all.
    expect(safe(new Error(`no such column: ${WORD}`))).toBe("no such column (text not shown)");
    expect(safe(WORD)).toBe("an error of SQLite (its message is not shown: it could carry text of the export)");
  });

  it.skipIf(process.getuid?.() === 0)("an export this user cannot read: one line that says so, exit status 2, nothing made", () => {
    const { sql, out } = place(D1);
    chmodSync(sql, 0o000);
    const lines: string[] = [];
    expect(main([sql, out], (l) => void lines.push(l))).toBe(2);
    expect(lines).toEqual([`import failed: ${sql}: permission denied for uid ${process.getuid!()}: the export, and the directories it is in, must be readable by the user this runs as`]);
    expect(existsSync(out)).toBe(false);

    // In a directory this user cannot enter, the file is "not there" to it: said as what it is.
    const closed = join(dir, "closed");
    mkdirSync(closed);
    writeFileSync(join(closed, "export.sql"), D1);
    chmodSync(closed, 0o000);
    try {
      lines.length = 0;
      expect(main([join(closed, "export.sql"), out], (l) => void lines.push(l))).toBe(2);
      expect(lines[0]).toMatch(/^import failed: .*\/closed\/export\.sql: permission denied for uid \d+: /);
      // The directory form: one table's file closed.
      chmodSync(closed, 0o700);
      writeFileSync(join(closed, "users.json"), "[]");
      chmodSync(join(closed, "users.json"), 0o000);
      lines.length = 0;
      expect(main([closed, out], (l) => void lines.push(l))).toBe(2);
      expect(lines[0]).toMatch(/^import failed: .*\/closed\/users\.json: permission denied for uid \d+: /);
    } finally {
      chmodSync(closed, 0o700);
    }
    expect(lines).toHaveLength(1);
    expect(existsSync(out)).toBe(false);
  });

  it("a line that is not SQL at all, and the report of an import that worked", () => {
    const { sql, out } = place(`${D1}\n${SECRET} is not a statement;\n`);
    expect(() => importD1(sql, out, MIGRATIONS)).toThrow(/^line 409: not a statement of an export$/);
    const good = place(`${D1}\nINSERT INTO "core_state" ("key","value","updated_at") VALUES('fetch.settings','${SECRET}',1);\n`);
    const lines: string[] = [];
    expect(main([good.sql, good.out], (l) => void lines.push(l))).toBe(0);
    expect(lines.join("\n")).not.toContain(SECRET);
    expect(lines.join("\n")).not.toMatch(/@example\.com|usr_/);
  });
});

describe("import: with every migration file the repository has today", () => {
  it("the files the export does not name are applied in the order of their names, and the schema is a new database's; both forms, and the command line by default", () => {
    const later = TODAY.filter((m) => !MIGRATIONS.slice(0, 9).includes(m)).map((m) => m.name);
    expect(later.length).toBeGreaterThan(1); // 0013 and what came after the move
    const fresh = join(dir, "fresh-today.sqlite");
    const db = new NodeD1Database(fresh);
    applyMigrations(db, TODAY);
    db.close();
    const a = place(D1);
    const sql = importD1(a.sql, a.out, TODAY);
    const p = jsonPlace();
    const json = importD1(p.at, p.out, TODAY);
    for (const [report, out] of [[sql, a.out], [json, p.out]] as const) {
      expect(report.appliedBefore).toEqual(MIGRATIONS.slice(0, 9).map((m) => m.name));
      expect(report.appliedNow).toEqual(later);
      expect(report.schemaDifferences).toEqual([]);
      expect(schema(out)).toEqual(schema(fresh));
      expect(query(out, "SELECT name FROM d1_migrations ORDER BY id").map((r) => r.name)).toEqual(TODAY.map((m) => m.name));
    }
    // The rows are the export's: a table made by a later file is there and empty, and so are the columns one adds.
    expect(sql.rows.items).toBe(6);
    expect(sql.rows.jobs).toBe(0);
    expect(query(a.out, "SELECT name FROM pragma_table_info('usage_records')").map((r) => r.name)).toEqual(expect.arrayContaining(["duration_ms", "waited_ms", "outcome", "attempt"]));
    // The command line reads ./migrations when it is given no directory.
    const c = place(D1);
    const lines: string[] = [];
    expect(main([c.sql, c.out], (l) => void lines.push(l))).toBe(0);
    expect(lines.join("\n")).toContain(`migrations applied now (${later.length}): ${later.join(", ")}`);
    expect(schema(c.out)).toEqual(schema(fresh));
  });
});
