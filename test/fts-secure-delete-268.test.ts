// core#268: what is deleted leaves the quick-find index of the notes as well. The index (`notes_fts`, FTS5) has
// its own `secure-delete` switched on by migration 0112: a delete takes the row's pieces out of the index as it
// runs, for one note and for a whole account alike. Asked here of the index itself, through the real requests, in
// both runtimes; test-node/fts-secure-delete-268.test.ts asks the bytes of the database file and the migration.
// The last case is why the delete still finds the index's row by the note's id and not by a row number.
// Every text is made up, and every key is made by the core while the test runs: none is written in this file.
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { ADMIN, beforeStatement, call, db, idem, makeEnv, signIn } from "./helpers";

// Made-up words of three characters. The index is made of pieces three characters long, so each of these is one
// piece of it, and no other note has any of their characters.
const PLUMTHRUSH = "鸫灯壶";
const PEARFINCH = "鹟砚笺";
const SLOECRAKE = "鹀帆篙";

/** The user pastes a note. */
async function paste(env: Env, token: string, title: string, body: string) {
  const r = await call(env, "POST", "/v1/notes", { token, body: { title, body }, idem: idem() });
  if (r.status !== 201) throw new Error("note failed " + r.text);
  return r.json.id as string;
}
/** Quick find, as a page asks: the titles. */
const find = async (env: Env, token: string, q: string) => (await call(env, "GET", `/v1/notes?q=${encodeURIComponent(q)}`, { token })).json.notes.map((n: any) => n.title as string);
/** What the index itself answers for the word, past the notes: the notes its rows name. */
const matched = async (env: Env, word: string) => (await db(env, "SELECT note_id FROM notes_fts WHERE notes_fts MATCH ?1 ORDER BY rowid", `"${word}"`)).map((r) => r.note_id as string);
/**
 * In how many parts of the index the word's piece still is: the blocks of `notes_fts_data`, which hold the pieces
 * and where each stood, and nothing of the notes' own rows. A block writes a piece after what it shares with the
 * piece before it, which can be the first character; so the piece is looked for by its second and third, which are
 * written out wherever the piece is.
 */
const inIndex = async (env: Env, word: string) => (await db(env, "SELECT count(*) AS n FROM notes_fts_data WHERE instr(block, CAST(?1 AS BLOB)) > 0", [...word].slice(1).join("")))[0].n as number;
const indexed = async (env: Env) => (await db(env, "SELECT note_id FROM notes_fts ORDER BY rowid")).map((r) => r.note_id as string);

