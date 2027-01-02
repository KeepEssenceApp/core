// Keys (core#186, spec#66): what each kind of key may call and what it may not, on plain requests and on the
// assistant endpoint; that a key stops working at the very next request after it is revoked; the copy of a key
// behind its switch; and that neither a key nor the master key is in a log or in a plain column.
//
// Every key here is made by the core while the test runs. No key is written in this file.
import { afterEach, describe, expect, it, vi } from "vitest";
import { advance, DAY, HOUR, now } from "../src/clock";
import { CONTRACT } from "../src/generated/contract";
import { keyCopyWarning, keyMay, openKey, reencryptKeyCopies, sealKey, switchOn } from "../src/services/keys";
import { b64url } from "../src/util";
import type { Env } from "../src/env";
import { ADMIN, analysis, builtinModel, call, claim, connectAssistant, connectDevice, coreTriage, db, filledUser, idem, LLM, makeEnv, makeKey, PNG, refresh, rpc, saveText, sha, sha256Hex, signIn, tool, watchedDb, type MadeKey, type Session } from "./helpers";

afterEach(() => vi.restoreAllMocks());

/** A master key made for this run, as the configuration writes it. */
const masterKey = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
const copyOn = (extra: Partial<Env> = {}) => makeEnv({ KEY_COPY: "1", KEY_MASTER_KEYS: `1:${masterKey()}`, ...extra } as Partial<Env>);

const keysOf = async (env: Env, user: Session) => (await call(env, "GET", "/v1/keys", { token: user.token })).json;

// ---------------------------------------------------------------- what a key may call
//
// The two lists are written here by hand, from the table of techspec 12.3. They are not read from the marks of the
// contract: the test below compares what the core does with them, and the marks with them.

/** A `writer` key: save, and carry the bytes of what it saves. */
const WRITER_OPS = ["saveItem", "addItemAttachment", "requestUpload", "completeUpload"];

/** An `analyzer` key, besides what a `writer` key may: the user's items and the work on them. */
const ANALYZER_ONLY_OPS = [
  "listItems",
  "searchItems",
  "getItem",
  "updateItem",
  "pinItem",
  "unpinItem",
  "setSignal",
  "clearSignal",
  "getItemThread",
  "sendItemThreadQuestion",
  "clearItemThread",
  "updateItemThreadTurn",
  "listDigests",
  "getDigest",
  "markDigestRead",
  "listQueue",
  "getQueueEntry",
  "addToQueue",
  "removeFromQueue",
  "listNotes",
  "getNote",
  "getAsset",
  "getWork",
  "claimWork",
  "renewClaim",
  "releaseClaim",
  "submitResult",
  "getRules",
  "getContext",
  "getDigestContext",
  "searchDigestsAndNotes",
  "listDeepDiveCandidates",
  "registerDeepDive",
  "saveNote",
];

/** Only while its switch is on, and only an `analyzer` key. */
const BEHIND_SWITCH = ["deleteItem"];

const WRITER_TOOLS = ["save_item"];
const ANALYZER_TOOLS = [
  "add_item_attachment",
  "add_to_queue",
  "claim_work",
  "clear_item_thread",
  "clear_signal",
  "complete_upload",
  "get_asset",
  "get_context",
  "get_digest",
  "get_digest_context",
  "get_item",
  "get_item_thread",
  "get_note",
  "get_queue_entry",
  "get_rules",
  "list_deep_dive_candidates",
  "list_digests",
  "list_items",
  "list_notes",
  "list_queue",
  "mark_digest_read",
  "pin_item",
  "register_deep_dive",
  "release_claim",
  "remove_from_queue",
  "renew_claim",
  "request_upload",
  "save_item",
  "save_note",
  "search_digests_and_notes",
  "search_items",
  "send_item_thread_question",
  "set_signal",
  "submit_result",
  "unpin_item",
  "update_item",
  "update_item_thread_turn",
];

type Op = (typeof CONTRACT.operations)[number];

/** Every operation that asks for a credential of a device or of an assistant. The endpoint itself is tested apart. */
const GUARDED: Op[] = CONTRACT.operations.filter((o) => (o.auth === "device" || o.auth === "assistant") && o.operationId !== "assistantEndpoint");

const addressOf = (op: Op) => op.path.replace("{day}", "2026-11-24").replace(/\{\w+\}/g, "x1");

/** The sentence of the 403 a caller gets for what its credential may not do, before the operation is looked at. */
const REFUSAL = "This credential's permission does not allow this.";

/**
 * What a key gets from an operation called with nothing: refused as a key (that 403), or let in (any other answer,
 * which is then the operation's own: a 400 for what is missing, a 404 for an id that is not there, and for the
 * context of a digest the 403 of its own rule, with its own sentence, that only the assistant that writes the daily
 * digest reads it).
 */
async function outcomes(env: Env, key: string): Promise<string[]> {
  const out: string[] = [];
  for (const op of GUARDED) {
    const r = await call(env, op.method, addressOf(op), { token: key });
    const what = r.status === 403 && r.json?.error?.code === "forbidden" && r.json.error.message === REFUSAL ? "refused" : r.status === 401 ? "not taken (401)" : "let in";
    out.push(`${op.operationId}: ${what}`);
  }
  return out;
}

const expected = (allowed: string[]) => GUARDED.map((op) => `${op.operationId}: ${allowed.includes(op.operationId) ? "let in" : "refused"}`);

describe("K30 keys: what each kind may call", () => {
  it("K30 keys: the lists of this test and the marks of the contract say the same", () => {
    const marked = (kind: string) => CONTRACT.operations.filter((o) => o.key === kind).map((o) => o.operationId).sort();
    expect(marked("writer")).toEqual([...WRITER_OPS].sort());
    expect(marked("analyzer")).toEqual([...ANALYZER_ONLY_OPS, ...BEHIND_SWITCH].sort());
    expect(CONTRACT.operations.filter((o) => o.keySwitch !== null).map((o) => `${o.operationId} ${o.keySwitch}`)).toEqual(["deleteItem analyzer_key_delete"]);
    // Nothing that manages the account is marked: not one operation of devices, keys, assistants, settings, the account.
    const managing = CONTRACT.operations.filter((o) => /^\/v1\/(devices|device-groups|device-codes|keys|assistants|settings|account|export|oauth|usage|push)(\/|$)/.test(o.path));
    expect(managing.length).toBeGreaterThan(30);
    expect(managing.filter((o) => o.key !== null)).toEqual([]);
    expect(CONTRACT.switches).toEqual({ key_copy: false, analyzer_key_delete: false, key_delete_keeps_title: false });
    expect(CONTRACT.tools.map((t) => t.name).sort()).toEqual([...ANALYZER_TOOLS, "delete_item"].sort());
    expect(GUARDED).toHaveLength(82);
  });

  it("K30 keys: a writer key is let in to the four operations of a save and refused everywhere else", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const writer = await makeKey(env, ann, "writer");
    expect(await outcomes(env, writer.key)).toEqual(expected(WRITER_OPS));
    // The switch for deleting is about analyzer keys: on, it gives a writer key nothing.
    expect(await outcomes(makeEnv({ ANALYZER_KEY_DELETE: "1" } as Partial<Env>), writer.key)).toEqual(expected(WRITER_OPS));
  });

  it("K30 keys: an analyzer key is let in to the items and the work on them, and refused everything that manages", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const analyzer = await makeKey(env, ann, "analyzer");
    expect(await outcomes(env, analyzer.key)).toEqual(expected([...WRITER_OPS, ...ANALYZER_ONLY_OPS]));
    // The account is as it was: nothing that was refused did anything.
    expect((await call(env, "GET", "/v1/devices/me", { token: ann.token })).status).toBe(200);
    expect((await keysOf(env, ann)).keys.map((k: any) => k.id)).toEqual([analyzer.id]);
  });

  it("K34 keys: deleting an item is refused to an analyzer key while its switch is off, and let in while it is on", async () => {
    const off = makeEnv();
    const on = makeEnv({ ANALYZER_KEY_DELETE: "1" } as Partial<Env>);
    const ann = await signIn(off);
    const analyzer = await makeKey(off, ann, "analyzer");
    expect(await outcomes(on, analyzer.key)).toEqual(expected([...WRITER_OPS, ...ANALYZER_ONLY_OPS, ...BEHIND_SWITCH]));
    const id = await saveText(off, ann.token, "Keep me while the switch is off.");
    const refused = await call(off, "DELETE", `/v1/items/${id}`, { token: analyzer.key });
    expect(`${refused.status} ${refused.json.error.code}`).toBe("403 forbidden");
    expect((await call(off, "GET", `/v1/items/${id}`, { token: ann.token })).status).toBe(200);
    // Clearing the conversation on an item is not deleting it: allowed with the switch off.
    expect((await call(off, "DELETE", `/v1/items/${id}/thread`, { token: analyzer.key })).status).toBe(200);
    expect((await call(on, "DELETE", `/v1/items/${id}`, { token: analyzer.key })).status).toBe(204);
    expect((await call(on, "GET", `/v1/items/${id}`, { token: ann.token })).status).toBe(404);
    // The words a setting is read by; what is neither on nor off is in test/key-switches.test.ts.
    for (const value of ["0", "false", "off", ""]) expect(`${value}: ${switchOn(makeEnv({ ANALYZER_KEY_DELETE: value } as Partial<Env>), "analyzer_key_delete")}`).toBe(`${value}: false`);
    for (const value of ["1", "true", "on", " ON "]) expect(`${value}: ${switchOn(makeEnv({ ANALYZER_KEY_DELETE: value } as Partial<Env>), "analyzer_key_delete")}`).toBe(`${value}: true`);
  });

  it("K30 keys: the one place that decides it refuses on each of its four grounds alone", () => {
    const env = makeEnv();
    const on = makeEnv({ ANALYZER_KEY_DELETE: "1" } as Partial<Env>);
    const op = (key: string | null, keySwitch: string | null = null, auth = "device") => ({ key, keySwitch, auth }) as any;
    // Not marked for keys at all.
    expect(keyMay(env, op(null), "analyzer")).toBe(false);
    expect(keyMay(env, op(null), "writer")).toBe(false);
    // Marked for analyzer keys: not a writer key.
    expect(keyMay(env, op("analyzer"), "writer")).toBe(false);
    expect(keyMay(env, op("analyzer"), "analyzer")).toBe(true);
    expect(keyMay(env, op("writer"), "writer")).toBe(true);
    expect(keyMay(env, op("writer"), "analyzer")).toBe(true);
    // An operation of assistants: a writer key stands for no assistant, whatever the mark says.
    expect(keyMay(env, op("writer", null, "assistant"), "writer")).toBe(false);
    expect(keyMay(env, op("writer", null, "assistant"), "analyzer")).toBe(true);
    // Behind a switch: only while it is on.
    expect(keyMay(env, op("analyzer", "analyzer_key_delete"), "analyzer")).toBe(false);
    expect(keyMay(on, op("analyzer", "analyzer_key_delete"), "analyzer")).toBe(true);
    expect(keyMay(on, op("analyzer", "analyzer_key_delete"), "writer")).toBe(false);
  });

  it("K30 keys: on the assistant endpoint a writer key is listed one tool and an analyzer key the tools of its operations", async () => {
    const env = makeEnv();
    const on = makeEnv({ ANALYZER_KEY_DELETE: "1" } as Partial<Env>);
    const ann = await signIn(env);
    const writer = await makeKey(env, ann, "writer");
    const analyzer = await makeKey(env, ann, "analyzer");
    const listed = async (e: Env, key: string) => (await rpc(e, key, "tools/list")).json.result.tools.map((t: any) => t.name).sort();
    expect(await listed(env, writer.key)).toEqual(WRITER_TOOLS);
    expect(await listed(on, writer.key)).toEqual(WRITER_TOOLS);
    expect(await listed(env, analyzer.key)).toEqual(ANALYZER_TOOLS);
    expect(await listed(on, analyzer.key)).toEqual([...ANALYZER_TOOLS, "delete_item"].sort());
    // A listed tool is the contract's: the same description, the same schema of its arguments.
    for (const t of (await rpc(env, analyzer.key, "tools/list")).json.result.tools) {
      const source = CONTRACT.tools.find((c) => c.name === t.name)!;
      expect(t.inputSchema).toEqual(source.inputSchema);
      expect(t.description).toBe(source.description);
    }

    // Calling: a tool outside the list is the 403 of its operation, as an error result; one inside is let in.
    const called = async (e: Env, key: string) => {
      const out: string[] = [];
      for (const t of CONTRACT.tools) {
        const r = await tool(e, key, t.name, {});
        out.push(`${t.name}: ${r.isError && r.status === 403 && r.data.error.code === "forbidden" ? "refused" : "let in"}`);
      }
      return out;
    };
    const want = (allowed: string[]) => CONTRACT.tools.map((t) => `${t.name}: ${allowed.includes(t.name) ? "let in" : "refused"}`);
    expect(await called(env, writer.key)).toEqual(want(WRITER_TOOLS));
    expect(await called(env, analyzer.key)).toEqual(want(ANALYZER_TOOLS));
    expect(await called(on, analyzer.key)).toEqual(want([...ANALYZER_TOOLS, "delete_item"]));
    expect(await called(on, writer.key)).toEqual(want(WRITER_TOOLS));
  });

  it("K30 keys: an assistant with its own credential and a device have what they had: no tool and no operation of keys more", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const chat = await connectAssistant(env, ann, { name: "Talker", kind: "chat", scope: "deep_dive" });
    const id = await saveText(env, ann.token, "A thought.");
    for (const [name, args] of [["list_items", { state: "today" }], ["get_item", { id }], ["save_item", { kind: "text", text: "x", idempotency_key: idem() }], ["delete_item", { id }]] as [string, any][]) {
      const r = await tool(env, chat.access, name, args);
      expect(`${name} ${r.isError} ${r.status}`).toBe(`${name} true 403`);
    }
    // Its credential is none of a device: the operations of devices answer 401 for it, as before.
    expect((await call(env, "GET", "/v1/items?state=today", { token: chat.access })).status).toBe(401);
    // A device with the save tier still cannot read, and none but a manage device reaches the keys.
    const saver = await connectDevice(env, ann, "save");
    const reader = await connectDevice(env, ann, "read");
    for (const token of [saver.token, reader.token]) {
      expect((await call(env, "GET", "/v1/keys", { token })).status).toBe(403);
      expect((await call(env, "POST", "/v1/keys", { token, body: { kind: "writer", name: "No" } })).status).toBe(403);
    }
    expect((await call(env, "GET", "/v1/keys")).status).toBe(401);
    // A device's credential is not taken on the assistant endpoint, a key or not.
    expect((await rpc(env, ann.token, "tools/list")).status).toBe(401);
  });
});

