// The migrations at a start of the server (src/node/migrate.ts): which files ran is read from d1_migrations by
// name. Production stands at 0001..0009 and 0013; 0010..0012 are on branches that merge later, with smaller numbers.
// 0100 and 0101 are the platform's own series, numbered apart from the product's: the jobs table, and the columns of
// usage_records for what became of a request. 0102 and 0103 follow them by number: the two indexes of the storage count
// (core#97), and the five columns of a device's last save (core#102). 0104 is r7.7: a copied text, the pictures of an
// item, the fingerprints, and a device's last refused save. 0105 is the conversation about an item (project#8): one table.
// 0106 is the question a note was kept from (project#8): one nullable column of `notes`, and no row is rewritten.
import { describe, expect, it } from "vitest";
import { NodeD1Database } from "../src/node/d1";
import { applyMigrations, readMigrations, type Migration } from "../src/node/migrate";

const REAL = readMigrations("migrations");
const names = (db: NodeD1Database): string[] => db.execute<{ name: string }>("SELECT name FROM d1_migrations ORDER BY id", []).results.map((r) => r.name);
const tables = (db: NodeD1Database): string[] => db.execute<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'later_%' ORDER BY name", []).results.map((r) => r.name);
const later = (n: string): Migration => ({ name: `${n}_later.sql`, queries: [`CREATE TABLE later_${n} (id TEXT PRIMARY KEY)`] });

