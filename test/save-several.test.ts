// r7.7 (spec#44, contract/openapi.yaml): one save carries a page and a copied text (`clip_key`, then the text with
// POST /v1/items/{id}/attachments), a second press on the same thing adds a picture of the screen to the item just
// saved (`attach_to`), pictures can be saved with a link or a text (`attachment_ids`), and a device keeps its last
// refused save apart (`Device.last_failed`). The answers that were there before are held by save.test.ts,
// last-save.test.ts and refusal-sentences.test.ts.
import { describe, expect, it } from "vitest";
import { advance, DAY, MINUTE } from "../src/clock";
import { cleanArchive } from "../src/cron";
import { CONTRACT } from "../src/generated/contract";
import { storageSql } from "../src/services/assets";
import { iso } from "../src/util";
import { call, connectDevice, coreTriage, db, fillStorage, idem, makeEnv, PNG, sha, sha256Hex, signIn, T0, withHelper, type Session } from "./helpers";

const QUOTA = 1024 * 1024 * 1024;
const WINDOW = 10 * MINUTE;
const A = "https://example.org/a";
const FORBIDDEN = "This credential's permission does not allow this.";

const save = (env: any, token: string, body: unknown, key: string | false = idem()) => call(env, "POST", "/v1/items", { token, body, idem: key });
const attach = (env: any, token: string, itemId: string, body: unknown, key: string | false = idem()) => call(env, "POST", `/v1/items/${itemId}/attachments`, { token, body, idem: key });
const item = async (env: any, token: string, id: string) => (await call(env, "GET", `/v1/items/${id}`, { token })).json;
const remove = async (env: any, token: string, id: string) => expect((await call(env, "DELETE", `/v1/items/${id}`, { token })).status).toBe(204);
const used = async (env: any, token: string) => (await call(env, "GET", "/v1/settings", { token })).json.storage.used_bytes as number;

async function ask(env: any, token: string, bytes: Uint8Array, type = "image/png") {
  return call(env, "POST", "/v1/assets", { token, body: { sha256: await sha(bytes), bytes: bytes.byteLength, content_type: type } });
}
async function stored(env: any, token: string, bytes: Uint8Array, type = "image/png"): Promise<string> {
  const up = await ask(env, token, bytes, type);
  await call(env, "PUT", up.json.upload_url, { raw: bytes, headers: { "content-type": type } });
  expect((await call(env, "POST", `/v1/assets/${up.json.asset_id}/complete`, { token })).status).toBe(204);
  return up.json.asset_id;
}
const PDF = (tag: string) => new TextEncoder().encode(`%PDF-1.7 ${tag}`);

/** What the core keeps of the device's last save and last refused save, and the device as a client reads it. */
const row = async (env: any, deviceId: string) =>
  (await db(env, "SELECT last_save_at, last_save_result, last_save_kind, last_save_item_id, last_save_reason, last_failed_at, last_failed_kind, last_failed_reason FROM devices WHERE id = ?", deviceId))[0];
const me = async (env: any, token: string) => (await call(env, "GET", "/v1/devices/me", { token })).json.device;
const lastSave = async (env: any, token: string) => (await me(env, token)).last_save;