// ---------------------------------------------------------------- allowed works

describe("K30 keys: what a key may do, it does", () => {
  it("K30 keys: a writer key saves, carries the bytes of a picture and adds it to the item it just saved", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const writer = await makeKey(env, ann, "writer");
    const seen: string[] = [];
    const go = async (name: string, method: string, path: string, opts: any = {}) => {
      const r = await call(env, method, path, { token: writer.key, ...opts });
      seen.push(`${name} ${r.status}`);
      return r;
    };
    const saved = await go("saveItem", "POST", "/v1/items", { body: { kind: "text", text: "Saved with a writer key." }, idem: idem() });
    const bytes = PNG([1, 2, 3]);
    const up = await go("requestUpload", "POST", "/v1/assets", { body: { sha256: await sha(bytes), bytes: bytes.byteLength, content_type: "image/png" } });
    expect((await call(env, "PUT", up.json.upload_url, { raw: bytes, headers: { "content-type": "image/png" } })).status).toBeLessThan(300);
    await go("completeUpload", "POST", `/v1/assets/${up.json.asset_id}/complete`);
    const added = await go("addItemAttachment", "POST", `/v1/items/${saved.json.item_id}/attachments`, { body: { asset_id: up.json.asset_id }, idem: idem() });
    expect(seen).toEqual(["saveItem 201", "requestUpload 200", "completeUpload 204", "addItemAttachment 201"]);
    expect(added.json.item_id).toBe(saved.json.item_id);
    // The user sees the item with its picture; the key itself cannot look at it.
    expect(added.json.attachment_ids).toEqual([up.json.asset_id]);
    expect(await db(env, "SELECT item_id, asset_id FROM item_attachments")).toEqual([{ item_id: saved.json.item_id, asset_id: up.json.asset_id }]);
    expect((await call(env, "GET", `/v1/items/${saved.json.item_id}`, { token: writer.key })).status).toBe(403);

    // Adding to an item is only for the item this key just saved: not for another one of the user's, though it is
    // of a kind that takes a picture and a copied text.
    const other = (await call(env, "POST", "/v1/items", { token: ann.token, body: { kind: "link", url: "https://example.org/saved-by-the-user" }, idem: idem() })).json.item_id;
    for (const body of [{ clip_text: "more" }, { asset_id: up.json.asset_id }]) {
      const no = await call(env, "POST", `/v1/items/${other}/attachments`, { token: writer.key, body, idem: idem() });
      expect([no.status, no.json.error.code]).toEqual([403, "forbidden"]);
    }
    expect(await db(env, "SELECT COUNT(*) AS n FROM item_attachments WHERE item_id = ?", other)).toEqual([{ n: 0 }]);
    expect((await db(env, "SELECT clip_text FROM items WHERE id = ?", other))[0].clip_text).toBeNull();
    // Through the one tool it has: a save, with the same checks.
    const viaTool = await tool(env, writer.key, "save_item", { kind: "text", text: "Saved through the tool.", idempotency_key: idem() });
    expect(viaTool.isError).toBe(false);
    expect((await call(env, "GET", `/v1/items/${viaTool.data.item_id}`, { token: ann.token })).status).toBe(200);
    expect((await tool(env, writer.key, "save_item", { kind: "text" })).isError).toBe(true); // no text, no key: the body is checked
  });

  it("K30 keys: an analyzer key reads, marks, keeps, queues, talks on an item and reads notes and digests", async () => {
    const env = makeEnv({ ...LLM, OUTBOUND: builtinModel() });
    const { user: ann, itemIds } = await filledUser(env);
    const analyzer = await makeKey(env, ann, "analyzer");
    const [first, second] = itemIds as [string, string];
    const day = (await call(env, "GET", "/v1/digests", { token: ann.token })).json.digests[0].day;
    const note = (await call(env, "GET", "/v1/notes", { token: ann.token })).json.notes[0].id;
    const seen: string[] = [];
    const go = async (name: string, method: string, path: string, opts: any = {}) => {
      const r = await call(env, method, path, { token: analyzer.key, ...opts });
      seen.push(`${name} ${r.status}`);
      return r;
    };
    expect((await go("listItems", "GET", "/v1/items?state=digested")).json.items.map((i: any) => i.id).sort()).toEqual([...itemIds].sort());
    expect((await go("searchItems", "GET", "/v1/items/search?q=Oolong")).json.items.length).toBeGreaterThan(0);
    expect((await go("getItem", "GET", `/v1/items/${first}`)).json.id).toBe(first);
    expect((await go("updateItem", "PATCH", `/v1/items/${first}`, { body: { expiry_days: 90 } })).json.id).toBe(first);
    await go("pinItem", "PUT", `/v1/items/${first}/pin`);
    await go("unpinItem", "DELETE", `/v1/items/${first}/pin`);
    await go("setSignal", "PUT", `/v1/items/${first}/signal`, { body: { signal: "seen" } });
    await go("clearSignal", "DELETE", `/v1/items/${first}/signal`);
    await go("getItemThread", "GET", `/v1/items/${first}/thread`);
    await go("clearItemThread", "DELETE", `/v1/items/${first}/thread`);
    await go("listDigests", "GET", "/v1/digests");
    await go("getDigest", "GET", `/v1/digests/${day}`);
    await go("markDigestRead", "POST", `/v1/digests/${day}/read`);
    await go("addToQueue", "PUT", `/v1/deep-read-queue/${first}`);
    expect((await go("listQueue", "GET", "/v1/deep-read-queue")).json.entries.map((e: any) => e.item_id).sort()).toEqual([first, second].sort());
    await go("getQueueEntry", "GET", `/v1/deep-read-queue/${first}`);
    await go("removeFromQueue", "DELETE", `/v1/deep-read-queue/${first}`);
    expect((await go("listNotes", "GET", "/v1/notes")).json.notes.map((n: any) => n.id)).toEqual([note]);
    await go("getNote", "GET", `/v1/notes/${note}`);
    const bytes = PNG([4, 5, 6]);
    const up = await go("requestUpload", "POST", "/v1/assets", { body: { sha256: await sha(bytes), bytes: bytes.byteLength, content_type: "image/png" } });
    await call(env, "PUT", up.json.upload_url, { raw: bytes, headers: { "content-type": "image/png" } });
    await go("completeUpload", "POST", `/v1/assets/${up.json.asset_id}/complete`);
    const saved = await go("saveItem", "POST", "/v1/items", { body: { kind: "text", text: "Saved with an analyzer key." }, idem: idem() });
    await go("addItemAttachment", "POST", `/v1/items/${saved.json.item_id}/attachments`, { body: { asset_id: up.json.asset_id }, idem: idem() });
    await go("getAsset", "GET", `/v1/assets/${up.json.asset_id}`);
    expect(seen).toEqual([
      "listItems 200",
      "searchItems 200",
      "getItem 200",
      "updateItem 200",
      "pinItem 204",
      "unpinItem 204",
      "setSignal 204",
      "clearSignal 204",
      "getItemThread 200",
      "clearItemThread 200",
      "listDigests 200",
      "getDigest 200",
      "markDigestRead 204",
      "addToQueue 200",
      "listQueue 200",
      "getQueueEntry 200",
      "removeFromQueue 204",
      "listNotes 200",
      "getNote 200",
      "requestUpload 200",
      "completeUpload 204",
      "saveItem 201",
      "addItemAttachment 201",
      "getAsset 200",
    ]);
    // The same through the tools, with the same answers as the plain requests.
    expect((await tool(env, analyzer.key, "get_item", { id: first })).data).toEqual((await call(env, "GET", `/v1/items/${first}`, { token: ann.token })).json);
    expect((await tool(env, analyzer.key, "list_items", { state: "digested" })).data.items.map((i: any) => i.id).sort()).toEqual([...itemIds].sort());
    expect((await tool(env, analyzer.key, "list_notes", {})).data.notes.map((n: any) => n.id)).toEqual([note]);
    expect((await tool(env, analyzer.key, "pin_item", { id: second })).isError).toBe(false);
    expect((await call(env, "GET", `/v1/items/${second}`, { token: ann.token })).json.pinned).toBe(true);
    // The tool that adds to an item takes exactly one of its two arguments: neither and both are the 400 of the
    // operation (the body is checked against the contract after the tool's own arguments are taken out of it),
    // and one alone goes in.
    const viaTool = await tool(env, analyzer.key, "save_item", { kind: "link", url: "https://example.org/a-page", idempotency_key: idem() });
    expect(viaTool.isError).toBe(false);
    const item = viaTool.data.item_id;
    const none = await tool(env, analyzer.key, "add_item_attachment", { id: item, idempotency_key: idem() });
    expect([none.isError, none.status, none.data.error.code]).toEqual([true, 400, "bad_request"]);
    const both = await tool(env, analyzer.key, "add_item_attachment", { id: item, idempotency_key: idem(), asset_id: up.json.asset_id, clip_text: "both" });
    expect([both.isError, both.status, both.data.error.code]).toEqual([true, 400, "bad_request"]);
    expect(await db(env, "SELECT COUNT(*) AS n FROM item_attachments WHERE item_id = ?", item)).toEqual([{ n: 0 }]);
    const text = await tool(env, analyzer.key, "add_item_attachment", { id: item, idempotency_key: idem(), clip_text: "What stood on the page." });
    expect([text.isError, text.data.item_id]).toEqual([false, item]);
    const picture = await tool(env, analyzer.key, "add_item_attachment", { id: item, idempotency_key: idem(), asset_id: up.json.asset_id });
    expect([picture.isError, picture.data.item_id]).toEqual([false, item]);
    expect(await db(env, "SELECT COUNT(*) AS n FROM item_attachments WHERE item_id = ?", item)).toEqual([{ n: 1 }]);
    // The same on the plain request.
    expect((await call(env, "POST", `/v1/items/${item}/attachments`, { token: analyzer.key, body: {}, idem: idem() })).status).toBe(400);
    expect((await call(env, "POST", `/v1/items/${item}/attachments`, { token: analyzer.key, body: { asset_id: up.json.asset_id, clip_text: "both" }, idem: idem() })).status).toBe(400);
  });

  it("K30 keys: an analyzer key talks on an item: asks, and stops the answer", async () => {
    const env = makeEnv({ ...LLM, OUTBOUND: builtinModel() });
    const { user: ann, itemIds } = await filledUser(env);
    const analyzer = await makeKey(env, ann, "analyzer");
    const turn = "turn-of-a-key-000001";
    const asked = await call(env, "POST", `/v1/items/${itemIds[0]}/thread`, { token: analyzer.key, body: { turn_id: turn, after: null, question: "What is this about?" } });
    expect(asked.status).toBeLessThan(300);
    const stopped = await call(env, "POST", `/v1/items/${itemIds[0]}/thread/${turn}`, { token: analyzer.key, body: { action: "stop", attempt: 1 } });
    expect(stopped.status).not.toBe(403);
    expect(stopped.status).not.toBe(401);
    expect((await call(env, "GET", `/v1/items/${itemIds[0]}/thread`, { token: analyzer.key })).json.turns.map((t: any) => t.id)).toEqual([turn]);
  });

  it("K30 keys: an analyzer key does the work of an assistant, as the assistant that stands for it", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const analyzer = await makeKey(env, ann, "analyzer", "Night reader");
    expect(analyzer.view.assistant_id).toMatch(/^ast_/);
    // The user hands the analysis to the key's assistant, like to any other.
    const roles = await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { roles: { analysis: analyzer.view.assistant_id, digest: analyzer.view.assistant_id } } });
    expect(roles.status).toBe(200);
    const id = await saveText(env, ann.token, "Analyse me with a key.");
    await coreTriage(env);
    const seen: string[] = [];
    const go = async (name: string, method: string, path: string, opts: any = {}) => {
      const r = await call(env, method, path, { token: analyzer.key, ...opts });
      seen.push(`${name} ${r.status}`);
      return r;
    };
    await go("getWork", "GET", "/v1/assistant/work");
    expect((await go("getRules", "GET", "/v1/assistant/rules?kind=analysis")).json.default_analysis_assistant).toBe("Night reader");
    const claimed = await go("claimWork", "POST", "/v1/assistant/claims", { body: { kind: "analysis" } });
    expect(claimed.json.work).toEqual([{ ref: id, title: "Analyse me with a key." }]);
    await go("renewClaim", "POST", `/v1/assistant/claims/${claimed.json.claim_id}/renew`);
    await go("getContext", "GET", `/v1/assistant/items/${id}/context?for=analysis`);
    const done = await go("submitResult", "POST", `/v1/assistant/claims/${claimed.json.claim_id}/submit`, { body: { results: [analysis(id)] }, idem: idem() });
    expect(done.json.outcomes).toEqual([{ ref: id, accepted: true }]);
    await go("releaseClaim", "DELETE", `/v1/assistant/claims/${claimed.json.claim_id}`);
    await go("searchDigestsAndNotes", "GET", "/v1/assistant/search?q=key");
    await go("listDeepDiveCandidates", "GET", "/v1/assistant/deep-dive-candidates");
    await go("registerDeepDive", "POST", "/v1/assistant/deep-dive-requests", { body: { item_id: id } });
    const noted = await go("saveNote", "POST", "/v1/assistant/notes", { body: { title: "What the key learnt", body: "It works.", item_id: id }, idem: idem() });
    expect(noted.json.assistant).toMatchObject({ id: analyzer.view.assistant_id, name: "Night reader" });
    await go("getDigestContext", "GET", "/v1/assistant/digests/latest/context");
    expect(seen).toEqual([
      "getWork 200",
      "getRules 200",
      "claimWork 200",
      "renewClaim 200",
      "getContext 200",
      "submitResult 200",
      "releaseClaim 204",
      "searchDigestsAndNotes 200",
      "listDeepDiveCandidates 200",
      "registerDeepDive 200",
      "saveNote 201",
      "getDigestContext 200",
    ]);
    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).json.stage).toBe("analysed");
    // The same round through the tools.
    const id2 = await saveText(env, ann.token, "And me through the tools.");
    await coreTriage(env);
    const c2 = await tool(env, analyzer.key, "claim_work", { kind: "analysis" });
    expect(c2.data.work).toEqual([{ ref: id2, title: "And me through the tools." }]);
    expect((await tool(env, analyzer.key, "submit_result", { id: c2.data.claim_id, idempotency_key: idem(), results: [analysis(id2)] })).data.outcomes).toEqual([{ ref: id2, accepted: true }]);
  });
});

