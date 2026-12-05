// core#72: the hourly clean-up of archived copies (cleanArchive in src/cron.ts). It removes for good, so every
// rule it follows is pinned here: what goes with an item, what a shared file keeps, the oldest first, twenty a
// run, one failure not stopping the rest, suspended accounts passed by (also one suspended while a run is under
// way), and a setting that is not understood turning nothing on.
import { afterEach, describe, expect, it, vi } from "vitest";
import { advance, DAY, HOUR, now } from "../src/clock";
import { ARCHIVE_CLEAN_PER_RUN, archiveRetention, cleanArchive, runHourly } from "../src/cron";
import type { Env } from "../src/env";
import { purgeItemStatements } from "../src/handlers/items";
import { ADMIN, call, db, fillStorage, idem, makeEnv, PNG, saveText, sha, signIn, type Session } from "./helpers";

const KEPT = { DELETE_COPIES_ON_USER_DELETE: "false", ARCHIVE_RETENTION_DAYS: "7" };
const QUOTA = 1024 * 1024 * 1024;

async function ask(env: Env, token: string, bytes: Uint8Array) {
  return call(env, "POST", "/v1/assets", { token, body: { sha256: await sha(bytes), bytes: bytes.byteLength, content_type: "image/png" } });
}
async function upload(env: Env, token: string, bytes: Uint8Array): Promise<string> {
  const up = await ask(env, token, bytes);
  await call(env, "PUT", up.json.upload_url, { raw: bytes, headers: { "content-type": "image/png" } });
  expect((await call(env, "POST", `/v1/assets/${up.json.asset_id}/complete`, { token })).status).toBe(204);
  return up.json.asset_id;
}
async function saveWith(env: Env, token: string, assetId: string): Promise<string> {
  const saved = await call(env, "POST", "/v1/items", { token, body: { kind: "image", asset_id: assetId, title: "A picture" }, idem: idem() });
  expect(saved.status).toBe(201);
  return saved.json.item_id;
}
const remove = (env: Env, token: string, itemId: string) => call(env, "DELETE", `/v1/items/${itemId}`, { token });
const items = async (env: Env) => (await db(env, "SELECT id FROM items ORDER BY id")).map((r) => r.id as string);
const file = (env: Env, id: string) => db(env, "SELECT refs, status FROM assets WHERE id = ?", id);
const counted = async (env: Env, userId: string) => (await db(env, "SELECT storage_bytes FROM users WHERE id = ?", userId))[0].storage_bytes as number;
const object = async (env: Env, ann: Session, bytes: Uint8Array) => env.FILES.get(`u/${ann.userId}/${await sha(bytes)}`);
const download = async (env: Env, token: string, assetId: string) => {
  const dl = await call(env, "GET", `/v1/assets/${assetId}`, { token });
  return dl.status === 200 ? (await call(env, "GET", dl.json.download_url)).status : dl.status;
};

/** What the clean-up printed: every console line of a run, by level. */
function listen() {
  const said = { log: [] as string[], error: [] as string[], warn: [] as string[] };
  for (const level of ["log", "error", "warn"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void said[level].push(args.map(String).join(" ")));
  }
  return said;
}
const line = (removed: number, failed: number, left: number) => `cron archive: ${removed} removed, ${failed} failed, ${left} due and still there`;

/** `count` text items of one user, deleted by the user (copies kept) an hour apart: the first is the oldest copy. */
async function backlog(env: Env, token: string, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const id = await saveText(env, token, `Thought number ${i}.`);
    expect((await remove(env, token, id)).status).toBe(204);
    ids.push(id);
    advance(HOUR);
  }
  return ids;
}

afterEach(() => vi.restoreAllMocks());

