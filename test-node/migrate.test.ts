// The migrations at a start of the server (src/node/migrate.ts): which files ran is read from d1_migrations by
// name. Production stands at 0001..0009 and 0013; 0010..0012 are on branches that merge later, with smaller numbers.
// 0100 and 0101 are the platform's own series, numbered apart from the product's: the jobs table, and the columns of
// usage_records for what became of a request. 0102 and 0103 follow them by number: the two indexes of the storage count
// (core#97), and the five columns of a device's last save (core#102). 0104 is r7.7: a copied text, the pictures of an
// item, the fingerprints, and a device's last refused save. 0105 is the conversation about an item (project#8): one table.
// 0106 is the question a note was kept from (project#8): one nullable column of `notes`, filled once for the notes kept
// before it from the first line of their body; the body and every other column stay as they were.
// 0107 is the wait of an item whose analysis failed because the model's side was down (core#137): two columns of
// `items`, and no row is changed.
// 0108 is what an automatic lookup found about a post (core#142): one nullable column of `items`, and no row is changed.
// 0109 is why an item's content could not be had and where a picture of an item came from (core#167): one nullable
// column of `items` and one of `item_attachments`, and no row is changed.
// 0110 is keys (core#186): three new tables and their indexes, every statement `IF NOT EXISTS`; no table that was
// there is changed and no row is written.
// 0111 is the hash kept aside of a key that was revoked (core#250): one nullable column of `keys` and one index over
// it, and no row is changed.
// 0112 switches FTS5's secure-delete on for the index of the notes and writes the index out again once (core#268):
// no table and no row is changed. Its own cases are in test-node/fts-secure-delete-268.test.ts.
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { NodeD1Database } from "../src/node/d1";
import { applyMigrations, readMigrations, type Migration } from "../src/node/migrate";
import { REVOKED_KEY_SET } from "../src/services/keys";

const REAL = readMigrations("migrations");
const ALL = REAL;
const names = (db: NodeD1Database): string[] => db.execute<{ name: string }>("SELECT name FROM d1_migrations ORDER BY id", []).results.map((r) => r.name);
const tables = (db: NodeD1Database): string[] => db.execute<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'later_%' ORDER BY name", []).results.map((r) => r.name);
const later = (n: string): Migration => ({ name: `${n}_later.sql`, queries: [`CREATE TABLE later_${n} (id TEXT PRIMARY KEY)`] });