// ---------------------------------------------------------------- a key that stops working

describe("K31 keys: a key that is revoked is refused at the very next request", () => {
  it("K31 keys: revoked on the keys page, the next request and the next tool call answer 401; the row keeps no hash that lets the key in and no copy, only the hash that tells it was this key (K38)", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const writer = await makeKey(env, ann, "writer");
    const analyzer = await makeKey(env, ann, "analyzer");
    expect((await call(env, "POST", "/v1/items", { token: writer.key, body: { kind: "text", text: "Before." }, idem: idem() })).status).toBe(201);
    expect((await call(env, "GET", "/v1/items?state=today", { token: analyzer.key })).status).toBe(200);
    expect((await rpc(env, analyzer.key, "tools/list")).status).toBe(200);

    expect((await call(env, "DELETE", `/v1/keys/${writer.id}`, { token: ann.token })).status).toBe(204);
    expect((await call(env, "DELETE", `/v1/keys/${analyzer.id}`, { token: ann.token })).status).toBe(204);
    // No time passes: the very next request.
    expect((await call(env, "POST", "/v1/items", { token: writer.key, body: { kind: "text", text: "After." }, idem: idem() })).status).toBe(401);
    expect((await rpc(env, writer.key, "tools/list")).status).toBe(401);
    expect((await call(env, "GET", "/v1/items?state=today", { token: analyzer.key })).status).toBe(401);
    expect((await call(env, "GET", "/v1/assistant/work", { token: analyzer.key })).status).toBe(401);
    const refused = await rpc(env, analyzer.key, "tools/call", { name: "list_items", arguments: { state: "today" } });
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toContain("resource_metadata=");

    const rows = await db(env, "SELECT id, key_hash, cipher, cipher_version, revoked_at, revoked_hash FROM keys ORDER BY created_at, id");
    expect(rows.map((r) => [r.key_hash, r.cipher, r.cipher_version, r.revoked_at !== null])).toEqual([[null, null, null, true], [null, null, null, true]]);
    // What is kept aside of a key the user made (core#250): its hash, which lets nothing in, as the next lines show.
    // Compared as true or false: a hash is not printed when this fails.
    const hashes = [await sha256Hex(writer.key), await sha256Hex(analyzer.key)];
    expect([rows.map((r) => hashes.includes(r.revoked_hash)), rows[0].revoked_hash !== rows[1].revoked_hash]).toEqual([[true, true], true]);
    expect((await call(env, "POST", "/v1/items", { token: writer.key, body: { kind: "text", text: "Once more." }, idem: idem() })).status).toBe(401);
    expect((await call(env, "GET", "/v1/items?state=today", { token: analyzer.key })).status).toBe(401);
    // The assistant of the analyzer key went with it.
    expect((await call(env, "GET", "/v1/assistants", { token: ann.token })).json.assistants.filter((a: any) => !a.built_in)).toEqual([]);
    // A second revoke is the same answer and changes nothing.
    expect((await call(env, "DELETE", `/v1/keys/${writer.id}`, { token: ann.token })).status).toBe(204);
    expect((await call(env, "PATCH", `/v1/keys/${writer.id}`, { token: ann.token, body: { name: "Again" } })).status).toBe(409);
  });

  it("K31 keys: revoked among the devices or among the assistants, by a client that knows nothing of keys", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const writer = await makeKey(env, ann, "writer");
    const analyzer = await makeKey(env, ann, "analyzer");
    const devices = (await call(env, "GET", "/v1/devices", { token: ann.token })).json.devices;
    expect(devices.find((d: any) => d.id === writer.id)).toMatchObject({ name: "Clipper", category: "client", tier: "save", key_id: writer.id, this_device: false });
    expect(devices.find((d: any) => d.id === analyzer.view.assistant_id)).toMatchObject({ name: "Reader", category: "assistant", key_id: analyzer.id });
    expect((await call(env, "DELETE", `/v1/devices/${writer.id}`, { token: ann.token })).status).toBe(204);
    expect((await call(env, "POST", "/v1/items", { token: writer.key, body: { kind: "text", text: "After." }, idem: idem() })).status).toBe(401);
    expect((await call(env, "DELETE", `/v1/assistants/${analyzer.view.assistant_id}`, { token: ann.token })).status).toBe(204);
    expect((await call(env, "GET", "/v1/items?state=today", { token: analyzer.key })).status).toBe(401);
    expect((await db(env, "SELECT COUNT(*) AS n FROM keys WHERE revoked_at IS NULL OR key_hash IS NOT NULL"))[0].n).toBe(0);
  });

  it("K31 keys: the operator takes one device away: a device listed as a key goes, with its row among the keys; the keys the user made go on working", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const [first, second] = [await connectDevice(env, ann, "save", "shortcut"), await connectDevice(env, ann, "save", "share")];
    const writer = await makeKey(env, ann, "writer");
    const analyzer = await makeKey(env, ann, "analyzer");
    // Another text each time: the same text again is the item there already is, not a new one.
    let n = 0;
    const save = (token: string) => call(env, "POST", "/v1/items", { token, body: { kind: "text", text: `Line ${++n}.` }, idem: idem() });
    // Used once, each of the two devices has its row among the keys: what the record of its use hangs on.
    expect([(await save(first.token)).status, (await save(second.token)).status]).toEqual([201, 201]);
    expect(await db(env, "SELECT revoked_at FROM keys WHERE device_id IS NOT NULL")).toEqual([{ revoked_at: null }, { revoked_at: null }]);

    advance(HOUR);
    const at = now();
    expect((await call(env, "DELETE", `/admin/users/${ann.userId}/devices/${first.deviceId}`, { token: ADMIN })).status).toBe(204);
    expect((await save(first.token)).status).toBe(401);
    const afterOne = await db(env, "SELECT id, revoked_at FROM keys WHERE device_id IS NOT NULL ORDER BY revoked_at IS NULL");
    expect(afterOne.map((k: any) => [k.id, k.revoked_at !== null])).toEqual([[first.deviceId, true], [second.deviceId, false]]);
    expect(afterOne[0].revoked_at).toBe(at);
    // One device was taken away, and nothing else: the other device and the two keys the user made work as before.
    expect([(await save(second.token)).status, (await save(writer.key)).status, (await call(env, "GET", "/v1/items?state=today", { token: analyzer.key })).status]).toEqual([201, 201, 200]);
    expect((await db(env, "SELECT COUNT(*) AS n FROM keys WHERE device_id IS NULL AND revoked_at IS NULL AND key_hash IS NOT NULL"))[0].n).toBe(2);
  });

  it("K31 keys: the operator signs an account out: every key the user made is revoked with its devices, and refused at the very next request and tool call", async () => {
    const env = copyOn();
    const ann = await signIn(env);
    const bob = await signIn(env, "bob@example.com");
    const device = await connectDevice(env, ann, "save", "shortcut");
    const helper = await connectAssistant(env, ann, { name: "Helper", kind: "scheduled", steps: ["analysis"] });
    // Copying is on here, so that each key has an encrypted copy in its row: the answer of making one does not hold
    // the key then, and its text is what copying hands out.
    const make = async (user: Session, kind: "writer" | "analyzer", name?: string) => {
      const made = await makeKey(env, user, kind, name);
      return { ...made, key: (await call(env, "POST", `/v1/keys/${made.id}/copy`, { token: user.token })).json.key as string };
    };
    const writer = await make(ann, "writer");
    const reader = await make(ann, "analyzer", "Reader");
    const night = await make(ann, "analyzer", "Night reader");
    // Copied once, so that a line of its record is left and it stays listed once its user has revoked it.
    const gone = await make(ann, "writer", "Gone before");
    const [bobWriter, bobReader, bobDevice] = [await make(bob, "writer"), await make(bob, "analyzer"), await connectDevice(env, bob, "save", "shortcut")];
    // The user gave the analysis to the assistant of one analyzer key, and revoked one key at a time of its own.
    expect((await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { roles: { analysis: night.view.assistant_id } } })).status).toBe(200);
    expect((await call(env, "DELETE", `/v1/keys/${gone.id}`, { token: ann.token })).status).toBe(204);
    const earlier = now();

    let n = 0;
    const save = (token: string) => call(env, "POST", "/v1/items", { token, body: { kind: "text", text: `Line ${++n}.` }, idem: idem() });
    const saveTool = (token: string) => rpc(env, token, "tools/call", { name: "save_item", arguments: { kind: "text", text: `Line ${++n}.`, idempotency_key: idem() } });
    const listTool = (token: string) => rpc(env, token, "tools/call", { name: "list_items", arguments: { state: "today" } });
    /** A plain request and a tool call with each kind of key, and the list of tools. */
    const answers = async (w: string, r: string) => {
      const [saved, savedByTool, read, readByTool, tools] = [await save(w), await saveTool(w), await call(env, "GET", "/v1/items?state=today", { token: r }), await listTool(r), await rpc(env, r, "tools/list")];
      return [saved.status, `${savedByTool.status} ${savedByTool.json.result?.isError ?? savedByTool.json.error?.code}`, read.status, `${readByTool.status} ${readByTool.json.result?.isError ?? readByTool.json.error?.code}`, tools.status];
    };
    const WORKS = [201, "200 false", 200, "200 false", 200];
    // Signed out by the operator, a key is a credential the core does not know. It was not its owner who revoked it,
    // so it is not told that the owner did (core#250): that answer is for a key its user revoked, further down.
    const REFUSED = [401, "401 unauthorized", 401, "401 unauthorized", 401];
    const rows = (userId: string) =>
      db(
        env,
        "SELECT id, revoked_at, key_hash IS NOT NULL AS hash, revoked_hash IS NOT NULL AS aside, cipher IS NOT NULL AS copy, cipher_version IS NOT NULL AS version, head, tail, name FROM keys WHERE user_id = ? AND device_id IS NULL ORDER BY id",
        userId,
      );
    const lines = async () => [(await db(env, "SELECT COUNT(*) AS n FROM key_activity"))[0].n, (await db(env, "SELECT COUNT(*) AS n FROM key_activity_daily"))[0].n];
    const worker = (await db(env, "SELECT id FROM assistants WHERE user_id = ? AND built_in = 'worker' AND revoked_at IS NULL", ann.userId))[0]?.id ?? null;

    expect(await answers(writer.key, reader.key)).toEqual(WORKS);
    expect(await answers(writer.key, night.key)).toEqual(WORKS);
    expect(await answers(bobWriter.key, bobReader.key)).toEqual(WORKS);
    expect([(await save(device.token)).status, (await save(bobDevice.token)).status]).toEqual([201, 201]);
    const [annBefore, bobBefore, linesBefore] = [await rows(ann.userId), await rows(bob.userId), await lines()];
    expect(annBefore.map((k: any) => [k.name, k.revoked_at === null, k.hash, k.copy, k.aside])).toEqual(
      [...annBefore].map((k: any) => [k.name, k.name !== "Gone before", k.name === "Gone before" ? 0 : 1, k.name === "Gone before" ? 0 : 1, k.name === "Gone before" ? 1 : 0]),
    );
    const recordBefore = (await call(env, "GET", `/v1/keys/${writer.id}/activity`, { token: ann.token })).json.entries;
    expect(recordBefore.length).toBeGreaterThan(0);
    expect((await db(env, "SELECT role_analysis FROM users WHERE id = ?", ann.userId))[0].role_analysis).toBe(night.view.assistant_id);

    advance(HOUR);
    const at = now();
    expect((await call(env, "POST", `/admin/users/${ann.userId}/sign-out`, { token: ADMIN })).json).toEqual({ revoked: 2 });

    // The very next request and the very next tool call of every key the user made: 401, as for a credential the
    // core does not know. The device too, as before.
    expect(await answers(writer.key, reader.key)).toEqual(REFUSED);
    expect(await answers(writer.key, night.key)).toEqual(REFUSED);
    const [byDevice, byOwnDevice] = [await save(device.token), await call(env, "GET", "/v1/keys", { token: ann.token })];
    expect([byDevice.status, byDevice.json.error.code, byOwnDevice.status, byOwnDevice.json.error.code]).toEqual([401, "unauthorized", 401, "unauthorized"]);
    // The hash that lets a key in and the encrypted copy are out of the row, and the row stays. No hash is kept
    // aside of a key the operator signed out. The key its user revoked earlier keeps the moment it was revoked at
    // and the hash that was kept of it then.
    expect(await rows(ann.userId)).toEqual(
      annBefore.map((k: any) => ({ ...k, revoked_at: k.name === "Gone before" ? earlier : at, hash: 0, copy: 0, version: 0 })),
    );
    expect((await rows(ann.userId)).map((k: any) => [k.name === "Gone before", k.aside]).sort()).toEqual([[false, 0], [false, 0], [false, 0], [true, 1]]);
    expect(at).toBeGreaterThan(earlier);
    // Nothing is written into the record of a key's use by the sign-out, and nothing by the keys that were sent
    // again after it: the contract has no word for a revocation yet (spec#74), no other word is used in its place,
    // and a key the operator signed out leaves no line of having been tried (`tried_after_revoke`, core#250).
    expect(await lines()).toEqual(linesBefore);
    const words = (await db(env, "SELECT action FROM key_activity UNION SELECT action FROM key_activity_daily")).map((r: any) => r.action);
    expect(words.filter((w: string) => !["read", "analyze", "save", "mark", "edit", "clear_thread", "attach", "delete", "copy"].includes(w))).toEqual([]);
    // The key its user revoked before the sign-out is not touched by it: it is told that it was revoked, as it was
    // before the sign-out, and that is the one line written since.
    const goneAgain = await save(gone.key);
    expect([goneAgain.status, goneAgain.json.error.code]).toEqual([401, "key_revoked"]);
    expect(await db(env, "SELECT key_id, action, count FROM key_activity_daily WHERE action IN ('blocked', 'tried_after_revoke')")).toEqual([{ key_id: gone.id, action: "tried_after_revoke", count: 1 }]);
    expect(await lines()).toEqual([linesBefore[0], linesBefore[1] + 1]);
    // The assistant that stands for an analyzer key goes with its key, and the role it held falls back as for any
    // assistant that is disconnected. An assistant the user connected is not a key: it works as before.
    expect(await db(env, "SELECT revoked_at FROM assistants WHERE id IN (?, ?)", reader.view.assistant_id, night.view.assistant_id)).toEqual([{ revoked_at: at }, { revoked_at: at }]);
    expect((await db(env, "SELECT role_analysis FROM users WHERE id = ?", ann.userId))[0].role_analysis).toBe(worker);
    await refresh(env, helper); // an hour has passed: its access credential ran out, and is renewed as on any day
    expect((await call(env, "GET", "/v1/assistant/work", { token: helper.access })).status).toBe(200);
    expect((await db(env, "SELECT revoked_at FROM assistants WHERE id = ?", helper.assistantId))[0].revoked_at).toBeNull();
    // The legacy device: its row among the keys is marked revoked, as before.
    expect(await db(env, "SELECT id, revoked_at FROM keys WHERE user_id = ? AND device_id IS NOT NULL", ann.userId)).toEqual([{ id: device.deviceId, revoked_at: at }]);
    // The operator's own log says how many keys went.
    const audit = (await call(env, "GET", "/admin/audit", { token: ADMIN })).json.entries[0];
    expect([audit.action, audit.target, audit.detail]).toEqual(["user.sign_out", ann.userId, "ann@example.com; devices: 2; keys: 3"]);

    // Another account's keys and devices are not touched: they work, and their rows are what they were.
    expect(await answers(bobWriter.key, bobReader.key)).toEqual(WORKS);
    expect((await save(bobDevice.token)).status).toBe(201);
    expect(await rows(bob.userId)).toEqual(bobBefore);

    // The user signs in again: the revoked keys are listed as revoked with the record of their use, none can be
    // copied, none comes back, and a key made now works.
    const back = await signIn(env);
    const listed = (await keysOf(env, back)).keys;
    for (const k of [writer, reader, night]) {
      const shown = listed.find((x: any) => x.id === k.id);
      expect([k.view.name, shown.revoked_at, shown.can_copy]).toEqual([k.view.name, new Date(at).toISOString(), false]);
      expect((await call(env, "POST", `/v1/keys/${k.id}/copy`, { token: back.token })).status).toBe(409);
    }
    // The record of the key is what it was: sent again four times since, it left no line.
    expect((await call(env, "GET", `/v1/keys/${writer.id}/activity`, { token: back.token })).json.entries).toEqual(recordBefore);
    expect(await answers(writer.key, reader.key)).toEqual(REFUSED);
    const [newWriter, newReader] = [await make(back, "writer", "New clipper"), await make(back, "analyzer", "New reader")];
    expect(await answers(newWriter.key, newReader.key)).toEqual(WORKS);
    // Signed out once more: the keys made since go too, and what was revoked before is left at its own moment.
    advance(HOUR);
    expect((await call(env, "POST", `/admin/users/${ann.userId}/sign-out`, { token: ADMIN })).json).toEqual({ revoked: 1 });
    expect(await answers(newWriter.key, newReader.key)).toEqual(REFUSED);
    expect((await rows(ann.userId)).filter((k: any) => k.revoked_at === at).map((k: any) => k.id).sort()).toEqual([writer.id, reader.id, night.id].sort());
    expect((await call(env, "GET", "/admin/audit", { token: ADMIN })).json.entries[0].detail).toBe("ann@example.com; devices: 1; keys: 2");
    // An account with no key the user made: the entry is the one it always was.
    expect((await call(env, "POST", `/admin/users/${ann.userId}/sign-out`, { token: ADMIN })).json).toEqual({ revoked: 0 });
    expect((await call(env, "GET", "/admin/audit", { token: ADMIN })).json.entries[0].detail).toBe("ann@example.com; devices: 0");
  });

  it("K31 keys: suspending an account stops its keys and takes nothing from them; signing it out revokes them, and nothing brings them back", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const writer = await makeKey(env, ann, "writer");
    const reader = await makeKey(env, ann, "analyzer");
    let n = 0;
    const answers = async (w: string, r: string) => [
      (await call(env, "POST", "/v1/items", { token: w, body: { kind: "text", text: `Line ${++n}.` }, idem: idem() })).status,
      (await call(env, "GET", "/v1/items?state=today", { token: r })).status,
      (await rpc(env, r, "tools/call", { name: "list_items", arguments: { state: "today" } })).status,
    ];
    const rows = () => db(env, "SELECT id, revoked_at, key_hash IS NOT NULL AS hash FROM keys WHERE user_id = ? AND device_id IS NULL ORDER BY id", ann.userId);
    const live = await rows();
    expect(live.map((k: any) => [k.revoked_at, k.hash])).toEqual([[null, 1], [null, 1]]);

    // Suspended: refused at the next request, and nothing is revoked. Restored: the same keys work again.
    expect((await call(env, "POST", `/admin/users/${ann.userId}/suspend`, { token: ADMIN })).status).toBe(200);
    expect(await answers(writer.key, reader.key)).toEqual([401, 401, 401]);
    expect(await rows()).toEqual(live);
    expect((await db(env, "SELECT revoked_at FROM assistants WHERE id = ?", reader.view.assistant_id))[0].revoked_at).toBeNull();
    expect((await call(env, "POST", `/admin/users/${ann.userId}/restore`, { token: ADMIN })).status).toBe(200);
    expect(await answers(writer.key, reader.key)).toEqual([201, 200, 200]);

    // Signed out: refused at the next request, and revoked. Restoring an account that is not suspended and signing
    // in again change nothing of that.
    advance(HOUR);
    const at = now();
    expect((await call(env, "POST", `/admin/users/${ann.userId}/sign-out`, { token: ADMIN })).status).toBe(200);
    expect(await answers(writer.key, reader.key)).toEqual([401, 401, 401]);
    expect(await rows()).toEqual(live.map((k: any) => ({ ...k, revoked_at: at, hash: 0 })));
    expect((await call(env, "POST", `/admin/users/${ann.userId}/restore`, { token: ADMIN })).status).toBe(200);
    const back = await signIn(env);
    expect(await answers(writer.key, reader.key)).toEqual([401, 401, 401]);

    // Suspended first and signed out then, as when something went wrong: the keys are revoked all the same, the
    // role an analyzer key's assistant held falls back to where it falls for an account that is not suspended, and
    // restoring the account brings no key back.
    const [again, night] = [await makeKey(env, back, "writer", "Again"), await makeKey(env, back, "analyzer", "Night reader")];
    expect((await call(env, "PATCH", "/v1/settings", { token: back.token, body: { roles: { analysis: night.view.assistant_id } } })).status).toBe(200);
    const worker = (await db(env, "SELECT id FROM assistants WHERE user_id = ? AND built_in = 'worker' AND revoked_at IS NULL", ann.userId))[0]?.id ?? null;
    expect(worker).not.toBeNull();
    expect((await call(env, "POST", `/admin/users/${ann.userId}/suspend`, { token: ADMIN })).status).toBe(200);
    expect((await call(env, "POST", `/admin/users/${ann.userId}/sign-out`, { token: ADMIN })).json).toEqual({ revoked: 1 });
    expect((await db(env, "SELECT COUNT(*) AS n FROM keys WHERE user_id = ? AND device_id IS NULL AND (revoked_at IS NULL OR key_hash IS NOT NULL)", ann.userId))[0].n).toBe(0);
    expect((await db(env, "SELECT role_analysis FROM users WHERE id = ?", ann.userId))[0].role_analysis).toBe(worker);
    expect((await call(env, "POST", `/admin/users/${ann.userId}/restore`, { token: ADMIN })).status).toBe(200);
    expect(await answers(again.key, night.key)).toEqual([401, 401, 401]);
  });

  it("K31 keys: keys made while the operator's sign-out is under way are revoked with the rest, and their assistants with them", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bob = await signIn(env, "bob@example.com");
    // One account has keys already, the other has none.
    const early = [await makeKey(env, ann, "writer", "Early clipper"), await makeKey(env, ann, "analyzer", "Early reader")];
    for (const [user, had] of [[ann, early], [bob, []]] as [Session, MadeKey[]][]) {
      // Two more keys are made by a request that arrives while the sign-out is under way: after anything the
      // sign-out reads, and just before what it writes is handed to the database.
      const late: MadeKey[] = [];
      const meanwhile = watchedDb(env, async () => {
        late.push(await makeKey(env, user, "writer", "Late clipper"), await makeKey(env, user, "analyzer", "Late reader"));
      });
      advance(HOUR);
      const at = now();
      expect((await call(meanwhile.env, "POST", `/admin/users/${user.userId}/sign-out`, { token: ADMIN })).json).toEqual({ revoked: 1 });
      expect(late.map((k) => k.view.kind)).toEqual(["writer", "analyzer"]);
      // None of them works: a plain request and a tool call of each are refused.
      for (const k of [...had, ...late]) {
        const plain = await call(env, "POST", "/v1/items", { token: k.key, body: { kind: "text", text: `Line of ${k.id}.` }, idem: idem() });
        const byTool = await rpc(env, k.key, "tools/list");
        expect(`${k.view.name}: ${plain.status} ${byTool.status}`).toBe(`${k.view.name}: 401 401`);
      }
      // Every key the account has is revoked at that moment, with nothing of it left in its row, and no assistant
      // that stands for a key of the account is left working.
      const rows = await db(env, "SELECT name, revoked_at, key_hash IS NOT NULL AS hash, cipher IS NOT NULL AS copy FROM keys WHERE user_id = ? AND device_id IS NULL ORDER BY name", user.userId);
      expect(rows).toEqual([...had, ...late].map((k) => ({ name: k.view.name, revoked_at: at, hash: 0, copy: 0 })).sort((x, y) => (x.name < y.name ? -1 : 1)));
      const assistants = await db(env, "SELECT a.name, a.revoked_at FROM assistants a JOIN keys k ON k.assistant_id = a.id WHERE k.user_id = ? ORDER BY a.name", user.userId);
      expect(assistants).toEqual([...had, ...late].filter((k) => k.view.kind === "analyzer").map((k) => ({ name: k.view.name, revoked_at: at })).sort((x, y) => (x.name < y.name ? -1 : 1)));
      // The operator's log counts what was revoked, the keys made meanwhile included.
      const audit = (await call(env, "GET", "/admin/audit", { token: ADMIN })).json.entries[0];
      expect([audit.action, audit.target, audit.detail]).toEqual(["user.sign_out", user.userId, `${user.email}; devices: 1; keys: ${had.length + late.length}`]);
    }
  });

  it("K31 keys: a request for a key that was let in before its device was signed out, and writes after, makes no key", async () => {
    const env = makeEnv();
    for (const kind of ["writer", "analyzer"] as const) {
      for (const how of ["by the operator", "by the user", "not at all"] as const) {
        const user = await signIn(env, `${kind}.${how.replace(/ /g, ".")}@example.com`);
        const other = how === "by the user" ? await connectDevice(env, user, "manage") : null;
        // The request is let in; then, just before what it writes is handed to the database, its device is revoked.
        const meanwhile = watchedDb(env, async () => {
          if (how === "by the operator") expect((await call(env, "POST", `/admin/users/${user.userId}/sign-out`, { token: ADMIN })).json).toEqual({ revoked: 1 });
          if (how === "by the user") expect((await call(env, "DELETE", `/v1/devices/${user.deviceId}`, { token: other!.token })).status).toBe(204);
        });
        const made = await call(meanwhile.env, "POST", "/v1/keys", { token: user.token, body: { kind, name: "In flight" } });
        const keys = await db(env, "SELECT name FROM keys WHERE user_id = ? AND device_id IS NULL", user.userId);
        const assistants = await db(env, "SELECT name FROM assistants WHERE user_id = ? AND built_in IS NULL", user.userId);
        const left = `${made.status}, key in the answer: ${typeof made.json?.key === "string"}, keys: ${keys.length}, assistants: ${assistants.length}`;
        // Signed out meanwhile: 401, and neither a key nor an assistant is left. Not signed out: the key is made.
        expect(`${kind}, ${how}: ${left}`).toBe(
          `${kind}, ${how}: ` + (how === "not at all" ? `201, key in the answer: true, keys: 1, assistants: ${kind === "analyzer" ? 1 : 0}` : "401, key in the answer: false, keys: 0, assistants: 0"),
        );
      }
    }
  });

  it("K31 keys: signed out by the operator, a key and its assistant are left as when the user revokes the key: what the assistant held goes back, its roles fall back, what waited for it goes to whoever analyses now", async () => {
    const env = makeEnv();
    /** An account with an analyzer key that holds every role, work it has claimed and work that waits for it; then its keys are revoked. */
    const after = async (email: string, how: "by the user" | "by the operator") => {
      const user = await signIn(env, email);
      const reader = await makeKey(env, user, "analyzer", "Night reader");
      const writer = await makeKey(env, user, "writer");
      const theirs = reader.view.assistant_id;
      expect((await call(env, "PATCH", "/v1/settings", { token: user.token, body: { roles: { analysis: theirs, digest: theirs, deep_read: theirs, deep_dive: theirs } } })).status).toBe(200);
      await saveText(env, user.token, `The text of ${email} that is claimed.`, "Claimed");
      await coreTriage(env);
      expect((await claim(env, reader.key, "analysis")).work).toHaveLength(1);
      await saveText(env, user.token, `The text of ${email} that waits.`, "Waiting");
      await coreTriage(env);
      await call(env, "GET", "/v1/devices/me", { token: user.token });
      const worker = (await db(env, "SELECT id FROM assistants WHERE user_id = ? AND built_in = 'worker'", user.userId))[0].id;
      const who = (id: string | null) => (id === null ? null : id === theirs ? "the key's assistant" : id === worker ? "the built-in assistant" : "another");
      const picture = async () => ({
        roles: (await db(env, "SELECT role_analysis, role_digest, role_deep_read, role_deep_dive FROM users WHERE id = ?", user.userId)).map((r: any) => Object.values(r).map((id) => who(id as string | null))),
        assistant: (await db(env, "SELECT revoked_at IS NOT NULL AS revoked FROM assistants WHERE id = ?", theirs))[0].revoked,
        claims: (await db(env, "SELECT status FROM claims WHERE user_id = ? ORDER BY status", user.userId)).map((r: any) => r.status),
        items: (await db(env, "SELECT title, claim_id IS NOT NULL AS claimed, dispatch_to FROM items WHERE user_id = ? ORDER BY created_at", user.userId)).map((r: any) => [r.title, r.claimed, who(r.dispatch_to)]),
        keys: await db(env, "SELECT kind, revoked_at IS NOT NULL AS revoked, key_hash IS NOT NULL AS hash FROM keys WHERE user_id = ? ORDER BY kind", user.userId),
      });
      const before = await picture();
      if (how === "by the user") {
        for (const k of [reader, writer]) expect((await call(env, "DELETE", `/v1/keys/${k.id}`, { token: user.token })).status).toBe(204);
      } else {
        expect((await call(env, "POST", `/admin/users/${user.userId}/sign-out`, { token: ADMIN })).status).toBe(200);
      }
      return { before, after: await picture() };
    };
    const byUser = await after("ann@example.com", "by the user");
    const byOperator = await after("bob@example.com", "by the operator");
    // What there was to lose: every role, a claim that holds an item, an item that waits for the key's assistant.
    expect(byUser.before).toEqual({
      roles: [["the key's assistant", "the key's assistant", "the key's assistant", "the key's assistant"]],
      assistant: 0,
      claims: ["active"],
      items: [["Claimed", 1, "the key's assistant"], ["Waiting", 0, "the key's assistant"]],
      keys: [{ kind: "analyzer", revoked: 0, hash: 1 }, { kind: "writer", revoked: 0, hash: 1 }],
    });
    expect(byOperator.before).toEqual(byUser.before);
    expect(byUser.after).toEqual({
      roles: [["the built-in assistant", "the built-in assistant", null, null]],
      assistant: 1,
      claims: ["released"],
      items: [["Claimed", 0, "the built-in assistant"], ["Waiting", 0, "the built-in assistant"]],
      keys: [{ kind: "analyzer", revoked: 1, hash: 0 }, { kind: "writer", revoked: 1, hash: 0 }],
    });
    expect(byOperator.after).toEqual(byUser.after);
  });

  it("K31 keys: whether a bearer value is a key is asked of the table of keys for every value, whatever it begins with", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const helper = await connectAssistant(env, ann, { name: "Helper", kind: "scheduled", steps: ["analysis"] });
    const [writer, reader] = [await makeKey(env, ann, "writer"), await makeKey(env, ann, "analyzer")];
    const asked = async (token: string, method: string, path: string) => {
      const watched = watchedDb(env);
      const r = await call(watched.env, method, path, { token });
      return `${r.status}, the keys asked: ${watched.seen.some((sql) => /FROM keys WHERE key_hash = \?/.test(sql))}`;
    };
    // A key, a device's credential, an assistant's credential, a value that is nothing: each is looked up among the
    // keys, and what is found there, or not, decides.
    expect(await asked(writer.key, "GET", "/v1/devices/me")).toBe("403, the keys asked: true");
    expect(await asked(reader.key, "GET", "/v1/items?state=today")).toBe("200, the keys asked: true");
    expect(await asked(ann.token, "GET", "/v1/items?state=today")).toBe("200, the keys asked: true");
    expect(await asked(helper.access, "GET", "/v1/assistant/work")).toBe("200, the keys asked: true");
    expect(await asked("made-up-value-that-is-no-credential", "GET", "/v1/items?state=today")).toBe("401, the keys asked: true");
    expect(await asked(helper.access, "POST", "/mcp")).toMatch(/, the keys asked: true$/);
    // An assistant's own credential is not found among the keys and stays what it was: it does an assistant's
    // work and is no device; an analyzer key is found there and reads the items.
    expect((await call(env, "GET", "/v1/items?state=today", { token: helper.access })).status).toBe(401);
    expect((await db(env, "SELECT COUNT(*) AS n FROM keys WHERE key_hash IS NOT NULL"))[0].n).toBe(2);
  });

  it("K31 keys: each thing that makes a key not work refuses on its own", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const works = async (key: string) => (await call(env, "POST", "/v1/items", { token: key, body: { kind: "text", text: "x" + idem() }, idem: idem() })).status;

    // The moment of the revoke alone, with the hash still in the row (a write that went in by half).
    const a = await makeKey(env, ann, "writer", "A");
    await db(env, "UPDATE keys SET revoked_at = ? WHERE id = ?", Date.now(), a.id);
    expect(await works(a.key)).toBe(401);

    // The kind is the one in the row and the one the key says of itself: a row turned into an analyzer key does not
    // make the writer key that was handed out one.
    const b = await makeKey(env, ann, "writer", "B");
    expect(await works(b.key)).toBe(201);
    await db(env, "UPDATE keys SET kind = 'analyzer' WHERE id = ?", b.id);
    expect(await works(b.key)).toBe(401);
    expect((await call(env, "GET", "/v1/items?state=today", { token: b.key })).status).toBe(401);
    // And the other way: an analyzer key whose row says writer is not taken as a writer key either.
    const b2 = await makeKey(env, ann, "analyzer", "B2");
    expect(await works(b2.key)).toBe(201);
    await db(env, "UPDATE keys SET kind = 'writer' WHERE id = ?", b2.id);
    expect(await works(b2.key)).toBe(401);
    expect((await rpc(env, b2.key, "tools/list")).status).toBe(401);

    // The account is suspended.
    const c = await makeKey(env, ann, "writer", "C");
    const d = await makeKey(env, ann, "analyzer", "D");
    expect(await works(c.key)).toBe(201);
    await db(env, "UPDATE users SET suspended_at = ? WHERE id = ?", Date.now(), ann.userId);
    expect(await works(c.key)).toBe(401);
    expect((await rpc(env, d.key, "tools/list")).status).toBe(401);
    await db(env, "UPDATE users SET suspended_at = NULL WHERE id = ?", ann.userId);
    expect(await works(c.key)).toBe(201);

    // The assistant an analyzer key stands for is gone.
    expect((await call(env, "GET", "/v1/items?state=today", { token: d.key })).status).toBe(200);
    await db(env, "UPDATE assistants SET revoked_at = ? WHERE id = ?", Date.now(), d.view.assistant_id);
    expect((await call(env, "GET", "/v1/items?state=today", { token: d.key })).status).toBe(401);

    // A value that only looks like a key, and a key with one character changed.
    const e = await makeKey(env, ann, "writer", "E");
    const last = e.key.slice(-1) === "A" ? "B" : "A";
    expect(await works(e.key.slice(0, -1) + last)).toBe(401);
    expect(await works(e.key.slice(0, 3) + "x".repeat(43))).toBe(401);
    expect(await works(e.key)).toBe(201);
  });

  it("K31 keys: a key is its user's alone", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bob = await signIn(env, "bob@example.com");
    const annItem = await saveText(env, ann.token, "Ann's own.");
    const bobKey = await makeKey(env, bob, "analyzer", "Bob's reader");
    const annKey = await makeKey(env, ann, "writer", "Ann's clipper");
    // Bob's key reads Bob's account, in which Ann's item is not.
    expect((await call(env, "GET", `/v1/items/${annItem}`, { token: bobKey.key })).status).toBe(404);
    expect((await call(env, "GET", "/v1/items?state=today", { token: bobKey.key })).json.items).toEqual([]);
    expect((await call(env, "GET", `/v1/assistant/items/${annItem}/context?for=deep_dive`, { token: bobKey.key })).status).toBe(404);
    // Bob's device does not see Ann's key, and cannot rename, revoke, copy it or read its record.
    expect((await keysOf(env, bob)).keys.map((k: any) => k.id)).toEqual([bobKey.id]);
    const on = copyOn();
    for (const [method, path, body] of [
      ["PATCH", `/v1/keys/${annKey.id}`, { name: "Mine now" }],
      ["DELETE", `/v1/keys/${annKey.id}`, undefined],
      ["POST", `/v1/keys/${annKey.id}/copy`, undefined],
      ["GET", `/v1/keys/${annKey.id}/activity`, undefined],
      ["DELETE", `/v1/keys/${annKey.id}/activity`, undefined],
      ["DELETE", `/v1/keys/${annKey.id}/activity/kal_x`, undefined],
      ["PATCH", `/v1/devices/${annKey.id}`, { name: "Mine now" }],
      ["DELETE", `/v1/devices/${annKey.id}`, undefined],
    ] as [string, string, unknown][]) {
      const r = await call(on, method, path, { token: bob.token, ...(body ? { body } : {}) });
      expect(`${method} ${path} ${r.status}`).toBe(`${method} ${path} 404`);
    }
    expect((await call(env, "POST", "/v1/items", { token: annKey.key, body: { kind: "text", text: "Still Ann's." }, idem: idem() })).status).toBe(201);
    expect((await keysOf(env, ann)).keys[0]).toMatchObject({ id: annKey.id, name: "Ann's clipper", revoked_at: null });
  });
});