describe("a link and a copied text in one run (clip_key)", () => {
  it("the contract's samples: the core computes the same fingerprint over the same string, untrimmed", async () => {
    const samples = (CONTRACT.sharedRules as any).clip_key.samples as { text: string; clip_key: string }[];
    expect(samples).toHaveLength(4);
    for (const s of samples) expect(await sha256Hex(s.text), s.text).toBe(s.clip_key);
    // A text saved on its own is remembered by the fingerprint of the string as it was received: the sample with
    // spaces at both ends is `already` under its own fingerprint and `wanted` under the trimmed string's.
    const env = makeEnv();
    const ann = await signIn(env);
    const padded = samples.find((s) => s.text !== s.text.trim())!;
    expect((await save(env, ann.token, { kind: "text", text: padded.text })).status).toBe(201);
    expect((await save(env, ann.token, { kind: "link", url: A, clip_key: padded.clip_key })).json.clip).toBe("already");
    expect((await save(env, ann.token, { kind: "link", url: "https://example.org/b", clip_key: await sha256Hex(padded.text.trim()) })).json.clip).toBe("wanted");
  });

  it("a new link with a fingerprint the core has not seen: saved and `wanted`; the text then goes into that item", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const words = "Meet at ten tomorrow.\nRoom 4.";
    const clipKey = await sha256Hex(words);
    const first = await save(env, ann.token, { kind: "link", url: A, clip_key: clipKey });
    expect(first.status).toBe(201);
    expect(first.json).toEqual({ status: "saved", item_id: first.json.item_id, message_key: "saved", message: expect.any(String), clip: "wanted" });
    const was = await lastSave(env, ann.token);
    expect(was).toEqual({ at: iso(T0), result: "saved", kind: "link", item_id: first.json.item_id });
    advance(2000);
    const added = await attach(env, ann.token, first.json.item_id, { clip_text: words });
    expect(added.status).toBe(201);
    expect(added.json).toEqual({ item_id: first.json.item_id, status: "added" });
    const detail = await item(env, ann.token, first.json.item_id);
    expect(detail.clip_text).toBe(words);
    expect(detail.body).toBeNull();
    // The text is the second half of the same run: the device's last save is still the link's, at its own time.
    expect(await lastSave(env, ann.token)).toEqual(was);
    expect(await db(env, "SELECT id, kind FROM items")).toEqual([{ id: first.json.item_id, kind: "link" }]);
    // The same press again: nothing new to save, so a picture may be added; the text is not asked for again.
    const again = await save(env, ann.token, { kind: "link", url: A, clip_key: clipKey });
    expect(again.status).toBe(200);
    expect(again.json).toMatchObject({ status: "duplicate", item_id: first.json.item_id, clip: "already", attach_to: first.json.item_id });
    // Another link with the same copied text: the text does not leave the device a second time.
    const other = await save(env, ann.token, { kind: "link", url: "https://example.org/b", clip_key: clipKey });
    expect(other.json).toMatchObject({ status: "saved", clip: "already" });
    expect(other.json.attach_to).toBeUndefined();
  });

  it("a link saved before, with a fingerprint not seen: `duplicate`, `wanted`, no `attach_to`; the text goes into the item when it is fresh and has none", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const first = await save(env, ann.token, { kind: "link", url: A });
    advance(MINUTE);
    const words = "Copied a minute later.";
    const again = await save(env, ann.token, { kind: "link", url: A, clip_key: await sha256Hex(words) });
    expect(again.json).toMatchObject({ status: "duplicate", item_id: first.json.item_id, clip: "wanted" });
    expect(again.json.attach_to).toBeUndefined();
    const added = await attach(env, ann.token, first.json.item_id, { clip_text: words });
    expect(added.json).toEqual({ item_id: first.json.item_id, status: "added" });
    expect((await item(env, ann.token, first.json.item_id)).clip_text).toBe(words);
    // The item has a copied text now: another one becomes a text item of its own.
    const more = "And another, copied after it.";
    expect((await save(env, ann.token, { kind: "link", url: A, clip_key: await sha256Hex(more) })).json.clip).toBe("wanted");
    const own = await attach(env, ann.token, first.json.item_id, { clip_text: more });
    expect(own.status).toBe(201);
    expect(own.json).toEqual({ item_id: first.json.item_id, status: "added", clip_item_id: expect.stringMatching(/^itm_/) });
    expect(await item(env, ann.token, own.json.clip_item_id)).toMatchObject({ kind: "text", body: more, clip_text: null });
    expect((await item(env, ann.token, first.json.item_id)).clip_text).toBe(words);
    // Its fingerprint is remembered with the text item: gone with it.
    expect((await save(env, ann.token, { kind: "link", url: A, clip_key: await sha256Hex(more) })).json.clip).toBe("already");
    await remove(env, ann.token, own.json.clip_item_id);
    expect((await save(env, ann.token, { kind: "link", url: A, clip_key: await sha256Hex(more) })).json.clip).toBe("wanted");
  });

  it("a link saved more than ten minutes ago takes no text: it is stored as a text item, saved as a text is", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const first = await save(env, ann.token, { kind: "link", url: A });
    advance(WINDOW + 1000);
    const words = "Copied much later.";
    expect((await save(env, ann.token, { kind: "link", url: A, clip_key: await sha256Hex(words) })).json).toMatchObject({ status: "duplicate", clip: "wanted" });
    const own = await attach(env, ann.token, first.json.item_id, { clip_text: `  ${words}\n` });
    expect(own.status).toBe(201);
    expect(own.json.clip_item_id).toMatch(/^itm_/);
    expect((await item(env, ann.token, first.json.item_id)).clip_text).toBeNull();
    const text = await item(env, ann.token, own.json.clip_item_id);
    expect(text).toMatchObject({ kind: "text", title: words, body: words, stage: "saved" });
    // The same words saved as a text afterwards are a duplicate of that item, like any text saved twice.
    expect((await save(env, ann.token, { kind: "text", text: words })).json).toMatchObject({ status: "duplicate", item_id: own.json.clip_item_id });
    const [counted] = await db(env, "SELECT SUM(saved) AS n FROM daily_counts WHERE user_id = ?", ann.userId);
    expect(counted.n).toBe(2);
  });

  it("the words are already held by a living item, as its text or as its copied text: `already`, nothing stored, the fingerprint remembered", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    // Saved before fingerprints were kept: the text item is there, its fingerprint is not.
    const text = await save(env, ann.token, { kind: "text", text: "Tea at   four,\nby the river." });
    await db(env, "DELETE FROM clip_keys");
    const sent = "Tea at four, by the river.";
    const link = await save(env, ann.token, { kind: "link", url: A, clip_key: await sha256Hex(sent) });
    expect(link.json.clip).toBe("wanted");
    const was = await lastSave(env, ann.token);
    const got = await attach(env, ann.token, link.json.item_id, { clip_text: sent });
    expect(got.status).toBe(200);
    expect(got.json).toEqual({ item_id: link.json.item_id, status: "already" });
    expect((await item(env, ann.token, link.json.item_id)).clip_text).toBeNull();
    expect(await db(env, "SELECT id FROM items")).toHaveLength(2);
    expect(await lastSave(env, ann.token)).toEqual(was);
    expect(await db(env, "SELECT clip_key, item_id FROM clip_keys")).toEqual([{ clip_key: await sha256Hex(sent), item_id: text.json.item_id }]);
    expect((await save(env, ann.token, { kind: "link", url: "https://example.org/b", clip_key: await sha256Hex(sent) })).json.clip).toBe("already");
    // Held as another item's copied text: `already` as well.
    const carried = "Carried by a link.";
    const one = await save(env, ann.token, { kind: "link", url: "https://example.org/c", clip_key: await sha256Hex(carried) });
    expect((await attach(env, ann.token, one.json.item_id, { clip_text: carried })).json.status).toBe("added");
    const two = await save(env, ann.token, { kind: "link", url: "https://example.org/d", clip_key: await sha256Hex(` ${carried}`) });
    expect(two.json.clip).toBe("wanted");
    expect((await attach(env, ann.token, two.json.item_id, { clip_text: ` ${carried}` })).json).toEqual({ item_id: two.json.item_id, status: "already" });
    expect((await item(env, ann.token, two.json.item_id)).clip_text).toBeNull();
  });

  it("a text whose words are the copied text of a living item is a duplicate of that item; once the item is gone it is saved", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const words = "Ask Li about the lease.";
    const link = await save(env, ann.token, { kind: "link", url: A, clip_key: await sha256Hex(words) });
    await attach(env, ann.token, link.json.item_id, { clip_text: words });
    const dup = await save(env, ann.token, { kind: "text", text: "Ask  Li about\nthe lease. " });
    expect(dup.status).toBe(200);
    expect(dup.json).toMatchObject({ status: "duplicate", item_id: link.json.item_id });
    expect(await db(env, "SELECT id FROM items")).toHaveLength(1);
    await remove(env, ann.token, link.json.item_id);
    expect(await db(env, "SELECT * FROM clip_keys")).toEqual([]);
    const fresh = await save(env, ann.token, { kind: "text", text: words });
    expect(fresh.status).toBe(201);
    expect(fresh.json.status).toBe("saved");
  });

  it("`clip_key` with another kind, or not 64 lower-case hexadecimal characters: 400, nothing written, `invalid` with the kind of the request, no value in the sentence", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const good = await sha256Hex("words");
    const cases: [Record<string, unknown>, string][] = [
      [{ kind: "text", text: "Some words.", clip_key: good }, "text"],
      [{ kind: "image", asset_id: await stored(env, ann.token, PNG([1])), clip_key: good }, "image"],
      [{ kind: "link", url: A, clip_key: good.toUpperCase() }, "link"],
      [{ kind: "link", url: A, clip_key: good.slice(1) }, "link"],
      [{ kind: "link", url: A, clip_key: "" }, "link"],
    ];
    for (const [body, kind] of cases) {
      advance(1000);
      const r = await save(env, ann.token, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.json.error.code).toBe("bad_request");
      expect(r.text).not.toContain(String(body.clip_key).slice(0, 12) || "never");
      expect(r.text.toLowerCase()).not.toContain(good.slice(0, 12));
      expect((await lastSave(env, ann.token)).reason).toBe("invalid");
      expect(await lastSave(env, ann.token)).toMatchObject({ result: "refused", kind });
    }
    expect(await db(env, "SELECT id FROM items")).toHaveLength(0);
    expect(await db(env, "SELECT * FROM clip_keys")).toEqual([]);
  });

  it("the text itself: empty after trimming is 400; a failed request leaves nothing, and the next press is `duplicate` and `wanted` again", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const words = "Kept only once.";
    const link = await save(env, ann.token, { kind: "link", url: A, clip_key: await sha256Hex(words) });
    const was = await lastSave(env, ann.token);
    const empty = await attach(env, ann.token, link.json.item_id, { clip_text: " \n\t " });
    expect(empty.status).toBe(400);
    expect(empty.json.error.code).toBe("bad_request");
    const long = await attach(env, ann.token, link.json.item_id, { clip_text: "x".repeat(200001) });
    expect(long.status).toBe(400);
    expect(long.text).not.toContain("xxxxxxxx");
    expect(await lastSave(env, ann.token)).toEqual(was);
    expect(await db(env, "SELECT * FROM clip_keys")).toEqual([]);
    expect((await save(env, ann.token, { kind: "link", url: A, clip_key: await sha256Hex(words) })).json).toMatchObject({ status: "duplicate", clip: "wanted" });
    // The key of a 400 is not kept: the same key carries the text when it is sent as it should be.
    const key = idem();
    expect((await attach(env, ann.token, link.json.item_id, { clip_text: "" }, key)).status).toBe(400);
    expect((await attach(env, ann.token, link.json.item_id, { clip_text: words }, key)).status).toBe(201);
    // And a 201 is replayed under its key, without being stored again.
    const replay = await attach(env, ann.token, link.json.item_id, { clip_text: words }, key);
    expect(replay.status).toBe(201);
    expect(replay.headers.get("idempotent-replay")).toBe("true");
  });
});

