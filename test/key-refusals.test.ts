// What a key is told once it was revoked, and the two lines of a key's record that say what was refused (core#250,
// spec#119; acceptance K38 and K39, and K35 for the devices connected earlier, which change in nothing).
//
// Every key here is made by the core while the test runs, or is made up on the spot from one repeated letter. No
// key is written in this file, and none is put into the message of a failed assertion: where a hash is looked at,
// what is compared is true or false.
import { describe, expect, it } from "vitest";
import { advance, DAY, HOUR, MINUTE, now } from "../src/clock";
import { runHourly } from "../src/cron";
import { LIMITS, type Env } from "../src/env";
import { CONTRACT } from "../src/generated/contract";
import { noteRefusal, writeRefusals } from "../src/services/key-refusals";
import { removeExpiredRevokedHashes, REVOKED_KEY_DAYS } from "../src/services/keys";
import { ADMIN, call, connectAssistant, connectDevice, db, idem, makeEnv, makeKey, rpc, saveText, sha256Hex, signIn, T0, watchedDb, type MadeKey, type Session } from "./helpers";

/** The one sentence a revoked key is told, word for word as the technical specification gives it (chapter 12.7). */
const EN = "This key was revoked by its owner in KeepEssence. Ask them for a new key.";
const ZH = "这把钥匙已经被它的主人在 KeepEssence 里撤掉了。请向对方要一把新的。";
const REVOKED = { error: { code: "key_revoked", message: EN } };
/** What every other credential that is not let in is told, as it always was. */
const UNKNOWN = { error: { code: "unauthorized", message: "No credential, or it is unknown, revoked or expired." } };

const ua = (name: string) => ({ "user-agent": name });
const iso = (ms: number) => new Date(ms).toISOString();
const DAY0 = "2026-11-24";
let n = 0;
const save = (env: Env, token: string | null, headers: Record<string, string> = {}) => call(env, "POST", "/v1/items", { token, body: { kind: "text", text: `Line ${++n}.` }, idem: idem(), headers });
const read = (env: Env, token: string | null, headers: Record<string, string> = {}) => call(env, "GET", "/v1/items?state=today", { token, headers });
/** Open to no key: refused to a key that works with 403, because a key may not do it. */
const manage = (env: Env, token: string | null, headers: Record<string, string> = {}) => call(env, "GET", "/v1/keys", { token, headers });
const revoke = (env: Env, user: Session, id: string) => call(env, "DELETE", `/v1/keys/${id}`, { token: user.token });
const record = async (env: Env, user: Session, id: string): Promise<any[]> => (await call(env, "GET", `/v1/keys/${id}/activity`, { token: user.token })).json.entries;
/** The lines of what was refused, as the record shows them: the kind, who came, the day, how often, when last. */
const refusals = async (env: Env, user: Session, id: string) =>
  (await record(env, user, id))
    .filter((e) => e.action === "blocked" || e.action === "tried_after_revoke")
    .map((e) => [e.action, e.client, e.day, e.count, e.last_at])
    .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
const listed = async (env: Env, user: Session, id: string) => (await call(env, "GET", "/v1/keys", { token: user.token })).json.keys.find((k: any) => k.id === id);
const used = async (env: Env, user: Session, id: string) => {
  const k = await listed(env, user, id);
  return [k.last_used_at, k.last_used_by, k.last_action];
};
/** A plain request and a request on the assistant endpoint with one credential: the status and the body of each. */
const asks = async (env: Env, token: string | null) => {
  const [plain, endpoint] = [await save(env, token), await rpc(env, token, "tools/list")];
  return [plain.status, plain.json, endpoint.status, endpoint.json];
};
const AS_REVOKED = [401, REVOKED, 401, REVOKED];
const AS_UNKNOWN = [401, UNKNOWN, 401, UNKNOWN];
/** What is kept of a key in its row, as true or false. */
const kept = async (env: Env, id: string) =>
  (await db(env, "SELECT key_hash IS NOT NULL AS hash, revoked_hash IS NOT NULL AS aside, cipher IS NOT NULL AS copy, revoked_at IS NOT NULL AS revoked FROM keys WHERE id = ?", id))[0];
const init = (name: string) => ({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name } } });
const TOOLS = { jsonrpc: "2.0", id: 1, method: "tools/list" };
const toolCall = (name: string, args: Record<string, unknown>) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });

/** A key that was used once, so that a line of its record is left and it stays listed once it is revoked. */
async function usedKey(env: Env, user: Session, kind: "writer" | "analyzer", name?: string): Promise<MadeKey> {
  const key = await makeKey(env, user, kind, name);
  expect((kind === "writer" ? await save(env, key.key) : await read(env, key.key)).status).toBe(kind === "writer" ? 201 : 200);
  return key;
}