// ---------------------------------------------------------------- making, naming, counting

describe("K29 keys: making a key", () => {
  it("K29 keys: the answer of making one is the one time the key is given; the list shows a mask", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const made = await call(env, "POST", "/v1/keys", { token: ann.token, body: { kind: "writer", name: "  Clipper  " } });
    expect(made.status).toBe(201);
    expect(made.headers.get("cache-control")).toBe("no-store");
    const key: string = made.json.key;
    expect(key).toMatch(/^kw_[A-Za-z0-9_-]{43}$/);
    expect(made.json).toEqual({
      id: expect.stringMatching(/^key_/),
      name: "Clipper",
      kind: "writer",
      masked: `${key.slice(0, 7)}…${key.slice(-4)}`,
      source: "key",
      created_at: "2026-11-24T04:00:00.000Z",
      last_used_at: null,
      last_used_by: null,
      last_action: null,
      can_copy: false,
      assistant_id: null,
      expired: false,
      revoked_at: null,
      key,
    });
    advance(1000);
    const analyzer = await makeKey(env, ann, "analyzer");
    expect(analyzer.key).toMatch(/^ka_[A-Za-z0-9_-]{43}$/);
    const listed = await keysOf(env, ann);
    expect(listed.switches).toEqual({ key_copy: false, analyzer_key_delete: false, key_delete_keeps_title: false });
    expect(listed.keys.map((k: any) => [k.name, k.kind, k.can_copy, "key" in k])).toEqual([["Reader", "analyzer", false, false], ["Clipper", "writer", false, false]]);
    expect(JSON.stringify(listed)).not.toContain(key.slice(8, 30));
    expect((await keysOf(makeEnv({ ANALYZER_KEY_DELETE: "on", KEY_DELETE_KEEPS_TITLE: "1" } as Partial<Env>), ann)).switches).toEqual({ key_copy: false, analyzer_key_delete: true, key_delete_keeps_title: true });
    // The key is in no column: only its hash, its first characters and its last four.
    const [row] = await db(env, "SELECT * FROM keys WHERE kind = 'writer'");
    expect(Object.entries(row).filter(([, v]) => typeof v === "string" && (v.includes(key) || v.includes(key.slice(3)))).map(([k]) => k)).toEqual([]);
    expect([row.head, row.tail, row.cipher, row.cipher_version]).toEqual([key.slice(0, 7), key.slice(-4), null, null]);
    expect(row.key_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("K29 keys: a name of at most 40 characters; an analyzer key is an assistant under its name", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const make = (body: unknown) => call(env, "POST", "/v1/keys", { token: ann.token, body });
    expect((await make({ kind: "writer", name: "名".repeat(40) })).status).toBe(201);
    expect((await make({ kind: "writer", name: "名".repeat(41) })).status).toBe(400);
    expect((await make({ kind: "writer", name: "   " })).status).toBe(400);
    expect((await make({ kind: "writer" })).status).toBe(400);
    expect((await make({ kind: "manager", name: "x" })).status).toBe(400);
    expect((await make({ kind: "writer", name: "x", tier: "manage" })).status).toBe(400);

    const reader = await makeKey(env, ann, "analyzer", "读书助手");
    const assistants = async () => (await call(env, "GET", "/v1/assistants", { token: ann.token })).json.assistants.filter((a: any) => !a.built_in);
    expect(await assistants()).toEqual([
      expect.objectContaining({ id: reader.view.assistant_id, name: "读书助手", kind: "scheduled", steps: ["analysis", "digest", "deep_read", "deep_dive"], key_id: reader.id, fixed_credential: false, client_name: null, status: "in_use" }),
    ]);
    // Renamed on the keys page, among the devices or among the assistants: one name, held to the limit of a key's.
    const renamed = await call(env, "PATCH", `/v1/keys/${reader.id}`, { token: ann.token, body: { name: "夜读" } });
    expect([renamed.status, renamed.json.name]).toEqual([200, "夜读"]);
    expect((await assistants())[0].name).toBe("夜读");
    expect((await call(env, "PATCH", `/v1/keys/${reader.id}`, { token: ann.token, body: { name: "名".repeat(41) } })).status).toBe(400);
    expect((await call(env, "PATCH", `/v1/assistants/${reader.view.assistant_id}`, { token: ann.token, body: { name: "名".repeat(41) } })).status).toBe(400);
    expect((await call(env, "PATCH", `/v1/assistants/${reader.view.assistant_id}`, { token: ann.token, body: { name: "From the assistants" } })).json).toMatchObject({ name: "From the assistants", key_id: reader.id });
    expect((await call(env, "PATCH", `/v1/devices/${reader.view.assistant_id}`, { token: ann.token, body: { name: "From the devices" } })).json).toMatchObject({ name: "From the devices", key_id: reader.id });
    expect((await keysOf(env, ann)).keys.find((k: any) => k.id === reader.id).name).toBe("From the devices");
    // What an analyzer key may do is fixed: its steps are not changed one by one, and it has no tier.
    expect((await call(env, "PATCH", `/v1/assistants/${reader.view.assistant_id}`, { token: ann.token, body: { steps: ["analysis"] } })).status).toBe(400);
    expect((await call(env, "PATCH", `/v1/assistants/${reader.view.assistant_id}`, { token: ann.token, body: { steps: ["deep_dive", "analysis", "digest", "deep_read"] } })).status).toBe(200);
    expect((await call(env, "PATCH", `/v1/devices/${reader.view.assistant_id}`, { token: ann.token, body: { tier: "manage" } })).status).toBe(400);
    // A writer key among the devices: renamed there too, and its kind stays.
    const writer = await makeKey(env, ann, "writer", "Clip");
    expect((await call(env, "PATCH", `/v1/devices/${writer.id}`, { token: ann.token, body: { name: "Clip two" } })).json).toMatchObject({ id: writer.id, name: "Clip two", tier: "save", key_id: writer.id });
    for (const tier of ["read", "manage"]) expect((await call(env, "PATCH", `/v1/devices/${writer.id}`, { token: ann.token, body: { tier } })).status).toBe(400);
    expect((await call(env, "PATCH", `/v1/devices/${writer.id}`, { token: ann.token, body: { name: "名".repeat(41) } })).status).toBe(400);
    expect((await call(env, "GET", "/v1/items?state=today", { token: writer.key })).status).toBe(403);
    // Two keys may have one name; the assistants behind them are told apart.
    const twin = await makeKey(env, ann, "analyzer", "From the devices");
    expect((await assistants()).map((a: any) => a.name)).toEqual(["From the devices", "From the devices"]);
    expect((await db(env, "SELECT name FROM assistants WHERE id = ?", twin.view.assistant_id))[0].name).toBe(`From the devices · ${twin.id.slice(-6)}`);
  });

  it("K29 keys: at most 20 are made in a day and 100 work at a time; a device listed as a key counts", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    await connectDevice(env, ann, "save");
    const make = (n: number) => call(env, "POST", "/v1/keys", { token: ann.token, body: { kind: "writer", name: `Key ${n}` } });
    let n = 0;
    for (let i = 0; i < 20; i++) expect((await make(++n)).status).toBe(201);
    const over = await make(999);
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    // 99 keys and the one device: a hundred.
    for (let day = 0; day < 4; day++) {
      advance(DAY);
      await call(env, "GET", "/v1/devices/me", { token: ann.token });
      for (let i = 0; i < 20 && n < 99; i++) expect((await make(++n)).status).toBe(201);
    }
    expect(n).toBe(99);
    advance(DAY);
    const full = await make(1000);
    expect([full.status, full.json.error.code]).toEqual([409, "conflict"]);
    // Revoking one makes room for one.
    const first = (await keysOf(env, ann)).keys.find((k: any) => k.name === "Key 1");
    await call(env, "DELETE", `/v1/keys/${first.id}`, { token: ann.token });
    expect((await make(1001)).status).toBe(201);
    expect((await make(1002)).status).toBe(409);
  });
});

