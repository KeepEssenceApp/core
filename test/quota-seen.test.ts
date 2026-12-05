// core#97: the storage quota counts what the user can still see, and the user is told how much that is.
// A stored file counts when an item the user still has refers to it, or a note does, or nothing refers to it yet.
// A file left with archived items only does not count; saved again, it has to fit like a new one. Nothing is
// removed for any of this: `users.storage_bytes` stays what is on disk.
import { describe, expect, it } from "vitest";
import { advance, DAY, HOUR } from "../src/clock";
import { runHourly } from "../src/cron";
import type { Env } from "../src/env";
import { storageSql } from "../src/services/assets";
import { call, connectDevice, db, fillStorage, idem, makeEnv, PNG, sha, signIn, type Session } from "./helpers";

/** The user's own delete keeps an archived copy, which is cleaned 7 days later. */
const KEPT = { DELETE_COPIES_ON_USER_DELETE: "false", ARCHIVE_RETENTION_DAYS: "7" };
const QUOTA = 1024 * 1024 * 1024;
const NOTE_FULL = {
  zh: "空间满了，这条笔记带的图片或文件放不下，所以还没存上。删掉一些带图片或文件的条目，再存一次。",
  en: "Your storage is full and the images or files with this note won’t fit, so the note hasn’t been saved. Delete some items with images or files, then save it again.",
};
const IMAGE_FULL = "Your storage is full and this image won’t fit. Delete a few items with images or files, then save it again.";

const ask = async (env: Env, token: string, bytes: Uint8Array) =>
  call(env, "POST", "/v1/assets", { token, body: { sha256: await sha(bytes), bytes: bytes.byteLength, content_type: "image/png" } });
async function upload(env: Env, token: string, bytes: Uint8Array): Promise<string> {
  const up = await ask(env, token, bytes);
  expect(up.json.status).toBe("upload");
  await call(env, "PUT", up.json.upload_url, { raw: bytes, headers: { "content-type": "image/png" } });
  expect((await call(env, "POST", `/v1/assets/${up.json.asset_id}/complete`, { token })).status).toBe(204);
  return up.json.asset_id;
}
const save = (env: Env, token: string, assetId: string, key = idem()) =>
  call(env, "POST", "/v1/items", { token, body: { kind: "image", asset_id: assetId, title: "A picture" }, idem: key });
async function saved(env: Env, token: string, assetId: string): Promise<string> {
  const r = await save(env, token, assetId);
  expect(r.status).toBe(201);
  return r.json.item_id;
}
const remove = async (env: Env, token: string, itemId: string) => expect((await call(env, "DELETE", `/v1/items/${itemId}`, { token })).status).toBe(204);
const paste = (env: Env, token: string, assetIds: string[], key = idem(), lang = "en") =>
  call(env, "POST", "/v1/notes", { token, body: { title: "What came out", body: "Words of the note.", asset_ids: assetIds }, idem: key, headers: { "accept-language": lang } });
/** What the user is shown. */
const used = async (env: Env, token: string) => (await call(env, "GET", "/v1/settings", { token })).json.storage.used_bytes as number;
/** What is on disk, as the operator sees it. */
const onDisk = async (env: Env, userId: string) => (await db(env, "SELECT storage_bytes FROM users WHERE id = ?", userId))[0].storage_bytes as number;
const file = async (env: Env, id: string) => (await db(env, "SELECT refs, status, bytes FROM assets WHERE id = ?", id))[0];

/** A picture of `n` bytes; `tag` makes two of one size differ. */
const picture = (n: number, tag: number) => PNG([tag, ...new Array(n - 9).fill(0)]);

/** A file that is stored and left with one archived item only. */
async function leftBehind(env: Env, ann: Session, bytes: Uint8Array): Promise<string> {
  const id = await upload(env, ann.token, bytes);
  await remove(env, ann.token, await saved(env, ann.token, id));
  expect(await file(env, id)).toMatchObject({ refs: 1, status: "stored" });
  return id;
}