describe("K38 a key that was revoked is told so", () => {
  it("K38 revoked: 401 `key_revoked` on every operation and on the assistant endpoint, the one sentence and nothing after it, the header of the endpoint as it was", async () => {
    const env = makeEnv();
    // The account's own language is Chinese, to show what a request that names no language is answered in.
    const ann = await signIn(env, "ann@example.com", "zh");
    const [writer, analyzer] = [await usedKey(env, ann, "writer"), await usedKey(env, ann, "analyzer")];
    const unknownAtEndpoint = await rpc(env, "kw_" + "A".repeat(43), "tools/list");
    expect([unknownAtEndpoint.status, unknownAtEndpoint.json]).toEqual([401, UNKNOWN]);
    expect([(await revoke(env, ann, writer.id)).status, (await revoke(env, ann, analyzer.id)).status]).toEqual([204, 204]);

    for (const key of [writer.key, analyzer.key]) {
      // No time has passed: the very next request. Whichever operation it asks for: one a key of its kind could
      // call, one of the other kind, one open to no key, one of assistants.
      const plain: [string, string, object?][] = [
        ["POST", "/v1/items", { body: { kind: "text", text: "After." }, idem: idem() }],
        ["GET", "/v1/items?state=today"],
        ["GET", "/v1/keys"],
        ["GET", "/v1/devices/me"],
        ["GET", "/v1/assistant/work"],
      ];
      for (const [method, path, opts] of plain) {
        const r = await call(env, method, path, { token: key, ...opts });
        expect([`${method} ${path}`, r.status, r.json]).toEqual([`${method} ${path}`, 401, REVOKED]);
      }
      // The assistant endpoint, whatever is asked of it. The header is the one every 401 of it has.
      for (const body of [init("Desk Assistant"), TOOLS, toolCall("save_item", { kind: "text", text: "After.", idempotency_key: idem() })]) {
        const r = await call(env, "POST", "/mcp", { token: key, body });
        expect([body.method, r.status, r.json, r.headers.get("www-authenticate")]).toEqual([body.method, 401, REVOKED, unknownAtEndpoint.headers.get("www-authenticate")]);
      }
      // A body that is no JSON gets the same answer: the request is not read beyond its headers.
      const unread = await call(env, "POST", "/mcp", { token: key, raw: "{", headers: { "content-type": "application/json" } });
      expect([unread.status, unread.json]).toEqual([401, REVOKED]);
      // The language is the request's, by the one rule: the one it names; when it names neither, English, as for
      // every credential that is not valid, whatever the language of the account the key was of.
      expect((await read(env, key, { "accept-language": "zh-CN" })).json).toEqual({ error: { code: "key_revoked", message: ZH } });
      expect((await call(env, "POST", "/mcp", { token: key, body: TOOLS, headers: { "accept-language": "zh" } })).json).toEqual({ error: { code: "key_revoked", message: ZH } });
      expect((await read(env, key, { "accept-language": "fr" })).json).toEqual(REVOKED);
      expect((await call(env, "POST", "/mcp", { token: key, body: TOOLS, headers: { "accept-language": "fr" } })).json).toEqual(REVOKED);
    }
    expect(unknownAtEndpoint.headers.get("www-authenticate")).toBe('Bearer resource_metadata="https://core.test/.well-known/oauth-protected-resource"');
    expect(CONTRACT.errorCodes).toContain("key_revoked");
    expect(CONTRACT.enums.KeyAction).toEqual(expect.arrayContaining(["blocked", "tried_after_revoke"]));
  });

  it("K38 revoked: every other 401 is as it was, code and sentence: no credential, one the core does not know, one that has run out, a revoked device, also one listed as a `writer` key (K35)", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const [device, idle] = [await connectDevice(env, ann, "save", "shortcut"), await connectDevice(env, ann, "save", "share")];
    const helper = await connectAssistant(env, ann, { name: "Helper", kind: "scheduled", steps: ["analysis"] });
    expect([(await save(env, device.token, ua("Shortcut/1"))).status, (await save(env, idle.token)).status]).toEqual([201, 201]);
    // What is refused to such a device leaves no line, as before: it asks for what its permission does not allow.
    expect((await read(env, device.token, ua("Shortcut/1"))).status).toBe(403);
    // Revoked on the keys page, it stays listed as a revoked `writer` key with the record of its use.
    expect((await revoke(env, ann, device.deviceId)).status).toBe(204);
    expect(await listed(env, ann, device.deviceId)).toMatchObject({ kind: "writer", revoked_at: iso(T0) });

    expect(await asks(env, null)).toEqual(AS_UNKNOWN);
    for (const prefix of ["kw_", "ka_", "kd_"]) expect(await asks(env, prefix + "A".repeat(43))).toEqual(AS_UNKNOWN);
    expect(await asks(env, device.token)).toEqual(AS_UNKNOWN);
    // Run out: an assistant's access credential after its hour, a device after its idle days.
    advance(HOUR + MINUTE);
    expect(await asks(env, helper.access)).toEqual(AS_UNKNOWN);
    advance(LIMITS.device_idle_days * DAY);
    expect(await asks(env, idle.token)).toEqual(AS_UNKNOWN);

    // None of them left a line of what was refused, at once or when the hourly work has run; no hash is kept of a
    // device: its row among the keys never had one.
    await writeRefusals(env);
    expect(await db(env, "SELECT COUNT(*) AS n FROM key_activity_daily WHERE action IN ('blocked', 'tried_after_revoke')")).toEqual([{ n: 0 }]);
    expect(await db(env, "SELECT COUNT(*) AS n FROM keys WHERE key_hash IS NOT NULL OR revoked_hash IS NOT NULL")).toEqual([{ n: 0 }]);
  });

  it("K35 devices: the row of a device among the keys is never taken for a revoked key and never gets a line of what was refused, whatever the row holds", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const device = await connectDevice(env, ann, "save", "shortcut");
    expect((await save(env, device.token, ua("Shortcut/1"))).status).toBe(201);
    expect((await revoke(env, ann, device.deviceId)).status).toBe(204);
    expect(await listed(env, ann, device.deviceId)).toMatchObject({ kind: "writer", revoked_at: iso(T0) });
    // No statement of the core puts a hash into such a row. Were one there, of the device's own credential or of a
    // value that begins as a `writer` key does (made up here from one letter), the row is still not read as a key's.
    const madeUp = "kw_" + "B".repeat(43);
    for (const value of [device.token, madeUp]) {
      await db(env, "UPDATE keys SET revoked_hash = ? WHERE id = ?", await sha256Hex(value), device.deviceId);
      expect(await db(env, "SELECT revoked_hash IS NOT NULL AS aside, device_id IS NOT NULL AS device FROM keys WHERE id = ?", device.deviceId)).toEqual([{ aside: 1, device: 1 }]);
      expect(await asks(env, value)).toEqual(AS_UNKNOWN);
    }
    // And a refusal counted under its id, which no path of the core does, is not written.
    await noteRefusal(env, { keyId: device.deviceId, user: { id: ann.userId, timezone: "UTC" }, action: "tried_after_revoke", client: "Shortcut/1" });
    await writeRefusals(env);
    expect(await db(env, "SELECT COUNT(*) AS n FROM key_activity_daily WHERE action IN ('blocked', 'tried_after_revoke')")).toEqual([{ n: 0 }]);
    expect(await refusals(env, ann, device.deviceId)).toEqual([]);
  });

  it("K38 revoked: for 30 days counted from the moment it was revoked; after them the old answer, though the key is listed still; the hash goes with the next hourly work after them, and tells only that it is this key", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const writer = await usedKey(env, ann, "writer");
    advance(HOUR);
    const at = now();
    expect((await revoke(env, ann, writer.id)).status).toBe(204);
    expect((await listed(env, ann, writer.id)).revoked_at).toBe(iso(at));
    // What the row keeps: no hash that lets the key in, no copy, and aside the hash of this key.
    expect(await kept(env, writer.id)).toEqual({ hash: 0, aside: 1, copy: 0, revoked: 1 });
    const aside = async () => (await db(env, "SELECT revoked_hash FROM keys WHERE id = ?", writer.id))[0].revoked_hash;
    expect((await aside()) === (await sha256Hex(writer.key))).toBe(true);
    expect(await asks(env, writer.key)).toEqual(AS_REVOKED);
    // A second revoke changes nothing of it.
    advance(MINUTE);
    expect((await revoke(env, ann, writer.id)).status).toBe(204);
    expect([(await listed(env, ann, writer.id)).revoked_at, await kept(env, writer.id)]).toEqual([iso(at), { hash: 0, aside: 1, copy: 0, revoked: 1 }]);

    // One millisecond short of the 30 days: told that it was revoked, and that is written. The hourly work leaves
    // the hash where it is.
    expect(REVOKED_KEY_DAYS).toBe(30);
    advance(at + REVOKED_KEY_DAYS * DAY - 1 - now());
    await runHourly(env);
    expect(await kept(env, writer.id)).toEqual({ hash: 0, aside: 1, copy: 0, revoked: 1 });
    expect(await asks(env, writer.key)).toEqual(AS_REVOKED);
    await writeRefusals(env);
    const lines = await refusals(env, ann, writer.id);
    expect(lines).toEqual([
      ["tried_after_revoke", null, "2026-11-24", 2, iso(at)],
      ["tried_after_revoke", null, "2026-12-24", 2, iso(at + REVOKED_KEY_DAYS * DAY - 1)],
    ]);

    // The 30 days are over: the old answer, nothing written, though the key is listed still (a line is left). The
    // hash is still in the row until the hourly work has run, and tells nothing any more.
    advance(1);
    expect(now()).toBe(at + REVOKED_KEY_DAYS * DAY);
    expect(await asks(env, writer.key)).toEqual(AS_UNKNOWN);
    expect(await listed(env, ann, writer.id)).toMatchObject({ id: writer.id, revoked_at: iso(at) });
    await runHourly(env);
    expect(await kept(env, writer.id)).toEqual({ hash: 0, aside: 0, copy: 0, revoked: 1 });
    expect(await asks(env, writer.key)).toEqual(AS_UNKNOWN);
    await writeRefusals(env);
    // The line of the first day is over by now (thirty days after the end of its day); the last one is as it was.
    advance(DAY);
    expect(await refusals(env, ann, writer.id)).toEqual([lines[1]]);

    // A revoked key is listed while such a line is left: the one written on the last of the 30 days is kept its
    // own thirty days. Then the key is listed no more, and the hourly work takes its row.
    advance(14 * DAY);
    await runHourly(env);
    expect(await listed(env, ann, writer.id)).toMatchObject({ id: writer.id });
    expect(await asks(env, writer.key)).toEqual(AS_UNKNOWN);
    advance(16 * DAY);
    expect(await listed(env, ann, writer.id)).toBeUndefined();
    await runHourly(env);
    expect(await db(env, "SELECT COUNT(*) AS n FROM keys WHERE id = ?", writer.id)).toEqual([{ n: 0 }]);
    expect(await asks(env, writer.key)).toEqual(AS_UNKNOWN);
  });

  it("K38 revoked: a value is taken for a revoked key only when it begins as a key of the kind its row says, as for a key that works", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const writer = await usedKey(env, ann, "writer");
    expect((await revoke(env, ann, writer.id)).status).toBe(204);
    expect(await asks(env, writer.key)).toEqual(AS_REVOKED);
    // The row says another kind than the value begins as, which no statement of the core does: it is not this key.
    await db(env, "UPDATE keys SET kind = 'analyzer' WHERE id = ?", writer.id);
    expect(await asks(env, writer.key)).toEqual(AS_UNKNOWN);
    await db(env, "UPDATE keys SET kind = 'writer' WHERE id = ?", writer.id);
    expect(await asks(env, writer.key)).toEqual(AS_REVOKED);
    // Counted are the four requests that were told so, and not the two in between.
    await writeRefusals(env);
    expect(await refusals(env, ann, writer.id)).toEqual([["tried_after_revoke", null, DAY0, 4, iso(T0)]]);
  });

  it("K38 revoked: a key revoked while its record was empty, and one that is no longer listed, are answered as a credential the core does not know, and nothing is written", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    // Never used: revoked, it is not listed at all, and was never told anything else.
    const never = await makeKey(env, ann, "writer", "Never used");
    expect((await revoke(env, ann, never.id)).status).toBe(204);
    expect(await listed(env, ann, never.id)).toBeUndefined();
    expect(await asks(env, never.key)).toEqual(AS_UNKNOWN);

    // Used and revoked: listed, and told so. Its whole record cleared: not listed any more, and the old answer.
    const cleared = await usedKey(env, ann, "writer", "Cleared");
    expect((await revoke(env, ann, cleared.id)).status).toBe(204);
    expect(await asks(env, cleared.key)).toEqual(AS_REVOKED);
    expect((await call(env, "DELETE", `/v1/keys/${cleared.id}/activity`, { token: ann.token })).status).toBe(204);
    expect(await listed(env, ann, cleared.id)).toBeUndefined();
    expect(await asks(env, cleared.key)).toEqual(AS_UNKNOWN);

    // Its lines cleared one at a time: told that it was revoked while one is left, and no longer after the last.
    const piecemeal = await usedKey(env, ann, "analyzer", "Line by line");
    expect((await revoke(env, ann, piecemeal.id)).status).toBe(204);
    expect(await asks(env, piecemeal.key)).toEqual(AS_REVOKED);
    const lines = await record(env, ann, piecemeal.id);
    expect(lines.map((e) => e.action).sort()).toEqual(["read", "tried_after_revoke"]);
    expect((await call(env, "DELETE", `/v1/keys/${piecemeal.id}/activity/${lines.find((e) => e.action === "read").id}`, { token: ann.token })).status).toBe(204);
    expect(await asks(env, piecemeal.key)).toEqual(AS_REVOKED);
    expect((await call(env, "DELETE", `/v1/keys/${piecemeal.id}/activity/${lines.find((e) => e.action === "tried_after_revoke").id}`, { token: ann.token })).status).toBe(204);
    expect(await listed(env, ann, piecemeal.id)).toBeUndefined();
    expect(await asks(env, piecemeal.key)).toEqual(AS_UNKNOWN);

    // Nothing was written for any of the three since, and nothing comes when the hourly work runs: it takes the
    // rows, and with them the hashes.
    await runHourly(env);
    expect(await db(env, "SELECT COUNT(*) AS n FROM key_activity_daily")).toEqual([{ n: 0 }]);
    expect(await db(env, "SELECT COUNT(*) AS n FROM keys WHERE device_id IS NULL")).toEqual([{ n: 0 }]);
    for (const key of [never, cleared, piecemeal]) expect(await asks(env, key.key)).toEqual(AS_UNKNOWN);
  });

  it("K38 revoked: wherever a key the user made is revoked from, among the devices or by disconnecting its assistant, it is told so", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const [writer, analyzer] = [await usedKey(env, ann, "writer"), await usedKey(env, ann, "analyzer")];
    expect((await call(env, "DELETE", `/v1/devices/${writer.id}`, { token: ann.token })).status).toBe(204);
    expect((await call(env, "DELETE", `/v1/assistants/${analyzer.view.assistant_id}`, { token: ann.token })).status).toBe(204);
    for (const key of [writer, analyzer]) {
      expect(await kept(env, key.id)).toEqual({ hash: 0, aside: 1, copy: 0, revoked: 1 });
      expect(await asks(env, key.key)).toEqual(AS_REVOKED);
    }
  });

  it("K38 revoked: a key that was revoked as the operator signed the account out is not told so: no hash is kept, it is answered as a credential the core does not know, and nothing is written; a key its user revoked before that is told as before", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const [own, writer, analyzer] = [await usedKey(env, ann, "writer", "Revoked by its user"), await usedKey(env, ann, "writer"), await usedKey(env, ann, "analyzer")];
    expect((await revoke(env, ann, own.id)).status).toBe(204);
    expect(await asks(env, own.key)).toEqual(AS_REVOKED);
    advance(HOUR);
    const at = now();
    expect((await call(env, "POST", `/admin/users/${ann.userId}/sign-out`, { token: ADMIN })).status).toBe(200);
    // Signed out by the operator: the row stays, revoked, and holds no hash at all. On every operation and on the
    // assistant endpoint the key is a credential the core does not know.
    for (const key of [writer, analyzer]) {
      expect(await kept(env, key.id)).toEqual({ hash: 0, aside: 0, copy: 0, revoked: 1 });
      expect(await asks(env, key.key)).toEqual(AS_UNKNOWN);
    }
    // The key its user revoked before the sign-out keeps its hash and is told that it was revoked, as before.
    expect(await kept(env, own.id)).toEqual({ hash: 0, aside: 1, copy: 0, revoked: 1 });
    expect(await asks(env, own.key)).toEqual(AS_REVOKED);
    // Written, also once the hour's work has run: the four times the user's own revoke was told so, and no line
    // for the two keys of the sign-out. They are listed as revoked, each with the record it had.
    await runHourly(env);
    expect(await db(env, "SELECT key_id, action, count FROM key_activity_daily WHERE action IN ('blocked', 'tried_after_revoke')")).toEqual([{ key_id: own.id, action: "tried_after_revoke", count: 4 }]);
    const back = await signIn(env);
    for (const key of [writer, analyzer]) {
      expect((await listed(env, back, key.id)).revoked_at).toBe(iso(at));
      expect((await record(env, back, key.id)).map((e) => e.action)).toEqual([key === writer ? "save" : "read"]);
      expect(await asks(env, key.key)).toEqual(AS_UNKNOWN);
    }
  });

  it("K38 hash: once the 30 days are over the hash is removed by the one statement a server process runs at its own full hour, with no scheduled work at all; not a millisecond earlier, nothing else is changed, and the answer did not wait for it", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const old = await usedKey(env, ann, "writer", "Old");
    const at = now();
    expect((await revoke(env, ann, old.id)).status).toBe(204);
    // A second key, used and revoked a day later: its line of the record and its 30 days both outlast the first's.
    advance(DAY);
    const young = await usedKey(env, ann, "writer", "Young");
    expect((await revoke(env, ann, young.id)).status).toBe(204);
    const asKept = { hash: 0, aside: 1, copy: 0, revoked: 1 };
    // What is in the tables, compared as one string that is never printed: the rows hold hashes.
    const all = async (but: string) =>
      JSON.stringify([
        await db(env, "SELECT * FROM keys WHERE id != ? ORDER BY id", but),
        await db(env, "SELECT * FROM key_activity_daily ORDER BY rowid"),
        await db(env, "SELECT * FROM key_activity ORDER BY rowid"),
      ]);

    // One millisecond short of the 30 days of the first key: nothing is removed, and it is told that it was revoked.
    advance(at + REVOKED_KEY_DAYS * DAY - 1 - now());
    expect(await removeExpiredRevokedHashes(env)).toBe(0);
    expect([await kept(env, old.id), await kept(env, young.id)]).toEqual([asKept, asKept]);
    expect(await asks(env, old.key)).toEqual(AS_REVOKED);
    await writeRefusals(env);

    // The 30 days are over. The answer is the old one from this millisecond on, with the hash still in the row:
    // the answer and the removal are two clocks.
    advance(1);
    expect(await asks(env, old.key)).toEqual(AS_UNKNOWN);
    expect(await kept(env, old.id)).toEqual(asKept);
    // The statement alone removes it. The hour's scheduled work does not run anywhere in this case.
    const before = await all(old.id);
    expect(await removeExpiredRevokedHashes(env)).toBe(1);
    expect([await kept(env, old.id), await kept(env, young.id)]).toEqual([{ ...asKept, aside: 0 }, asKept]);
    expect((await all(old.id)) === before).toBe(true);
    expect((await listed(env, ann, old.id)).revoked_at).toBe(iso(at));
    // Nothing is left to remove, and each key is answered as it was before the removal.
    expect(await removeExpiredRevokedHashes(env)).toBe(0);
    expect(await asks(env, old.key)).toEqual(AS_UNKNOWN);
    expect(await asks(env, young.key)).toEqual(AS_REVOKED);
  });

  it("K38 revoked: while its account is suspended a revoked key is answered as every credential of that account is, and nothing is written", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const writer = await usedKey(env, ann, "writer");
    expect((await revoke(env, ann, writer.id)).status).toBe(204);
    expect(await asks(env, writer.key)).toEqual(AS_REVOKED);
    expect((await call(env, "POST", `/admin/users/${ann.userId}/suspend`, { token: ADMIN })).status).toBe(200);
    expect(await asks(env, writer.key)).toEqual(AS_UNKNOWN);
    expect((await call(env, "POST", `/admin/users/${ann.userId}/restore`, { token: ADMIN })).status).toBe(200);
    expect(await asks(env, writer.key)).toEqual(AS_REVOKED);
    await writeRefusals(env);
    // Four times it was told that it was revoked; the two while the account was suspended are not among them.
    expect(await db(env, "SELECT action, count FROM key_activity_daily WHERE key_id = ?", writer.id)).toEqual([{ action: "tried_after_revoke", count: 4 }]);
  });
});