describe("archive clean-up (core#72)", () => {
  it("an item with a file: the item and what hangs on it go, the file's last reference comes off, its row and bytes go, and the disk has the room back", async () => {
    const env = makeEnv(KEPT);
    const ann = await signIn(env);
    const bytes = PNG([7, 2, 1]);
    const assetId = await upload(env, ann.token, bytes);
    const itemId = await saveWith(env, ann.token, assetId);
    await call(env, "PATCH", `/v1/items/${itemId}`, { token: ann.token, body: { tags: ["tea"] } });
    expect((await db(env, "SELECT item_id FROM item_tags WHERE item_id = ?", itemId)).length).toBeGreaterThan(0);
    expect((await remove(env, ann.token, itemId)).status).toBe(204);
    // Out of sight, the copy keeps its file, and its bytes stay on disk (`storage_bytes`). They stopped counting
    // towards the quota when the item went out of sight (core#97): with the disk 5 bytes short of the quota, a
    // file of the same size is let in at once, before the copy is cleaned.
    expect(await file(env, assetId)).toEqual([{ refs: 1, status: "stored" }]);
    expect(await counted(env, ann.userId)).toBe(bytes.byteLength);
    await fillStorage(env, ann.userId, QUOTA - 5);
    const other = PNG([9, 9, 9]);
    expect((await ask(env, ann.token, other)).json.status).toBe("upload");
    await db(env, "DELETE FROM assets WHERE status = 'pending'");

    const said = listen();
    advance(7 * DAY - HOUR);
    await runHourly(env);
    expect(await items(env)).toEqual([itemId]);
    expect(said.log).toContain(line(0, 0, 0));
    advance(HOUR);
    await runHourly(env);
    expect(said.log).toContain(line(1, 0, 0));
    expect(await items(env)).toEqual([]);
    for (const table of ["analyses", "item_tags", "deep_read_queue", "deep_dive_requests"]) {
      expect(await db(env, `SELECT 1 FROM ${table} WHERE item_id = ?`, itemId)).toEqual([]);
    }
    expect(await file(env, assetId)).toEqual([]);
    expect(await object(env, ann, bytes)).toBeNull();
    expect(await counted(env, ann.userId)).toBe(QUOTA - 5 - bytes.byteLength);
    expect((await ask(env, ann.token, other)).json.status).toBe("upload");
    // Nothing of the item or its owner in what was printed.
    expect([...said.log, ...said.error, ...said.warn].join("\n")).not.toMatch(new RegExp(`${itemId}|${ann.userId}|ann@example|A picture`));
  });

  it("a file another item or a note also uses: one reference comes off, the row, the object and the bytes stay, and the other one still downloads it", async () => {
    const env = makeEnv(KEPT);
    const ann = await signIn(env);
    // Shared with another item.
    const one = PNG([1, 1, 1]);
    const oneId = await upload(env, ann.token, one);
    const goes = await saveWith(env, ann.token, oneId);
    const stays = await saveWith(env, ann.token, oneId);
    // Shared with a note.
    const two = PNG([2, 2, 2, 2]);
    const twoId = await upload(env, ann.token, two);
    const noted = await saveWith(env, ann.token, twoId);
    const note = await call(env, "POST", "/v1/notes", { token: ann.token, body: { title: "What I kept", body: "The picture says it.", asset_ids: [twoId] }, idem: idem() });
    expect(note.status).toBe(201);
    expect([await file(env, oneId), await file(env, twoId)]).toEqual([[{ refs: 2, status: "stored" }], [{ refs: 2, status: "stored" }]]);
    const before = await counted(env, ann.userId);
    expect(before).toBe(one.byteLength + two.byteLength);

    await remove(env, ann.token, goes);
    await remove(env, ann.token, noted);
    advance(7 * DAY);
    await runHourly(env);
    expect(await items(env)).toEqual([stays]);
    expect([await file(env, oneId), await file(env, twoId)]).toEqual([[{ refs: 1, status: "stored" }], [{ refs: 1, status: "stored" }]]);
    expect(await object(env, ann, one)).not.toBeNull();
    expect(await object(env, ann, two)).not.toBeNull();
    expect(await counted(env, ann.userId)).toBe(before);
    expect((await call(env, "GET", `/v1/items/${stays}`, { token: ann.token })).json.asset_id).toBe(oneId);
    expect(await download(env, ann.token, oneId)).toBe(200);
    expect((await call(env, "GET", `/v1/notes/${note.json.id}`, { token: ann.token })).json.asset_ids).toEqual([twoId]);
    expect(await download(env, ann.token, twoId)).toBe(200);
    // A day later the files nothing refers to are looked for: these two are not among them.
    advance(2 * DAY);
    await runHourly(env);
    expect([await file(env, oneId), await file(env, twoId)]).toEqual([[{ refs: 1, status: "stored" }], [{ refs: 1, status: "stored" }]]);
  });

  // The user's DELETE reads the item while it is live, the clean-up only takes copies archived days ago, so the two
  // cannot have read the same row at one moment in real use. The order is forced here all the same, both ways round,
  // because a wrong count removes another item's file for good.
  describe("crossing the user's own delete of the same item", () => {
    const LIVE = "SELECT * FROM items WHERE id = ? AND user_id = ? AND archived_at IS NULL";
    const DUE = `SELECT id, user_id, asset_id FROM items WHERE archived_at IS NOT NULL AND archived_at <= ? AND user_id NOT IN (SELECT id FROM users WHERE suspended_at IS NOT NULL) ORDER BY archived_at, id LIMIT ${ARCHIVE_CLEAN_PER_RUN}`;
    /** `step` runs once, when a request has read with exactly the statement `read` and before it does anything else. */
    function afterFirst(env: Env, read: string, step: () => Promise<unknown>): Env {
      let todo: (() => Promise<unknown>) | undefined = step;
      const then = async <T>(got: T): Promise<T> => {
        const next = todo;
        todo = undefined;
        if (next) await next();
        return got;
      };
      const DB = {
        batch: (statements: any[]) => env.DB.batch(statements),
        prepare: (sql: string) => {
          const statement = env.DB.prepare(sql);
          if (sql !== read) return statement;
          return { bind: (...values: unknown[]) => ({ first: async () => then(await statement.bind(...values).first()), all: async () => then(await statement.bind(...values).all()) }) };
        },
      };
      return { ...env, DB: DB as unknown as D1Database };
    }
    async function shared(env: Env, ann: Session, bytes: Uint8Array) {
      const fileId = await upload(env, ann.token, bytes);
      const goes = await saveWith(env, ann.token, fileId);
      const stays = await saveWith(env, ann.token, fileId);
      return { fileId, goes, stays };
    }
    async function held(env: Env, ann: Session, bytes: Uint8Array, fileId: string, stays: string) {
      expect(await items(env)).toEqual([stays]);
      expect(await file(env, fileId)).toEqual([{ refs: 1, status: "stored" }]);
      expect(await object(env, ann, bytes)).not.toBeNull();
      expect(await download(env, ann.token, fileId)).toBe(200);
      expect(await counted(env, ann.userId)).toBe(bytes.byteLength);
    }

    it.each(["true", "false"])("the delete has read the item, the clean-up removes it, then the delete writes (copies deleted at once: %s): one reference comes off", async (deleteCopies) => {
      const env = makeEnv({ DELETE_COPIES_ON_USER_DELETE: deleteCopies, ARCHIVE_RETENTION_DAYS: "7" });
      const ann = await signIn(env);
      const bytes = PNG([4, 4, 4]);
      const { fileId, goes, stays } = await shared(env, ann, bytes);
      const racing = afterFirst(env, LIVE, async () => {
        // No request does this: it stands for the days between the delete's read and its write.
        await db(env, "UPDATE items SET archived_at = ? WHERE id = ?", now() - 8 * DAY, goes);
        await cleanArchive(env);
        expect(await items(env)).toEqual([stays]);
      });
      expect((await remove(racing, ann.token, goes)).status).toBe(204);
      await held(env, ann, bytes, fileId, stays);
    });

    it("the clean-up has read the copy as due, the item is removed by a delete, then the clean-up writes: one reference comes off, and the run counts nothing removed", async () => {
      const env = makeEnv({ ARCHIVE_RETENTION_DAYS: "7" });
      const ann = await signIn(env);
      const bytes = PNG([5, 5, 5]);
      const { fileId, goes, stays } = await shared(env, ann, bytes);
      await db(env, "UPDATE items SET archived_at = ? WHERE id = ?", now() - 8 * DAY, goes);
      const said = listen();
      await cleanArchive(
        afterFirst(env, DUE, async () => {
          // What a DELETE that keeps no copy writes, in one batch, once it has read the item.
          await db(env, "UPDATE assets SET refs = MAX(0, refs - 1) WHERE id = (SELECT asset_id FROM items WHERE id = ?)", goes);
          await db(env, "DELETE FROM items WHERE id = ?", goes);
        }),
      );
      expect(said.log).toEqual([line(0, 0, 0)]);
      vi.restoreAllMocks();
      await held(env, ann, bytes, fileId, stays);
    });
  });

  it("a backlog of more than twenty: a run removes twenty, the oldest twenty, says how many are left, and the next run goes on", async () => {
    const env = makeEnv(KEPT);
    const ann = await signIn(env);
    const ids = await backlog(env, ann.token, ARCHIVE_CLEAN_PER_RUN + 5);
    // One more, archived too, whose days are not over when the others' are: it is never counted as left.
    advance(DAY);
    const young = await saveText(env, ann.token, "A later thought.");
    await remove(env, ann.token, young);
    // The rows are stored in the order of their ids, not of their age: without an order the oldest would not be first.
    advance(7 * DAY - HOUR);
    const said = listen();
    await runHourly(env);
    expect(said.log).toContain(line(ARCHIVE_CLEAN_PER_RUN, 0, 5));
    expect(await items(env)).toEqual([...ids.slice(ARCHIVE_CLEAN_PER_RUN), young].sort());
    await runHourly(env);
    expect(said.log).toContain(line(5, 0, 0));
    expect(await items(env)).toEqual([young]);
    await runHourly(env);
    expect(said.log.filter((l) => l.startsWith("cron archive:"))).toEqual([line(ARCHIVE_CLEAN_PER_RUN, 0, 5), line(5, 0, 0), line(0, 0, 0)]);
    expect(said.error).toEqual([]);
  });

  it("the oldest copy goes first whatever order the rows are stored in", async () => {
    const env = makeEnv(KEPT);
    const ann = await signIn(env);
    const ids = await backlog(env, ann.token, ARCHIVE_CLEAN_PER_RUN + 3);
    // The copies archived last become the oldest ones.
    const oldest = ids.slice(-3);
    for (const id of oldest) await db(env, "UPDATE items SET archived_at = archived_at - ? WHERE id = ?", 30 * DAY, id);
    advance(7 * DAY);
    listen();
    await cleanArchive(env);
    const left = await items(env);
    expect(left).toHaveLength(3);
    expect(left).toEqual(ids.slice(ARCHIVE_CLEAN_PER_RUN - 3, ARCHIVE_CLEAN_PER_RUN).sort());
  });

  it("one item whose batch fails: the ones after it are removed, the failure is one line with the item's id and the error, and the next run takes it", async () => {
    const env = makeEnv(KEPT);
    const ann = await signIn(env);
    const ids = await backlog(env, ann.token, 4);
    advance(7 * DAY);
    const said = listen();
    let batches = 0;
    const failing = {
      ...env,
      DB: {
        prepare: (sql: string) => env.DB.prepare(sql),
        batch: async (statements: any[]) => {
          if (++batches === 2) throw new Error("D1_ERROR: database is locked");
          return env.DB.batch(statements);
        },
      } as unknown as D1Database,
    };
    await cleanArchive(failing);
    expect(await items(env)).toEqual([ids[1]]);
    expect(said.error).toEqual([`cron archive: item ${ids[1]} not removed: D1_ERROR: database is locked`]);
    expect(said.log).toEqual([line(3, 1, 1)]);
    expect(said.error.join("\n")).not.toMatch(/Thought number|ann@example/);
    await cleanArchive(env);
    expect(await items(env)).toEqual([]);
    expect(said.log).toEqual([line(3, 1, 1), line(1, 0, 0)]);
  });

  it("the file store refuses to delete the object after its item went: the run goes on, the line has the error's code and not its message, and the object is left with no row to find it by", async () => {
    const env = makeEnv(KEPT);
    const ann = await signIn(env);
    const bytes = PNG([6, 6, 6]);
    const assetId = await upload(env, ann.token, bytes);
    const first = await saveWith(env, ann.token, assetId);
    await remove(env, ann.token, first);
    advance(HOUR);
    const second = await saveText(env, ann.token, "A thought after the picture.");
    await remove(env, ann.token, second);
    advance(7 * DAY);
    const said = listen();
    // What the Node file store throws: a code, and a message with the path, which has the account's id in it.
    const refused = Object.assign(new Error(`EACCES: permission denied, unlink '/data/files/u/${ann.userId}/${await sha(bytes)}'`), { code: "EACCES" });
    const failing = { ...env, FILES: { ...env.FILES, get: env.FILES.get.bind(env.FILES), put: env.FILES.put.bind(env.FILES), delete: async () => Promise.reject(refused) } as unknown as Env["FILES"] };
    await cleanArchive(failing);
    expect(await items(env)).toEqual([]);
    expect(said.error).toEqual([`cron archive: item ${first} removed, delete of its stored object failed (EACCES): the object is left, no row names it`]);
    expect(said.error.join("\n")).not.toMatch(new RegExp(`${ann.userId}|permission denied|/data/files`));
    expect(said.log).toEqual([line(2, 0, 0)]);
    // The row went with its bytes before the object was asked for; the object is what is left.
    expect(await file(env, assetId)).toEqual([]);
    expect(await counted(env, ann.userId)).toBe(0);
    expect(await object(env, ann, bytes)).not.toBeNull();
    // The clean-up of unreferenced files goes by the rows: it does not take the object, however long it is left.
    vi.restoreAllMocks();
    advance(3 * DAY);
    await runHourly(env);
    expect(await object(env, ann, bytes)).not.toBeNull();
  });

  it("the file's row went and the look for a new row of the same bytes fails: the object is kept, the line says the old row is removed and the delete was skipped, by the error's code only", async () => {
    const env = makeEnv(KEPT);
    const ann = await signIn(env);
    const bytes = PNG([6, 2, 6]);
    const assetId = await upload(env, ann.token, bytes);
    const itemId = await saveWith(env, ann.token, assetId);
    await remove(env, ann.token, itemId);
    advance(7 * DAY);
    const said = listen();
    let deletes = 0;
    const failing = {
      ...env,
      DB: {
        prepare: (sql: string) => {
          // Only the question asked after the row went: is there a new row for the same bytes?
          if (!/^SELECT id FROM assets WHERE user_id = \? AND sha256 = \?$/.test(sql)) return env.DB.prepare(sql);
          const failed = Object.assign(new Error(`D1_ERROR: database is locked: ${ann.userId}`), { code: "D1_ERROR" });
          return { bind: () => ({ first: async () => Promise.reject(failed) }) };
        },
        batch: (statements: any[]) => env.DB.batch(statements),
      } as unknown as D1Database,
      FILES: { ...env.FILES, get: env.FILES.get.bind(env.FILES), put: env.FILES.put.bind(env.FILES), delete: async (key: string) => (deletes++, env.FILES.delete(key)) } as unknown as Env["FILES"],
    };
    await cleanArchive(failing);
    expect(await items(env)).toEqual([]);
    expect(said.error).toEqual([
      `cron archive: item ${itemId} removed, its file's old row is removed, whether a new row has the same file could not be read (D1_ERROR): the stored object is kept, its delete was skipped`,
    ]);
    expect(said.error.join("\n")).not.toMatch(new RegExp(`${ann.userId}|database is locked|failed`));
    expect(said.log).toEqual([line(1, 0, 0)]);
    // The row went with its bytes; the file store was not asked to delete anything.
    expect(await file(env, assetId)).toEqual([]);
    expect(await counted(env, ann.userId)).toBe(0);
    expect(deletes).toBe(0);
    expect(await object(env, ann, bytes)).not.toBeNull();
    // No row names the object, so the clean-up of unreferenced files does not take it either.
    vi.restoreAllMocks();
    advance(3 * DAY);
    await runHourly(env);
    expect(await object(env, ann, bytes)).not.toBeNull();
  });

  it("the file's row cannot be removed after its item went: the run goes on, the line has the error's code only, and the row is taken by the clean-up of unreferenced files", async () => {
    const env = makeEnv(KEPT);
    const ann = await signIn(env);
    const bytes = PNG([6, 1, 6]);
    const assetId = await upload(env, ann.token, bytes);
    const itemId = await saveWith(env, ann.token, assetId);
    await remove(env, ann.token, itemId);
    advance(7 * DAY);
    const said = listen();
    let batches = 0;
    const failing = {
      ...env,
      DB: {
        prepare: (sql: string) => env.DB.prepare(sql),
        batch: async (statements: any[]) => {
          // The first batch removes the item, the second is the file's row and bytes.
          if (++batches === 2) throw Object.assign(new Error(`D1_ERROR: database is locked: ${ann.userId}`), { code: "D1_ERROR" });
          return env.DB.batch(statements);
        },
      } as unknown as D1Database,
    };
    await cleanArchive(failing);
    expect(await items(env)).toEqual([]);
    expect(said.error).toEqual([`cron archive: item ${itemId} removed, removing its file's row failed (D1_ERROR): left for the clean-up of unreferenced files`]);
    expect(said.log).toEqual([line(1, 0, 0)]);
    expect(await file(env, assetId)).toEqual([{ refs: 0, status: "stored" }]);
    expect(await counted(env, ann.userId)).toBe(bytes.byteLength);
    vi.restoreAllMocks();
    advance(2 * DAY);
    await runHourly(env);
    expect(await file(env, assetId)).toEqual([]);
    expect(await object(env, ann, bytes)).toBeNull();
    expect(await counted(env, ann.userId)).toBe(0);
  });

  it("a suspended account: its copies stay, take no place in a run and are not counted as left; restored, the next run removes those that are due", async () => {
    const env = makeEnv(KEPT);
    const ann = await signIn(env);
    const bob = await signIn(env, "bob@example.com");
    // Ann's copies are the oldest: taken in order of age alone, they would fill the run.
    const hers = await backlog(env, ann.token, ARCHIVE_CLEAN_PER_RUN);
    const bytes = PNG([8, 8, 8]);
    const assetId = await upload(env, ann.token, bytes);
    const picture = await saveWith(env, ann.token, assetId);
    await remove(env, ann.token, picture);
    const his = await backlog(env, bob.token, 3);
    expect((await call(env, "POST", `/admin/users/${ann.userId}/suspend`, { token: ADMIN })).status).toBeLessThan(300);
    advance(7 * DAY);
    const said = listen();
    await runHourly(env);
    expect(said.log).toContain(line(3, 0, 0));
    expect(await items(env)).toEqual([...hers, picture].sort());
    expect(await file(env, assetId)).toEqual([{ refs: 1, status: "stored" }]);
    expect(await counted(env, ann.userId)).toBe(bytes.byteLength);
    // Any number of runs later it is the same.
    advance(30 * DAY);
    await runHourly(env);
    expect(await items(env)).toEqual([...hers, picture].sort());
    expect(his.every((id) => !hers.includes(id))).toBe(true);

    expect((await call(env, "POST", `/admin/users/${ann.userId}/restore`, { token: ADMIN })).status).toBeLessThan(300);
    await runHourly(env);
    expect(said.log).toContain(line(ARCHIVE_CLEAN_PER_RUN, 0, 1));
    expect(await items(env)).toEqual([picture]);
    await runHourly(env);
    expect(await items(env)).toEqual([]);
    expect(await file(env, assetId)).toEqual([]);
    expect(await counted(env, ann.userId)).toBe(0);
  });

  // The run picks its copies in one statement and removes each in a batch of its own: an account suspended between
  // the two was picked while it was active. The batch asks again (purgeItemStatements, unlessSuspended).
  const DUE = `SELECT id, user_id, asset_id FROM items WHERE archived_at IS NOT NULL AND archived_at <= ? AND user_id NOT IN (SELECT id FROM users WHERE suspended_at IS NOT NULL) ORDER BY archived_at, id LIMIT ${ARCHIVE_CLEAN_PER_RUN}`;
  const suspend = async (env: Env, userId: string) => expect((await call(env, "POST", `/admin/users/${userId}/suspend`, { token: ADMIN })).status).toBeLessThan(300);
  const restore = async (env: Env, userId: string) => expect((await call(env, "POST", `/admin/users/${userId}/restore`, { token: ADMIN })).status).toBeLessThan(300);
  const HANGING = ["analyses", "item_tags", "deep_read_queue", "deep_dive_requests", "submissions", "digests"];
  /** Every row of the tables a removal writes to, as they are. */
  const everything = async (env: Env) => {
    const all: Record<string, unknown[]> = {};
    for (const table of [...HANGING, "items", "assets"]) all[table] = await db(env, `SELECT * FROM ${table} ORDER BY 1, 2`);
    all.users = await db(env, "SELECT id, storage_bytes FROM users ORDER BY id");
    return all;
  };
  /** `step` runs once: `at` "read", when the run has picked its copies and removed none; a number, before that batch of the run. */
  function during(env: Env, at: "read" | number, step: () => Promise<unknown>): Env {
    let todo: (() => Promise<unknown>) | undefined = step;
    let batches = 0;
    const fire = async () => {
      const next = todo;
      todo = undefined;
      if (next) await next();
    };
    const DB = {
      batch: async (statements: any[]) => {
        if (++batches === at) await fire();
        return env.DB.batch(statements);
      },
      prepare: (sql: string) => {
        const statement = env.DB.prepare(sql);
        if (sql !== DUE || at !== "read") return statement;
        return {
          bind: (...values: unknown[]) => ({
            all: async () => {
              const got = await statement.bind(...values).all();
              await fire();
              return got;
            },
          }),
        };
      },
    };
    return { ...env, DB: DB as unknown as D1Database };
  }
  /**
   * Ann's archived copies, all due: a text, then a picture (the only reference to its file), then a text. The
   * picture has a row in every table a removal writes to, a line in a digest included: a statement of the batch
   * that forgot to ask about the account would change one of them.
   */
  async function due(env: Env) {
    const ann = await signIn(env);
    const bytes = PNG([3, 1, 4, 1, 5]);
    const older = await saveText(env, ann.token, "The older thought.");
    await remove(env, ann.token, older);
    advance(HOUR);
    const assetId = await upload(env, ann.token, bytes);
    const picture = await saveWith(env, ann.token, assetId);
    await call(env, "PATCH", `/v1/items/${picture}`, { token: ann.token, body: { tags: ["tea"] } });
    expect((await db(env, "SELECT item_id FROM item_tags WHERE item_id = ?", picture)).length).toBeGreaterThan(0);
    await remove(env, ann.token, picture);
    const t = now();
    await db(env, "INSERT INTO analyses (item_id, user_id, assistant_id, created_at) VALUES (?, ?, 'a1', ?)", picture, ann.userId, t);
    await db(env, "INSERT INTO deep_read_queue (item_id, user_id, added_at, last_activity_at) VALUES (?, ?, ?, ?)", picture, ann.userId, t, t);
    await db(
      env,
      "INSERT INTO deep_dive_requests (id, user_id, item_id, assistant_id, opening_line, created_at, last_activity_at) VALUES ('d1', ?, ?, 'a1', 'hi', ?, ?)",
      ann.userId,
      picture,
      t,
      t,
    );
    await db(env, "INSERT INTO submissions (user_id, kind, ref, claim_id, created_at) VALUES (?, 'analysis', ?, 'c1', ?)", ann.userId, picture, t);
    // Handled, and a line of a day's digest: the removal rewrites that line (keepHandledLines).
    await db(env, "UPDATE items SET signal = 'up', digest_day = '2026-01-01' WHERE id = ?", picture);
    const lines = JSON.stringify([{ item_id: picture }]);
    await db(env, "INSERT OR REPLACE INTO digests (user_id, day, status, worth, entries) VALUES (?, '2026-01-01', 'ready', ?, ?)", ann.userId, lines, lines);
    for (const table of ["analyses", "item_tags", "deep_read_queue", "deep_dive_requests"]) {
      expect(await db(env, `SELECT 1 FROM ${table} WHERE item_id = ?`, picture), table).toHaveLength(1);
    }
    expect(await db(env, "SELECT 1 FROM submissions WHERE ref = ?", picture)).toHaveLength(1);
    advance(HOUR);
    const newer = await saveText(env, ann.token, "The newer thought.");
    await remove(env, ann.token, newer);
    advance(7 * DAY);
    return { ann, bytes, assetId, older, picture, newer };
  }

  describe("an account suspended while a run is under way", () => {
    it("suspended after the run picked its copies and before it removed one: every copy, what hangs on it, the file, its reference and the bytes counted stay as they were, and the run counts nothing removed", async () => {
      const env = makeEnv(KEPT);
      const { ann, bytes, assetId, older, picture, newer } = await due(env);
      const before = await everything(env);
      for (const table of HANGING) expect(before[table].length, table).toBeGreaterThan(0);
      const said = listen();
      let suspended = false;
      await cleanArchive(
        during(env, "read", async () => {
          await suspend(env, ann.userId);
          suspended = true;
        }),
      );
      expect(suspended).toBe(true);
      expect(said.log).toEqual([line(0, 0, 0)]);
      expect(said.error).toEqual([]);
      vi.restoreAllMocks();
      expect(await items(env)).toEqual([older, picture, newer].sort());
      expect(await everything(env)).toEqual(before);
      expect(await file(env, assetId)).toEqual([{ refs: 1, status: "stored" }]);
      expect(await object(env, ann, bytes)).not.toBeNull();
      expect(await counted(env, ann.userId)).toBe(bytes.byteLength);
      // The clean-up of unreferenced files, a day and more later, finds nothing of hers either.
      // (The queue entry and the deep-dive request, idle for 7 days by then, go with cleanQueue as for any account:
      // that step is not the archive's and never asked about suspension.)
      advance(2 * DAY);
      await runHourly(env);
      expect(await everything(env)).toEqual({ ...before, deep_read_queue: [], deep_dive_requests: [] });
      expect(await object(env, ann, bytes)).not.toBeNull();
    });

    it("suspended between two copies of one run: the copy removed before stays removed, the picture and the copy after it stay with everything of theirs", async () => {
      const env = makeEnv(KEPT);
      const { ann, bytes, assetId, older, picture, newer } = await due(env);
      const said = listen();
      // The first batch removes the older text; the account is suspended before the second, which is the picture's.
      await cleanArchive(during(env, 2, () => suspend(env, ann.userId)));
      expect(said.log).toEqual([line(1, 0, 0)]);
      expect(said.error).toEqual([]);
      vi.restoreAllMocks();
      expect(await items(env)).toEqual([picture, newer].sort());
      expect(await db(env, "SELECT 1 FROM items WHERE id = ?", older)).toEqual([]);
      expect((await db(env, "SELECT item_id FROM item_tags WHERE item_id = ?", picture)).length).toBeGreaterThan(0);
      expect(await file(env, assetId)).toEqual([{ refs: 1, status: "stored" }]);
      expect(await object(env, ann, bytes)).not.toBeNull();
      expect(await counted(env, ann.userId)).toBe(bytes.byteLength);
    });

    it("restored after that: the next run removes the copies that were kept, the file goes and the quota has its bytes back", async () => {
      const env = makeEnv(KEPT);
      const { ann, bytes, assetId, older, picture, newer } = await due(env);
      const said = listen();
      await cleanArchive(during(env, "read", () => suspend(env, ann.userId)));
      expect(await items(env)).toEqual([older, picture, newer].sort());
      // Still suspended, a run later: nothing.
      await runHourly(env);
      expect(await items(env)).toEqual([older, picture, newer].sort());
      await restore(env, ann.userId);
      await runHourly(env);
      expect(said.log.filter((l) => l.startsWith("cron archive:"))).toEqual([line(0, 0, 0), line(0, 0, 0), line(3, 0, 0)]);
      expect(said.error).toEqual([]);
      vi.restoreAllMocks();
      expect(await items(env)).toEqual([]);
      for (const table of ["analyses", "item_tags", "deep_read_queue", "deep_dive_requests"]) {
        expect(await db(env, `SELECT 1 FROM ${table} WHERE item_id = ?`, picture)).toEqual([]);
      }
      expect(await file(env, assetId)).toEqual([]);
      expect(await object(env, ann, bytes)).toBeNull();
      expect(await counted(env, ann.userId)).toBe(0);
      expect(await db(env, "SELECT 1 FROM submissions WHERE ref = ?", picture)).toEqual([]);
      // The digest's line stays, without what the item said.
      expect(JSON.stringify(await db(env, "SELECT worth, entries FROM digests WHERE user_id = ?", ann.userId))).toContain("handled");
      // The room is hers again: the same bytes are taken as a new upload.
      expect((await ask(env, ann.token, bytes)).json.status).toBe("upload");
    });

    // A batch that removed no item row ends that copy's turn: the file step is for a copy this run removed.
    it("suspended after the run picked its copies, and the file's count of references is 0 by mistake: the run does not look at the file, its row, object and bytes stay", async () => {
      const env = makeEnv(KEPT);
      const { ann, bytes, assetId, older, picture, newer } = await due(env);
      const said = listen();
      await cleanArchive(
        during(env, "read", async () => {
          await suspend(env, ann.userId);
          await db(env, "UPDATE assets SET refs = 0 WHERE id = ?", assetId);
        }),
      );
      expect(said.log).toEqual([line(0, 0, 0)]);
      expect(said.error).toEqual([]);
      vi.restoreAllMocks();
      expect(await items(env)).toEqual([older, picture, newer].sort());
      expect(await file(env, assetId)).toEqual([{ refs: 0, status: "stored" }]);
      expect(await object(env, ann, bytes)).not.toBeNull();
      expect(await counted(env, ann.userId)).toBe(bytes.byteLength);
    });

    it("two due copies share one file, suspended between them: the first goes with one reference, the second keeps the file, its row and its bytes", async () => {
      const env = makeEnv(KEPT);
      const ann = await signIn(env);
      const bytes = PNG([8, 8, 1]);
      const assetId = await upload(env, ann.token, bytes);
      const first = await saveWith(env, ann.token, assetId);
      const second = await saveWith(env, ann.token, assetId);
      await remove(env, ann.token, first);
      advance(HOUR);
      await remove(env, ann.token, second);
      advance(7 * DAY);
      const said = listen();
      await cleanArchive(during(env, 2, () => suspend(env, ann.userId)));
      expect(said.log).toEqual([line(1, 0, 0)]);
      expect(said.error).toEqual([]);
      vi.restoreAllMocks();
      expect(await items(env)).toEqual([second]);
      expect(await file(env, assetId)).toEqual([{ refs: 1, status: "stored" }]);
      expect(await object(env, ann, bytes)).not.toBeNull();
      expect(await counted(env, ann.userId)).toBe(bytes.byteLength);
    });
  });

  // Nobody suspended here: something else removes the copies between this run's pick and its batches.
  describe("another removal gets in while a run is under way", () => {
    it("a whole other run after this one picked: this one writes nothing and counts nothing, no reference comes off twice, nothing is left over", async () => {
      const env = makeEnv(KEPT);
      const { ann, bytes, assetId } = await due(env);
      const said = listen();
      await cleanArchive(during(env, "read", () => cleanArchive(env)));
      expect(said.log).toEqual([line(3, 0, 0), line(0, 0, 0)]);
      expect(said.error).toEqual([]);
      vi.restoreAllMocks();
      expect(await items(env)).toEqual([]);
      expect(await file(env, assetId)).toEqual([]);
      expect(await object(env, ann, bytes)).toBeNull();
      expect(await counted(env, ann.userId)).toBe(0);
    });

    it("another delete removed the picture's item and stopped before its file step: this run passes the picture by, and the hourly clean-up of unreferenced files takes the file", async () => {
      const env = makeEnv(KEPT);
      const { ann, bytes, assetId, picture } = await due(env);
      const said = listen();
      await cleanArchive(during(env, "read", () => env.DB.batch(purgeItemStatements(env, ann.userId, picture))));
      expect(said.log).toEqual([line(2, 0, 0)]);
      expect(said.error).toEqual([]);
      vi.restoreAllMocks();
      expect(await items(env)).toEqual([]);
      // The run left the file to the step that owns it: the row with no reference, the object, the bytes counted.
      expect(await file(env, assetId)).toEqual([{ refs: 0, status: "stored" }]);
      expect(await object(env, ann, bytes)).not.toBeNull();
      expect(await counted(env, ann.userId)).toBe(bytes.byteLength);
      advance(HOUR);
      await runHourly(env);
      expect(await file(env, assetId)).toEqual([]);
      expect(await object(env, ann, bytes)).toBeNull();
      expect(await counted(env, ann.userId)).toBe(0);
    });
  });

  describe("ARCHIVE_RETENTION_DAYS", () => {
    it.each(["abc", "30d", "0", "-3", "1.5", "7 days", "1e2"])("%j is not a number of days: a warning that names the variable, and nothing is cleaned", async (value) => {
      const read = archiveRetention(value);
      expect(read.days).toBe(0);
      expect(read.warning).toContain("ARCHIVE_RETENTION_DAYS");
      expect(read.warning).toContain(JSON.stringify(value));
      expect(read.warning).toContain("the clean-up stays off");
      const env = makeEnv({ DELETE_COPIES_ON_USER_DELETE: "false", ARCHIVE_RETENTION_DAYS: value });
      const ann = await signIn(env);
      const [id] = await backlog(env, ann.token, 1);
      advance(400 * DAY);
      const said = listen();
      await runHourly(env);
      expect(await items(env)).toEqual([id]);
      expect(said.log.filter((l) => l.startsWith("cron archive:"))).toEqual([]);
    });

    it.each([undefined, "", "  "])("%j is empty: no warning, and nothing is cleaned", async (value) => {
      expect(archiveRetention(value)).toEqual({ days: 0 });
      const env = makeEnv({ DELETE_COPIES_ON_USER_DELETE: "false", ARCHIVE_RETENTION_DAYS: value });
      const ann = await signIn(env);
      const [id] = await backlog(env, ann.token, 1);
      advance(400 * DAY);
      await runHourly(env);
      expect(await items(env)).toEqual([id]);
    });

    it("a whole number above zero is that many days, with no warning", () => {
      expect(archiveRetention("7")).toEqual({ days: 7 });
      expect(archiveRetention(" 30 ")).toEqual({ days: 30 });
      expect(archiveRetention("007")).toEqual({ days: 7 });
    });
  });
});