describe("the quota counts what the user still sees (core#97)", () => {
  it("an item with a picture expires: the picture stops counting then and there, and what is on disk does not move", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = picture(100, 1);
    expect(await used(env, ann.token)).toBe(0);
    const id = await upload(env, ann.token, bytes);
    // Uploaded and waiting for its item: it counts.
    expect(await used(env, ann.token)).toBe(100);
    await saved(env, ann.token, id);
    expect(await used(env, ann.token)).toBe(100);
    advance(31 * DAY);
    await runHourly(env);
    expect(await db(env, "SELECT archived_at IS NOT NULL AS gone FROM items")).toEqual([{ gone: 1 }]);
    expect(await used(env, ann.token)).toBe(0);
    expect(await onDisk(env, ann.userId)).toBe(100);
    expect(await file(env, id)).toEqual({ refs: 1, status: "stored", bytes: 100 });
    expect(await env.FILES.get(`u/${ann.userId}/${await sha(bytes)}`)).not.toBeNull();
  });

  it("deleted by the user with copies kept: it stops counting at once; cleaned later, the count stays and the disk gets the bytes back", async () => {
    const env = makeEnv(KEPT);
    const ann = await signIn(env);
    const kept = await upload(env, ann.token, picture(60, 1));
    await saved(env, ann.token, kept);
    const id = await upload(env, ann.token, picture(100, 2));
    const itemId = await saved(env, ann.token, id);
    expect(await used(env, ann.token)).toBe(160);
    await remove(env, ann.token, itemId);
    expect(await used(env, ann.token)).toBe(60);
    expect(await onDisk(env, ann.userId)).toBe(160);
    advance(7 * DAY);
    await runHourly(env);
    expect(await db(env, "SELECT id FROM assets WHERE id = ?", id)).toEqual([]);
    expect(await used(env, ann.token)).toBe(60);
    expect(await onDisk(env, ann.userId)).toBe(60);
  });

  it("one picture under several items counts once: with an item still there and one archived, with two still there, and after one of two is deleted", async () => {
    const env = makeEnv(KEPT);
    const ann = await signIn(env);
    const id = await upload(env, ann.token, picture(100, 1));
    const first = await saved(env, ann.token, id);
    const second = await saved(env, ann.token, id);
    expect(await file(env, id)).toMatchObject({ refs: 2 });
    expect(await used(env, ann.token)).toBe(100);
    await remove(env, ann.token, first);
    // One still there, one archived.
    expect(await file(env, id)).toMatchObject({ refs: 2 });
    expect(await used(env, ann.token)).toBe(100);
    await remove(env, ann.token, second);
    expect(await used(env, ann.token)).toBe(0);
    expect(await onDisk(env, ann.userId)).toBe(100);
  });

  it("a picture a note refers to keeps counting after its item is archived", async () => {
    const env = makeEnv(KEPT);
    const ann = await signIn(env);
    const id = await upload(env, ann.token, picture(100, 1));
    const itemId = await saved(env, ann.token, id);
    expect((await paste(env, ann.token, [id])).status).toBe(201);
    await remove(env, ann.token, itemId);
    expect(await used(env, ann.token)).toBe(100);
    // Another user's note with the same id in its list changes nothing for this one.
    const bob = await signIn(env, "bob@example.com");
    expect(await used(env, bob.token)).toBe(0);
  });

  it("the count is made from the two indexes of migration 0102 alone, with or without files asked about, and no table is read whole", async () => {
    const env = makeEnv();
    for (const files of [0, 1, 10]) {
      const plan = (await db(env, `EXPLAIN QUERY PLAN ${storageSql(files)}`, "usr_x", ...Array.from({ length: files }, (_, i) => `fil_${i}`))).map((r) => r.detail as string);
      expect(plan.some((d) => /^SEARCH a USING INDEX/.test(d))).toBe(true);
      // Both lists are found by the new indexes, by name. (For items SQLite does not print COVERING, the index
      // being a partial one on a column it does not hold; the row is not opened all the same: the time measured
      // does not move with the length of the body.)
      expect(plan.filter((d) => /^SEARCH items /.test(d))).toEqual(["SEARCH items USING INDEX items_live_asset (user_id=? AND asset_id>?)"]);
      expect(plan.filter((d) => /^SEARCH n /.test(d))).toEqual(["SEARCH n USING COVERING INDEX notes_user_assets (user_id=?)"]);
      // The only scans are of the note's own list of files and of the rows already picked.
      expect(plan.filter((d) => d.startsWith("SCAN")).every((d) => /^SCAN (j VIRTUAL TABLE|f)\b/.test(d))).toBe(true);
    }
  });

  it("the conditions of the count are, word for word, the WHERE of the two indexes", async () => {
    const env = makeEnv();
    const where = async (name: string) => {
      const [row] = await db(env, "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?", name);
      return (row.sql as string).split(" WHERE ")[1];
    };
    const sql = storageSql(0);
    const items = await where("items_live_asset");
    const notes = await where("notes_user_assets");
    expect(items).toBe("archived_at IS NULL AND asset_id IS NOT NULL");
    expect(notes).toBe("asset_ids <> '[]'");
    expect(sql).toContain(`FROM items WHERE user_id = ?1 AND ${items})`);
    expect(sql).toContain(`WHERE n.user_id = ?1 AND n.${notes})`);
  });
});