describe("a second press on the same thing (attach_to)", () => {
  it("`attach_to` is given for the item the device's last answer named, inside ten minutes, and only then", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const phone = await connectDevice(env, ann, "save", "shortcut");
    const first = await save(env, phone.token, { kind: "link", url: A });
    expect(first.json.attach_to).toBeUndefined();
    advance(WINDOW);
    expect((await save(env, phone.token, { kind: "link", url: A })).json.attach_to).toBe(first.json.item_id);
    // More than ten minutes after the last answer: none, and the press right after it has it.
    advance(WINDOW + 1);
    expect((await save(env, phone.token, { kind: "link", url: A })).json.attach_to).toBeUndefined();
    expect((await save(env, phone.token, { kind: "link", url: A })).json.attach_to).toBe(first.json.item_id);
    // Another device's press is not this device's second press.
    expect((await save(env, ann.token, { kind: "link", url: A })).json).toMatchObject({ status: "duplicate" });
    expect((await save(env, ann.token, { kind: "link", url: A })).json.attach_to).toBe(first.json.item_id);
    // The device saved something else in between: its last answer names the other item.
    const text = await save(env, phone.token, { kind: "text", text: "Something else." });
    expect((await save(env, phone.token, { kind: "link", url: A })).json.attach_to).toBeUndefined();
    // A text is given it like a link.
    await save(env, phone.token, { kind: "text", text: "Something else." });
    expect((await save(env, phone.token, { kind: "text", text: "Something else." })).json.attach_to).toBe(text.json.item_id);
    // An answer replayed under its key is the first one's: it does not gain `attach_to`.
    const key = idem();
    const once = await save(env, phone.token, { kind: "link", url: "https://example.org/b" }, key);
    const replay = await save(env, phone.token, { kind: "link", url: "https://example.org/b" }, key);
    expect(replay.json).toEqual(once.json);
    expect(replay.json.attach_to).toBeUndefined();
  });

  it("after a refusal at an upload step or at POST /v1/items the next press has no `attach_to`, and the one after it has", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const first = await save(env, ann.token, { kind: "link", url: A });
    expect((await save(env, ann.token, { kind: "image", asset_id: "fil_nothere" })).status).toBe(400);
    expect((await lastSave(env, ann.token)).item_id).toBeUndefined();
    expect((await save(env, ann.token, { kind: "link", url: A })).json.attach_to).toBeUndefined();
    expect((await save(env, ann.token, { kind: "link", url: A })).json.attach_to).toBe(first.json.item_id);
  });
});