describe("migrations: what has not run is every file d1_migrations does not name", () => {
  it("the repository's own files are 0001..0009, 0013 and 0100..0106, and a new database gets them in that order", () => {
    expect(REAL.map((m) => m.name.slice(0, 4))).toEqual(["0001", "0002", "0003", "0004", "0005", "0006", "0007", "0008", "0009", "0013", "0100", "0101", "0102", "0103", "0104", "0105", "0106"]);
    const db = new NodeD1Database(":memory:");
    expect(applyMigrations(db, REAL)).toEqual(REAL.map((m) => m.name));
    expect(applyMigrations(db, REAL)).toEqual([]);
    db.close();
  });

  it("0106 on a database that holds notes: every note that was there has no question, and nothing else of it changed", () => {
    const db = new NodeD1Database(":memory:");
    const before = REAL.filter((m) => m.name < "0106");
    expect(before).toHaveLength(REAL.length - 1);
    applyMigrations(db, before);
    const columns = () => db.execute<{ name: string; type: string; notnull: number; dflt_value: unknown }>("SELECT name, type, \"notnull\", dflt_value FROM pragma_table_info('notes') ORDER BY cid", []).results;
    const old = columns();
    expect(old.map((c) => c.name)).not.toContain("question");
    // Three notes as the version before wrote them: one kept from a conversation (its body opens with the question),
    // one handed back by an assistant with a file, one pasted back that came out of no item.
    const insert = `INSERT INTO notes (id, user_id, title, body, item_id, item_title, item_url, digest_day, sources, asset_ids, assistant_id, assistant_name, submitted_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    const rows: unknown[][] = [
      ["note_kept", "usr_a", "Brewing green tea", '> Question: Which passage?\n\nThe text says "cooler water".', "itm_1", "Brewing green tea", null, "2026-12-09", "[]", "[]", "ast_w", "Built-in assistant", "user", 1765300000000],
      ["note_handed", "usr_a", "What came out of it", "> 问：哪一段？\n\n第一段。", "itm_1", "Brewing green tea", "https://example.com/tea", null, '[{"title":"A source","url":"https://example.com/s"}]', '["ast_file_1"]', "ast_c", "Talker", "assistant", 1765300001000],
      ["note_free", "usr_b", "A thought", "Nothing saved led to this.", null, null, null, null, "[]", "[]", null, "", "user", 1765300002000],
    ];
    for (const row of rows) db.execute(insert, row);
    db.execute("INSERT INTO notes_fts (note_id, user_id, title, body) SELECT id, user_id, title, body FROM notes ORDER BY rowid", []);
    const read = (what: string) => db.execute<Record<string, unknown>>(`SELECT ${what} FROM notes ORDER BY rowid`, []).results;
    const was = read("rowid, *");
    const index = () => db.execute("SELECT note_id, user_id, title, body FROM notes_fts ORDER BY rowid", []).results;
    const indexWas = index();
    const indexes = () => db.execute("SELECT name, sql FROM sqlite_schema WHERE tbl_name = 'notes' AND type = 'index' ORDER BY name", []).results;
    const indexesWere = indexes();

    expect(applyMigrations(db, REAL)).toEqual(["0106_note_question.sql"]);
    // One column more, the last, nullable and without a default; the others are as they were.
    expect(columns()).toEqual([...old, { name: "question", type: "TEXT", notnull: 0, dflt_value: null }]);
    expect(indexes()).toEqual(indexesWere);
    // The rows: the new column is NULL in each (the body is not read for it), and every other value is the same.
    // (Read with a statement of its own: the adapter keeps the column names of a statement it has prepared, so the
    // one from before the migration still gives the row without the new column, which is what a process of the
    // version before sees while it runs beside this one.)
    expect(read("rowid, *")).toEqual(was);
    expect(read("rowid AS rowid, *")).toEqual(was.map((row) => ({ ...row, question: null })));
    expect(index()).toEqual(indexWas);
    // The statement of the version before (it names its columns, without `question`) still writes a note.
    db.execute(insert, ["note_old_process", "usr_a", "t", "b", null, null, null, null, "[]", "[]", null, "", "user", 1765300003000]);
    expect(read("id, question").at(-1)).toEqual({ id: "note_old_process", question: null });
    expect(applyMigrations(db, REAL)).toEqual([]);
    db.close();
  });

  it("files with a smaller number than one that ran are applied when they arrive, once, in the order of their names", () => {
    const db = new NodeD1Database(":memory:");
    applyMigrations(db, REAL);
    const merged = [...REAL, later("0012"), later("0010"), later("0011")].sort((a, b) => (a.name < b.name ? -1 : 1));
    expect(merged.map((m) => m.name.slice(0, 4)).slice(-11)).toEqual(["0010", "0011", "0012", "0013", "0100", "0101", "0102", "0103", "0104", "0105", "0106"]);
    expect(applyMigrations(db, merged)).toEqual(["0010_later.sql", "0011_later.sql", "0012_later.sql"]);
    expect(tables(db)).toEqual(["later_0010", "later_0011", "later_0012"]);
    // 0013 and 0100..0106 have their one row still: they were not run again.
    expect(names(db)).toEqual([...REAL.map((m) => m.name), "0010_later.sql", "0011_later.sql", "0012_later.sql"]);
    expect(applyMigrations(db, merged)).toEqual([]);
    db.close();
  });

  it("a database that stopped at 0009 gets 0010 before 0013; one of them arriving alone later is still applied", () => {
    const db = new NodeD1Database(":memory:");
    applyMigrations(db, REAL.slice(0, 9));
    expect(applyMigrations(db, [...REAL.slice(0, 9), later("0010"), ...REAL.slice(9)])).toEqual(["0010_later.sql", ...REAL.slice(9).map((m) => m.name)]);
    expect(applyMigrations(db, [...REAL.slice(0, 9), later("0010"), later("0011"), ...REAL.slice(9)])).toEqual(["0011_later.sql"]);
    db.close();
  });

  it("a file that fails leaves no row and nothing of itself; the ones before it stay", () => {
    const db = new NodeD1Database(":memory:");
    const broken: Migration = { name: "0011_broken.sql", queries: ["CREATE TABLE later_half (id TEXT);\nINSERT INTO no_such_table VALUES (1)"] };
    expect(() => applyMigrations(db, [later("0010"), broken, later("0012")])).toThrow(/no_such_table/);
    expect(names(db)).toEqual(["0010_later.sql"]);
    expect(tables(db)).toEqual(["later_0010"]);
    db.close();
  });
});
