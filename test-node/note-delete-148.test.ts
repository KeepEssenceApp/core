// core#148: a note its owner deletes is not left lying in the database file, nor in the log beside it. The same
// two things that hold for a deleted item (core#141, test-node/secure-delete-141.test.ts): the connection overwrites
// what a DELETE takes out (`PRAGMA secure_delete`, src/node/d1.ts), and after a user's delete the log is folded into
// the file and cut to nothing (src/node/log.ts). Asked here of the bytes of the two files, through the real
// POST /v1/notes and the real DELETE /v1/notes/{id}, on the real schema. A note's words are stored in three places,
// and all three are looked for at once: its row, its row in the quick-find index, and the answer kept under the
// Idempotency-Key it was saved with. The text is made up.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { NodeD1Database } from "../src/node/d1";
import { logEmptier } from "../src/node/log";
import { applyMigrations, readMigrations } from "../src/node/migrate";
import { call, idem, makeEnv, signIn } from "../test/helpers";

const TITLE = "plumthrush heron lantern nine";
const WORDS = "quartz zebra umbrella seven";
/** Too long for the row's own page: SQLite keeps the rest in pages of their own, and a delete frees those whole. */
const LONG = `${WORDS} first. ` + "Kept words that go on and on. ".repeat(600) + `Last: ${WORDS}.`;
const STAYS = "A note about tea that stays.";

let top: string;
let open: NodeD1Database[];
beforeEach(() => {
  top = mkdtempSync(join(tmpdir(), "ke-note-delete-"));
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
 * The service's database as a file, with every migration, and the app in front of it. `setting` is the connection's
 * `secure_delete`, and `log` whether the log is emptied after a delete, as the server sets both up, or as they were
 * before core#141.
 */
function service(setting: "as the service sets it" | "off", log: "emptied after a delete" | "left alone") {
  const path = join(top, "core.sqlite");
  const database = new NodeD1Database(path);
  open.push(database);
  applyMigrations(database, readMigrations("migrations"));
  if (setting === "off") database.execute("PRAGMA secure_delete = OFF", []);
  const asked: (() => void)[] = [];
  const emptier = logEmptier(database, { later: (work) => void asked.push(work), say: () => {} });
  const env = makeEnv({ DB: database as unknown as Env["DB"], ...(log === "left alone" ? {} : { EMPTY_LOG: emptier.afterDelete }) });
  return { env, database, path, wal: `${path}-wal`, asked, comeRound: () => asked.splice(0).forEach((work) => work()) };
}

/** Whether the bytes of the file hold the word (the text is stored as UTF-8). */
const holds = (file: string, word: string) => existsSync(file) && readFileSync(file).includes(Buffer.from(word, "utf8"));
const onDisk = (path: string, word: string) => holds(path, word) || holds(`${path}-wal`, word);

/** Pastes a note that stays and two that go (a short one and a long one), and deletes the two. Answers the user's credential. */
async function saveAndDelete(s: ReturnType<typeof service>, between: () => void = () => {}): Promise<string> {
  const ann = await signIn(s.env);
  const paste = async (title: string, body: string) => {
    const r = await call(s.env, "POST", "/v1/notes", { token: ann.token, body: { title, body }, idem: idem() });
    expect(r.status).toBe(201);
    return r.json.id as string;
  };
  const kept = await paste("Stays", STAYS);
  const ids = [await paste(TITLE, `${WORDS} is what was kept.`), await paste("A long one", LONG)];
  between();
  for (const id of ids) {
    expect((await call(s.env, "DELETE", `/v1/notes/${id}`, { token: ann.token })).status).toBe(204);
    s.comeRound();
  }
  expect((await call(s.env, "GET", `/v1/notes/${kept}`, { token: ann.token })).status).toBe(200);
  return ann.token;
}

describe("core#148: a deleted note is not left in the database file or in its log", () => {
  it("K40: after the delete, while the service runs, neither core.sqlite nor core.sqlite-wal holds the note's title or its words: not as the note, not in the quick-find index, not as the answer kept for its key", async () => {
    const s = service("as the service sets it", "emptied after a delete");
    const seen = { rows: [] as unknown[], title: false, words: false, long: false };
    await saveAndDelete(s, () => {
      // Before the delete the words are there to be found: in the note, in the index and in the key's answer, and on the disk.
      seen.rows = [
        s.database.execute("SELECT COUNT(*) AS n FROM notes WHERE body LIKE ?", [`%${WORDS}%`]).results[0],
        s.database.execute("SELECT COUNT(*) AS n FROM notes_fts WHERE body LIKE ?", [`%${WORDS}%`]).results[0],
        s.database.execute("SELECT COUNT(*) AS n FROM idempotency WHERE body LIKE ?", [`%${WORDS}%`]).results[0],
      ];
      seen.title = onDisk(s.path, TITLE);
      seen.words = onDisk(s.path, WORDS);
      seen.long = onDisk(s.path, "go on and on");
    });
    expect(seen).toEqual({ rows: [{ n: 2 }, { n: 2 }, { n: 2 }], title: true, words: true, long: true });
    // The service is running: the connection is open and the log is there, cut to nothing.
    expect(statSync(s.wal).size).toBe(0);
    for (const word of [TITLE, WORDS, "go on and on"]) {
      expect(holds(s.path, word), word).toBe(false);
      expect(holds(s.wal, word), word).toBe(false);
    }
    // What was not deleted is there.
    expect(holds(s.path, STAYS)).toBe(true);
  });

  it("the comparison: the same save and delete with the setting off and the log left alone, and the words are still in the file", async () => {
    const s = service("off", "left alone");
    await saveAndDelete(s);
    expect(s.asked).toEqual([]);
    s.database.close();
    expect(holds(s.path, WORDS)).toBe(true);
    expect(holds(s.path, "go on and on")).toBe(true);
  });

  it("only a delete that removes a note asks for the log to be emptied: once for each, and not one that finds no note", async () => {
    const s = service("as the service sets it", "emptied after a delete");
    const ann = await signIn(s.env);
    const note = await call(s.env, "POST", "/v1/notes", { token: ann.token, body: { title: TITLE, body: LONG }, idem: idem() });
    expect((await call(s.env, "DELETE", "/v1/notes/note_0000000000000000", { token: ann.token })).status).toBe(404);
    expect(s.asked.length).toBe(0);
    expect((await call(s.env, "DELETE", `/v1/notes/${note.json.id}`, { token: ann.token })).status).toBe(204);
    // The answer is here; the work is queued, once, and done after it.
    expect(s.asked.length).toBe(1);
    expect(holds(s.wal, WORDS)).toBe(true);
    s.comeRound();
    expect(statSync(s.wal).size).toBe(0);
    expect(onDisk(s.path, WORDS)).toBe(false);
    // The same delete again finds nothing and asks for nothing.
    expect((await call(s.env, "DELETE", `/v1/notes/${note.json.id}`, { token: ann.token })).status).toBe(404);
    expect(s.asked.length).toBe(0);
  });
});