describe("a picture for the item just saved (POST /v1/items/{id}/attachments)", () => {
  it("added: 201 with the item's pictures in order, `last_save` is `attached`, the item lists them, and the next press may add another", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const phone = await connectDevice(env, ann, "save", "shortcut");
    const first = await save(env, phone.token, { kind: "link", url: A });
    // No `attach_to` was given for this answer: the core does not ask whether it was.
    const one = await stored(env, phone.token, PNG([1]));
    advance(3000);
    const added = await attach(env, phone.token, first.json.item_id, { asset_id: one });
    expect(added.status).toBe(201);
    expect(added.json).toEqual({ item_id: first.json.item_id, status: "added", asset_id: one, attachment_ids: [one] });
    expect(await lastSave(env, phone.token)).toEqual({ at: iso(T0 + 3000), result: "attached", kind: "image", item_id: first.json.item_id });
    expect((await me(env, phone.token)).last_failed).toBeNull();
    // The window runs from this answer.
    advance(WINDOW);
    const press = await save(env, phone.token, { kind: "link", url: A });
    expect(press.json.attach_to).toBe(first.json.item_id);
    const two = await stored(env, phone.token, PNG([2]));
    expect((await attach(env, phone.token, press.json.attach_to, { asset_id: two })).json.attachment_ids).toEqual([one, two]);
    const detail = await item(env, ann.token, first.json.item_id);
    expect(detail.attachment_ids).toEqual([one, two]);
    expect(detail.asset_id).toBeNull();
    const listed = (await call(env, "GET", "/v1/items?state=today", { token: ann.token })).json.items;
    expect(listed.map((i: any) => i.attachment_ids)).toEqual([[one, two]]);
    expect((await call(env, "GET", `/v1/assets/${two}`, { token: ann.token })).status).toBe(200);
    expect(await db(env, "SELECT id, refs FROM assets ORDER BY id")).toEqual([one, two].sort().map((id) => ({ id, refs: 1 })));
    // An item without pictures says so with an empty list.
    const plain = await save(env, ann.token, { kind: "text", text: "No pictures." });
    expect((await item(env, ann.token, plain.json.item_id)).attachment_ids).toEqual([]);
  });

  it("the same picture again under a new key is `already`; under the same key the first answer is replayed; neither writes", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const first = await save(env, ann.token, { kind: "text", text: "A text takes pictures too." });
    const one = await stored(env, ann.token, PNG([1]));
    const key = idem();
    expect((await attach(env, ann.token, first.json.item_id, { asset_id: one }, key)).status).toBe(201);
    const was = await row(env, ann.deviceId);
    advance(5000);
    const replay = await attach(env, ann.token, first.json.item_id, { asset_id: one }, key);
    expect(replay.status).toBe(201);
    expect(replay.headers.get("idempotent-replay")).toBe("true");
    const again = await attach(env, ann.token, first.json.item_id, { asset_id: one });
    expect(again.status).toBe(200);
    expect(again.json).toEqual({ item_id: first.json.item_id, status: "already", asset_id: one, attachment_ids: [one] });
    expect(await row(env, ann.deviceId)).toEqual(was);
    expect(await db(env, "SELECT refs FROM assets WHERE id = ?", one)).toEqual([{ refs: 1 }]);
    expect(await db(env, "SELECT asset_id FROM item_attachments")).toHaveLength(1);
  });

  it("an item with all the pictures it can take: 200 `full`, nothing added, `last_save` not written; `already` comes first; the same file saves as an item of its own", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const first = await save(env, ann.token, { kind: "link", url: A });
    const max = (CONTRACT.limits as any).item_attachments_max as number;
    expect(max).toBe(9);
    const ids: string[] = [];
    for (let i = 0; i < max; i++) {
      ids.push(await stored(env, ann.token, PNG([i])));
      expect((await attach(env, ann.token, first.json.item_id, { asset_id: ids[i] })).status).toBe(201);
    }
    const was = await row(env, ann.deviceId);
    advance(1000);
    const extra = await stored(env, ann.token, PNG([99]));
    const full = await attach(env, ann.token, first.json.item_id, { asset_id: extra });
    expect(full.status).toBe(200);
    expect(full.json).toEqual({ item_id: first.json.item_id, status: "full", asset_id: extra, attachment_ids: ids });
    expect((await attach(env, ann.token, first.json.item_id, { asset_id: ids[3] })).json.status).toBe("already");
    expect(await row(env, ann.deviceId)).toEqual(was);
    expect(await db(env, "SELECT refs FROM assets WHERE id = ?", extra)).toEqual([{ refs: 0 }]);
    // A full item is still given `attach_to`: without it the client would take no picture at all.
    expect((await save(env, ann.token, { kind: "link", url: A })).json.attach_to).toBe(first.json.item_id);
    const own = await save(env, ann.token, { kind: "image", asset_id: extra });
    expect(own.status).toBe(201);
    expect(own.json.status).toBe("saved");
  });

  it("the gate: any item but the one the device's last answer named, inside the window, living and of a kind that takes it, is one 403 that writes nothing", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bob = await signIn(env, "bob@example.com");
    const phone = await connectDevice(env, ann, "save", "shortcut");
    const picture = await stored(env, phone.token, PNG([1]));
    const earlier = await save(env, phone.token, { kind: "link", url: "https://example.org/earlier" });
    const bobs = await save(env, bob.token, { kind: "link", url: A });
    const text = await save(env, phone.token, { kind: "text", text: "A text." });
    const image = await save(env, phone.token, { kind: "image", asset_id: await stored(env, phone.token, PNG([7])) });
    const refusedAs = async (id: string, body: unknown, why: string) => {
      const before = await row(env, phone.deviceId);
      const r = await attach(env, phone.token, id, body);
      expect(r.status, why).toBe(403);
      expect(r.json.error, why).toMatchObject({ code: "forbidden", message: FORBIDDEN });
      expect(await row(env, phone.deviceId), why).toEqual(before);
    };
    // The last answer named the image item.
    await refusedAs(image.json.item_id, { asset_id: picture }, "an item that is an image takes no picture");
    await refusedAs(earlier.json.item_id, { asset_id: picture }, "not the last one");
    await refusedAs(bobs.json.item_id, { asset_id: picture }, "another user's");
    await refusedAs("itm_nothere", { asset_id: picture }, "unknown");
    // The gate is judged first: a file that is not there is still a 403 when the item is not the one.
    await refusedAs(earlier.json.item_id, { asset_id: "fil_nothere" }, "the gate comes before the picture");
    await refusedAs(earlier.json.item_id, { clip_text: "words" }, "a text for an item that is not the last one");
    // A text item takes a picture and takes no copied text.
    await save(env, phone.token, { kind: "text", text: "A text." });
    await refusedAs(text.json.item_id, { clip_text: "words" }, "a copied text for a text item");
    expect((await attach(env, phone.token, text.json.item_id, { asset_id: picture })).status).toBe(201);
    // Past the window.
    await save(env, phone.token, { kind: "link", url: "https://example.org/earlier" });
    advance(WINDOW + 1);
    await refusedAs(earlier.json.item_id, { asset_id: picture }, "past the window");
    // No longer living.
    await save(env, phone.token, { kind: "link", url: "https://example.org/earlier" });
    await remove(env, ann.token, earlier.json.item_id);
    await refusedAs(earlier.json.item_id, { asset_id: picture }, "deleted");
    // Another device of the same account did not save it: the last answer is each device's own.
    const mine = await save(env, phone.token, { kind: "link", url: "https://example.org/mine" });
    const before = await row(env, ann.deviceId);
    expect((await attach(env, ann.token, mine.json.item_id, { asset_id: picture })).status).toBe(403);
    expect(await row(env, ann.deviceId)).toEqual(before);
    // A device that may only read cannot call it at all.
    const reader = await connectDevice(env, ann, "read");
    expect((await attach(env, reader.token, mine.json.item_id, { asset_id: picture })).status).toBe(403);
    expect(await db(env, "SELECT item_id FROM item_attachments")).toEqual([{ item_id: text.json.item_id }]);
  });

  it("a picture refused after the gate: 400 with the sentence a save gives, `refused` that still names the item, and it can be added to again", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const first = await save(env, ann.token, { kind: "link", url: A });
    const pending = (await ask(env, ann.token, PNG([5]))).json.asset_id;
    const pdf = await stored(env, ann.token, PDF("one"), "application/pdf");
    const good = await stored(env, ann.token, PNG([1]));
    const cases: [string, string, string][] = [
      ["fil_nothere", "file_gone", "It didn’t come through. Just save it again."],
      [pending, "file_pending", "It’s still uploading. Wait a few seconds, then save it again."],
      // The words are given (core#126, comment 7510251757). They say the item is still there, so it is held below.
      [pdf, "wrong_type", "That isn’t an image, so it wasn’t added. Your saved item is still there — you can add an image instead."],
    ];
    // What a refusal must leave as it was: the item as it is read, its row, its pictures, and what each file is held by.
    const untouched = async () => ({
      read: await item(env, ann.token, first.json.item_id),
      row: await db(env, "SELECT * FROM items WHERE id = ?", first.json.item_id),
      pictures: await db(env, "SELECT * FROM item_attachments"),
      refs: await db(env, "SELECT id, refs FROM assets ORDER BY id"),
    });
    const was = await untouched();
    let t = T0;
    for (const [assetId, reason, sentence] of cases) {
      advance(60000);
      t += 60000;
      const r = await attach(env, ann.token, first.json.item_id, { asset_id: assetId });
      expect(r.status, reason).toBe(400);
      expect(r.json.error, reason).toMatchObject({ code: "bad_request", message: sentence });
      const device = await me(env, ann.token);
      expect(device.last_save, reason).toEqual({ at: iso(t), result: "refused", kind: "image", item_id: first.json.item_id, reason });
      expect(device.last_failed, reason).toEqual({ at: iso(t), kind: "image", reason });
      expect(await untouched(), reason).toEqual(was);
    }
    // The same in the other language.
    advance(60000);
    const zh = await call(env, "POST", `/v1/items/${first.json.item_id}/attachments`, { token: ann.token, body: { asset_id: pdf }, idem: idem(), headers: { "accept-language": "zh-CN" } });
    expect(zh.json.error.message).toBe("这张不是图片，没加进去。原来那条还在，可以换一张图片来加。");
    expect(await untouched()).toEqual(was);
    // No room: the file is stored and stopped counting, and the storage is full.
    const kept = makeEnv({ DELETE_COPIES_ON_USER_DELETE: "false" });
    const left = await stored(kept, ann.token, PNG([8, 8, 8]));
    await remove(kept, ann.token, (await save(kept, ann.token, { kind: "image", asset_id: left })).json.item_id);
    await save(env, ann.token, { kind: "link", url: A });
    // One byte short of the room the file needs (it is stored, and does not count while its only item is archived).
    await fillStorage(env, ann.userId, QUOTA + 1);
    const noRoom = await attach(env, ann.token, first.json.item_id, { asset_id: left });
    expect(noRoom.status).toBe(400);
    expect(noRoom.json.error.message).toBe("Your storage is full and this image won’t fit. Delete some items with images or files, then save it again.");
    expect(await lastSave(env, ann.token)).toMatchObject({ result: "refused", kind: "image", item_id: first.json.item_id, reason: "no_room" });
    await fillStorage(env, ann.userId, 0);
    // The window runs from the refusal: nine minutes after it the item still takes a picture, and the next press on
    // the same thing is answered `duplicate` with `attach_to`.
    advance(9 * MINUTE);
    expect((await save(env, ann.token, { kind: "link", url: A })).json.attach_to).toBe(first.json.item_id);
    expect((await attach(env, ann.token, first.json.item_id, { asset_id: "fil_nothere" })).status).toBe(400);
    advance(9 * MINUTE);
    // A 400 is not kept under its key: the same key adds the picture once it is there.
    const key = idem();
    expect((await attach(env, ann.token, first.json.item_id, { asset_id: pending }, key)).status).toBe(400);
    const added = await attach(env, ann.token, first.json.item_id, { asset_id: good }, key);
    expect(added.status).toBe(201);
    expect(added.json.attachment_ids).toEqual([good]);
    // The refusal before it stays in `last_failed`; `last_save` is the picture that went in.
    const device = await me(env, ann.token);
    expect(device.last_save).toMatchObject({ result: "attached", item_id: first.json.item_id });
    expect(device.last_failed).toMatchObject({ kind: "image", reason: "file_pending" });
    expect(device.last_failed.item_id).toBeUndefined();
  });

  it("a body with both, or with neither: 400, and nothing is written on the device's row", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const earlier = await save(env, ann.token, { kind: "link", url: "https://example.org/earlier" });
    const first = await save(env, ann.token, { kind: "link", url: A });
    const was = await row(env, ann.deviceId);
    advance(1000);
    for (const body of [{}, { asset_id: "fil_x", clip_text: "words" }, { asset_id: "fil_x", more: 1 }, { clip_text: 5 }]) {
      const r = await attach(env, ann.token, first.json.item_id, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.json.error.code).toBe("bad_request");
    }
    expect((await attach(env, ann.token, first.json.item_id, { asset_id: "fil_x" }, false)).status).toBe(400);
    // This 400 comes before the gate (spec#44): the gate has to know whether a picture or a text was sent. For an
    // item the gate refuses, a body with both or with neither is still 400; one that can be read is the gate's 403.
    for (const id of ["itm_nothere", earlier.json.item_id]) {
      for (const body of [{}, { asset_id: "fil_x", clip_text: "words" }]) expect((await attach(env, ann.token, id, body)).status, id).toBe(400);
      for (const body of [{ asset_id: "fil_x" }, { clip_text: "words" }]) expect((await attach(env, ann.token, id, body)).status, id).toBe(403);
    }
    expect(await row(env, ann.deviceId)).toEqual(was);
  });

  it("one place left and two different pictures sent at the same moment: one is `added`, the other `full`, and the item has exactly nine", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const eight = [];
    for (let i = 1; i <= 8; i++) eight.push(await stored(env, ann.token, PNG([i])));
    const first = await save(env, ann.token, { kind: "link", url: A, attachment_ids: eight });
    const [one, other] = [await stored(env, ann.token, PNG([9, 1])), await stored(env, ann.token, PNG([9, 2]))];
    advance(1000);
    const answers = await Promise.all([one, other].map((id) => attach(env, ann.token, first.json.item_id, { asset_id: id })));
    expect(answers.map((r) => `${r.status} ${r.json.status}`).sort()).toEqual(["200 full", "201 added"]);
    const pictures = (await item(env, ann.token, first.json.item_id)).attachment_ids;
    expect(pictures).toHaveLength(9);
    // Both answers list what the item holds; the file that was not added is held by nothing.
    for (const r of answers) expect(r.json.attachment_ids).toEqual(pictures);
    const added = answers.find((r) => r.json.status === "added")!.json.asset_id;
    expect(pictures).toEqual([...eight, added]);
    expect(await db(env, "SELECT id, refs FROM assets WHERE id IN (?, ?) ORDER BY refs", one, other)).toEqual([{ id: added === one ? other : one, refs: 0 }, { id: added, refs: 1 }]);
    expect(await lastSave(env, ann.token)).toMatchObject({ result: "attached", item_id: first.json.item_id });
  });

  it("the file itself comes before the room: a file that is not an image is `wrong_type` however full the storage; an item that is full is `full` before the room is asked about", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const nine = [];
    for (let i = 1; i <= 9; i++) nine.push(await stored(env, ann.token, PNG([i])));
    const full = await save(env, ann.token, { kind: "link", url: "https://example.org/full", attachment_ids: nine });
    expect(full.status).toBe(201);
    const first = await save(env, ann.token, { kind: "link", url: A });
    await fillStorage(env, ann.userId, QUOTA);
    const pdf = await ask(env, ann.token, PDF("no room for it"), "application/pdf");
    const png = await ask(env, ann.token, PNG([4, 4, 4, 4]));
    expect([pdf.json.status, png.json.status]).toEqual(["over_quota", "over_quota"]);
    // Asking for the upload was refused for room (`no_room`); the save names the item again.
    await save(env, ann.token, { kind: "link", url: A });
    const notImage = await attach(env, ann.token, first.json.item_id, { asset_id: pdf.json.asset_id });
    expect(notImage.status).toBe(400);
    expect(await lastSave(env, ann.token)).toMatchObject({ result: "refused", kind: "image", item_id: first.json.item_id, reason: "wrong_type" });
    const noRoom = await attach(env, ann.token, first.json.item_id, { asset_id: png.json.asset_id });
    expect(noRoom.status).toBe(400);
    expect(await lastSave(env, ann.token)).toMatchObject({ result: "refused", kind: "image", item_id: first.json.item_id, reason: "no_room" });
    // The item that has all it can take: the file is looked at first, then `full`, and the room not at all.
    await save(env, ann.token, { kind: "link", url: "https://example.org/full" });
    const was = await row(env, ann.deviceId);
    const r = await attach(env, ann.token, full.json.item_id, { asset_id: png.json.asset_id });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ status: "full", attachment_ids: nine });
    expect(await row(env, ann.deviceId)).toEqual(was);
    expect((await attach(env, ann.token, full.json.item_id, { asset_id: pdf.json.asset_id })).status).toBe(400);
    expect(await lastSave(env, ann.token)).toMatchObject({ result: "refused", item_id: full.json.item_id, reason: "wrong_type" });
  });
});