describe("a file left with archived items only, saved again (core#97)", () => {
  it("with room: the ask says stored, the save goes through, and the bytes count again", async () => {
    const env = makeEnv(KEPT);
    const ann = await signIn(env);
    const bytes = picture(100, 1);
    const id = await leftBehind(env, ann, bytes);
    await fillStorage(env, ann.userId, QUOTA);
    // The disk holds the quota's worth, of which this file's 100 bytes do not count: exactly room for them.
    expect(await used(env, ann.token)).toBe(QUOTA - 100);
    expect((await ask(env, ann.token, bytes)).json).toEqual({ asset_id: id, status: "stored" });
    expect((await save(env, ann.token, id)).status).toBe(201);
    expect(await used(env, ann.token)).toBe(QUOTA);
    expect(await file(env, id)).toMatchObject({ refs: 2, status: "stored" });
  });

  it("without room: the ask says over_quota and leaves the row alone, the save is refused like any picture that does not fit and writes nothing, complete says 204", async () => {
    const env = makeEnv(KEPT);
    const ann = await signIn(env);
    const bytes = picture(100, 1);
    const id = await leftBehind(env, ann, bytes);
    // One byte short of the room the file needs.
    await fillStorage(env, ann.userId, QUOTA + 1);
    expect(await used(env, ann.token)).toBe(QUOTA - 99);
    // The size that decides is the row's, not the one announced now.
    const again = await call(env, "POST", "/v1/assets", { token: ann.token, body: { sha256: await sha(bytes), bytes: 1, content_type: "image/png" } });
    expect(again.status).toBe(200);
    expect(again.json).toEqual({ asset_id: id, status: "over_quota" });
    expect(await file(env, id)).toEqual({ refs: 1, status: "stored", bytes: 100 });
    const key = idem();
    const refused = await save(env, ann.token, id, key);
    expect(refused.status).toBe(400);
    expect(refused.json.error).toEqual({ code: "bad_request", message: IMAGE_FULL });
    expect(await db(env, "SELECT COUNT(*) AS n FROM items WHERE archived_at IS NULL")).toEqual([{ n: 0 }]);
    expect(await file(env, id)).toEqual({ refs: 1, status: "stored", bytes: 100 });
    expect((await call(env, "POST", `/v1/assets/${id}/complete`, { token: ann.token })).status).toBe(204);
    // Room is made: the same key saves.
    await fillStorage(env, ann.userId, QUOTA);
    expect((await ask(env, ann.token, bytes)).json).toEqual({ asset_id: id, status: "stored" });
    expect((await save(env, ann.token, id, key)).status).toBe(201);
    expect(await file(env, id)).toMatchObject({ refs: 2 });
  });

  it("a file that counts already is answered stored and saved again however full the storage is", async () => {
    const env = makeEnv(KEPT);
    const ann = await signIn(env);
    const bytes = picture(100, 1);
    const id = await upload(env, ann.token, bytes);
    await saved(env, ann.token, id);
    await fillStorage(env, ann.userId, QUOTA + 500);
    // Not capped: more than the quota is said as it is.
    expect((await call(env, "GET", "/v1/settings", { token: ann.token })).json.storage).toEqual({ used_bytes: QUOTA + 500, quota_bytes: QUOTA });
    expect((await ask(env, ann.token, bytes)).json).toEqual({ asset_id: id, status: "stored" });
    expect((await save(env, ann.token, id)).status).toBe(201);
    expect((await paste(env, ann.token, [id])).status).toBe(201);
    // A new file does not fit.
    expect((await ask(env, ann.token, picture(50, 2))).json.status).toBe("over_quota");
  });

  it("the room is what counts now, not what the account weighed at sign-in or weighs on disk", async () => {
    const env = makeEnv(KEPT);
    const ann = await signIn(env);
    const id = await upload(env, ann.token, picture(100, 1));
    const itemId = await saved(env, ann.token, id);
    await fillStorage(env, ann.userId, QUOTA);
    const other = picture(100, 2);
    expect((await ask(env, ann.token, other)).json.status).toBe("over_quota");
    // The user deletes what they see: the disk is as full as before, and the new picture is let in.
    await remove(env, ann.token, itemId);
    expect(await onDisk(env, ann.userId)).toBe(QUOTA);
    expect((await ask(env, ann.token, other)).json.status).toBe("upload");
  });
});