// ---------------------------------------------------------------- the copy of a key

describe("K32 keys: the copy of a key, behind its switch", () => {
  it("K32 keys: with the switch off there is no copy: none is kept, and copying answers 409 and is not counted", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const made = await makeKey(env, ann, "writer");
    expect(made.view.can_copy).toBe(false);
    for (let i = 0; i < 40; i++) {
      const r = await call(env, "POST", `/v1/keys/${made.id}/copy`, { token: ann.token });
      expect([r.status, r.json.error.code]).toEqual([409, "conflict"]);
    }
    expect(await db(env, "SELECT key FROM rate_limits WHERE key LIKE 'key-copy:%'")).toEqual([]);
    expect(await db(env, "SELECT cipher, cipher_version FROM keys")).toEqual([{ cipher: null, cipher_version: null }]);
    // The switch written on without a master key to encrypt with is off.
    const noMaster = makeEnv({ KEY_COPY: "1" } as Partial<Env>);
    expect((await keysOf(noMaster, ann)).switches.key_copy).toBe(false);
    expect((await call(noMaster, "POST", `/v1/keys/${made.id}/copy`, { token: ann.token })).status).toBe(409);
    expect("key" in (await call(noMaster, "POST", "/v1/keys", { token: ann.token, body: { kind: "writer", name: "Second" } })).json).toBe(true);
  });

  it("K32 keys: with the switch on a manage device copies a key: not cached, 30 times an hour for an account, the 31st answers 429", async () => {
    const env = copyOn();
    const ann = await signIn(env);
    const made = await call(env, "POST", "/v1/keys", { token: ann.token, body: { kind: "analyzer", name: "Reader" } });
    expect(made.status).toBe(201);
    // While a copy is kept, the answer of making the key does not carry it: it is fetched when it is wanted.
    expect("key" in made.json).toBe(false);
    expect(made.json.can_copy).toBe(true);
    expect((await keysOf(env, ann)).switches.key_copy).toBe(true);

    const copy = await call(env, "POST", `/v1/keys/${made.json.id}/copy`, { token: ann.token });
    expect(copy.status).toBe(200);
    expect(copy.headers.get("cache-control")).toBe("no-store");
    expect(Object.keys(copy.json)).toEqual(["key"]);
    const key: string = copy.json.key;
    expect(key).toMatch(/^ka_[A-Za-z0-9_-]{43}$/);
    expect(`${key.slice(0, 7)}…${key.slice(-4)}`).toBe(made.json.masked);
    // It is the key: it works.
    expect((await call(env, "GET", "/v1/items?state=today", { token: key })).status).toBe(200);

    // Only a manage device: not a read device, not a save device, not a key, not the key itself.
    const reader = await connectDevice(env, ann, "read");
    const saver = await connectDevice(env, ann, "save");
    for (const token of [reader.token, saver.token, key]) expect((await call(env, "POST", `/v1/keys/${made.json.id}/copy`, { token })).status).toBe(403);
    expect((await call(env, "POST", `/v1/keys/${made.json.id}/copy`)).status).toBe(401);

    // 30 an hour for the account, over all its keys and devices; the refused ones above were not counted.
    const other = await call(env, "POST", "/v1/keys", { token: ann.token, body: { kind: "writer", name: "Clipper" } });
    const second = await connectDevice(env, ann, "manage");
    for (let i = 2; i <= 30; i++) {
      const r = await call(env, "POST", `/v1/keys/${i % 2 ? made.json.id : other.json.id}/copy`, { token: i % 3 ? ann.token : second.token });
      expect(`${i}: ${r.status}`).toBe(`${i}: 200`);
    }
    const over = await call(env, "POST", `/v1/keys/${made.json.id}/copy`, { token: ann.token });
    expect([over.status, over.json.error.code]).toEqual([429, "rate_limited"]);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(over.text).not.toContain(key.slice(8, 30));
    expect((await call(env, "POST", `/v1/keys/${other.json.id}/copy`, { token: second.token })).status).toBe(429);
    advance(HOUR);
    expect((await call(env, "POST", `/v1/keys/${made.json.id}/copy`, { token: ann.token })).status).toBe(200);

    // What cannot be copied: a key that was revoked, a device listed as a key, a key that is not there.
    const [kept] = await db(env, "SELECT cipher, cipher_version FROM keys WHERE id = ?", other.json.id);
    expect(kept.cipher).toMatch(/^[A-Za-z0-9_-]{90,}$/);
    await call(env, "DELETE", `/v1/keys/${other.json.id}`, { token: ann.token });
    // The revoke took the copy and the hash out of the row.
    expect(await db(env, "SELECT cipher, cipher_version, key_hash FROM keys WHERE id = ?", other.json.id)).toEqual([{ cipher: null, cipher_version: null, key_hash: null }]);
    expect((await call(env, "POST", `/v1/keys/${other.json.id}/copy`, { token: ann.token })).status).toBe(409);
    // Revoked is enough on its own: also with a copy still in the row (a write that went in by half), nothing is given.
    await db(env, "UPDATE keys SET cipher = ?, cipher_version = ? WHERE id = ?", kept.cipher, kept.cipher_version, other.json.id);
    const half = await call(env, "POST", `/v1/keys/${other.json.id}/copy`, { token: ann.token });
    expect([half.status, "key" in half.json]).toEqual([409, false]);
    expect((await call(env, "POST", `/v1/keys/${saver.deviceId}/copy`, { token: ann.token })).status).toBe(409);
    expect((await call(env, "POST", "/v1/keys/key_nope/copy", { token: ann.token })).status).toBe(404);
  });

  it("K32 keys: the copy is encrypted under the master key and bound to its key; the key and the master key are in no column", async () => {
    const master = masterKey();
    const env = makeEnv({ KEY_COPY: "1", KEY_MASTER_KEYS: `1:${master}` } as Partial<Env>);
    const ann = await signIn(env);
    const made = (await call(env, "POST", "/v1/keys", { token: ann.token, body: { kind: "writer", name: "Clipper" } })).json;
    const key: string = (await call(env, "POST", `/v1/keys/${made.id}/copy`, { token: ann.token })).json.key;
    // Every text of every row of every table: neither the key nor the master key is in one.
    const tables = (await db(env, "SELECT name FROM sqlite_master WHERE type = 'table'")).map((t) => t.name as string).filter((t) => !/^(sqlite_|_cf_|d1_)/i.test(t));
    expect(tables).toContain("keys");
    const found: string[] = [];
    for (const table of tables) {
      for (const row of await db(env, `SELECT * FROM "${table}"`)) {
        for (const [column, value] of Object.entries(row)) {
          if (typeof value !== "string") continue;
          if (value.includes(key) || value.includes(key.slice(3)) || value.includes(master)) found.push(`${table}.${column}`);
        }
      }
    }
    expect(found).toEqual([]);
    const [row] = await db(env, "SELECT * FROM keys");
    expect(row.cipher_version).toBe(1);
    expect(row.cipher).toMatch(/^[A-Za-z0-9_-]{90,}$/);
    // Two copies of two keys are two ciphertexts, and a ciphertext moved to another row does not open there.
    const twin = (await call(env, "POST", "/v1/keys", { token: ann.token, body: { kind: "writer", name: "Twin" } })).json;
    await db(env, "UPDATE keys SET cipher = ? WHERE id = ?", row.cipher, twin.id);
    expect((await call(env, "POST", `/v1/keys/${twin.id}/copy`, { token: ann.token })).status).toBe(409);
    // Another master key opens nothing.
    const stranger = makeEnv({ KEY_COPY: "1", KEY_MASTER_KEYS: `1:${masterKey()}` } as Partial<Env>);
    expect(await openKey(stranger, row as any)).toBeNull();
    expect((await call(stranger, "POST", `/v1/keys/${made.id}/copy`, { token: ann.token })).status).toBe(409);
    expect(await openKey(env, row as any)).toBe(key);
    // The same key sealed twice is two ciphertexts.
    const again = await sealKey(env, row.id as string, row.user_id as string, key);
    expect(again!.cipher).not.toBe(row.cipher);
  });

  it("K32 keys: switched off, every copy is removed and the keys go on working; switched on again, the old keys have none", async () => {
    const master = `1:${masterKey()}`;
    const on = makeEnv({ KEY_COPY: "1", KEY_MASTER_KEYS: master } as Partial<Env>);
    const off = makeEnv({ KEY_MASTER_KEYS: master } as Partial<Env>);
    const ann = await signIn(on);
    const made = (await call(on, "POST", "/v1/keys", { token: ann.token, body: { kind: "writer", name: "Clipper" } })).json;
    const key: string = (await call(on, "POST", `/v1/keys/${made.id}/copy`, { token: ann.token })).json.key;
    expect((await db(on, "SELECT COUNT(*) AS n FROM keys WHERE cipher IS NOT NULL"))[0].n).toBe(1);

    expect([keyCopyWarning(on), keyCopyWarning(off), keyCopyWarning(makeEnv())]).toEqual([null, null, null]);

    const listed = await keysOf(off, ann);
    expect(listed.switches.key_copy).toBe(false);
    expect(listed.keys[0].can_copy).toBe(false);
    expect(await db(off, "SELECT cipher, cipher_version FROM keys")).toEqual([{ cipher: null, cipher_version: null }]);
    expect((await call(off, "POST", `/v1/keys/${made.id}/copy`, { token: ann.token })).status).toBe(409);
    expect((await call(off, "POST", "/v1/items", { token: key, body: { kind: "text", text: "Still works." }, idem: idem() })).status).toBe(201);

    // On again: a key made before has no copy and gets none; one made now has.
    expect((await keysOf(on, ann)).keys[0].can_copy).toBe(false);
    expect((await call(on, "POST", `/v1/keys/${made.id}/copy`, { token: ann.token })).status).toBe(409);
    const fresh = (await call(on, "POST", "/v1/keys", { token: ann.token, body: { kind: "writer", name: "Fresh" } })).json;
    expect(fresh.can_copy).toBe(true);
    // The hourly job removes them as well, when nobody opened the keys page in between.
    const { runHourly } = await import("../src/cron");
    await runHourly(off);
    expect((await db(off, "SELECT COUNT(*) AS n FROM keys WHERE cipher IS NOT NULL"))[0].n).toBe(0);
  });

  it("K32 keys: the master key can be changed: copies are encrypted again under the new one, then the old one is taken out", async () => {
    const [one, two] = [masterKey(), masterKey()];
    const first = makeEnv({ KEY_COPY: "1", KEY_MASTER_KEYS: `1:${one}` } as Partial<Env>);
    const both = makeEnv({ KEY_COPY: "1", KEY_MASTER_KEYS: `1:${one},2:${two}` } as Partial<Env>);
    const second = makeEnv({ KEY_COPY: "1", KEY_MASTER_KEYS: `2:${two}` } as Partial<Env>);
    const ann = await signIn(first);
    const made = (await call(first, "POST", "/v1/keys", { token: ann.token, body: { kind: "writer", name: "Clipper" } })).json;
    const key: string = (await call(first, "POST", `/v1/keys/${made.id}/copy`, { token: ann.token })).json.key;
    // Both configured: the copy still opens, and the hourly step moves it to the newest.
    expect((await call(both, "POST", `/v1/keys/${made.id}/copy`, { token: ann.token })).json.key).toBe(key);
    expect(await reencryptKeyCopies(both)).toEqual({ done: 1, left: 0 });
    expect((await db(both, "SELECT cipher_version FROM keys"))[0].cipher_version).toBe(2);
    expect(await reencryptKeyCopies(both)).toEqual({ done: 0, left: 0 });
    expect((await call(second, "POST", `/v1/keys/${made.id}/copy`, { token: ann.token })).json.key).toBe(key);
    // A copy under a version that is no longer configured cannot be opened, and is left as it is.
    expect((await call(first, "POST", `/v1/keys/${made.id}/copy`, { token: ann.token })).status).toBe(409);
    expect(await reencryptKeyCopies(first)).toEqual({ done: 0, left: 1 });
    // An entry that is not a version and 32 bytes is not used: the switch is then off.
    for (const bad of ["1:short", "x:" + one, one, "0:" + one]) expect(switchOn(makeEnv({ KEY_COPY: "1", KEY_MASTER_KEYS: bad } as Partial<Env>), "key_copy")).toBe(false);
  });
});