describe("K39 what was refused to a key", () => {
  it("K39 blocked: a key that works and asks for what a key may not do leaves `blocked`, whichever of the reasons it was; the line says neither what was asked nor of which item, and it is no use of the key", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const [writer, analyzer] = [await makeKey(env, ann, "writer"), await makeKey(env, ann, "analyzer")];
    const id = await saveText(env, ann.token, "A thought about tea.", "Tea time");
    const endpoint = async (key: string, name: string, tool: string, args: Record<string, unknown>) => {
      const r = await call(env, "POST", "/mcp", { token: key, body: toolCall(tool, args), headers: ua(name) });
      return [r.status, r.json.result.isError, r.json.result._meta.status, r.json.result.structuredContent.error.code];
    };
    // An operation outside its kind; one that is open to no key; one whose switch is off.
    const outside = await read(env, writer.key, ua("Clipper/1"));
    const noKey = await manage(env, analyzer.key, ua("Agent/1"));
    const switchedOff = await call(env, "DELETE", `/v1/items/${id}`, { token: analyzer.key, headers: ua("Agent/1") });
    expect([outside.status, outside.json.error.code, noKey.status, noKey.json.error.code, switchedOff.status, switchedOff.json.error.code]).toEqual([403, "forbidden", 403, "forbidden", 403, "forbidden"]);
    // On the assistant endpoint: a tool outside the list `tools/list` gives the key, which comes back as an error
    // result carrying that 403.
    expect(await endpoint(writer.key, "Clipper/1", "list_items", { state: "today" })).toEqual([200, true, 403, "forbidden"]);
    expect(await endpoint(analyzer.key, "Agent/1", "delete_item", { id })).toEqual([200, true, 403, "forbidden"]);

    // The first of each key is in the record as it is answered; the rest are added within the hour.
    expect(await refusals(env, ann, writer.id)).toEqual([["blocked", "Clipper/1", DAY0, 1, iso(T0)]]);
    expect(await refusals(env, ann, analyzer.id)).toEqual([["blocked", "Agent/1", DAY0, 1, iso(T0)]]);
    await runHourly(env);
    expect(await refusals(env, ann, writer.id)).toEqual([["blocked", "Clipper/1", DAY0, 2, iso(T0)]]);
    expect(await refusals(env, ann, analyzer.id)).toEqual([["blocked", "Agent/1", DAY0, 3, iso(T0)]]);
    // A merged line, with the fields of one and no other: nothing of an item.
    expect(Object.keys((await record(env, ann, analyzer.id))[0]).sort()).toEqual(["action", "client", "count", "day", "id", "last_at", "type"]);
    // Nothing in the rows says what was asked for, or of which item.
    const rows = await db(env, "SELECT * FROM key_activity_daily");
    expect(Object.keys(rows[0]).sort()).toEqual(["action", "client", "count", "day", "expires_at", "id", "key_id", "last_at", "user_id"]);
    const text = JSON.stringify(rows);
    expect(["/v1", "items", "list_items", "delete", "Tea time", "thought"].filter((word) => text.includes(word))).toEqual([]);
    expect(rows.some((row) => Object.values(row).includes(id))).toBe(false);
    expect(await db(env, "SELECT COUNT(*) AS n FROM key_activity")).toEqual([{ n: 0 }]);
    // Not a use: neither key was used yet. And the item is where it was.
    for (const key of [writer, analyzer]) expect(await used(env, ann, key.id)).toEqual([null, null, null]);
    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).status).toBe(200);

    // Used, and then refused again: when, by whom and for what it was used last stay what they were.
    advance(MINUTE);
    expect((await read(env, analyzer.key, ua("Agent/1"))).status).toBe(200);
    advance(MINUTE);
    expect((await manage(env, analyzer.key, ua("Agent/2"))).status).toBe(403);
    await runHourly(env);
    expect(await used(env, ann, analyzer.id)).toEqual([iso(T0 + MINUTE), "Agent/1", "read"]);
    expect(await refusals(env, ann, analyzer.id)).toEqual([
      ["blocked", "Agent/1", DAY0, 3, iso(T0)],
      ["blocked", "Agent/2", DAY0, 1, iso(T0 + 2 * MINUTE)],
    ]);
  });

  it("K39 merged, and up to an hour behind: the first refusal of a key and kind is written as it is answered, then at most one write an hour; what was counted meanwhile is added by the next refusal after the hour or by the hourly work, whichever comes first", async () => {
    const base = makeEnv();
    const ann = await signIn(base);
    const analyzer = await usedKey(base, ann, "analyzer");
    // Every statement that is prepared from here on is seen: of those, the ones that write to the record or to the keys.
    const { env, seen } = watchedDb(base);
    const writes = () =>
      seen
        .splice(0)
        .filter((sql) => /^\s*(INSERT INTO|UPDATE|DELETE FROM)\s+(key_activity_daily|key_activity|keys)\b/i.test(sql))
        .map((sql) => sql.trim().split(/\s+/).slice(0, 3).join(" "));
    const blocked = async (name: string) => expect((await manage(env, analyzer.key, ua(name))).status).toBe(403);

    await blocked("Agent/1");
    expect(writes()).toEqual(["INSERT INTO key_activity_daily"]);
    expect(await refusals(base, ann, analyzer.id)).toEqual([["blocked", "Agent/1", DAY0, 1, iso(T0)]]);
    // Within the hour: counted, and nothing is written. The record is not brought up to date when it is read.
    advance(10 * MINUTE);
    for (const name of ["Agent/1", "Agent/1", "Agent/2"]) await blocked(name);
    advance(50 * MINUTE - 1);
    await blocked("Agent/1");
    expect(writes()).toEqual([]);
    expect(await refusals(base, ann, analyzer.id)).toEqual([["blocked", "Agent/1", DAY0, 1, iso(T0)]]);
    // The next refusal after the hour: one write, of everything that was counted for that key and kind.
    advance(1);
    await blocked("Agent/2");
    expect(writes()).toEqual(["INSERT INTO key_activity_daily", "INSERT INTO key_activity_daily"]);
    expect(await refusals(base, ann, analyzer.id)).toEqual([
      ["blocked", "Agent/1", DAY0, 4, iso(T0 + HOUR - 1)],
      ["blocked", "Agent/2", DAY0, 2, iso(T0 + HOUR)],
    ]);
    // Counted again, and this time the hourly work comes first.
    advance(20 * MINUTE);
    for (const name of ["Agent/1", "Agent/1"]) await blocked(name);
    expect(writes()).toEqual([]);
    await runHourly(base);
    expect(await refusals(base, ann, analyzer.id)).toEqual([
      ["blocked", "Agent/1", DAY0, 6, iso(T0 + 80 * MINUTE)],
      ["blocked", "Agent/2", DAY0, 2, iso(T0 + HOUR)],
    ]);
    // Nothing is counted twice: there is nothing left to write.
    await writeRefusals(env);
    expect(writes()).toEqual([]);

    // The other kind has an hour of its own: revoked now, the first time the key is tried is written as it is
    // answered, minutes after `blocked` was; then it is counted in the same way.
    expect((await revoke(base, ann, analyzer.id)).status).toBe(204);
    const tried = async (name: string) => expect((await read(env, analyzer.key, ua(name))).json).toEqual(REVOKED);
    writes();
    await tried("Agent/1");
    expect(writes()).toEqual(["INSERT INTO key_activity_daily"]);
    for (const name of ["Agent/1", "Agent/1"]) await tried(name);
    expect(writes()).toEqual([]);
    advance(HOUR);
    await tried("Agent/1");
    expect(writes()).toEqual(["INSERT INTO key_activity_daily"]);
    expect((await refusals(base, ann, analyzer.id)).filter((line) => line[0] === "tried_after_revoke")).toEqual([["tried_after_revoke", "Agent/1", DAY0, 4, iso(T0 + 140 * MINUTE)]]);
    // The next day of the user is another line. (The day is the user's: 16:00 UTC is midnight in Shanghai.)
    advance(12 * HOUR);
    await tried("Agent/1");
    expect((await refusals(base, ann, analyzer.id)).filter((line) => line[0] === "tried_after_revoke")).toEqual([
      ["tried_after_revoke", "Agent/1", DAY0, 4, iso(T0 + 140 * MINUTE)],
      ["tried_after_revoke", "Agent/1", "2026-11-25", 1, iso(T0 + 140 * MINUTE + 12 * HOUR)],
    ]);
    // Told that it was revoked, a key is not used: what the list says of its last use is the read it began with.
    expect(await used(base, ann, analyzer.id)).toEqual([iso(T0), null, "read"]);
  });

  it("K39 not written: a refusal whose write fails is answered all the same, stays counted, and is in the record once the hourly work has run", async () => {
    const base = makeEnv();
    const ann = await signIn(base);
    const analyzer = await makeKey(base, ann, "analyzer");
    const { env } = watchedDb(base, async () => {
      throw new Error("the database is busy");
    });
    expect((await manage(env, analyzer.key, ua("Agent/1"))).status).toBe(403);
    expect(await refusals(base, ann, analyzer.id)).toEqual([]);
    expect((await manage(base, analyzer.key, ua("Agent/1"))).status).toBe(403);
    expect(await refusals(base, ann, analyzer.id)).toEqual([]);
    await runHourly(base);
    expect(await refusals(base, ann, analyzer.id)).toEqual([["blocked", "Agent/1", DAY0, 2, iso(T0)]]);
  });

  it("K39 callers: who came is told apart among the ten callers of a day, reading and the two lines together; a further one is counted in the line without a name", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const limit = LIMITS.key_activity_clients_per_day;
    expect(limit).toBe(10);
    // The day has its ten callers from reading: a refusal of an eleventh goes to the line without a name, one of a
    // caller that is among the ten under its name.
    const analyzer = await makeKey(env, ann, "analyzer");
    for (let i = 1; i <= limit; i++) expect((await read(env, analyzer.key, ua(`Reader/${i}`))).status).toBe(200);
    expect((await manage(env, analyzer.key, ua("Stranger/1"))).status).toBe(403);
    expect((await manage(env, analyzer.key, ua("Reader/3"))).status).toBe(403);
    await runHourly(env);
    expect(await refusals(env, ann, analyzer.id)).toEqual([
      ["blocked", "Reader/3", DAY0, 1, iso(T0)],
      ["blocked", null, DAY0, 1, iso(T0)],
    ]);
    // A key nobody read with: twelve callers are refused within the hour. Ten are told apart, the other two are
    // counted together.
    const second = await makeKey(env, ann, "analyzer", "Second");
    for (let i = 0; i < limit + 2; i++) expect((await manage(env, second.key, ua(`Agent/${i}`))).status).toBe(403);
    await runHourly(env);
    const lines = await refusals(env, ann, second.id);
    expect(lines.filter((line) => line[1] !== null).map((line) => [line[1], line[3]])).toEqual(Array.from({ length: limit }, (_, i) => [`Agent/${i}`, 1]));
    expect(lines.filter((line) => line[1] === null).map((line) => line[3])).toEqual([2]);
    // What a process holds between two writes is bounded the same way, however many names a caller gives itself:
    // of forty callers within the hour it holds ten lines with a name and one without, and that is what it writes.
    const third = await makeKey(env, ann, "analyzer", "Third");
    for (let i = 0; i < 40; i++) expect((await manage(env, third.key, ua(`Agent/${i}`))).status).toBe(403);
    const watched = watchedDb(env);
    await writeRefusals(watched.env);
    expect(watched.seen.filter((sql) => sql.startsWith("INSERT INTO key_activity_daily")).length).toBe(limit + 1);
    const many = await refusals(env, ann, third.id);
    expect(many.filter((line) => line[1] !== null).map((line) => [line[1], line[3]])).toEqual(Array.from({ length: limit }, (_, i) => [`Agent/${i}`, 1]));
    expect(many.filter((line) => line[1] === null).map((line) => line[3])).toEqual([30]);
  });

  it("K39 who came with a revoked key: the name in the session header when this core signed it, else the User-Agent; what the body says is not read", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const writer = await usedKey(env, ann, "writer");
    // The header a caller is given at `initialize`, by this core and by one with another signing key.
    const elsewhere = makeEnv({ SIGNING_KEY: "the-signing-key-of-another-core" });
    const given = async (e: Env) => (await call(e, "POST", "/mcp", { token: writer.key, body: init("Desk Assistant"), headers: ua("Runtime/7") })).headers.get("mcp-session-id")!;
    const [session, foreign] = [await given(env), await given(elsewhere)];
    expect([typeof session, typeof foreign, session !== foreign]).toEqual(["string", "string", true]);
    expect((await revoke(env, ann, writer.id)).status).toBe(204);

    const tried = async (headers: Record<string, string>, body: object = TOOLS, e: Env = env) => expect((await call(e, "POST", "/mcp", { token: writer.key, body, headers })).json).toEqual(REVOKED);
    await tried({ "mcp-session-id": session, ...ua("Runtime/7") }); // signed by this core: the name in it
    await tried({ "mcp-session-id": foreign, ...ua("Runtime/7") }); // signed by another: passed over
    await tried({ "mcp-session-id": session.slice(0, -1) + (session.endsWith("0") ? "1" : "0"), ...ua("Runtime/8") }); // changed: passed over
    await tried(ua("Runtime/7"), init("A Name In The Body")); // the name an `initialize` gives is in its body
    await tried({}); // neither
    await tried({ "mcp-session-id": session, ...ua("Runtime/9") }, TOOLS, makeEnv({ SIGNING_KEY: undefined })); // a core with no signing key verifies none
    // The same on a plain request.
    expect((await read(env, writer.key, { "mcp-session-id": session, ...ua("Runtime/7") })).json).toEqual(REVOKED);
    await writeRefusals(env);
    expect((await refusals(env, ann, writer.id)).map((line) => [line[1], line[3]])).toEqual([
      ["Desk Assistant", 2],
      ["Runtime/7", 2],
      ["Runtime/8", 1],
      ["Runtime/9", 1],
      [null, 1],
    ]);
    expect(JSON.stringify(await db(env, "SELECT * FROM key_activity_daily"))).not.toContain("A Name In The Body");
  });

  it("K39 cleared: a line that was cleared does not come back, and what is refused after it starts a new line; clearing the whole record takes the two lines with it", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const analyzer = await usedKey(env, ann, "analyzer");
    const clear = async (path: string) => expect((await call(env, "DELETE", `/v1/keys/${analyzer.id}/activity${path}`, { token: ann.token })).status).toBe(204);
    const line = async (action: string) => (await record(env, ann, analyzer.id)).find((e) => e.action === action);

    // One written and two counted: the line is cleared, and the two that were counted for it go with it.
    for (let i = 0; i < 3; i++) expect((await manage(env, analyzer.key, ua("Agent/1"))).status).toBe(403);
    const first = await line("blocked");
    expect([first.count, first.last_at]).toEqual([1, iso(T0)]);
    await clear(`/${first.id}`);
    await runHourly(env);
    expect(await refusals(env, ann, analyzer.id)).toEqual([]);
    // What is refused after it starts a new line, written as it is answered.
    advance(MINUTE);
    expect((await manage(env, analyzer.key, ua("Agent/1"))).status).toBe(403);
    const second = await line("blocked");
    expect([second.id !== first.id, second.count, second.last_at]).toEqual([true, 1, iso(T0 + MINUTE)]);

    // The whole record cleared, with one more counted: nothing of it comes back either, and the key works on.
    expect((await manage(env, analyzer.key, ua("Agent/1"))).status).toBe(403);
    await clear("");
    await runHourly(env);
    expect(await record(env, ann, analyzer.id)).toEqual([]);
    expect((await manage(env, analyzer.key, ua("Agent/1"))).status).toBe(403);
    expect(await refusals(env, ann, analyzer.id)).toEqual([["blocked", "Agent/1", DAY0, 1, iso(T0 + MINUTE)]]);

    // The same for a key that was revoked. The line of having been tried is cleared while another line is left: the
    // key is listed still, is told again that it was revoked, and that starts a new line.
    expect((await revoke(env, ann, analyzer.id)).status).toBe(204);
    for (let i = 0; i < 3; i++) expect((await read(env, analyzer.key, ua("Agent/1"))).json).toEqual(REVOKED);
    const tried = await line("tried_after_revoke");
    expect(tried.count).toBe(1);
    await clear(`/${tried.id}`);
    await runHourly(env);
    expect((await refusals(env, ann, analyzer.id)).map((l) => l[0])).toEqual(["blocked"]);
    advance(MINUTE);
    expect((await read(env, analyzer.key, ua("Agent/1"))).json).toEqual(REVOKED);
    const again = await line("tried_after_revoke");
    expect([again.id !== tried.id, again.count, again.last_at]).toEqual([true, 1, iso(T0 + 2 * MINUTE)]);
    // Everything cleared, with one more counted: the key is listed no more, is answered as a credential the core
    // does not know, and nothing is written, now or by the hourly work, which takes its row.
    expect((await read(env, analyzer.key, ua("Agent/1"))).json).toEqual(REVOKED);
    await clear("");
    expect(await listed(env, ann, analyzer.id)).toBeUndefined();
    expect((await read(env, analyzer.key, ua("Agent/1"))).json).toEqual(UNKNOWN);
    await runHourly(env);
    expect(await db(env, "SELECT COUNT(*) AS n FROM key_activity_daily")).toEqual([{ n: 0 }]);
    expect(await db(env, "SELECT COUNT(*) AS n FROM keys WHERE id = ?", analyzer.id)).toEqual([{ n: 0 }]);
  });

  it("K39 cleared: the line without a name, cleared on a day that has its ten callers, is not brought back by callers that were counted under their names and not written yet", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const analyzer = await makeKey(env, ann, "analyzer");
    for (let i = 1; i <= LIMITS.key_activity_clients_per_day; i++) expect((await read(env, analyzer.key, ua(`Reader/${i}`))).status).toBe(200);
    for (const name of ["Stranger/1", "Stranger/2", "Stranger/3", "Reader/3"]) expect((await manage(env, analyzer.key, ua(name))).status).toBe(403);
    const unnamed = (await record(env, ann, analyzer.id)).find((e) => e.action === "blocked");
    expect([unnamed.client, unnamed.count]).toEqual([null, 1]);
    expect((await call(env, "DELETE", `/v1/keys/${analyzer.id}/activity/${unnamed.id}`, { token: ann.token })).status).toBe(204);
    await runHourly(env);
    // What is left is what was counted for a caller that has a line of its own.
    expect(await refusals(env, ann, analyzer.id)).toEqual([["blocked", "Reader/3", DAY0, 1, iso(T0)]]);
  });

  it("K39 not listed: what was counted for a key that is no longer listed when it would be written is dropped, and the key does not come back", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const writer = await usedKey(env, ann, "writer");
    expect((await revoke(env, ann, writer.id)).status).toBe(204);
    // Told twice that it was revoked: the first is written, the second counted.
    expect(await asks(env, writer.key)).toEqual(AS_REVOKED);
    expect(await refusals(env, ann, writer.id)).toEqual([["tried_after_revoke", null, DAY0, 1, iso(T0)]]);
    // Nothing writes for forty days (as in a process that is not asked again): every line of the key is over.
    advance(40 * DAY);
    expect(await listed(env, ann, writer.id)).toBeUndefined();
    await writeRefusals(env);
    expect(await listed(env, ann, writer.id)).toBeUndefined();
    expect(await db(env, "SELECT COUNT(*) AS n FROM key_activity_daily WHERE key_id = ? AND expires_at > ?", writer.id, now())).toEqual([{ n: 0 }]);
    await runHourly(env);
    expect(await db(env, "SELECT COUNT(*) AS n FROM keys WHERE id = ?", writer.id)).toEqual([{ n: 0 }]);

    // The same while the lines it holds are young: the record of a second key is emptied where this process does
    // not see it (as when another process of the core answered the request that cleared it). The key is no longer
    // listed, and what this process still holds of it is not written: it would bring the key back.
    const second = await usedKey(env, ann, "writer", "Second");
    expect((await revoke(env, ann, second.id)).status).toBe(204);
    expect(await asks(env, second.key)).toEqual(AS_REVOKED);
    expect((await refusals(env, ann, second.id)).map((line) => [line[0], line[3]])).toEqual([["tried_after_revoke", 1]]);
    await db(env, "DELETE FROM key_activity_daily WHERE key_id = ?", second.id);
    await db(env, "DELETE FROM key_activity WHERE key_id = ?", second.id);
    expect(await listed(env, ann, second.id)).toBeUndefined();
    await writeRefusals(env);
    expect(await db(env, "SELECT COUNT(*) AS n FROM key_activity_daily WHERE key_id = ?", second.id)).toEqual([{ n: 0 }]);
    expect(await listed(env, ann, second.id)).toBeUndefined();
    // And the key, sent once more, is a credential the core does not know.
    expect(await asks(env, second.key)).toEqual(AS_UNKNOWN);
  });
});