describe("a note with files and the quota (core#97)", () => {
  it("files that stopped counting are added up and asked about once: each would fit, together they do not, and the note is not saved at all", async () => {
    const env = makeEnv(KEPT);
    const ann = await signIn(env);
    const a = await leftBehind(env, ann, picture(100, 1));
    const b = await leftBehind(env, ann, picture(100, 2));
    const seen = await upload(env, ann.token, picture(40, 3));
    await saved(env, ann.token, seen);
    // Room for 150 bytes more: either file alone, not both.
    await fillStorage(env, ann.userId, QUOTA + 50);
    expect(await used(env, ann.token)).toBe(QUOTA - 150);
    for (const lang of ["en", "zh"] as const) {
      const refused = await paste(env, ann.token, [a, seen, b], idem(), lang);
      expect(refused.status).toBe(400);
      expect(refused.json.error).toEqual({ code: "bad_request", message: NOTE_FULL[lang] });
    }
    expect(await db(env, "SELECT COUNT(*) AS n FROM notes")).toEqual([{ n: 0 }]);
    expect([await file(env, a), await file(env, b), await file(env, seen)].map((f) => f.refs)).toEqual([1, 1, 1]);
    expect(await used(env, ann.token)).toBe(QUOTA - 150);
    // One of them fits, and then counts.
    const key = idem();
    const one = await paste(env, ann.token, [a, seen], key);
    expect(one.status).toBe(201);
    expect(await used(env, ann.token)).toBe(QUOTA - 50);
    // The refusal was not kept under its key: the same key, sent again once there is room, saves.
    const second = idem();
    expect((await paste(env, ann.token, [b], second)).status).toBe(400);
    await fillStorage(env, ann.userId, QUOTA);
    const later = await paste(env, ann.token, [b], second);
    expect(later.status).toBe(201);
    expect(later.json.id).not.toBe(one.json.id);
    expect(await used(env, ann.token)).toBe(QUOTA);
  });

  it("a note without files is not asked about room", async () => {
    const env = makeEnv(KEPT);
    const ann = await signIn(env);
    await fillStorage(env, ann.userId, QUOTA + 10);
    const r = await call(env, "POST", "/v1/notes", { token: ann.token, body: { title: "Plain", body: "No files." }, idem: idem() });
    expect(r.status).toBe(201);
  });
});