describe("K32 keys: an answer that carries a key says itself that it is not to be stored", () => {
  it("K32 keys: the answers of making and of copying a key carry `no-store` of their own, apart from the host's default for every answer", async () => {
    const { copyKey, createKey } = await import("../src/handlers/keys");
    const env = copyOn();
    const plain = makeEnv();
    const ann = await signIn(env);
    const [user] = await db(env, "SELECT * FROM users WHERE id = ?", ann.userId);
    const [device] = await db(env, "SELECT * FROM devices WHERE id = ?", ann.deviceId);
    const cx = (e: Env, operationId: string, more: object) =>
      ({ env: e, op: CONTRACT.operations.find((o) => o.operationId === operationId)!, lang: "en", origin: "https://core.test", user, device, path: {}, query: {}, body: {}, ...more }) as any;
    // The handlers as the router calls them, before the host adds anything to their answer.
    const made = (await createKey(cx(plain, "createKey", { body: { kind: "writer", name: "Clipper" } }))) as any;
    expect([made.status, typeof made.body.key, made.headers]).toEqual([201, "string", { "cache-control": "no-store" }]);
    const kept = (await createKey(cx(env, "createKey", { body: { kind: "writer", name: "Kept" } }))) as any;
    expect([kept.status, "key" in kept.body, kept.headers]).toEqual([201, false, { "cache-control": "no-store" }]);
    const copied = (await copyKey(cx(env, "copyKey", { path: { id: kept.body.id } }))) as any;
    expect([copied.status, Object.keys(copied.body), copied.headers]).toEqual([200, ["key"], { "cache-control": "no-store" }]);
  });
});