describe("pictures saved with a link or a text (attachment_ids)", () => {
  it("they are the item's pictures, in the order of the request; one added later comes after them", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const [one, two, three] = [await stored(env, ann.token, PNG([1])), await stored(env, ann.token, PNG([2])), await stored(env, ann.token, PNG([3]))];
    const saved = await save(env, ann.token, { kind: "link", url: A, attachment_ids: [two, one] });
    expect(saved.status).toBe(201);
    expect(saved.json).toEqual({ status: "saved", item_id: saved.json.item_id, message_key: "saved", message: expect.any(String) });
    expect(await lastSave(env, ann.token)).toMatchObject({ result: "saved", kind: "link", item_id: saved.json.item_id });
    expect((await attach(env, ann.token, saved.json.item_id, { asset_id: three })).json.attachment_ids).toEqual([two, one, three]);
    expect((await item(env, ann.token, saved.json.item_id)).attachment_ids).toEqual([two, one, three]);
    const text = await save(env, ann.token, { kind: "text", text: "Words with a picture.", attachment_ids: [one] });
    expect((await item(env, ann.token, text.json.item_id)).attachment_ids).toEqual([one]);
    expect(await db(env, "SELECT refs FROM assets WHERE id = ?", one)).toEqual([{ refs: 2 }]);
    // Saved again: nothing is added, the pictures neither.
    const dup = await save(env, ann.token, { kind: "text", text: "Words with a picture.", attachment_ids: [two, three] });
    expect(dup.json.status).toBe("duplicate");
    expect((await item(env, ann.token, text.json.item_id)).attachment_ids).toEqual([one]);
  });

  it("one of them at fault: the whole save is 400 and nothing is saved; the kind written is the request's, the reason the picture's", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const good = await stored(env, ann.token, PNG([1]));
    const pending = (await ask(env, ann.token, PNG([5]))).json.asset_id;
    const pdf = await stored(env, ann.token, PDF("one"), "application/pdf");
    const ten = Array.from({ length: 10 }, (_, i) => `fil_${i}`);
    const cases: [Record<string, unknown>, string, string][] = [
      [{ kind: "link", url: A, attachment_ids: [good, "fil_nothere"] }, "link", "file_gone"],
      [{ kind: "text", text: "Words.", attachment_ids: [pending] }, "text", "file_pending"],
      [{ kind: "link", url: A, attachment_ids: [good, pdf] }, "link", "wrong_type"],
      [{ kind: "image", asset_id: good, attachment_ids: [good] }, "image", "invalid"],
      [{ kind: "file", asset_id: pdf, attachment_ids: [good] }, "file", "invalid"],
      [{ kind: "link", url: A, attachment_ids: [good, good] }, "link", "invalid"],
      [{ kind: "link", url: A, attachment_ids: ten }, "link", "invalid"],
    ];
    let t = T0;
    for (const [body, kind, reason] of cases) {
      advance(1000);
      t += 1000;
      const r = await save(env, ann.token, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.json.error.code).toBe("bad_request");
      const device = await me(env, ann.token);
      expect(device.last_save, JSON.stringify(body)).toEqual({ at: iso(t), result: "refused", kind, reason });
      expect(device.last_failed).toEqual({ at: iso(t), kind, reason });
      // Here no item exists, so the sentence is not the one of the add-a-picture operation ("your saved item is still there").
      // The words are given too (core#126, comment 7510448123, in place of 7510346268): what makes it save, with no "it" and no "nothing was saved".
      if (reason === "wrong_type") {
        expect(r.json.error.message).toBe("One of the attached files isn’t an image. Keep only images and it will save.");
        const zh = await call(env, "POST", "/v1/items", { token: ann.token, body, idem: idem(), headers: { "accept-language": "zh-CN" } });
        expect(zh.json.error.message).toBe("带的文件里有不是图片的。只留图片，就能存进去。");
      }
    }
    // No room for a picture whose bytes stopped counting.
    const kept = makeEnv({ DELETE_COPIES_ON_USER_DELETE: "false" });
    const left = await stored(kept, ann.token, PNG([8, 8, 8]));
    await remove(kept, ann.token, (await save(kept, ann.token, { kind: "image", asset_id: left })).json.item_id);
    // One byte short of the room the file needs (it is stored, and does not count while its only item is archived).
    await fillStorage(env, ann.userId, QUOTA + 1);
    expect((await save(env, ann.token, { kind: "link", url: A, attachment_ids: [left] })).status).toBe(400);
    expect(await lastSave(env, ann.token)).toMatchObject({ result: "refused", kind: "link", reason: "no_room" });
    expect(await db(env, "SELECT id FROM items WHERE archived_at IS NULL")).toEqual([]);
    expect(await db(env, "SELECT * FROM item_attachments")).toEqual([]);
    expect(await db(env, "SELECT refs FROM assets WHERE id = ?", good)).toEqual([{ refs: 0 }]);
    // What the sentence promises: the request that was refused for the file that is not an image (`good` and the
    // PDF), sent again without that file, is saved, with the picture that was in order.
    await fillStorage(env, ann.userId, 0);
    const without = await save(env, ann.token, { kind: "link", url: A, attachment_ids: [good] });
    expect(without.status).toBe(201);
    expect((await item(env, ann.token, without.json.item_id)).attachment_ids).toEqual([good]);
  });

  it("a duplicate looks at none of the pictures: 200 `duplicate` with `item_id`, `attach_to` as without them; what is wrong with the request itself is 400 all the same", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const good = await stored(env, ann.token, PNG([1]));
    const pending = (await ask(env, ann.token, PNG([5]))).json.asset_id;
    const pdf = await stored(env, ann.token, PDF("one"), "application/pdf");
    const first = await save(env, ann.token, { kind: "link", url: A });
    const words = await save(env, ann.token, { kind: "text", text: "Words." });
    await fillStorage(env, ann.userId, QUOTA);
    const none = await ask(env, ann.token, PNG([4, 4, 4, 4]));
    expect(none.json.status).toBe("over_quota");
    let t = T0;
    for (const ids of [["fil_nothere"], [pending], [pdf], [none.json.asset_id], [good, "fil_nothere", pdf]]) {
      for (const [body, id] of [[{ kind: "link", url: A }, first.json.item_id], [{ kind: "text", text: " Words. " }, words.json.item_id]] as const) {
        advance(1000);
        t += 1000;
        // A press that repeats the device's last one carries `attach_to`; one that does not, does not. The pictures
        // of the request change neither.
        for (const again of [false, true]) {
          const r = await save(env, ann.token, { ...body, attachment_ids: ids });
          expect(r.status, JSON.stringify(ids)).toBe(200);
          expect(r.json).toMatchObject({ status: "duplicate", item_id: id });
          expect(r.json.attach_to, JSON.stringify(ids)).toBe(again ? id : undefined);
          expect(await lastSave(env, ann.token)).toEqual({ at: iso(t), result: "duplicate", kind: body.kind, item_id: id });
        }
      }
    }
    // The one refusal on the device's row is the upload that was asked for with no room, before all of these.
    expect((await me(env, ann.token)).last_failed).toEqual({ at: iso(T0), kind: "image", reason: "no_room" });
    expect(await db(env, "SELECT * FROM item_attachments")).toEqual([]);
    // What the request alone shows comes before the duplicate.
    const ten = Array.from({ length: 10 }, (_, i) => `fil_${i}`);
    for (const ids of [[good, good], ten]) {
      const r = await save(env, ann.token, { kind: "link", url: A, attachment_ids: ids });
      expect(r.status).toBe(400);
      expect(await lastSave(env, ann.token)).toMatchObject({ result: "refused", kind: "link", reason: "invalid" });
    }
    // The picture then goes the way of `attach_to`: the duplicate named the item, so the gate is open.
    await fillStorage(env, ann.userId, 0);
    expect((await save(env, ann.token, { kind: "link", url: A, attachment_ids: [good] })).json.status).toBe("duplicate");
    expect((await attach(env, ann.token, first.json.item_id, { asset_id: good })).status).toBe(201);
  });

  it("a new item: the pictures are looked at in the order of the request, each for gone, then still uploading, then not an image; the first at fault names the reason, and the room is asked about last, once", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const good = await stored(env, ann.token, PNG([1]));
    const pending = (await ask(env, ann.token, PNG([5]))).json.asset_id;
    const pdf = await stored(env, ann.token, PDF("one"), "application/pdf");
    await fillStorage(env, ann.userId, QUOTA);
    const none = (await ask(env, ann.token, PNG([4, 4, 4, 4]))).json;
    const nonePdf = (await ask(env, ann.token, PDF("no room for it"), "application/pdf")).json;
    expect([none.status, nonePdf.status]).toEqual(["over_quota", "over_quota"]);
    const cases: [string[], string][] = [
      [[pdf, "fil_nothere"], "wrong_type"],
      [["fil_nothere", pdf], "file_gone"],
      [[pending, "fil_nothere"], "file_pending"],
      [[pdf, pending], "wrong_type"],
      // No room is said only when every picture is itself in order.
      [[none.asset_id, pdf], "wrong_type"],
      [[none.asset_id, good, "fil_nothere"], "file_gone"],
      [[none.asset_id, pending], "file_pending"],
      [[nonePdf.asset_id], "wrong_type"],
      [[none.asset_id, good], "no_room"],
      [[good, none.asset_id], "no_room"],
    ];
    for (const [ids, reason] of cases) {
      const r = await save(env, ann.token, { kind: "link", url: A, attachment_ids: ids });
      expect(r.status, JSON.stringify(ids)).toBe(400);
      expect(await lastSave(env, ann.token), `${reason} ${ids.length}`).toMatchObject({ result: "refused", kind: "link", reason });
    }
    expect(await db(env, "SELECT id FROM items")).toEqual([]);
  });
});

