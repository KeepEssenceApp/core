// core#268: migration 0112 and the bytes of the database file. test/fts-secure-delete-268.test.ts asks the index
// itself, in both runtimes; here, on Node with the database as a file:
//   - the migration met by a database of the version before, which holds what its deletes left in the index;
//   - the same migration run a second time;
//   - after a delete, whether the two files of the database (core.sqlite and the log beside it) still hold a piece
//     of the deleted note. Its own rows are overwritten as they are deleted (core#141, core#148), so a piece that is
//     still in the file is in the index;
//   - a second connection to the same file, as another process of the service has: the switch is the database's.
// Through the real POST /v1/notes and DELETE /v1/notes/{id}, on the real schema. Every text is made up.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { NodeD1Database } from "../src/node/d1";
import { logEmptier } from "../src/node/log";
import { applyMigrations, readMigrations, type Migration } from "../src/node/migrate";
import { call, idem, makeEnv, signIn } from "../test/helpers";

const ALL = readMigrations("migrations");
const NAME = "0112_notes_fts_secure_delete.sql";
/** The files of the version before: everything up to 0111. */
const BEFORE = ALL.filter((m) => m.name < "0112");

// Made-up words of three characters: each is one piece of the index, and no other note has any of their characters.
const PLUMTHRUSH = "鸫灯壶";
const PEARFINCH = "鹟砚笺";
const SLOECRAKE = "鹀帆篙";
/** A piece is looked for by its second and third character: an index block writes those out wherever the piece is. */
const tail = (word: string) => [...word].slice(1).join("");

let top: string;
let open: NodeD1Database[];
beforeEach(() => {
  top = mkdtempSync(join(tmpdir(), "ke-fts-secure-delete-"));
  open = [];
});
afterEach(() => {
  for (const database of open) {
    try {
      database.close();
    } catch {
      // closed by the test itself
    }
  }
  rmSync(top, { recursive: true, force: true });
});

/**
 * The service's database as a file with the given migrations, and the app in front of it. The connection overwrites
 * what it deletes, and the log is emptied after a user's delete, as the server sets both up.
 */
function service(migrations: Migration[]) {
  const path = join(top, "core.sqlite");
  const database = new NodeD1Database(path);
  open.push(database);
  applyMigrations(database, migrations);
  const asked: (() => void)[] = [];
  const emptier = logEmptier(database, { later: (work) => void asked.push(work), say: () => {} });
  const env = makeEnv({ DB: database as unknown as Env["DB"], EMPTY_LOG: emptier.afterDelete });
  const comeRound = () => asked.splice(0).forEach((work) => work());
  return { env, database, path, wal: `${path}-wal`, emptier, comeRound };
}
type Service = ReturnType<typeof service>;

/** Whether the bytes of the file hold the piece (the text is stored as UTF-8). */
const holds = (file: string, word: string) => existsSync(file) && readFileSync(file).includes(Buffer.from(tail(word), "utf8"));
const onDisk = (s: Service, word: string) => holds(s.path, word) || holds(s.wal, word);
/** In how many blocks of the index the piece is. */
const inIndex = (s: Service, word: string) => Number(s.database.execute<{ n: number }>("SELECT count(*) AS n FROM notes_fts_data WHERE instr(block, CAST(?1 AS BLOB)) > 0", [tail(word)]).results[0]!.n);
const matched = (s: Service, word: string) => s.database.execute<{ note_id: string }>("SELECT note_id FROM notes_fts WHERE notes_fts MATCH ?1 ORDER BY rowid", [`"${word}"`]).results.map((r) => r.note_id);
const option = (s: Service) => s.database.execute("SELECT k, v FROM notes_fts_config WHERE k = 'secure-delete'", []).results;
/** The statements of a file, without its comments. */
const statements = (file: Migration) => file.queries.join("\n").replace(/--[^\n]*/g, "").split(";").map((q) => q.trim().replace(/\s+/g, " ")).filter(Boolean);
/** Each table's rows as they are, by rowid. `tag` makes the text of the statement new: the adapter remembers a statement's columns by its text. */
const rowsOf = (s: Service, table: string, tag: string) => s.database.execute<Record<string, unknown>>(`SELECT rowid AS rowid, * FROM ${table} ORDER BY rowid -- ${tag}`, []).results;
const schema = (s: Service) => s.database.execute("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name <> 'd1_migrations' ORDER BY type, name", []).results;

