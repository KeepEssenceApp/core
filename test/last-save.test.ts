// core#102: `Device.last_save`, what became of the last save a device sent. One per device, the newer one over the
// older, written at the core's final answers on the way of a save and at no other. The answers themselves are not
// touched: their codes and sentences are held by save.test.ts, assets.test.ts and refusal-sentences.test.ts.
import { describe, expect, it } from "vitest";
import { advance, MINUTE, now } from "../src/clock";
import { iso } from "../src/util";
import { call, connectDevice, db, fillStorage, idem, makeEnv, PNG, sha, sha256Hex, signIn, T0, type Session } from "./helpers";

const QUOTA = 1024 * 1024 * 1024;
const MAX = 3 * 1024 * 1024;

/** The device's `last_save` as a manage device reads it. */
async function lastSave(env: any, reader: { token: string }, deviceId: string) {
  const r = await call(env, "GET", "/v1/devices", { token: reader.token });
  expect(r.status).toBe(200);
  return r.json.devices.find((d: any) => d.id === deviceId).last_save;
}

const save = (env: any, token: string, body: unknown, key: string | false = idem()) => call(env, "POST", "/v1/items", { token, body, idem: key });

async function ask(env: any, token: string, bytes: Uint8Array, type = "image/png", size = bytes.byteLength) {
  return call(env, "POST", "/v1/assets", { token, body: { sha256: await sha(bytes), bytes: size, content_type: type } });
}

async function stored(env: any, token: string, bytes: Uint8Array, type = "image/png"): Promise<string> {
  const up = await ask(env, token, bytes, type);
  await call(env, "PUT", up.json.upload_url, { raw: bytes, headers: { "content-type": type } });
  expect((await call(env, "POST", `/v1/assets/${up.json.asset_id}/complete`, { token })).status).toBe(204);
  return up.json.asset_id;
}

/** Puts bytes at a file's place without the upload address, the way the application writes them: a stream of a known length. */
async function plant(env: any, assetId: string, bytes: Uint8Array) {
  const [{ r2_key }] = await db(env, "SELECT r2_key FROM assets WHERE id = ?", assetId);
  const fixed = new FixedLengthStream(bytes.byteLength);
  const writer = fixed.writable.getWriter();
  const written = writer.write(bytes).then(() => writer.close());
  await Promise.all([env.FILES.put(r2_key, fixed.readable), written]);
}

/** Takes what was written away again, so that the next line of a test shows what the next request wrote. */
async function forget(env: any, ann: Session) {
  await db(env, "UPDATE devices SET last_save_at = NULL, last_save_result = NULL, last_save_kind = NULL, last_save_item_id = NULL, last_save_reason = NULL WHERE id = ?", ann.deviceId);
}

