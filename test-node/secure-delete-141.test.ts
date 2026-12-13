// core#141: what its owner deletes is not left lying in the database file. The connection the service writes with
// says `PRAGMA secure_delete = ON` (src/node/d1.ts): what a DELETE takes out is overwritten with zeros as it goes,
// so the freed pages of core.sqlite, which a backup copies as they are, no longer hold the words. Asked here of the
// bytes of the files themselves, through the real save and the real DELETE /v1/items/{id}, on the real schema.
// The text is made up.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { NodeD1Database, snapshotDatabase } from "../src/node/d1";
import { applyMigrations, readMigrations } from "../src/node/migrate";
import { call, makeEnv, saveText, signIn } from "../test/helpers";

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

/** The service's database as a file, with every migration, and the app in front of it. */
function service(setting: "as the service sets it" | "off"): { env: Env; database: NodeD1Database; path: string } {
  const path = join(top, "core.sqlite");
  const database = new NodeD1Database(path);
  open.push(database);
  applyMigrations(database, readMigrations("migrations"));
  // The comparison: the same connection with the setting turned off, as every connection was before core#141.
  if (setting === "off") database.execute("PRAGMA secure_delete = OFF", []);
  return { env: makeEnv({ DB: database as unknown as Env["DB"] }), database, path };
}

/** Whether the bytes of the file hold the word (the text is stored as UTF-8). */
const holds = (file: string, word: string) => existsSync(file) && readFileSync(file).includes(Buffer.from(word, "utf8"));

/** Saves a short text and a long one, each with the word in it, and deletes both. */
async function saveAndDelete(env: Env, between: () => Promise<void> = async () => {}): Promise<void> {
  const ann = await signIn(env);
  const kept = await saveText(env, ann.token, "A note about tea that stays.");
  const ids = [await saveText(env, ann.token, `${COPIED} is what was copied.`), await saveText(env, ann.token, LONG)];
  await between();
  for (const id of ids) expect((await call(env, "DELETE", `/v1/items/${id}`, { token: ann.token })).status).toBe(204);
  expect((await call(env, "GET", `/v1/items/${kept}`, { token: ann.token })).status).toBe(200);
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

  it("after the delete, the words are not in the database file", async () => {
    const { env, database, path } = service("as the service sets it");
    let seen = false;
    await saveAndDelete(env, async () => {
      // Before the delete the words are on the disk, in the file or in its log: the search below can find them.
      seen = holds(path, COPIED) || holds(`${path}-wal`, COPIED);
    });
    expect(seen).toBe(true);
    // The service stops: its log is folded into the file, and the file alone is the database.
    database.close();
    expect(existsSync(`${path}-wal`)).toBe(false);
    expect(holds(path, COPIED)).toBe(false);
    expect(holds(path, "go on and on")).toBe(false);
    // What was not deleted is there.
    expect(holds(path, "A note about tea that stays.")).toBe(true);
  });

  it("does not reach the log beside the file: while the service runs, core.sqlite-wal still holds what the save wrote, until the log is emptied", async () => {
    const { env, database, path } = service("as the service sets it");
    await saveAndDelete(env);
    // The log keeps the pages as the save wrote them: the delete wrote its zeros to later pages of the log.
    expect(holds(`${path}-wal`, COPIED)).toBe(true);
    // Folding the log into the file as SQLite does by itself (passive) copies pages over and leaves the log as it is.
    database.execute("PRAGMA wal_checkpoint(PASSIVE)", []);
    expect(holds(path, COPIED)).toBe(false);
    expect(holds(`${path}-wal`, COPIED)).toBe(true);
    // Emptying the log (or stopping the service, the case above) takes them away.
    database.execute("PRAGMA wal_checkpoint(TRUNCATE)", []);
    expect(holds(path, COPIED)).toBe(false);
    expect(holds(`${path}-wal`, COPIED)).toBe(false);
  });

  it("without the setting they are still there: the same save and delete, with it turned off", async () => {
    const { env, database, path } = service("off");
    await saveAndDelete(env);
    database.close();
    expect(holds(path, COPIED)).toBe(true);
    expect(holds(path, "go on and on")).toBe(true);
  });

  it("a backup taken after the delete, while the service runs, does not carry the words; without the setting it does", async () => {
    const backup = join(top, "backup.sqlite");
    const { env, path } = service("as the service sets it");
    await saveAndDelete(env, async () => {
      // A backup taken between the save and the delete has the item, as it should: that one is not what this is about.
      await snapshotDatabase(path, join(top, "before.sqlite"));
    });
    expect(holds(join(top, "before.sqlite"), COPIED)).toBe(true);
    await snapshotDatabase(path, backup);
    expect(holds(backup, COPIED)).toBe(false);
    expect(holds(backup, "go on and on")).toBe(false);
    expect(holds(backup, "A note about tea that stays.")).toBe(true);
  });

  it("the same backup with the setting off carries them", async () => {
    const backup = join(top, "backup.sqlite");
    const { env, path } = service("off");
    await saveAndDelete(env);
    await snapshotDatabase(path, backup);
    expect(holds(backup, COPIED)).toBe(true);
  });
});
