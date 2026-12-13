// core#141: what its owner deletes is not left lying in the database file. The connection the service writes with
// says `PRAGMA secure_delete = ON` (src/node/d1.ts): what a DELETE takes out is overwritten with zeros as it goes,
// so the freed pages of core.sqlite, which a backup copies as they are, no longer hold the words. Asked here of the
// bytes of the files themselves, through the real save and the real DELETE /v1/items/{id}, on the real schema.
// And not in the log beside it either: after a user's delete the log is folded into the file and cut to nothing
// (src/node/log.ts), at once when nothing is in the way, else by the scheduled work of a later minute.
// The text is made up.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { NodeD1Database, snapshotDatabase } from "../src/node/d1";
import { LOG_OWED_KEY, logEmptier, type LogEmptier } from "../src/node/log";
import { applyMigrations, readMigrations } from "../src/node/migrate";
import { ADMIN as OPERATOR, call, makeEnv, PNG, saveImage, saveText, signIn } from "../test/helpers";

const COPIED = "quartz zebra umbrella seven";
/** Too long for the row's own page: SQLite keeps the rest in pages of their own, and a delete frees those whole. */
const LONG = `${COPIED} first. ` + "Copied words that go on and on. ".repeat(600) + `Last: ${COPIED}.`;

let top: string;
let open: NodeD1Database[];
beforeEach(() => {
  top = mkdtempSync(join(tmpdir(), "ke-secure-delete-"));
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

interface Service {
  env: Env;
  database: NodeD1Database;
  path: string;
  /** The log beside the file. */
  wal: string;
  log: LogEmptier;
  /** What a delete asked to be done after its answer, not done yet. */
  asked: (() => void)[];
  /** Does it, as the event loop does once the answer is out. */
  comeRound: () => void;
  /** The lines the emptying of the log printed. */
  said: string[];
}

/**
 * The service's database as a file, with every migration, and the app in front of it. `log` says whether the log
 * is emptied after a delete, as the server sets it up (src/node/server.ts), or left alone, as it was before.
 */
function service(setting: "as the service sets it" | "off", log: "emptied after a delete" | "left alone" = "emptied after a delete", more: Partial<Env> = {}): Service {
  const path = join(top, "core.sqlite");
  const database = new NodeD1Database(path);
  open.push(database);
  applyMigrations(database, readMigrations("migrations"));
  // The comparison: the same connection with the setting turned off, as every connection was before core#141.
  if (setting === "off") database.execute("PRAGMA secure_delete = OFF", []);
  const asked: (() => void)[] = [];
  const said: string[] = [];
  const emptier = logEmptier(database, { later: (work) => void asked.push(work), say: (line) => void said.push(line) });
  const env = makeEnv({ DB: database as unknown as Env["DB"], ...(log === "left alone" ? {} : { EMPTY_LOG: emptier.afterDelete }), ...more });
  return { env, database, path, wal: `${path}-wal`, log: emptier, asked, comeRound: () => asked.splice(0).forEach((work) => work()), said };
}

/** Whether the bytes of the file hold the word (the text is stored as UTF-8). */
const holds = (file: string, word: string) => existsSync(file) && readFileSync(file).includes(Buffer.from(word, "utf8"));
/** Whether either of the two files of the database does: the file, or the log beside it. */
const onDisk = (path: string, word: string) => holds(path, word) || holds(`${path}-wal`, word);
const owed = (database: NodeD1Database) => database.execute<{ value: string }>("SELECT value FROM core_state WHERE key = ?", [LOG_OWED_KEY]).results;

/** Saves a short text and a long one, each with the word in it, and deletes both. */
async function saveAndDelete(s: Pick<Service, "env" | "comeRound">, between: () => Promise<void> = async () => {}): Promise<void> {
  const ann = await signIn(s.env);
  const kept = await saveText(s.env, ann.token, "A note about tea that stays.");
  const ids = [await saveText(s.env, ann.token, `${COPIED} is what was copied.`), await saveText(s.env, ann.token, LONG)];
  await between();
  for (const id of ids) {
    expect((await call(s.env, "DELETE", `/v1/items/${id}`, { token: ann.token })).status).toBe(204);
    s.comeRound();
  }
  expect((await call(s.env, "GET", `/v1/items/${kept}`, { token: ann.token })).status).toBe(200);
}

describe("core#141: PRAGMA secure_delete on the service's connection", () => {
  it("is on, for a database file and for one in memory, as SQLite itself reports it", () => {
    const { database } = service("as the service sets it");
    expect(database.secureDelete()).toBe(true);
    expect(database.execute("PRAGMA secure_delete", []).results).toEqual([{ secure_delete: 1 }]);
    const memory = new NodeD1Database(":memory:");
    open.push(memory);
    expect(memory.secureDelete()).toBe(true);
  });

  it("is the connection's own setting: one that turns it off does not change another's, nor the next to open the file", () => {
    const { database, path } = service("off");
    expect(database.secureDelete()).toBe(false);
    const other = new NodeD1Database(path);
    open.push(other);
    expect(other.secureDelete()).toBe(true);
  });

  it("after the delete, the words are not in the database file once the service has stopped (by this setting alone: the log is left as it was)", async () => {
    const s = service("as the service sets it", "left alone");
    let seen = false;
    await saveAndDelete(s, async () => {
      // Before the delete the words are on the disk, in the file or in its log: the search below can find them.
      seen = onDisk(s.path, COPIED);
    });
    expect(seen).toBe(true);
    // The service stops: its log is folded into the file, and the file alone is the database.
    s.database.close();
    expect(existsSync(s.wal)).toBe(false);
    expect(holds(s.path, COPIED)).toBe(false);
    expect(holds(s.path, "go on and on")).toBe(false);
    // What was not deleted is there.
    expect(holds(s.path, "A note about tea that stays.")).toBe(true);
  });

  it("without the setting they are still there: the same save and delete, with it turned off", async () => {
    const s = service("off");
    await saveAndDelete(s);
    s.database.close();
    expect(holds(s.path, COPIED)).toBe(true);
    expect(holds(s.path, "go on and on")).toBe(true);
  });

  it("a backup taken after the delete, while the service runs, does not carry the words; without the setting it does", async () => {
    const backup = join(top, "backup.sqlite");
    const s = service("as the service sets it");
    await saveAndDelete(s, async () => {
      // A backup taken between the save and the delete has the item, as it should: that one is not what this is about.
      await snapshotDatabase(s.path, join(top, "before.sqlite"));
    });
    expect(holds(join(top, "before.sqlite"), COPIED)).toBe(true);
    await snapshotDatabase(s.path, backup);
    expect(holds(backup, COPIED)).toBe(false);
    expect(holds(backup, "go on and on")).toBe(false);
    expect(holds(backup, "A note about tea that stays.")).toBe(true);
  });

  it("the same backup with the setting off carries them", async () => {
    const backup = join(top, "backup.sqlite");
    const s = service("off");
    await saveAndDelete(s);
    await snapshotDatabase(s.path, backup);
    expect(holds(backup, COPIED)).toBe(true);
  });
});

describe("core#141: after a user's delete the log beside the database file is emptied", () => {
  it("after the delete, while the service runs, neither core.sqlite nor core.sqlite-wal holds the words", async () => {
    const s = service("as the service sets it");
    let seen = false;
    await saveAndDelete(s, async () => {
      seen = holds(s.wal, COPIED) && holds(s.wal, "go on and on");
    });
    // The save had written them to the log.
    expect(seen).toBe(true);
    // The service is running: the connection is open and the log is there, cut to nothing.
    expect(statSync(s.wal).size).toBe(0);
    for (const word of [COPIED, "go on and on"]) {
      expect(holds(s.path, word), word).toBe(false);
      expect(holds(s.wal, word), word).toBe(false);
    }
    expect(holds(s.path, "A note about tea that stays.")).toBe(true);
    expect(owed(s.database)).toEqual([]);
    expect(s.said).toEqual([]);
  });

  it("left as it was (before this), the log still holds what the save wrote, and SQLite's own folding in does not take it away", async () => {
    const s = service("as the service sets it", "left alone");
    await saveAndDelete(s);
    expect(s.asked).toEqual([]);
    // The log keeps the pages as the save wrote them: the delete wrote its zeros to later pages of the log.
    expect(holds(s.wal, COPIED)).toBe(true);
    // Folding the log into the file as SQLite does by itself (passive) copies pages over and leaves the log as it is.
    s.database.execute("PRAGMA wal_checkpoint(PASSIVE)", []);
    expect(holds(s.path, COPIED)).toBe(false);
    expect(holds(s.wal, COPIED)).toBe(true);
    // Emptying it is what takes them away.
    expect(s.database.emptyLog()).toBe(true);
    expect(statSync(s.wal).size).toBe(0);
    expect(onDisk(s.path, COPIED)).toBe(false);
  });

  it("the answer to the delete does not wait for it: it is asked for, and done after the answer", async () => {
    const s = service("as the service sets it");
    const ann = await signIn(s.env);
    const id = await saveText(s.env, ann.token, LONG);
    expect((await call(s.env, "DELETE", `/v1/items/${id}`, { token: ann.token })).status).toBe(204);
    // The answer is here. The work is queued, once, and the log is as the save and the delete left it.
    expect(s.asked.length).toBe(1);
    expect(statSync(s.wal).size).toBeGreaterThan(0);
    expect(holds(s.wal, COPIED)).toBe(true);
    s.comeRound();
    expect(statSync(s.wal).size).toBe(0);
    expect(onDisk(s.path, COPIED)).toBe(false);
  });

  it("without a queue of the caller's it is done when the event loop comes round, not in the call", async () => {
    const s = service("as the service sets it", "left alone");
    const ann = await signIn(s.env);
    await saveText(s.env, ann.token, LONG);
    logEmptier(s.database, { say: (line) => void s.said.push(line) }).afterDelete();
    expect(statSync(s.wal).size).toBeGreaterThan(0);
    await new Promise<void>((round) => setImmediate(round));
    expect(statSync(s.wal).size).toBe(0);
    expect(s.said).toEqual([]);
  });

  it("only a delete that removes the item asks for it: not one that finds no item, and not one that only puts the copy out of sight", async () => {
    const s = service("as the service sets it");
    const ann = await signIn(s.env);
    const id = await saveText(s.env, ann.token, LONG);
    expect((await call(s.env, "DELETE", "/v1/items/itm_nothere", { token: ann.token })).status).toBe(404);
    expect(s.asked.length).toBe(0);
    expect((await call(s.env, "DELETE", `/v1/items/${id}`, { token: ann.token })).status).toBe(204);
    expect(s.asked.length).toBe(1);
    // The same delete again finds nothing.
    expect((await call(s.env, "DELETE", `/v1/items/${id}`, { token: ann.token })).status).toBe(404);
    expect(s.asked.length).toBe(1);

    const kept = { ...s.env, DELETE_COPIES_ON_USER_DELETE: "false" };
    const other = await saveText(kept, ann.token, "Kept out of sight.");
    expect((await call(kept, "DELETE", `/v1/items/${other}`, { token: ann.token })).status).toBe(204);
    expect(s.asked.length).toBe(1);
  });

  it("it is asked for even when taking the item's file away fails after the row is gone", async () => {
    const s = service("as the service sets it");
    const ann = await signIn(s.env);
    await saveImage(s.env, ann.token, PNG([7, 7, 7, 1, 4, 1]));
    const [item] = s.database.execute<{ id: string }>("SELECT id FROM items", []).results;
    const files = new Proxy(s.env.FILES, {
      get(target, key) {
        if (key === "delete") return async () => Promise.reject(new Error("the disk does not answer"));
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const answer = await call({ ...s.env, FILES: files }, "DELETE", `/v1/items/${item!.id}`, { token: ann.token });
    expect(answer.status).toBe(500);
    expect(s.database.execute("SELECT id FROM items", []).results).toEqual([]);
    expect(s.asked.length).toBe(1);
  });

  it("the user deleting their own account asks for it as well, and so does the operator deleting one: neither file holds what the account had saved", async () => {
    const s = service("as the service sets it");
    const bob = await signIn(s.env, "bob@example.com");
    const kept = await saveText(s.env, bob.token, "A note about tea that stays.");
    for (const by of ["the user", "the operator"] as const) {
      const ann = await signIn(s.env);
      await saveText(s.env, ann.token, `${COPIED} is what was copied.`);
      await saveText(s.env, ann.token, LONG);
      expect(holds(s.wal, COPIED), by).toBe(true);
      const answer =
        by === "the user"
          ? await call(s.env, "DELETE", "/v1/account", { token: ann.token, body: { confirm_email: ann.email } })
          : await call(s.env, "DELETE", `/admin/users/${ann.userId}`, { token: OPERATOR, body: { confirm_email: ann.email } });
      expect(answer.status, by).toBe(204);
      // The answer is here; asked for once, and not done yet.
      expect(s.asked.length, by).toBe(1);
      expect(holds(s.wal, COPIED), by).toBe(true);
      s.comeRound();
      expect(statSync(s.wal).size, by).toBe(0);
      for (const word of [COPIED, "go on and on"]) expect(onDisk(s.path, word), `${by}: ${word}`).toBe(false);
      expect(s.database.execute("SELECT email FROM users", []).results, by).toEqual([{ email: "bob@example.com" }]);
    }
    // The other account's is there.
    expect(holds(s.path, "A note about tea that stays.")).toBe(true);
    expect((await call(s.env, "GET", `/v1/items/${kept}`, { token: bob.token })).status).toBe(200);
    expect(s.said).toEqual([]);
  });

  it("an account's delete that is cut short after its rows are gone (the files do not answer) asks for it too", async () => {
    const s = service("as the service sets it");
    const ann = await signIn(s.env);
    await saveText(s.env, ann.token, LONG);
    const files = new Proxy(s.env.FILES, {
      get(target, key) {
        if (key === "list") return async () => Promise.reject(new Error("the disk does not answer"));
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const answer = await call({ ...s.env, FILES: files }, "DELETE", "/v1/account", { token: ann.token, body: { confirm_email: ann.email } });
    expect(answer.status).toBe(500);
    // The account is still there, to be deleted again; its items are gone, and the log is asked to be emptied.
    expect(s.database.execute("SELECT count(*) AS n FROM users", []).results).toEqual([{ n: 1 }]);
    expect(s.database.execute("SELECT count(*) AS n FROM items", []).results).toEqual([{ n: 0 }]);
    expect(s.asked.length).toBe(1);
    s.comeRound();
    expect(onDisk(s.path, COPIED)).toBe(false);
  });

  it("with another connection reading at the time of the delete it is not done then, and nobody waits: it is written down, and the scheduled work does it in a later minute, once the reader is done", async () => {
    const s = service("as the service sets it");
    const ann = await signIn(s.env);
    const kept = await saveText(s.env, ann.token, "A note about tea that stays.");
    const ids = [await saveText(s.env, ann.token, `${COPIED} is what was copied.`), await saveText(s.env, ann.token, LONG)];
    // Another connection in the middle of reading, as a backup is, or the other process of an upgrade: it holds the
    // database as it was when its read began, and the log cannot be cut while it does.
    const reader = new DatabaseSync(s.path, { readOnly: true });
    try {
      reader.exec("BEGIN");
      expect(reader.prepare("SELECT count(*) AS n FROM items").get()).toEqual({ n: 3 });

      const started = Date.now();
      for (const id of ids) {
        expect((await call(s.env, "DELETE", `/v1/items/${id}`, { token: ann.token })).status).toBe(204);
        s.comeRound();
      }
      // Every other statement waits 5 s for a lock; this one does not wait at all (5.2 s each, measured, if it did).
      expect(Date.now() - started).toBeLessThan(3000);
      expect(onDisk(s.path, COPIED)).toBe(true);
      // Written down, once, with since when.
      expect(owed(s.database).length).toBe(1);
      const since = owed(s.database)[0]!.value;
      expect(since).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z [0-9a-f]{8}$/);
      expect(s.said.filter((line) => line.includes("is not emptied after a delete")).length).toBe(2);
      // Nothing failed: the items are gone for their owner, and the one that stays is there.
      for (const id of ids) expect((await call(s.env, "GET", `/v1/items/${id}`, { token: ann.token })).status).toBe(404);
      expect((await call(s.env, "GET", `/v1/items/${kept}`, { token: ann.token })).status).toBe(200);

      // The next minute, the reader still reading: still owed, and again nobody waited.
      const again = Date.now();
      expect(s.log.again()).toBe(false);
      expect(Date.now() - again).toBeLessThan(3000);
      expect(owed(s.database).length).toBe(1);
      expect(onDisk(s.path, COPIED)).toBe(true);

      // The reader is done.
      reader.exec("COMMIT");
      expect(onDisk(s.path, COPIED)).toBe(true);
      // The minute after: done, and no longer owed.
      expect(s.log.again()).toBe(true);
      for (const word of [COPIED, "go on and on"]) {
        expect(holds(s.path, word), word).toBe(false);
        expect(holds(s.wal, word), word).toBe(false);
      }
      expect(holds(s.path, "A note about tea that stays.") || holds(s.wal, "A note about tea that stays.")).toBe(true);
      expect(owed(s.database)).toEqual([]);
      expect(s.said.at(-1)).toBe(`the log beside the database is emptied (owed since ${since.slice(0, 24)})`);
      // And the minute after that there is nothing to do.
      const lines = s.said.length;
      expect(s.log.again()).toBe(true);
      expect(s.said.length).toBe(lines);
    } finally {
      reader.close();
    }
  });

  it("with another connection in the middle of a write it is not done then either, and is done in a later minute", async () => {
    const s = service("as the service sets it");
    const ann = await signIn(s.env);
    const id = await saveText(s.env, ann.token, LONG);
    expect((await call(s.env, "DELETE", `/v1/items/${id}`, { token: ann.token })).status).toBe(204);
    const writer = new DatabaseSync(s.path);
    try {
      writer.exec("BEGIN IMMEDIATE");
      s.comeRound();
      // It could not even be written down: the other connection holds the write lock, and writing it down waited
      // for that lock as every write does (5 s) before it gave up. The emptying itself did not wait.
      expect(onDisk(s.path, COPIED)).toBe(true);
    } finally {
      writer.exec("ROLLBACK");
      writer.close();
    }
    expect(s.said.length).toBe(1);
    expect(s.said[0]).toMatch(/^the log beside the database is not emptied after a delete, and that could not be written down: /);
    // Nothing is owed on paper, so a later minute does nothing; the next delete empties the log.
    expect(s.log.again()).toBe(true);
    expect(onDisk(s.path, COPIED)).toBe(true);
    const next = await saveText(s.env, ann.token, "Another note.");
    expect((await call(s.env, "DELETE", `/v1/items/${next}`, { token: ann.token })).status).toBe(204);
    s.comeRound();
    expect(statSync(s.wal).size).toBe(0);
    expect(onDisk(s.path, COPIED)).toBe(false);
  }, 30_000);

  it("the scheduled work does nothing when nothing is owed: the log is not touched", async () => {
    const s = service("as the service sets it", "left alone");
    const ann = await signIn(s.env);
    await saveText(s.env, ann.token, "A note about tea that stays.");
    const size = statSync(s.wal).size;
    expect(size).toBeGreaterThan(0);
    const commits = s.database.commits();
    expect(s.log.again()).toBe(true);
    expect(statSync(s.wal).size).toBe(size);
    expect(s.database.commits()).toBe(commits);
    expect(s.said).toEqual([]);
  });

  it("what another process on the same database wrote down is done by this one's scheduled work", async () => {
    const s = service("as the service sets it", "left alone");
    const ann = await signIn(s.env);
    const id = await saveText(s.env, ann.token, LONG);
    // The other process: one that answers requests and has no timer of its own (ROLE=api), or the old one of an upgrade.
    const other = new NodeD1Database(s.path);
    open.push(other);
    const itsEnv = makeEnv({ DB: other as unknown as Env["DB"], EMPTY_LOG: logEmptier(other, { later: (work) => void s.asked.push(work), say: () => {} }).afterDelete });
    const reader = new DatabaseSync(s.path, { readOnly: true });
    try {
      reader.exec("BEGIN");
      reader.prepare("SELECT count(*) AS n FROM items").get();
      expect((await call(itsEnv, "DELETE", `/v1/items/${id}`, { token: ann.token })).status).toBe(204);
      s.comeRound();
      reader.exec("COMMIT");
    } finally {
      reader.close();
    }
    other.close();
    expect(owed(s.database).length).toBe(1);
    expect(onDisk(s.path, COPIED)).toBe(true);
    expect(s.log.again()).toBe(true);
    expect(onDisk(s.path, COPIED)).toBe(false);
    expect(owed(s.database)).toEqual([]);
  });

  it("a delete another process wrote down after the log was emptied, and before the note was taken off, stays owed", () => {
    const s = service("as the service sets it", "left alone");
    const note = (value: string) =>
      s.database.execute("INSERT INTO core_state (key, value, updated_at) VALUES (?1, ?2, 1) ON CONFLICT (key) DO UPDATE SET value = ?2", [LOG_OWED_KEY, value]);
    note("2026-12-13T10:00:00.000Z 0000aaaa");
    // Between the two steps of the scheduled work, the other process writes its own.
    const between = logEmptier(
      {
        emptyLog: () => {
          const done = s.database.emptyLog();
          note("2026-12-13T10:00:00.004Z 0000bbbb");
          return done;
        },
        execute: (sql: string, values: unknown[]) => s.database.execute(sql, values),
      } as Pick<NodeD1Database, "emptyLog" | "execute">,
      { say: (line) => void s.said.push(line) },
    );
    expect(between.again()).toBe(false);
    expect(owed(s.database)).toEqual([{ value: "2026-12-13T10:00:00.004Z 0000bbbb" }]);
    expect(s.said).toEqual([]);
    // The next minute it is done for that one.
    expect(s.log.again()).toBe(true);
    expect(owed(s.database)).toEqual([]);
  });

  it("emptying the log: true and 0 bytes when nothing is in the way; nothing to do for a database in memory; refused inside a transaction of the same connection; and the wait for a lock is afterwards what it was", () => {
    const s = service("as the service sets it", "left alone");
    s.database.execute("INSERT INTO core_state (key, value, updated_at) VALUES ('t.one', 'x', 1)", []);
    expect(statSync(s.wal).size).toBeGreaterThan(0);
    expect(s.database.emptyLog()).toBe(true);
    expect(statSync(s.wal).size).toBe(0);
    expect(s.database.execute("PRAGMA busy_timeout", []).results).toEqual([{ timeout: 5000 }]);
    // Nothing is lost by it.
    expect(s.database.execute("SELECT value FROM core_state WHERE key = 't.one'", []).results).toEqual([{ value: "x" }]);

    const memory = new NodeD1Database(":memory:");
    open.push(memory);
    expect(memory.emptyLog()).toBe(true);

    expect(() => s.database.locked(() => s.database.emptyLog())).toThrow(/database table is locked/);
    expect(s.database.execute("PRAGMA busy_timeout", []).results).toEqual([{ timeout: 5000 }]);
    // An error is said, by the part that runs from a timer, and not thrown.
    const failing = logEmptier(
      { emptyLog: () => { throw new Error("disk I/O error"); }, execute: (sql: string, values: unknown[]) => s.database.execute(sql, values) } as Pick<NodeD1Database, "emptyLog" | "execute">,
      { later: (work) => work(), say: (line) => void s.said.push(line) },
    );
    failing.afterDelete();
    expect(s.said[0]).toBe("the log beside the database could not be emptied: disk I/O error");
    expect(owed(s.database).length).toBe(1);
    expect(failing.again()).toBe(false);
    expect(owed(s.database).length).toBe(1);
  });
});

// The same through the real server process, over HTTP: that the server gives the handler the emptying, that it runs
// after an answer by itself, and that the server's own timer is what does it later (src/node/server.ts).
describe("core#141: the server process empties the log after a delete", () => {
  const ADMIN = "log-test-admin-secret";
  const json = { "content-type": "application/json" };
  let dist: string;
  let children: ChildProcess[] = [];
  beforeAll(async () => {
    // Bundled as `npm run build:node` bundles it. Under node_modules, so that the packages it loads are found.
    dist = mkdtempSync(join(import.meta.dirname, "..", "node_modules", ".ke-test-log-"));
    await build({
      entryPoints: { server: join(import.meta.dirname, "..", "src", "node", "server.ts") },
      outdir: dist, outExtension: { ".js": ".mjs" }, bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "silent",
    });
  });
  afterAll(() => rmSync(dist, { recursive: true, force: true }));
  afterEach(() => {
    for (const child of children) child.kill("SIGKILL");
    children = [];
  });

  const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
  async function until(what: () => boolean, ms: number, name: string): Promise<void> {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (what()) return;
    throw new Error(`waited ${ms} ms in vain for ${name}`);
  }

  /** The server process on the data directory of this test: started, and listening. */
  async function launch(settings: Record<string, string> = {}) {
    const child = spawn(process.execPath, [join(dist, "server.mjs")], {
      env: {
        PATH: process.env.PATH ?? "", DATA_DIR: join(top, "data"), PORT: "0",
        MIGRATIONS_DIR: join(import.meta.dirname, "..", "migrations"), ALLOW_HTTP: "1", APP_ORIGIN: "http://127.0.0.1",
        ADMIN_SECRET: ADMIN, SIGNING_KEY: "log-test-signing-key-0123456789abcdef0123456789abcdef", ...settings,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    let out = "";
    child.stdout!.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.stderr!.on("data", (chunk: Buffer) => (out += chunk.toString()));
    let gone = false;
    child.on("close", () => (gone = true));
    await until(() => gone || /listening on http:\/\/[^:]+:\d+/.test(out), 15_000, "the server to listen");
    return {
      base: `http://127.0.0.1:${/listening on http:\/\/[^:]+:(\d+)/.exec(out)?.[1]}`,
      out: () => out,
      running: () => !gone,
      /** As `kill -9` does it: nothing of the process runs after this. */
      killed: async () => {
        child.kill("SIGKILL");
        await until(() => gone, 5000, "the killed server to be gone");
      },
    };
  }

  /** A server on a new data directory, with a signed-in user. */
  async function start(settings: Record<string, string> = {}) {
    const { base, out, running, killed } = await launch(settings);
    const post = async (path: string, headers: Record<string, string>, body: unknown) => {
      const r = await fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });
      const text = await r.text();
      if (r.status !== 201) throw new Error(`POST ${path}: ${r.status} ${text}`);
      return JSON.parse(text) as Record<string, string>;
    };
    const admin = { ...json, authorization: `Bearer ${ADMIN}` };
    await post("/admin/invites", admin, { email: "ann@example.com" });
    const { code } = await post("/admin/login-codes", admin, { email: "ann@example.com" });
    const { credential } = await post("/v1/auth/sessions", json, { email: "ann@example.com", code, device_name: "test", client: "web", timezone: "UTC" });
    const auth = { authorization: `Bearer ${credential}` };
    const path = join(top, "data", "core.sqlite");
    return {
      path,
      out,
      running,
      killed,
      save: async (text: string, key: string) => (await post("/v1/items", { ...auth, ...json, "idempotency-key": key }, { kind: "text", text })).item_id!,
      remove: async (id: string) => (await fetch(`${base}/v1/items/${id}`, { method: "DELETE", headers: auth })).status,
      /** As another process reads it. */
      owed: () => {
        const db = new DatabaseSync(path, { readOnly: true });
        try {
          return db.prepare("SELECT value FROM core_state WHERE key = ?").all(LOG_OWED_KEY).length;
        } finally {
          db.close();
        }
      },
    };
  }

  it("a save and its delete over HTTP: right after, with the server running, neither file holds the words", async () => {
    // No scheduled work: nothing but the requests writes, so the log stays as the delete's emptying left it.
    const s = await start({ CRON: "0" });
    await s.save("A note about tea that stays.", "log-emptied-kept");
    const ids = [await s.save(`${COPIED} is what was copied.`, "log-emptied-1"), await s.save(LONG, "log-emptied-2")];
    expect(holds(`${s.path}-wal`, COPIED)).toBe(true);
    for (const id of ids) expect(await s.remove(id)).toBe(204);
    // The emptying comes after the answer, and it is two steps: the log is folded into the file, then cut to
    // nothing. Between the two the words are in neither file while the log still has its length, so this waits
    // for the cut, not for the words to be gone. (Waiting for the words, one run in four on the CI machine looked
    // in between and found the log 86552 bytes long: what the second delete alone had written.)
    await until(() => statSync(`${s.path}-wal`).size === 0, 5000, "the log to be emptied after the last delete");
    expect(s.running()).toBe(true);
    expect(onDisk(s.path, COPIED)).toBe(false);
    expect(onDisk(s.path, "go on and on")).toBe(false);
    expect(holds(s.path, "A note about tea that stays.")).toBe(true);
    expect(s.owed()).toBe(0);
    expect(s.out()).not.toMatch(/the log beside the database/);
  });

  it("with another process reading at the time of the delete: answered 204 at once, written down, and done by the server's timer at the start of a minute once the reader is done", async () => {
    const s = await start();
    await s.save("A note about tea that stays.", "log-emptied-kept");
    const id = await s.save(LONG, "log-emptied-1");
    const reader = new DatabaseSync(s.path, { readOnly: true });
    try {
      reader.exec("BEGIN");
      expect(reader.prepare("SELECT count(*) AS n FROM items").get()).toEqual({ n: 2 });
      const asked = Date.now();
      expect(await s.remove(id)).toBe(204);
      // Not the 5 s a statement waits for a lock.
      expect(Date.now() - asked).toBeLessThan(3000);
      // The server writes the note and then says its line, and the line has still to come through the pipe: so
      // the line is waited for, and the note is there by then. (Waiting for the note and looking for the line at
      // once, the look came before the line: one run in two of the whole suite on the reviewer's machine.)
      await until(() => /is not emptied after a delete/.test(s.out()), 5000, "the server's line that the log is not emptied");
      expect(s.owed()).toBe(1);
      expect(s.out()).toMatch(/^the log beside the database is not emptied after a delete \(another connection is using the database\): the scheduled work tries again every minute$/m);
      expect(onDisk(s.path, COPIED)).toBe(true);
      reader.exec("COMMIT");
    } finally {
      reader.close();
    }
    // Nothing happens before the minute begins; then the timer does it.
    await sleep(60_000 - (Date.now() % 60_000) + 500);
    // Read off what the server says, not off the database: a look into the database at the wrong moment would
    // itself be a reader in the way, and the emptying would then be a minute later.
    await until(() => /^the log beside the database is emptied /m.test(s.out()), 10_000, "the server's timer to empty the log");
    expect(s.owed()).toBe(0);
    expect(onDisk(s.path, COPIED)).toBe(false);
    expect(onDisk(s.path, "go on and on")).toBe(false);
    expect(s.out()).toMatch(/^the log beside the database is emptied \(owed since \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\)$/m);
    expect(s.running()).toBe(true);
  }, 100_000);

  it("a process killed right after a delete, before its log was emptied: the process started in its place empties the log as it starts, with no delete and no scheduled work", async () => {
    // No scheduled work in either process: what empties the log below is neither a timer nor a later delete.
    const first = await start({ CRON: "0" });
    await first.save("A note about tea that stays.", "log-start-kept");
    const id = await first.save(LONG, "log-start-1");
    // The reader is only what makes this the same on every run: with it in the way the log is certainly not emptied
    // in the milliseconds between the answer and the kill.
    const reader = new DatabaseSync(first.path, { readOnly: true });
    try {
      reader.exec("BEGIN");
      expect(reader.prepare("SELECT count(*) AS n FROM items").get()).toEqual({ n: 2 });
      expect(await first.remove(id)).toBe(204);
      await first.killed();
      reader.exec("COMMIT");
    } finally {
      reader.close();
    }
    // The item is deleted, and what the killed process left on the disk still has its words. Whether it got as far
    // as writing down that the log is owed is not asked: with no scheduled work nobody would read that either.
    expect(onDisk(first.path, COPIED)).toBe(true);
    expect(statSync(`${first.path}-wal`).size).toBeGreaterThan(0);

    const second = await launch({ CRON: "0" });
    // The cut, then the words (see the first case of this group).
    await until(() => statSync(`${first.path}-wal`).size === 0, 5000, "the log to be emptied by the process that starts");
    expect(onDisk(first.path, COPIED)).toBe(false);
    expect(onDisk(first.path, "go on and on")).toBe(false);
    expect(holds(first.path, "A note about tea that stays.")).toBe(true);
    expect(second.out()).not.toMatch(/the log beside the database/);
    expect(second.running()).toBe(true);
  });
});