describe("core#268: what is deleted is taken out of the quick-find index of the notes", () => {
  it("the index of the notes has FTS5's secure-delete on, and it is the only full-text index there is", async () => {
    const env = makeEnv();
    expect(await db(env, "SELECT k, v FROM notes_fts_config WHERE k = 'secure-delete'")).toEqual([{ k: "secure-delete", v: 1 }]);
    // A full-text index added later holds what users wrote as well, and needs the same switch in its own migration:
    // this list is then longer, and that is the moment to do it.
    const virtual = await db(env, "SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%' ORDER BY name");
    expect(virtual.map((r) => r.name)).toEqual(["notes_fts"]);
  });

  it("a deleted note's pieces are out of the index with the delete, and the other notes are found as before; with the switch off, as it was before, the same delete leaves them in the index", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const first = await paste(env, ann.token, "Pearfinch kettle", "Two minutes was right for the green tea.");
    const goes = await paste(env, ann.token, "Plumthrush kettle", `Eighty degrees, says the label ${PLUMTHRUSH} on the tin.`);
    const other = await paste(env, ann.token, "Quincewren kettle", `The label ${PEARFINCH} is on the other tin.`);

    // Before the delete the note is found by its word, by the index, and the word's piece is in the index.
    expect(await find(env, ann.token, PLUMTHRUSH)).toEqual(["Plumthrush kettle"]);
    expect(await matched(env, PLUMTHRUSH)).toEqual([goes]);
    expect(await inIndex(env, PLUMTHRUSH)).toBeGreaterThan(0);

    expect((await call(env, "DELETE", `/v1/notes/${goes}`, { token: ann.token })).status).toBe(204);

    // With the delete, no part of the index holds the piece: nothing is left for a later clearing to take.
    expect(await inIndex(env, PLUMTHRUSH)).toBe(0);
    expect(await matched(env, PLUMTHRUSH)).toEqual([]);
    expect(await find(env, ann.token, PLUMTHRUSH)).toEqual([]);
    // The other notes are in the index as they were, and are found.
    expect(await indexed(env)).toEqual([first, other]);
    expect(await inIndex(env, PEARFINCH)).toBeGreaterThan(0);
    expect(await matched(env, PEARFINCH)).toEqual([other]);
    expect(await find(env, ann.token, PEARFINCH)).toEqual(["Quincewren kettle"]);
    expect(await find(env, ann.token, "green tea")).toEqual(["Pearfinch kettle"]);

    // The comparison: the switch off, as the index was before core#268. The same delete takes the note out of every
    // answer, and its piece stays in the index.
    await db(env, "INSERT INTO notes_fts (notes_fts, rank) VALUES ('secure-delete', 0)");
    const left = await paste(env, ann.token, "Sloecrake kettle", `A third label, ${SLOECRAKE}, was on the lid.`);
    expect(await matched(env, SLOECRAKE)).toEqual([left]);
    expect((await call(env, "DELETE", `/v1/notes/${left}`, { token: ann.token })).status).toBe(204);
    expect(await matched(env, SLOECRAKE)).toEqual([]);
    expect(await find(env, ann.token, SLOECRAKE)).toEqual([]);
    expect(await inIndex(env, SLOECRAKE)).toBeGreaterThan(0);
  });

  it("deleting an account takes its notes out of the index the same way, whether the user deletes it or the operator does, and the notes of another account stay", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bob = await signIn(env, "bob@example.com");
    const cy = await signIn(env, "cy@example.com");
    await paste(env, ann.token, "Plumthrush kettle", `Ann's label ${PLUMTHRUSH} is on the tin.`);
    await paste(env, ann.token, "Ann's second", "Two minutes was right for the green tea.");
    await paste(env, bob.token, "Pearfinch kettle", `Bob's label ${PEARFINCH} is on the jar.`);
    await paste(env, bob.token, "Bob's second", "Three minutes was too long for the green tea.");
    const kept = await paste(env, cy.token, "Sloecrake kettle", `Cy's label ${SLOECRAKE} is on the lid.`);
    for (const word of [PLUMTHRUSH, PEARFINCH, SLOECRAKE]) expect(await inIndex(env, word), word).toBeGreaterThan(0);
    expect(await indexed(env)).toHaveLength(5);

    // The user deletes the account.
    expect((await call(env, "DELETE", "/v1/account", { token: ann.token, body: { confirm_email: ann.email } })).status).toBe(204);
    expect(await inIndex(env, PLUMTHRUSH)).toBe(0);
    expect(await matched(env, PLUMTHRUSH)).toEqual([]);
    expect(await indexed(env)).toHaveLength(3);

    // The operator deletes an account.
    expect((await call(env, "DELETE", `/admin/users/${bob.userId}`, { token: ADMIN, body: { confirm_email: bob.email } })).status).toBe(204);
    expect(await inIndex(env, PEARFINCH)).toBe(0);
    expect(await matched(env, PEARFINCH)).toEqual([]);
    // Neither account's second note is left in the index either: only Cy's note is.
    expect(await matched(env, "green tea")).toEqual([]);
    expect(await indexed(env)).toEqual([kept]);

    // The account that was not deleted: its note is in the index and is found.
    expect(await inIndex(env, SLOECRAKE)).toBeGreaterThan(0);
    expect(await matched(env, SLOECRAKE)).toEqual([kept]);
    expect(await find(env, cy.token, SLOECRAKE)).toEqual(["Sloecrake kettle"]);
  });

  it("the row number of a note and of its row in the index are not tied together: two saves that cross leave them in opposite order, and the delete, which goes by the note's id, takes the right row", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    // The index's row is written after the note's own batch, as a statement of its own (services/notes.ts). Here a
    // second save arrives between the two writes of the first.
    let second = "";
    const crossed = beforeStatement(env, /INSERT INTO notes_fts/, async () => {
      second = await paste(env, ann.token, "Pearfinch kettle", `The label ${PEARFINCH} is on the other tin.`);
    });
    const first = await paste(crossed, ann.token, "Plumthrush kettle", `Eighty degrees, says the label ${PLUMTHRUSH} on the tin.`);
    const rowOf = async (table: string, column: string, id: string) => (await db(env, `SELECT rowid AS n FROM ${table} WHERE ${column} = ?1`, id))[0].n as number;
    // The notes: the first before the second. The index: the second before the first.
    expect(await rowOf("notes", "id", first)).toBeLessThan(await rowOf("notes", "id", second));
    expect(await rowOf("notes_fts", "note_id", first)).toBeGreaterThan(await rowOf("notes_fts", "note_id", second));
    // So the index's row with the first note's row number is the other note's: a delete by row number would take
    // that one out of the index and leave the deleted note's pieces in it.
    expect(await db(env, "SELECT note_id FROM notes_fts WHERE rowid = ?1", await rowOf("notes", "id", first))).toEqual([{ note_id: second }]);

    expect((await call(env, "DELETE", `/v1/notes/${first}`, { token: ann.token })).status).toBe(204);
    expect(await indexed(env)).toEqual([second]);
    expect(await inIndex(env, PLUMTHRUSH)).toBe(0);
    expect(await matched(env, PEARFINCH)).toEqual([second]);
    expect(await find(env, ann.token, PEARFINCH)).toEqual(["Pearfinch kettle"]);
  });
});