async function paste(s: Service, token: string, title: string, body: string) {
  const r = await call(s.env, "POST", "/v1/notes", { token, body: { title, body }, idem: idem() });
  expect(r.status).toBe(201);
  return r.json.id as string;
}
/** The user's delete, and what the server does once its answer is out: the log is emptied. */
async function remove(s: Service, token: string, id: string) {
  expect((await call(s.env, "DELETE", `/v1/notes/${id}`, { token })).status).toBe(204);
  s.comeRound();
  expect(statSync(s.wal).size).toBe(0);
}

describe("core#268: migration 0112, and what a delete leaves in the database file", () => {
  it("0112 on a database of the version before, which holds what its deletes left: the switch is on, the index no longer holds the deleted note's pieces and the file does not either; no row and no table is changed", async () => {
    expect(BEFORE.map((m) => m.name).at(-1)).toBe("0111_key_revoked_hash.sql");
    const file = ALL.find((m) => m.name === NAME)!;
    // Two statements, both on the index's own table: the switch, and the index written out again once.
    expect(statements(file)).toEqual(["INSERT INTO notes_fts (notes_fts, rank) VALUES ('secure-delete', 1)", "INSERT INTO notes_fts (notes_fts) VALUES ('optimize')"]);

    const s = service(BEFORE);
    expect(option(s)).toEqual([]);
    const ann = await signIn(s.env);
    const first = await paste(s, ann.token, "Pearfinch kettle", `The label ${PEARFINCH} is on the other tin.`);
    const goes = await paste(s, ann.token, "Plumthrush kettle", `Eighty degrees, says the label ${PLUMTHRUSH} on the tin.`);
    const last = await paste(s, ann.token, "Quincewren kettle", "Two minutes was right for the green tea.");
    await remove(s, ann.token, goes);
    // As it was before this migration: the note is out of every answer, its rows are overwritten, the log is empty,
    // and a piece of it is still in the index, and so in the file.
    expect(matched(s, PLUMTHRUSH)).toEqual([]);
    expect(inIndex(s, PLUMTHRUSH)).toBeGreaterThan(0);
    expect(holds(s.path, PLUMTHRUSH)).toBe(true);

    const tables = ["notes", "notes_fts", "notes_fts_content", "notes_fts_docsize", "users", "devices", "idempotency"];
    const were = Object.fromEntries(tables.map((t) => [t, rowsOf(s, t, "before")]));
    const shape = schema(s);

    expect(applyMigrations(s.database, ALL)).toEqual([NAME]);

    expect(option(s)).toEqual([{ k: "secure-delete", v: 1 }]);
    // What the earlier delete left is not in the index any more.
    expect(inIndex(s, PLUMTHRUSH)).toBe(0);
    // No table, index or trigger is different, and no row: not of the notes, not of what the index answers with,
    // not of anything else.
    expect(schema(s)).toEqual(shape);
    expect(Object.fromEntries(tables.map((t) => [t, rowsOf(s, t, "after")]))).toEqual(were);
    // The notes that are there are found as before.
    expect(matched(s, PEARFINCH)).toEqual([first]);
    expect(matched(s, "green tea")).toEqual([last]);
    expect(inIndex(s, PEARFINCH)).toBeGreaterThan(0);
    // The server empties the log once as it starts, which is right after its migrations (src/node/server.ts): then
    // neither file holds the piece.
    s.emptier.afterDelete();
    s.comeRound();
    expect(statSync(s.wal).size).toBe(0);
    expect(onDisk(s, PLUMTHRUSH)).toBe(false);
    expect(holds(s.path, PEARFINCH)).toBe(true);
    // And it is applied once.
    expect(applyMigrations(s.database, ALL)).toEqual([]);
  });

  it("0112 run a second time changes nothing of the index: the switch stays on, and every block, every row and every setting of the index is what it was", async () => {
    const s = service(ALL);
    const ann = await signIn(s.env);
    for (const [title, body] of [["Pearfinch kettle", `The label ${PEARFINCH} is on the other tin.`], ["Plumthrush kettle", `Eighty degrees, says the label ${PLUMTHRUSH} on the tin.`], ["Quincewren kettle", "Two minutes was right for the green tea."]]) await paste(s, ann.token, title!, body!);
    const file = ALL.find((m) => m.name === NAME)!;
    const run = () => s.database.locked((exec) => exec(file.queries.join(";\n")));
    // Once more by hand, as the upgrade did: from here the index is one part, as the migration leaves it.
    run();
    const parts = (tag: string) => ({
      blocks: s.database.execute<{ id: number; block: string }>(`SELECT id, hex(block) AS block FROM notes_fts_data ORDER BY id -- ${tag}`, []).results,
      // These two have no rowid: they are read by their own keys.
      idx: s.database.execute(`SELECT segid, hex(term) AS term, pgno FROM notes_fts_idx ORDER BY segid, term -- ${tag}`, []).results,
      config: s.database.execute(`SELECT k, v FROM notes_fts_config ORDER BY k -- ${tag}`, []).results,
      content: rowsOf(s, "notes_fts_content", tag),
      docsize: rowsOf(s, "notes_fts_docsize", tag),
    });
    const was = parts("first");
    run();
    const now = parts("second");
    expect(option(s)).toEqual([{ k: "secure-delete", v: 1 }]);
    expect({ ...now, blocks: [] }).toEqual({ ...was, blocks: [] });
    // The blocks that hold the pieces are the same, byte for byte. One record differs, in its first four bytes:
    // FTS5's own count of how often a setting of the table was written, which went up by one.
    const STRUCTURE = 10;
    expect(now.blocks.map((b) => b.id)).toEqual(was.blocks.map((b) => b.id));
    expect(now.blocks.filter((b, i) => b.block !== was.blocks[i]!.block).map((b) => b.id)).toEqual([STRUCTURE]);
    const record = (p: typeof was) => p.blocks.find((b) => b.id === STRUCTURE)!.block;
    expect(record(now).slice(8)).toBe(record(was).slice(8));
    expect(parseInt(record(now).slice(0, 8), 16)).toBe(parseInt(record(was).slice(0, 8), 16) + 1);
    expect(matched(s, PLUMTHRUSH)).toHaveLength(1);
  });

  it("after a delete, while the service runs, neither core.sqlite nor core.sqlite-wal holds a piece of the deleted note; the comparison: with the index's switch off, as before, the piece is still in the file", async () => {
    const s = service(ALL);
    const ann = await signIn(s.env);
    await paste(s, ann.token, "Pearfinch kettle", `The label ${PEARFINCH} is on the other tin.`);
    const goes = await paste(s, ann.token, "Plumthrush kettle", `Eighty degrees, says the label ${PLUMTHRUSH} on the tin.`);
    await paste(s, ann.token, "Quincewren kettle", "Two minutes was right for the green tea.");
    expect(onDisk(s, PLUMTHRUSH)).toBe(true);
    await remove(s, ann.token, goes);
    expect(inIndex(s, PLUMTHRUSH)).toBe(0);
    expect(onDisk(s, PLUMTHRUSH)).toBe(false);
    // What was not deleted is there.
    expect(holds(s.path, PEARFINCH)).toBe(true);

    // The comparison, on the same database: the index's switch off, everything else as the service sets it.
    s.database.execute("INSERT INTO notes_fts (notes_fts, rank) VALUES ('secure-delete', 0)", []);
    const left = await paste(s, ann.token, "Sloecrake kettle", `A third label, ${SLOECRAKE}, was on the lid.`);
    await remove(s, ann.token, left);
    expect(matched(s, SLOECRAKE)).toEqual([]);
    expect(inIndex(s, SLOECRAKE)).toBeGreaterThan(0);
    expect(holds(s.path, SLOECRAKE)).toBe(true);
  });

  it("the switch is kept in the database and is not a connection's setting: a second connection to the same file, which ran no migration and was told nothing, deletes the same way", async () => {
    const s = service(ALL);
    const ann = await signIn(s.env);
    await paste(s, ann.token, "Pearfinch kettle", `The label ${PEARFINCH} is on the other tin.`);
    const goes = await paste(s, ann.token, "Plumthrush kettle", `Eighty degrees, says the label ${PLUMTHRUSH} on the tin.`);
    // As another process of the service opens it (the one of the version before, while an upgrade has both running):
    // a connection of its own on the same file.
    const other = new NodeD1Database(s.path);
    open.push(other);
    const elsewhere = makeEnv({ DB: other as unknown as Env["DB"], EMPTY_LOG: s.emptier.afterDelete });
    expect((await call(elsewhere, "DELETE", `/v1/notes/${goes}`, { token: ann.token })).status).toBe(204);
    s.comeRound();
    expect(inIndex(s, PLUMTHRUSH)).toBe(0);
    expect(onDisk(s, PLUMTHRUSH)).toBe(false);
    expect(matched(s, PLUMTHRUSH)).toEqual([]);
    expect(matched(s, PEARFINCH)).toHaveLength(1);
  });
});