describe("migrations: what has not run is every file d1_migrations does not name", () => {
  it("the repository's own files are 0001..0009, 0013 and 0100..0112, and a new database gets them in that order", () => {
    expect(REAL.map((m) => m.name.slice(0, 4))).toEqual(["0001", "0002", "0003", "0004", "0005", "0006", "0007", "0008", "0009", "0013", "0100", "0101", "0102", "0103", "0104", "0105", "0106", "0107", "0108", "0109", "0110", "0111", "0112"]);
    const db = new NodeD1Database(":memory:");
    expect(applyMigrations(db, REAL)).toEqual(REAL.map((m) => m.name));
    expect(applyMigrations(db, REAL)).toEqual([]);
    db.close();
  });

  it("0106 on a database that holds notes: the ones kept from a conversation get the question of their first line, once; every other note has none, and nothing else changed", () => {
    const db = new NodeD1Database(":memory:");
    // The files as they were when 0106 was the last one.
    const REAL = ALL.filter((m) => m.name < "0107");
    const before = REAL.filter((m) => m.name < "0106");
    expect(before).toHaveLength(REAL.length - 1);
    applyMigrations(db, before);
    const columns = () => db.execute<{ name: string; type: string; notnull: number; dflt_value: unknown }>("SELECT name, type, \"notnull\", dflt_value FROM pragma_table_info('notes') ORDER BY cid", []).results;
    const old = columns();
    expect(old.map((c) => c.name)).not.toContain("question");
    // Notes as the version before wrote them. `keep` names its note `note_` and 64 hex digits (handlers/thread.ts);
    // every other note has `note_` and 16 random characters (newId).
    const kept = (n: number) => `note_${n.toString(16).padStart(2, "0").repeat(32)}`;
    const insert = `INSERT INTO notes (id, user_id, title, body, item_id, item_title, item_url, digest_day, sources, asset_ids, assistant_id, assistant_name, submitted_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    const note = (id: string, body: string, by: "user" | "assistant" = "user") => [id, "usr_a", "Brewing green tea", body, "itm_1", "Brewing green tea", null, "2026-12-09", "[]", "[]", "ast_w", "Built-in assistant", by, 1765300000000];
    const rows: unknown[][] = [
      // Kept from a conversation, one in each language. The answer may quote a question further down: only the first line counts.
      note(kept(1), "> 问：哪一段讲水温？它说的“凉一点”是多少度\n\n第一段。\n\n> 问：这不是第一行\n\n也不算。"),
      note(kept(2), '> Question: Which passage? It says: "cooler water"\n\nThe text says "cooler water".\n> Question: not the first line'),
      // Pasted back by the user, and handed back by an assistant with a file: the body opens the same way, the id is not a kept one.
      note("note_AbCdEfGhIjKl-_09", "> 问：哪一段？\n\n第一段。"),
      ["note_QrStUvWxYz012345", "usr_a", "What came out of it", "> Question: Which passage?\n\nThe first.", "itm_1", "Brewing green tea", "https://example.com/tea", null, '[{"title":"A source","url":"https://example.com/s"}]', '["ast_file_1"]', "ast_c", "Talker", "assistant", 1765300001000],
      // Kept ones whose first line is not what `keep` writes: another label, no empty line after it, no second line at
      // all, nothing after the label.
      note(kept(3), "问：哪一段？\n\n第一段。"),
      note(kept(4), "> question: Which passage?\n\nThe first."),
      note(kept(5), "> 问:哪一段？\n\n第一段。"),
      note(kept(6), "> 问：哪一段？\n第一段。\n\n第二段。"),
      note(kept(7), "> Question: Which passage?\r\n\r\nThe first."),
      note(kept(8), "> Question: Which passage?"),
      note(kept(9), "> 问：\n\n第一段。"),
      note(kept(10), "> Question: \n\nThe first."),
      // As long as a kept id, but not 64 hex digits; and a note that came out of no item.
      note(`note_${"0123456789abcdeg".repeat(4)}`, "> 问：哪一段？\n\n第一段。"),
      ["note_free000000000000", "usr_b", "A thought", "Nothing saved led to this.", null, null, null, null, "[]", "[]", null, "", "user", 1765300002000],
    ];
    for (const row of rows) db.execute(insert, row);
    db.execute("INSERT INTO notes_fts (note_id, user_id, title, body) SELECT id, user_id, title, body FROM notes ORDER BY rowid", []);
    const read = (what: string) => db.execute<Record<string, unknown>>(`SELECT ${what} FROM notes ORDER BY rowid`, []).results;
    const was = read("rowid, *");
    const index = () => db.execute("SELECT note_id, user_id, title, body FROM notes_fts ORDER BY rowid", []).results;
    const indexWas = index();
    const indexes = () => db.execute("SELECT name, sql FROM sqlite_schema WHERE tbl_name = 'notes' AND type = 'index' ORDER BY name", []).results;
    const indexesWere = indexes();
    // The two numbers to compare when the migration is rehearsed on a copy of a database (the statement the PR gives): rows only, no content.
    const COUNT = `SELECT
      (SELECT count(*) FROM notes
        WHERE length(id) = 69 AND substr(id, 1, 5) = 'note_' AND substr(id, 6) NOT GLOB '*[^0-9a-f]*'
          AND substr(body, instr(body, char(10)) + 1, 1) = char(10)
          AND ((substr(body, 1, 4) = '> 问：' AND instr(body, char(10)) > 5)
            OR (substr(body, 1, 12) = '> Question: ' AND instr(body, char(10)) > 13))) AS matching,
      (SELECT count(*) FROM notes WHERE question IS NOT NULL) AS filled`;
    const count = () => db.execute<{ matching: number; filled: number }>(COUNT, []).results[0];

    expect(applyMigrations(db, REAL)).toEqual(["0106_note_question.sql"]);
    // One column more, the last, nullable and without a default; the others are as they were.
    expect(columns()).toEqual([...old, { name: "question", type: "TEXT", notnull: 0, dflt_value: null }]);
    expect(indexes()).toEqual(indexesWere);
    // The rows: the two kept ones have the words of their first line without the label, each other row has NULL, and
    // every other value of every row is the same, the body included.
    // (Read with a statement of its own: the adapter keeps the column names of a statement it has prepared, so the
    // one from before the migration still gives the row without the new column, which is what a process of the
    // version before sees while it runs beside this one.)
    const questions: Record<string, string> = {
      [kept(1)]: "哪一段讲水温？它说的“凉一点”是多少度",
      [kept(2)]: 'Which passage? It says: "cooler water"',
    };
    expect(read("rowid, *")).toEqual(was);
    const now = read("rowid AS rowid, *");
    expect(now).toEqual(was.map((row) => ({ ...row, question: questions[row.id as string] ?? null })));
    for (const row of now.filter((r) => r.question !== null)) {
      const first = (row.body as string).split("\n")[0];
      expect([`> 问：${row.question}`, `> Question: ${row.question}`]).toContain(first);
    }
    expect(index()).toEqual(indexWas);
    expect(count()).toEqual({ matching: 2, filled: 2 });
    // The statement of the version before (it names its columns, without `question`) still writes a note, a kept one
    // too: that one has no question (nothing fills it in after the migration).
    db.execute(insert, note(kept(11), "> 问：重叠的时候存的\n\n答。"));
    expect(read("id, question").at(-1)).toEqual({ id: kept(11), question: null });
    db.execute("DELETE FROM notes WHERE id = ?", [kept(11)]);
    expect(applyMigrations(db, REAL)).toEqual([]);

    // The filling run a second time, by itself: no error, and a value that is there is not replaced, whether the
    // migration wrote it or `keep` did since (here: other words than the first line has).
    db.execute("UPDATE notes SET question = ? WHERE id = ?", ["written since", kept(2)]);
    const second = read("rowid AS rowid, *");
    const sql = REAL.at(-1)!.queries.join("\n");
    const filling = sql.slice(sql.indexOf("\nUPDATE notes"));
    expect(filling.match(/^UPDATE notes$/gm)).toHaveLength(2);
    expect(applyMigrations(db, [...REAL, { name: "0106_again.sql", queries: [filling] }])).toEqual(["0106_again.sql"]);
    expect(read("rowid AS rowid, *")).toEqual(second);
    expect(index()).toEqual(indexWas);
    db.close();
  });

  it("0107 on a database that holds items: two columns more on `items`, every item starts with no wait and no such failure, and nothing else changed", () => {
    const db = new NodeD1Database(":memory:");
    // The files as they were when 0107 was the last one.
    const REAL = ALL.filter((m) => m.name < "0108");
    const before = REAL.filter((m) => m.name < "0107");
    expect(before).toHaveLength(REAL.length - 1);
    applyMigrations(db, before);
    const columns = () => db.execute<{ name: string; type: string; notnull: number; dflt_value: unknown }>("SELECT name, type, \"notnull\", dflt_value FROM pragma_table_info('items') ORDER BY cid", []).results;
    const indexes = () => db.execute<{ name: string; sql: string | null }>("SELECT name, sql FROM sqlite_schema WHERE type = 'index' ORDER BY name", []).results;
    const old = columns();
    const indexesWere = indexes();
    db.execute("INSERT INTO users (id, email, created_at) VALUES ('usr_1', 'ann@example.com', 1)", []);
    // Items as the version before left them: one never tried, one that failed twice, one the outage of core#137 took
    // to 60 failures and gave up (analysed, with its "could not be read" in `analyses`).
    const insert = (id: string, attempts: number, analysedAt: number | null) =>
      db.execute(
        "INSERT INTO items (id, user_id, kind, title, opening, source, expiry_days, expires_at, hard_expires_at, created_at, triaged_at, analysed_at, analysis_attempts) VALUES (?, 'usr_1', 'text', 't', 'o', 'web', 30, 100, 200, 1, 2, ?, ?)",
        [id, analysedAt, attempts],
      );
    insert("itm_new", 0, null);
    insert("itm_twice", 2, null);
    insert("itm_given_up", 60, 3);
    db.execute("INSERT INTO analyses (item_id, user_id, unavailable, summary, points, assistant_id, claim_id, created_at) VALUES ('itm_given_up', 'usr_1', 1, 'Content could not be read', '[]', 'ast_1', 'clm_1', 3)", []);
    // The adapter remembers a statement's columns by its text (src/node/d1.ts): after the migration the rows are read
    // with another text, as a process started after it does.
    const read = (table: string, when = "") => db.execute<Record<string, unknown>>(`SELECT rowid AS rowid, * FROM ${table} ORDER BY rowid${when}`, []).results;
    const itemsWere = read("items");
    const analysesWere = read("analyses");

    expect(applyMigrations(db, REAL)).toEqual(["0107_analysis_outage.sql"]);
    // Two columns more, the last two; the others are as they were, and so is every index.
    expect(columns()).toEqual([
      ...old,
      { name: "analysis_outage_attempts", type: "INTEGER", notnull: 1, dflt_value: "0" },
      { name: "analysis_retry_at", type: "INTEGER", notnull: 0, dflt_value: null },
    ]);
    expect(indexes()).toEqual(indexesWere);
    // No row was changed: each item is what it was, with no such failure on record and no wait.
    expect(read("items", " -- after")).toEqual(itemsWere.map((r) => ({ ...r, analysis_outage_attempts: 0, analysis_retry_at: null })));
    expect(read("analyses", " -- after")).toEqual(analysesWere);
    // The version before writes an item by naming its columns: it still can, and the row takes the defaults.
    insert("itm_by_old_version", 1, null);
    expect(db.execute("SELECT analysis_attempts, analysis_outage_attempts, analysis_retry_at FROM items WHERE id = 'itm_by_old_version'", []).results).toEqual([
      { analysis_attempts: 1, analysis_outage_attempts: 0, analysis_retry_at: null },
    ]);
    expect(applyMigrations(db, REAL)).toEqual([]);
    db.close();
  });

  it("0108 on a database that holds items: one column more on `items`, empty for every item there is, and nothing else changed", () => {
    const db = new NodeD1Database(":memory:");
    // The files as they were when 0108 was the last one.
    const REAL = ALL.filter((m) => m.name < "0109");
    const before = REAL.filter((m) => m.name < "0108");
    expect(before).toHaveLength(REAL.length - 1);
    applyMigrations(db, before);
    const columns = () => db.execute<{ name: string; type: string; notnull: number; dflt_value: unknown }>("SELECT name, type, \"notnull\", dflt_value FROM pragma_table_info('items') ORDER BY cid", []).results;
    const indexes = () => db.execute<{ name: string; sql: string | null }>("SELECT name, sql FROM sqlite_schema WHERE type = 'index' ORDER BY name", []).results;
    const old = columns();
    const indexesWere = indexes();
    db.execute("INSERT INTO users (id, email, created_at) VALUES ('usr_1', 'ann@example.com', 1)", []);
    // Items as the version before left them: a link that was read, with its text and the words of its video, and one that was not.
    const insert = (id: string, body: string | null, unavailable: number) =>
      db.execute(
        "INSERT INTO items (id, user_id, kind, url, title, opening, body, recognized_text, video_state, source, content_unavailable, fetch_state, expiry_days, expires_at, hard_expires_at, created_at) VALUES (?, 'usr_1', 'link', 'https://example.com/a', 't', ?, ?, ?, ?, 'web', ?, ?, 30, 100, 200, 1)",
        [id, body ?? "", body, body ? "what the video says" : null, body ? "recognized" : null, unavailable, body ? "done" : "failed"],
      );
    insert("itm_read", "the author's own words", 0);
    insert("itm_not_read", null, 1);
    // The adapter remembers a statement's columns by its text (src/node/d1.ts): after the migration the rows are read
    // with another text, as a process started after it does.
    const read = (when = "") => db.execute<Record<string, unknown>>(`SELECT rowid AS rowid, * FROM items ORDER BY rowid${when}`, []).results;
    const itemsWere = read();

    expect(applyMigrations(db, REAL)).toEqual(["0108_auto_lookup.sql"]);
    // One column more, the last; the others are as they were, and so is every index.
    expect(columns()).toEqual([...old, { name: "auto_lookup", type: "TEXT", notnull: 0, dflt_value: null }]);
    expect(indexes()).toEqual(indexesWere);
    // No row was changed: each item is what it was, with nothing looked up.
    expect(read(" -- after")).toEqual(itemsWere.map((r) => ({ ...r, auto_lookup: null })));
    // The version before writes an item by naming its columns: it still can, and the column stays empty.
    insert("itm_by_old_version", "words", 0);
    expect(db.execute("SELECT body, auto_lookup FROM items WHERE id = 'itm_by_old_version'", []).results).toEqual([{ body: "words", auto_lookup: null }]);
    expect(applyMigrations(db, REAL)).toEqual([]);
    db.close();
  });

  it("0109 on a database that holds items and their pictures: one column more on `items` and one on `item_attachments`, empty for every row there is, and nothing else changed", () => {
    const db = new NodeD1Database(":memory:");
    // The files as they were when 0109 was the last one.
    const REAL = ALL.filter((m) => m.name < "0110");
    const before = REAL.filter((m) => m.name < "0109");
    expect(before).toHaveLength(REAL.length - 1);
    applyMigrations(db, before);
    const columns = (table: string) => db.execute<{ name: string; type: string; notnull: number; dflt_value: unknown }>(`SELECT name, type, "notnull", dflt_value FROM pragma_table_info('${table}') ORDER BY cid`, []).results;
    const schema = () => db.execute<{ type: string; name: string; sql: string | null }>("SELECT type, name, sql FROM sqlite_schema WHERE name NOT IN ('items', 'item_attachments', 'd1_migrations') ORDER BY type, name", []).results;
    const [itemsHad, picturesHad, restWas] = [columns("items"), columns("item_attachments"), schema()];
    db.execute("INSERT INTO users (id, email, created_at) VALUES ('usr_1', 'ann@example.com', 1)", []);
    // Rows as the version before left them: an item whose content was had, one whose content was not, and a picture a client sent.
    const insertItem = (id: string, body: string | null, unavailable: number) =>
      db.execute(
        "INSERT INTO items (id, user_id, kind, url, title, opening, body, source, content_unavailable, fetch_state, expiry_days, expires_at, hard_expires_at, created_at) VALUES (?, 'usr_1', 'link', 'https://example.com/a', 't', ?, ?, 'web', ?, ?, 30, 100, 200, 1)",
        [id, body ?? "", body, unavailable, body ? "done" : "failed"],
      );
    const insertPicture = (itemId: string, assetId: string) => db.execute("INSERT INTO item_attachments (item_id, user_id, asset_id, created_at) VALUES (?, 'usr_1', ?, 1)", [itemId, assetId]);
    insertItem("itm_read", "the author's own words", 0);
    insertItem("itm_not_read", null, 1);
    insertPicture("itm_not_read", "fil_1");
    // The adapter remembers a statement's columns by its text (src/node/d1.ts): after the migration the rows are read
    // with another text, as a process started after it does.
    const read = (table: string, when = "") => db.execute<Record<string, unknown>>(`SELECT rowid AS rowid, * FROM ${table} ORDER BY rowid${when}`, []).results;
    const [itemsWere, picturesWere] = [read("items"), read("item_attachments")];

    expect(applyMigrations(db, REAL)).toEqual(["0109_unavailable_reason.sql"]);
    // One column more on each of the two tables, the last; the others are as they were, and so is every other table and every index.
    expect(columns("items")).toEqual([...itemsHad, { name: "unavailable_reason", type: "TEXT", notnull: 0, dflt_value: null }]);
    expect(columns("item_attachments")).toEqual([...picturesHad, { name: "source", type: "TEXT", notnull: 0, dflt_value: null }]);
    expect(schema()).toEqual(restWas);
    // No row was changed: an item that was not read has no reason, as a client was told before, and a picture is a client's.
    expect(read("items", " -- after")).toEqual(itemsWere.map((r) => ({ ...r, unavailable_reason: null })));
    expect(read("item_attachments", " -- after")).toEqual(picturesWere.map((r) => ({ ...r, source: null })));
    // The version before writes an item and a picture by naming their columns: it still can, and the two columns stay empty.
    insertItem("itm_by_old_version", null, 1);
    insertPicture("itm_by_old_version", "fil_2");
    expect(db.execute("SELECT content_unavailable, unavailable_reason FROM items WHERE id = 'itm_by_old_version'", []).results).toEqual([{ content_unavailable: 1, unavailable_reason: null }]);
    expect(db.execute("SELECT asset_id, source FROM item_attachments WHERE item_id = 'itm_by_old_version'", []).results).toEqual([{ asset_id: "fil_2", source: null }]);
    expect(applyMigrations(db, REAL)).toEqual([]);
    db.close();
  });

  it("0110 on a database of the version before: three tables and their indexes more, nothing that was there changed, no row touched; run twice it changes nothing", () => {
    // The structure the migration meets: every file below 0110, on an empty database. That is the structure of the
    // version that is live (v1.35.3) and of `main` alike: both end at 0109 with the same twenty files. To build it
    // from another checkout's files (the proof for the pull request), KEYS_MIGRATION_BASE names its `migrations`.
    const base = process.env.KEYS_MIGRATION_BASE ? readMigrations(process.env.KEYS_MIGRATION_BASE) : ALL.filter((m) => m.name < "0110");
    expect(base.map((m) => m.name).at(-1)).toBe("0109_unavailable_reason.sql");
    expect(base).toHaveLength(20);
    const keys = ALL.find((m) => m.name === "0110_keys.sql")!;
    // This checkout's files as they were when 0110 was the last one.
    const UPTO = ALL.filter((m) => m.name < "0111");
    // It only adds: every statement makes a table or an index, and only if it is not there.
    const text = keys.queries.join("\n");
    const statements = text.replace(/--[^\n]*/g, "").split(";").map((q) => q.trim().replace(/\s+/g, " ")).filter(Boolean);
    expect(statements.map((q) => /^CREATE (?:UNIQUE )?(?:TABLE|INDEX) IF NOT EXISTS \w+/.exec(q)?.[0] ?? `not an addition: ${q.slice(0, 40)}`)).toEqual([
      "CREATE TABLE IF NOT EXISTS keys",
      "CREATE UNIQUE INDEX IF NOT EXISTS keys_hash",
      "CREATE INDEX IF NOT EXISTS keys_user",
      "CREATE INDEX IF NOT EXISTS keys_assistant",
      "CREATE TABLE IF NOT EXISTS key_activity_daily",
      "CREATE UNIQUE INDEX IF NOT EXISTS key_activity_daily_line",
      "CREATE INDEX IF NOT EXISTS key_activity_daily_expires",
      "CREATE TABLE IF NOT EXISTS key_activity",
      "CREATE INDEX IF NOT EXISTS key_activity_key",
      "CREATE INDEX IF NOT EXISTS key_activity_expires",
    ]);
    expect(statements.join("\n")).not.toMatch(/\b(ALTER|DROP|UPDATE|DELETE|INSERT|REPLACE|RENAME|PRAGMA)\b/i);

    const db = new NodeD1Database(":memory:");
    applyMigrations(db, base);
    const schema = () => db.execute<{ type: string; name: string; tbl_name: string; sql: string | null }>("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name", []).results;
    const was = schema();
    expect(was.filter((o) => /^(keys|key_activity)/.test(o.tbl_name)).map((o) => o.name)).toEqual([]);
    // Rows as the version before leaves them, in the tables keys are about.
    db.execute("INSERT INTO users (id, email, created_at) VALUES ('usr_1', 'ann@example.com', 1)", []);
    db.execute("INSERT INTO devices (id, user_id, name, client, tier, credential_hash, created_at) VALUES ('dev_1', 'usr_1', 'Shortcut', 'shortcut', 'save', 'hash-of-a-device', 1)", []);
    db.execute("INSERT INTO assistants (id, user_id, name, kind, steps, connected_at) VALUES ('ast_1', 'usr_1', 'Helper', 'scheduled', '[\"analysis\"]', 1)", []);
    const rows = (when = "") => ["users", "devices", "assistants", "items"].map((t) => db.execute<Record<string, unknown>>(`SELECT * FROM ${t} ORDER BY rowid${when}`, []).results);
    const rowsWere = rows();
    const counts = () => was.filter((o) => o.type === "table" && !o.name.startsWith("sqlite_")).map((o) => `${o.name} ${db.execute<{ n: number }>(`SELECT COUNT(*) AS n FROM "${o.name}" -- ${Math.random()}`, []).results[0]!.n}`);
    const countsWere = counts().filter((c) => !c.startsWith("d1_migrations "));

    if (!process.env.KEYS_MIGRATION_BASE) expect(applyMigrations(db, UPTO)).toEqual(["0110_keys.sql"]);
    else expect(applyMigrations(db, [...base, keys])).toEqual(["0110_keys.sql"]);
    const now = schema();
    // Everything that was there is there as it was, to the letter.
    expect(now.filter((o) => was.some((w) => w.name === o.name))).toEqual(was);
    // What is new: the three tables, the index of each one's primary key, and the seven indexes of the file.
    expect(now.filter((o) => !was.some((w) => w.name === o.name)).map((o) => `${o.type} ${o.name} on ${o.tbl_name}`)).toEqual([
      "index key_activity_daily_expires on key_activity_daily",
      "index key_activity_daily_line on key_activity_daily",
      "index key_activity_expires on key_activity",
      "index key_activity_key on key_activity",
      "index keys_assistant on keys",
      "index keys_hash on keys",
      "index keys_user on keys",
      "index sqlite_autoindex_key_activity_1 on key_activity",
      "index sqlite_autoindex_key_activity_daily_1 on key_activity_daily",
      "index sqlite_autoindex_keys_1 on keys",
      "table key_activity on key_activity",
      "table key_activity_daily on key_activity_daily",
      "table keys on keys",
    ]);
    // No row was written, changed or removed, in any table that was there; the new tables are empty.
    expect(rows(" -- after")).toEqual(rowsWere);
    expect(counts().filter((c) => !c.startsWith("d1_migrations "))).toEqual(countsWere);
    for (const t of ["keys", "key_activity", "key_activity_daily"]) expect(db.execute(`SELECT COUNT(*) AS n FROM ${t}`, []).results).toEqual([{ n: 0 }]);
    // A process of the version before goes on writing its tables by naming their columns.
    db.execute("INSERT INTO devices (id, user_id, name, client, tier, credential_hash, created_at) VALUES ('dev_2', 'usr_1', 'Extension', 'extension', 'save', 'hash-of-another', 2)", []);

    // A second run of the file itself, not held back by d1_migrations: no error, the same structure, and what the
    // new tables hold by then stays.
    db.execute("INSERT INTO keys (id, user_id, name, kind, key_hash, head, tail, created_at) VALUES ('key_1', 'usr_1', 'Clipper', 'writer', 'hash-of-a-key', 'kw_abcd', 'wxyz', 3)", []);
    db.execute("INSERT INTO key_activity (id, user_id, key_id, at, action, expires_at) VALUES ('kal_1', 'usr_1', 'key_1', 3, 'save', 4)", []);
    const afterFirst = schema();
    db.script(text);
    db.script(text);
    expect(schema()).toEqual(afterFirst);
    expect(db.execute("SELECT id, name, kind, head, tail FROM keys", []).results).toEqual([{ id: "key_1", name: "Clipper", kind: "writer", head: "kw_abcd", tail: "wxyz" }]);
    expect(db.execute("SELECT id FROM key_activity", []).results).toEqual([{ id: "kal_1" }]);
    // And through the start of the server a second time: nothing is left to run.
    expect(applyMigrations(db, process.env.KEYS_MIGRATION_BASE ? [...base, keys] : UPTO)).toEqual([]);
    // The way back: the three tables dropped, the database is to the letter what it was before, and the version
    // before runs on it. (The row of d1_migrations is taken out with them, so that the file runs again later.)
    for (const t of ["key_activity", "key_activity_daily", "keys"]) db.execute(`DROP TABLE ${t}`, []);
    db.execute("DELETE FROM d1_migrations WHERE name = '0110_keys.sql'", []);
    expect(schema()).toEqual(was);
    expect(applyMigrations(db, process.env.KEYS_MIGRATION_BASE ? [...base, keys] : UPTO)).toEqual(["0110_keys.sql"]);
    // The proof for the pull request, written where KEYS_MIGRATION_PROOF says: which files the structure was built
    // from (their number, the last one, one hash over their names and texts) and what the migration added to it.
    if (process.env.KEYS_MIGRATION_PROOF) {
      const files = createHash("sha256").update(base.map((m) => `${m.name}\n${m.queries.join("\n")}`).join("\n")).digest("hex").slice(0, 16);
      const from = process.env.KEYS_MIGRATION_BASE ? "files of another checkout" : "this checkout's files below 0110";
      appendFileSync(process.env.KEYS_MIGRATION_PROOF, `0110 proof: base = ${from}: ${base.length} files, last ${base.at(-1)!.name}, sha256 over names and texts ${files}; schema objects before ${was.length}, after ${now.length}, new ${now.length - was.length}; rows of the base untouched; second run changed nothing; way back restores the schema to the letter\n`);
    }
    db.close();
  });

  it("0111 on a database that holds keys: one column more on `keys`, empty for every row there is, one index over it, and nothing else changed", () => {
    const db = new NodeD1Database(":memory:");
    // The files as they were when 0110 was the last one: the structure of the version before.
    const before = ALL.filter((m) => m.name < "0111");
    expect(before.map((m) => m.name).at(-1)).toBe("0110_keys.sql");
    const file = ALL.find((m) => m.name === "0111_key_revoked_hash.sql")!;
    // It only adds: one column, and one index if it is not there.
    const statements = file.queries.join("\n").replace(/--[^\n]*/g, "").split(";").map((q) => q.trim().replace(/\s+/g, " ")).filter(Boolean);
    expect(statements).toEqual(["ALTER TABLE keys ADD COLUMN revoked_hash TEXT", "CREATE INDEX IF NOT EXISTS keys_revoked_hash ON keys (revoked_hash) WHERE revoked_hash IS NOT NULL"]);
    applyMigrations(db, before);
    const columns = () => db.execute<{ name: string; type: string; notnull: number; dflt_value: unknown }>(`SELECT name, type, "notnull", dflt_value FROM pragma_table_info('keys') ORDER BY cid`, []).results;
    const schema = () => db.execute<{ type: string; name: string; tbl_name: string; sql: string | null }>("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT IN ('keys', 'd1_migrations') ORDER BY type, name", []).results;
    const [had, restWas] = [columns(), schema()];
    // Rows as the version before leaves them: a key that works, a key that was revoked (its hash went when it was),
    // a device connected earlier that is listed as a key, and lines of their record.
    db.execute("INSERT INTO users (id, email, created_at) VALUES ('usr_1', 'ann@example.com', 1)", []);
    db.execute("INSERT INTO keys (id, user_id, name, kind, key_hash, head, tail, created_at) VALUES ('key_works', 'usr_1', 'Clipper', 'writer', 'hash-of-a-key', 'kw_abcd', 'wxyz', 2)", []);
    db.execute("INSERT INTO keys (id, user_id, name, kind, key_hash, head, tail, assistant_id, created_at, revoked_at) VALUES ('key_gone', 'usr_1', 'Reader', 'analyzer', NULL, 'ka_abcd', 'wxyz', 'ast_1', 2, 3)", []);
    db.execute("INSERT INTO keys (id, user_id, name, kind, device_id, created_at) VALUES ('dev_1', 'usr_1', 'Shortcut', 'writer', 'dev_1', 1)", []);
    db.execute("INSERT INTO key_activity (id, user_id, key_id, at, action, expires_at) VALUES ('kal_1', 'usr_1', 'key_gone', 3, 'mark', 4)", []);
    db.execute("INSERT INTO key_activity_daily (id, user_id, key_id, day, action, client, count, last_at, expires_at) VALUES ('kal_2', 'usr_1', 'key_works', '2026-11-24', 'read', '', 2, 3, 4)", []);
    // The adapter remembers a statement's columns by its text (src/node/d1.ts): after the migration the rows are read
    // with another text, as a process started after it does.
    const read = (table: string, when = "") => db.execute<Record<string, unknown>>(`SELECT rowid AS rowid, * FROM ${table} ORDER BY rowid${when}`, []).results;
    const [keysWere, linesWere, mergedWere] = [read("keys"), read("key_activity"), read("key_activity_daily")];

    // The files as they were when 0111 was the last one: a later file is not this case's.
    const upTo = ALL.filter((m) => m.name < "0112");
    expect(applyMigrations(db, upTo)).toEqual(["0111_key_revoked_hash.sql"]);
    // One column more on `keys`, the last; the others are as they were.
    expect(columns()).toEqual([...had, { name: "revoked_hash", type: "TEXT", notnull: 0, dflt_value: null }]);
    // Every other table and every index that was there is as it was, to the letter; what is new is the one index.
    const now = schema();
    expect(now.filter((o) => restWas.some((w) => w.name === o.name))).toEqual(restWas);
    expect(now.filter((o) => !restWas.some((w) => w.name === o.name)).map((o) => `${o.type} ${o.name} on ${o.tbl_name}`)).toEqual(["index keys_revoked_hash on keys"]);
    // No row was changed, and nothing is filled in: the key that was revoked before has no hash that could be kept.
    expect(read("keys", " -- after")).toEqual(keysWere.map((r) => ({ ...r, revoked_hash: null })));
    expect(read("key_activity", " -- after")).toEqual(linesWere);
    expect(read("key_activity_daily", " -- after")).toEqual(mergedWere);
    // The version before writes a key by naming its columns and revokes one without naming this column: it still
    // can, beside this version and on the way back, and the column stays empty for such a key.
    db.execute("INSERT INTO keys (id, user_id, name, kind, key_hash, head, tail, created_at) VALUES ('key_by_old_version', 'usr_1', 'Clipper 2', 'writer', 'hash-of-another-key', 'kw_efgh', 'stuv', 5)", []);
    db.execute("UPDATE keys SET revoked_at = 6, key_hash = NULL, cipher = NULL, cipher_version = NULL WHERE id = 'key_by_old_version' AND revoked_at IS NULL", []);
    expect(db.execute("SELECT key_hash, revoked_hash, revoked_at FROM keys WHERE id = 'key_by_old_version'", []).results).toEqual([{ key_hash: null, revoked_hash: null, revoked_at: 6 }]);
    // This version's revoke moves the hash aside, in the one statement: the column gets the hash the row had.
    db.execute(`UPDATE keys SET revoked_at = 7, ${REVOKED_KEY_SET} WHERE id = 'key_works' AND revoked_at IS NULL`, []);
    expect(db.execute("SELECT key_hash, revoked_hash, revoked_at FROM keys WHERE id = 'key_works'", []).results).toEqual([{ key_hash: null, revoked_hash: "hash-of-a-key", revoked_at: 7 }]);
    // The index is the one a credential is looked up by.
    const plan = db.execute<{ detail: string }>("EXPLAIN QUERY PLAN SELECT id FROM keys WHERE revoked_hash = ?", ["hash-of-a-key"]).results.map((r) => r.detail).join("; ");
    expect(plan).toContain("keys_revoked_hash");
    expect(applyMigrations(db, upTo)).toEqual([]);
    db.close();
  });

  it("files with a smaller number than one that ran are applied when they arrive, once, in the order of their names", () => {
    const db = new NodeD1Database(":memory:");
    applyMigrations(db, REAL);
    const merged = [...REAL, later("0012"), later("0010"), later("0011")].sort((a, b) => (a.name < b.name ? -1 : 1));
    expect(merged.map((m) => m.name.slice(0, 4)).slice(-17)).toEqual(["0010", "0011", "0012", "0013", "0100", "0101", "0102", "0103", "0104", "0105", "0106", "0107", "0108", "0109", "0110", "0111", "0112"]);
    expect(applyMigrations(db, merged)).toEqual(["0010_later.sql", "0011_later.sql", "0012_later.sql"]);
    expect(tables(db)).toEqual(["later_0010", "later_0011", "later_0012"]);
    // 0013 and 0100..0109 have their one row still: they were not run again.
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