// ---------------------------------------------------------------- nothing of a key in the log

describe("K32 keys: the log", () => {
  it("K32 keys: neither a key nor the master key is written to the log, whatever is done with a key", async () => {
    const lines: string[] = [];
    for (const level of ["log", "warn", "error", "info", "debug"] as const) vi.spyOn(console, level).mockImplementation((...words: unknown[]) => void lines.push(words.map(String).join(" ")));
    const master = masterKey();
    const env = makeEnv({ KEY_COPY: "1", KEY_MASTER_KEYS: `1:${master},bad-entry`, ANALYZER_KEY_DELETE: "1" } as Partial<Env>);
    const off = makeEnv({ KEY_MASTER_KEYS: `1:${master}` } as Partial<Env>);
    const ann = await signIn(env);
    const made = (await call(env, "POST", "/v1/keys", { token: ann.token, body: { kind: "analyzer", name: "Reader" } })).json;
    const key: string = (await call(env, "POST", `/v1/keys/${made.id}/copy`, { token: ann.token })).json.key;
    const writer = await makeKey(off, ann, "writer");
    const texts = [key, writer.key];

    // Used, refused, wrong, on both ways in; a request that fails; a copy over the limit; a revoke; the hourly job.
    const id = await saveText(env, ann.token, "An item.");
    await call(env, "GET", "/v1/items?state=today", { token: key });
    await call(env, "GET", "/v1/keys", { token: key }); // 403
    await call(env, "GET", "/v1/items/itm_nope", { token: key }); // 404
    await call(env, "POST", "/v1/items", { token: writer.key, body: { kind: "nonsense" }, idem: idem() }); // 400
    await call(env, "GET", `/v1/items/${id}`, { token: writer.key }); // 403
    await rpc(env, key, "initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "Desk helper" } });
    await rpc(env, key, "tools/call", { name: "get_item", arguments: { id: "itm_nope" } });
    await rpc(env, writer.key, "tools/call", { name: "list_items", arguments: { state: "today" } });
    await call(env, "DELETE", `/v1/items/${id}`, { token: key });
    for (let i = 0; i < 31; i++) await call(env, "POST", `/v1/keys/${made.id}/copy`, { token: ann.token });
    const { runHourly } = await import("../src/cron");
    await runHourly(env);
    await runHourly(off); // removes the copies: says how many, nothing of them
    await call(env, "DELETE", `/v1/keys/${made.id}`, { token: ann.token });
    await call(env, "GET", "/v1/items?state=today", { token: key }); // 401
    await rpc(env, key, "tools/list"); // 401
    await call(env, "GET", "/v1/items?state=today", { token: writer.key.slice(0, -2) + "zz" }); // 401
    const { flushRequestCounts } = await import("../src/services/request-log");
    advance(2 * 60 * 1000);
    await flushRequestCounts();

    expect(lines.length).toBeGreaterThan(5);
    const all = lines.join("\n");
    for (const text of texts) {
      expect(all).not.toContain(text);
      expect(all).not.toContain(text.slice(3)); // without its prefix
      expect(all).not.toContain(text.slice(8, 28)); // a part of it
    }
    expect(all).not.toContain(master);
    expect(all).not.toContain(master.slice(4, 24));
    // What the log does say of the keys is counts and positions.
    expect(lines.filter((l) => l.startsWith("KEY_MASTER_KEYS"))).toEqual(["KEY_MASTER_KEYS: entry 2 is not a version and 32 bytes; it is not used"]);
    expect(lines.filter((l) => l.startsWith("key copies"))).toEqual(["key copies: the switch is off, 1 removed"]);
    // A request of a key that failed has its line like any other, under the id of the key.
    expect(lines.filter((l) => l.startsWith("request failed ") && l.includes(`device=${made.id}`)).map((l) => l.split(" ").slice(3, 7).join(" "))).toEqual([
      "GET /v1/keys 403 code=forbidden",
      "GET /v1/items/{id} 404 code=not_found",
    ]);
  });
});