describe("last_save: what became of the last save a device sent", () => {
  it("a device that never saved has null, in the list, as itself, when it is approved and when it collects its credential", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    expect(await lastSave(env, ann, ann.deviceId)).toBeNull();
    expect((await call(env, "GET", "/v1/devices/me", { token: ann.token })).json.device.last_save).toBeNull();
    const created = await call(env, "POST", "/v1/device-codes", { body: { device_name: "Phone", client: "shortcut", requested_tier: "save" } });
    const approved = await call(env, "POST", `/v1/device-codes/${created.json.code}/approve`, { token: ann.token, body: {} });
    expect(approved.json.last_save).toBeNull();
    const polled = await call(env, "GET", `/v1/device-codes/${created.json.code}`, { token: created.json.poll_secret });
    expect(polled.json.grant.device.last_save).toBeNull();
  });

  it("saved and duplicate carry the item's id and the time of the answer, and nothing of what was saved", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const first = await save(env, ann.token, { kind: "link", url: "https://example.org/a", title: "Private title", text: "private words" });
    expect(first.status).toBe(201);
    expect(await lastSave(env, ann, ann.deviceId)).toEqual({ at: iso(T0), result: "saved", kind: "link", item_id: first.json.item_id });
    advance(5000);
    const again = await save(env, ann.token, { kind: "link", url: "https://example.org/a" });
    expect(again.json.status).toBe("duplicate");
    expect(await lastSave(env, ann, ann.deviceId)).toEqual({ at: iso(T0 + 5000), result: "duplicate", kind: "link", item_id: first.json.item_id });
    const text = await save(env, ann.token, { kind: "text", text: "A text of its own." });
    expect(await lastSave(env, ann, ann.deviceId)).toEqual({ at: iso(T0 + 5000), result: "saved", kind: "text", item_id: text.json.item_id });
    // The row holds the five values and no address, title or text.
    const [row] = await db(env, "SELECT * FROM devices WHERE id = ?", ann.deviceId);
    expect(JSON.stringify(row)).not.toMatch(/example\.org|Private|private|A text/);
  });

  it("an image and a file are saved with their own kind", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const image = await save(env, ann.token, { kind: "image", asset_id: await stored(env, ann.token, PNG([1])) });
    expect(await lastSave(env, ann, ann.deviceId)).toMatchObject({ result: "saved", kind: "image", item_id: image.json.item_id });
    const file = await save(env, ann.token, { kind: "file", asset_id: await stored(env, ann.token, new TextEncoder().encode("%PDF-1.7 hello"), "application/pdf") });
    expect(await lastSave(env, ann, ann.deviceId)).toMatchObject({ result: "saved", kind: "file", item_id: file.json.item_id });
  });

  it("the second of two saves inside one minute is written too: the gate of last_used_at is not asked", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    await save(env, ann.token, { kind: "text", text: "One." });
    advance(1000);
    const refused = await save(env, ann.token, { kind: "link", url: "https://example.org:99999/a" });
    expect(refused.status).toBe(400);
    expect(await lastSave(env, ann, ann.deviceId)).toEqual({ at: iso(T0 + 1000), result: "refused", kind: "link", reason: "bad_address" });
  });

  it("POST /v1/items 400: bad_address, file_gone, file_pending, no_room, and invalid for any other with a readable kind", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const cases: [unknown, string, string][] = [
      [{ kind: "link", url: "https://example.org:99999/a" }, "link", "bad_address"],
      [{ kind: "link", url: "ftp://example.org/a" }, "link", "bad_address"],
      [{ kind: "image", asset_id: "fil_nothere" }, "image", "file_gone"],
      [{ kind: "file", asset_id: (await ask(env, ann.token, new TextEncoder().encode("%PDF-1.7 x"), "application/pdf")).json.asset_id }, "file", "file_pending"],
      [{ kind: "link" }, "link", "invalid"],
      [{ kind: "text", text: "   " }, "text", "invalid"],
      [{ kind: "image" }, "image", "invalid"],
      // Refused by the schema, before the handler: a field the contract does not have, a title that is too long.
      [{ kind: "text", text: "Words.", nonsense: 1 }, "text", "invalid"],
      [{ kind: "link", url: "https://example.org/a", title: "t".repeat(301) }, "link", "invalid"],
    ];
    for (const [body, kind, reason] of cases) {
      await forget(env, ann);
      const r = await save(env, ann.token, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.json.error.code).toBe("bad_request");
      expect(await lastSave(env, ann, ann.deviceId), JSON.stringify(body)).toEqual({ at: iso(T0), result: "refused", kind, reason });
    }
    expect(await db(env, "SELECT id FROM items")).toHaveLength(0);
  });

  it("no room: POST /v1/assets answers 200 over_quota and writes refused no_room; the save with that file writes it again", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    await fillStorage(env, ann.userId, QUOTA - 5);
    const up = await ask(env, ann.token, PNG([1]));
    expect(up.status).toBe(200);
    expect(up.json.status).toBe("over_quota");
    expect(await lastSave(env, ann, ann.deviceId)).toEqual({ at: iso(T0), result: "refused", kind: "image", reason: "no_room" });
    await forget(env, ann);
    // The 409 of `complete` for such a file is not written: the ask wrote it.
    expect((await call(env, "POST", `/v1/assets/${up.json.asset_id}/complete`, { token: ann.token })).status).toBe(409);
    expect(await lastSave(env, ann, ann.deviceId)).toBeNull();
    expect((await save(env, ann.token, { kind: "image", asset_id: up.json.asset_id })).status).toBe(400);
    expect(await lastSave(env, ann, ann.deviceId)).toEqual({ at: iso(T0), result: "refused", kind: "image", reason: "no_room" });
    // A file that is not a picture is a `file`.
    await forget(env, ann);
    expect((await ask(env, ann.token, new TextEncoder().encode("%PDF-1.7 hello"), "application/pdf")).json.status).toBe("over_quota");
    expect(await lastSave(env, ann, ann.deviceId)).toEqual({ at: iso(T0), result: "refused", kind: "file", reason: "no_room" });
  });

  it("no room for a stored file whose bytes stopped counting: over_quota at the ask is written as well", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bytes = PNG([1, 2, 3]);
    const item = await save(env, ann.token, { kind: "image", asset_id: await stored(env, ann.token, bytes) });
    // The item is archived: its file stays on disk and stops counting. Then the storage fills up.
    await db(env, "UPDATE items SET archived_at = ? WHERE id = ?", now(), item.json.item_id);
    // One byte short of the room the file needs.
    await fillStorage(env, ann.userId, QUOTA + 1);
    await forget(env, ann);
    expect((await ask(env, ann.token, bytes)).json.status).toBe("over_quota");
    expect(await lastSave(env, ann, ann.deviceId)).toEqual({ at: iso(T0), result: "refused", kind: "image", reason: "no_room" });
  });

  it("too large: 413 at the ask and at complete; a file that is not what was announced is wrong_type at complete", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    expect((await ask(env, ann.token, PNG([1]), "image/png", MAX + 1)).status).toBe(413);
    expect(await lastSave(env, ann, ann.deviceId)).toEqual({ at: iso(T0), result: "refused", kind: "image", reason: "too_large" });
    await forget(env, ann);
    expect((await ask(env, ann.token, PNG([1]), "application/pdf", MAX + 1)).status).toBe(413);
    expect(await lastSave(env, ann, ann.deviceId)).toEqual({ at: iso(T0), result: "refused", kind: "file", reason: "too_large" });

    // At complete: the bytes that arrived are more than one file may have.
    await forget(env, ann);
    const up = await ask(env, ann.token, PNG([2]));
    await plant(env, up.json.asset_id, new Uint8Array(MAX + 1));
    const big = await call(env, "POST", `/v1/assets/${up.json.asset_id}/complete`, { token: ann.token });
    expect(big.status).toBe(413);
    expect(await lastSave(env, ann, ann.deviceId)).toEqual({ at: iso(T0), result: "refused", kind: "image", reason: "too_large" });

    await forget(env, ann);
    const fake = new TextEncoder().encode("<script>alert(1)</script> not a png");
    const wrong = await ask(env, ann.token, fake);
    await call(env, "PUT", wrong.json.upload_url, { raw: fake, headers: { "content-type": "image/png" } });
    expect((await call(env, "POST", `/v1/assets/${wrong.json.asset_id}/complete`, { token: ann.token })).status).toBe(415);
    expect(await lastSave(env, ann, ann.deviceId)).toEqual({ at: iso(T0), result: "refused", kind: "image", reason: "wrong_type" });
  });

  it("not written: a body whose kind cannot be read, a missing key, a size or hash that differs", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    expect((await save(env, ann.token, { kind: "video", url: "https://example.org/a" })).status).toBe(400);
    expect((await save(env, ann.token, { url: "https://example.org/a" })).status).toBe(400);
    expect((await call(env, "POST", "/v1/items", { token: ann.token, raw: "{not json", headers: { "content-type": "application/json" }, idem: idem() })).status).toBe(400);
    expect((await save(env, ann.token, { kind: "text", text: "Words." }, false)).status).toBe(400);
    // The bytes that arrived are not the ones announced: a 409 at complete, and the file may be sent again.
    const up = await ask(env, ann.token, PNG([1, 2]));
    await plant(env, up.json.asset_id, PNG([9, 9]));
    expect((await call(env, "POST", `/v1/assets/${up.json.asset_id}/complete`, { token: ann.token })).status).toBe(409);
    expect(await lastSave(env, ann, ann.deviceId)).toBeNull();
    expect(await db(env, "SELECT id FROM items")).toHaveLength(0);
  });

  it("a type the core does not take, at the ask: 415 as before, written as refused `unsupported` (not `wrong_type`)", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const zip = await ask(env, ann.token, PNG([1]), "application/zip");
    expect(zip.status).toBe(415);
    expect(zip.json.error.code).toBe("unsupported_type");
    expect(await lastSave(env, ann, ann.deviceId)).toEqual({ at: iso(T0), result: "refused", kind: "file", reason: "unsupported" });
    await forget(env, ann);
    expect((await ask(env, ann.token, PNG([1]), "image/heic")).status).toBe(415);
    expect(await lastSave(env, ann, ann.deviceId)).toEqual({ at: iso(T0), result: "refused", kind: "image", reason: "unsupported" });
  });

  it("when the row cannot be written the answers are what they were: 201, 400 and 413, and the row is as it was", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const before = await save(env, ann.token, { kind: "text", text: "The one before." });
    const was = { at: iso(T0), result: "saved", kind: "text", item_id: before.json.item_id };
    advance(1000);
    // The statement of noteLastSave fails as the database runs it, and no other statement does.
    // (`exec`, not `prepare`: the trigger's body ends in a semicolon of its own, which the Node adapter takes for a second statement.)
    await env.DB.exec("CREATE TRIGGER last_save_fails BEFORE UPDATE OF last_save_at ON devices BEGIN SELECT RAISE(ABORT, 'last_save cannot be written'); END");
    try {
      const saved = await save(env, ann.token, { kind: "link", url: "https://example.org/a" });
      expect(saved.status).toBe(201);
      expect(saved.json).toMatchObject({ status: "saved", message_key: "saved" });
      expect(await db(env, "SELECT id FROM items WHERE id = ?", saved.json.item_id)).toHaveLength(1);
      const refused = await save(env, ann.token, { kind: "link", url: "ftp://example.org/a" });
      expect(refused.status).toBe(400);
      expect(refused.json.error).toMatchObject({ code: "bad_request", message: "The address must start with http:// or https://." });
      const large = await ask(env, ann.token, PNG([1]), "image/png", MAX + 1);
      expect(large.status).toBe(413);
      expect(large.json.error.code).toBe("too_large");
    } finally {
      await env.DB.exec("DROP TRIGGER last_save_fails");
    }
    expect(await lastSave(env, ann, ann.deviceId)).toEqual(was);
    expect((await db(env, "SELECT last_failed_at FROM devices WHERE id = ?", ann.deviceId))[0].last_failed_at).toBeNull();
    // With the trigger gone the next answer is written again.
    const next = await save(env, ann.token, { kind: "text", text: "The one after." });
    expect(await lastSave(env, ann, ann.deviceId)).toEqual({ at: iso(T0 + 1000), result: "saved", kind: "text", item_id: next.json.item_id });
  });

  it("not written: 401, 429, 409 while the key is at work, and a failure of the core", async () => {
    const env = makeEnv({ SAVE_RATE_PER_MINUTE: "2" });
    const ann = await signIn(env);
    const before = await save(env, ann.token, { kind: "text", text: "The one before." });
    const was = { at: iso(T0), result: "saved", kind: "text", item_id: before.json.item_id };
    advance(1000);
    expect((await save(env, "kd_nobody", { kind: "text", text: "No credential." })).status).toBe(401);
    // The key is in another request's hands.
    const key = idem();
    await db(env, "INSERT INTO idempotency (user_id, scope, key_hash, status, created_at) VALUES (?, 'saveItem', ?, 0, ?)", ann.userId, await sha256Hex(key), now());
    expect((await save(env, ann.token, { kind: "text", text: "Still at work." }, key)).status).toBe(409);
    expect((await save(env, ann.token, { kind: "text", text: "One too many." })).status).toBe(429);
    expect(await lastSave(env, ann, ann.deviceId)).toEqual(was);
    // The database fails under the save: 500, and the device's row keeps what it had.
    advance(MINUTE);
    const broken = { ...env, DB: new Proxy(env.DB, { get: (target, name) => (name === "batch" ? () => Promise.reject(new Error("the database is away")) : Reflect.get(target, name).bind?.(target) ?? Reflect.get(target, name)) }) };
    expect((await save(broken, ann.token, { kind: "text", text: "Lost." })).status).toBe(500);
    expect(await lastSave(env, ann, ann.deviceId)).toEqual(was);
  });

  it("a repeat under a key that has its answer writes nothing: the time stays the first answer's", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const key = idem();
    const first = await save(env, ann.token, { kind: "link", url: "https://example.org/a" }, key);
    advance(1000);
    const later = await save(env, ann.token, { kind: "text", text: "Saved after it." });
    advance(1000);
    const replay = await save(env, ann.token, { kind: "link", url: "https://example.org/a" }, key);
    expect(replay.status).toBe(201);
    expect(replay.headers.get("idempotent-replay")).toBe("true");
    expect(replay.json.item_id).toBe(first.json.item_id);
    expect(await lastSave(env, ann, ann.deviceId)).toEqual({ at: iso(T0 + 1000), result: "saved", kind: "text", item_id: later.json.item_id });
  });

  it("it is the device's own: another device's save does not touch it, only a manage device reads the others', and each reads its own", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const phone = await connectDevice(env, ann, "save", "shortcut");
    const reader = await connectDevice(env, ann, "read");
    const saved = await save(env, phone.token, { kind: "link", url: "https://example.org/a" });
    expect(await lastSave(env, ann, phone.deviceId)).toEqual({ at: iso(T0), result: "saved", kind: "link", item_id: saved.json.item_id });
    expect(await lastSave(env, ann, ann.deviceId)).toBeNull();
    expect(await lastSave(env, ann, reader.deviceId)).toBeNull();
    for (const other of [phone, reader]) expect((await call(env, "GET", "/v1/devices", { token: other.token })).status).toBe(403);
    expect((await call(env, "GET", "/v1/devices/me", { token: phone.token })).json.device.last_save).toMatchObject({ result: "saved", item_id: saved.json.item_id });
    expect((await call(env, "GET", "/v1/devices/me", { token: reader.token })).json.device.last_save).toBeNull();
    // Another account's manage device sees nothing of it.
    const bob = await signIn(env, "bob@example.com");
    expect((await call(env, "GET", "/v1/devices", { token: bob.token })).json.devices.map((d: any) => d.last_save)).toEqual([null]);
    // Renaming the device answers with it as it is.
    const renamed = await call(env, "PATCH", `/v1/devices/${phone.deviceId}`, { token: ann.token, body: { name: "My phone" } });
    expect(renamed.json.last_save).toMatchObject({ result: "saved", kind: "link" });
  });
});