describe("what a picture and a copied text weigh, and where they go with their item", () => {
  it("a picture counts while its item is living, once however many refer to it, and its file goes with the last of them", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG([1, ...new Array(991).fill(0)]);
    const picture = await stored(env, ann.token, bytes);
    expect(await used(env, ann.token)).toBe(1000);
    const one = await save(env, ann.token, { kind: "link", url: A, attachment_ids: [picture] });
    const two = await save(env, ann.token, { kind: "link", url: "https://example.org/b" });
    expect((await attach(env, ann.token, two.json.item_id, { asset_id: picture })).status).toBe(201);
    expect(await used(env, ann.token)).toBe(1000);
    await remove(env, ann.token, one.json.item_id);
    expect(await db(env, "SELECT refs, status FROM assets WHERE id = ?", picture)).toEqual([{ refs: 1, status: "stored" }]);
    expect(await used(env, ann.token)).toBe(1000);
    await remove(env, ann.token, two.json.item_id);
    expect(await db(env, "SELECT id FROM assets")).toEqual([]);
    expect(await db(env, "SELECT * FROM item_attachments")).toEqual([]);
    expect(await used(env, ann.token)).toBe(0);
    expect(await env.FILES.get(`u/${ann.userId}/${await sha(bytes)}`)).toBeNull();
  });

  it("the pictures of an archived copy stop counting, and the hourly clean-up takes them with the copy", async () => {
    const env = makeEnv({ DELETE_COPIES_ON_USER_DELETE: "false", ARCHIVE_RETENTION_DAYS: "7" });
    const ann = await signIn(env);
    const picture = await stored(env, ann.token, PNG([1, ...new Array(491).fill(0)]));
    const words = "Copied with the page.";
    const link = await save(env, ann.token, { kind: "link", url: A, attachment_ids: [picture], clip_key: await sha256Hex(words) });
    await attach(env, ann.token, link.json.item_id, { clip_text: words });
    expect(await used(env, ann.token)).toBe(500);
    await remove(env, ann.token, link.json.item_id);
    expect(await used(env, ann.token)).toBe(0);
    expect(await db(env, "SELECT refs FROM assets WHERE id = ?", picture)).toEqual([{ refs: 1 }]);
    // The copy is out of sight: its fingerprint is not "seen", and its words are not a duplicate.
    expect((await save(env, ann.token, { kind: "link", url: A, clip_key: await sha256Hex(words) })).json).toMatchObject({ status: "saved", clip: "wanted" });
    expect((await save(env, ann.token, { kind: "text", text: words })).json.status).toBe("saved");
    advance(8 * DAY);
    await cleanArchive(env);
    expect(await db(env, "SELECT id FROM assets")).toEqual([]);
    expect(await db(env, "SELECT * FROM item_attachments")).toEqual([]);
    expect(await db(env, "SELECT item_id FROM clip_keys WHERE item_id = ?", link.json.item_id)).toEqual([]);
  });

  it("the storage count reads the pictures and their items from two indexes alone", async () => {
    const env = makeEnv();
    const plan = (await db(env, `EXPLAIN QUERY PLAN ${storageSql(1)}`, "usr_x", "fil_0")).map((r) => r.detail as string);
    expect(plan.filter((d) => /^SEARCH p /.test(d))).toEqual(["SEARCH p USING COVERING INDEX item_attachments_user (user_id=?)"]);
    expect(plan.filter((d) => /^SEARCH li /.test(d))).toEqual(["SEARCH li USING COVERING INDEX items_live_id (id=? AND user_id=? AND archived_at=?)"]);
  });

  it("the export carries the copied text and the pictures, never a fingerprint; the assistant's context carries both", async () => {
    const env = makeEnv();
    const { ann, helper } = await withHelper(env);
    const picture = await stored(env, ann.token, PNG([1]));
    const words = "Copied with the page, for the export.";
    const clipKey = await sha256Hex(words);
    const link = await save(env, ann.token, { kind: "link", url: A, title: "A page", text: "The page's words.", clip_key: clipKey });
    await attach(env, ann.token, link.json.item_id, { clip_text: words });
    await attach(env, ann.token, link.json.item_id, { asset_id: picture });
    const exported = await call(env, "GET", "/v1/export", { token: ann.token });
    expect(exported.status).toBe(200);
    const [one] = exported.json.items;
    expect(one).toMatchObject({ id: link.json.item_id, clip_text: words, attachment_ids: [picture] });
    expect(exported.json.files.map((f: any) => f.id)).toEqual([picture]);
    expect(exported.text).not.toContain(clipKey);
    await coreTriage(env);
    const context = await call(env, "GET", `/v1/assistant/items/${link.json.item_id}/context?for=analysis`, { token: helper.access });
    expect(context.status).toBe(200);
    expect(context.json.item.clip_text).toBe(words);
    expect(context.json.item.attachments).toEqual([{ asset_type: "image/png", asset_url: expect.stringContaining(`/v1/downloads/${picture}?`) }]);
    expect((await call(env, "GET", context.json.item.attachments[0].asset_url)).status).toBe(200);
    const plain = await save(env, ann.token, { kind: "text", text: "Nothing copied, no picture." });
    await coreTriage(env);
    const bare = (await call(env, "GET", `/v1/assistant/items/${plain.json.item_id}/context?for=analysis`, { token: helper.access })).json.item;
    expect(bare).toMatchObject({ clip_text: null, attachments: [] });
  });
});