// The account page says, after "full": text and links can still be saved (web#124). This holds it true: whoever
// puts a look at the room on the way in of a link, a text or a plain note turns this red first.
describe("full storage stops files only (core#97)", () => {
  it("with the storage full a link, a text and a note without files are saved as ever, and a new picture is refused", async () => {
    const env = makeEnv(KEPT);
    const ann = await signIn(env);
    await fillStorage(env, ann.userId, QUOTA);
    expect((await call(env, "GET", "/v1/settings", { token: ann.token })).json.storage).toEqual({ used_bytes: QUOTA, quota_bytes: QUOTA });

    const link = await call(env, "POST", "/v1/items", { token: ann.token, body: { kind: "link", url: "https://example.org/when-full" }, idem: idem() });
    expect(link.status).toBe(201);
    expect(link.json.status).toBe("saved");
    const text = await call(env, "POST", "/v1/items", { token: ann.token, body: { kind: "text", text: "A thought, with the storage full." }, idem: idem() });
    expect(text.status).toBe(201);
    expect(text.json.status).toBe("saved");
    const note = await call(env, "POST", "/v1/notes", { token: ann.token, body: { title: "Plain", body: "No files." }, idem: idem() });
    expect(note.status).toBe(201);
    expect((await db(env, "SELECT kind FROM items WHERE archived_at IS NULL ORDER BY kind")).map((r) => r.kind)).toEqual(["link", "text"]);
    expect(await db(env, "SELECT id FROM notes")).toEqual([{ id: note.json.id }]);

    // The same account, the same moment: a new picture is not let in, and saving it is refused in the words of #96.
    const refusedAsk = await ask(env, ann.token, picture(50, 1));
    expect(refusedAsk.status).toBe(200);
    expect(refusedAsk.json.status).toBe("over_quota");
    const refused = await save(env, ann.token, refusedAsk.json.asset_id);
    expect(refused.status).toBe(400);
    expect(refused.json.error).toEqual({ code: "bad_request", message: IMAGE_FULL });
    expect(await db(env, "SELECT COUNT(*) AS n FROM items WHERE archived_at IS NULL")).toEqual([{ n: 2 }]);
    // None of it moved the number the user is shown.
    expect(await used(env, ann.token)).toBe(QUOTA);
  });
});

describe("GET /v1/settings says how much is used (core#97)", () => {
  it("both tiers get it, from GET, PATCH and the calendar image's rotate; it cannot be written and is not in the export", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const id = await upload(env, ann.token, picture(100, 1));
    await saved(env, ann.token, id);
    const storage = { used_bytes: 100, quota_bytes: QUOTA };
    const reader = await connectDevice(env, ann, "read");
    const read = await call(env, "GET", "/v1/settings", { token: reader.token });
    expect(read.status).toBe(200);
    expect(read.json.storage).toEqual(storage);
    expect(read.json.email).toBeUndefined();
    expect((await call(env, "GET", "/v1/settings", { token: ann.token })).json.storage).toEqual(storage);
    const patched = await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { notify: false } });
    expect(patched.status).toBe(200);
    expect(patched.json.storage).toEqual(storage);
    const rotated = await call(env, "POST", "/v1/settings/calendar-image/rotate", { token: ann.token });
    expect(rotated.status).toBe(200);
    expect(rotated.json.storage).toEqual(storage);
    expect((await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { storage: { used_bytes: 0, quota_bytes: 1 } } })).status).toBe(400);
    const exported = await call(env, "GET", "/v1/export", { token: ann.token });
    expect(exported.status).toBe(200);
    expect(exported.json.settings.storage).toBeUndefined();
  });

  it("a file refused for the quota, and one whose upload was never finished, are not in the number", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    expect((await ask(env, ann.token, picture(100, 1))).json.status).toBe("upload");
    expect(await used(env, ann.token)).toBe(0);
    await fillStorage(env, ann.userId, QUOTA - 5);
    expect((await ask(env, ann.token, picture(100, 2))).json.status).toBe("over_quota");
    expect(await used(env, ann.token)).toBe(QUOTA - 5);
    // An hour on, both rows are gone and the number is the same.
    advance(2 * HOUR);
    await runHourly(env);
    expect(await used(env, ann.token)).toBe(QUOTA - 5);
  });
});