describe("last_failed: the device's last refused save, kept apart", () => {
  it("null until a save is refused; written with a refused `last_save`, with the same three values; a save that goes through leaves it", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const phone = await connectDevice(env, ann, "save", "shortcut");
    expect((await me(env, phone.token)).last_failed).toBeNull();
    const first = await save(env, phone.token, { kind: "link", url: A });
    expect((await me(env, phone.token)).last_failed).toBeNull();
    advance(1000);
    expect((await save(env, phone.token, { kind: "link", url: "ftp://example.org/a" })).status).toBe(400);
    const failed = { at: iso(T0 + 1000), kind: "link", reason: "bad_address" };
    let device = await me(env, phone.token);
    expect(device.last_save).toEqual({ at: failed.at, result: "refused", kind: "link", reason: "bad_address" });
    expect(device.last_failed).toEqual(failed);
    advance(1000);
    const text = await save(env, phone.token, { kind: "text", text: "This one went through." });
    device = await me(env, phone.token);
    expect(device.last_save).toEqual({ at: iso(T0 + 2000), result: "saved", kind: "text", item_id: text.json.item_id });
    expect(device.last_failed).toEqual(failed);
    // A duplicate leaves it too; the next refusal replaces it.
    await save(env, phone.token, { kind: "link", url: A });
    expect((await me(env, phone.token)).last_failed).toEqual(failed);
    advance(1000);
    expect((await ask(env, phone.token, PNG([1]), "application/zip")).status).toBe(415);
    expect((await me(env, phone.token)).last_failed).toEqual({ at: iso(T0 + 3000), kind: "file", reason: "unsupported" });
    // A manage device reads it in the list; it is each device's own.
    const list = (await call(env, "GET", "/v1/devices", { token: ann.token })).json.devices;
    expect(list.find((d: any) => d.id === phone.deviceId).last_failed).toEqual({ at: iso(T0 + 3000), kind: "file", reason: "unsupported" });
    expect(list.find((d: any) => d.id === ann.deviceId).last_failed).toBeNull();
    expect(first.status).toBe(201);
  });
});
