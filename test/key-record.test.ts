// The record of a key's use (core#186, spec#66, K33): what is written and what is not, who came, how long it is
// kept, how the user clears it; the devices connected earlier that are listed as `writer` keys; and what the
// account's data download says of the keys.
//
// Every key here is made by the core while the test runs. No key is written in this file.
import { describe, expect, it } from "vitest";
import { advance, DAY, HOUR, MINUTE } from "../src/clock";
import { runHourly } from "../src/cron";
import type { Env } from "../src/env";
import { call, connectDevice, db, idem, makeEnv, makeKey, rpc, saveText, signIn, tool, type Session } from "./helpers";

const ua = (name: string) => ({ "user-agent": name });
const record = async (env: Env, user: Session, id: string, query = "") => (await call(env, "GET", `/v1/keys/${id}/activity${query}`, { token: user.token })).json;
const listed = async (env: Env, user: Session, id: string) => (await call(env, "GET", "/v1/keys", { token: user.token })).json.keys.find((k: any) => k.id === id);
const used = async (env: Env, user: Session, id: string) => {
  const k = await listed(env, user, id);
  return [k.last_used_at, k.last_used_by, k.last_action];
};
const T = "2026-11-24T04:00:00.000Z";

/** A value that is an id and nothing else: a prefix, then the sixteen characters an id is made of. */
const AN_ID = /^[a-z]+_[A-Za-z0-9_-]{16}$/;

/**
 * Where rows of the record hold one of the words: `column: word` for each place. The name and the value of every
 * column are looked through, but for one sort of value: what a column of ids holds when it is an id and nothing
 * else. Sixteen characters drawn from sixty-four spell a given word of three letters about once in 18,700 ids, and
 * an id that does is not the word kept (core#208).
 */
function wordsIn(rows: Record<string, unknown>[], words: string[]): string[] {
  const found: string[] = [];
  for (const row of rows) {
    for (const [column, value] of Object.entries(row)) {
      const anId = /(^|_)id$/.test(column) && typeof value === "string" && AN_ID.test(value);
      const text = anId || value === null ? column : `${column} ${String(value)}`;
      for (const word of words) if (text.includes(word)) found.push(`${column}: ${word}`);
    }
  }
  return found;
}

describe("K33 the record of a key's use", () => {
  it("K33 record: reading is merged by day, action and caller; a change is a line of its own with the item", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const analyzer = await makeKey(env, ann, "analyzer");
    const id = await saveText(env, ann.token, "A thought about tea.", "Tea");
    expect(await used(env, ann, analyzer.id)).toEqual([null, null, null]);
    expect(await record(env, ann, analyzer.id)).toEqual({ entries: [], next_cursor: null });

    for (let i = 0; i < 3; i++) expect((await call(env, "GET", "/v1/items?state=today", { token: analyzer.key, headers: ua("AgentA/1.0") })).status).toBe(200);
    advance(MINUTE);
    await call(env, "GET", `/v1/items/${id}`, { token: analyzer.key, headers: ua("AgentB/2.0") });
    advance(MINUTE);
    await call(env, "GET", "/v1/assistant/work", { token: analyzer.key, headers: ua("AgentA/1.0") });
    advance(MINUTE);
    // Work on an item is merged too, under its own word.
    await call(env, "PUT", `/v1/deep-read-queue/${id}`, { token: analyzer.key, headers: ua("AgentA/1.0") });
    advance(MINUTE);
    // Changes: each its own line.
    expect((await call(env, "PUT", `/v1/items/${id}/pin`, { token: analyzer.key, headers: ua("AgentA/1.0") })).status).toBe(204);
    advance(MINUTE);
    expect((await call(env, "PATCH", `/v1/items/${id}`, { token: analyzer.key, body: { expiry_days: 90 } })).status).toBe(200);
    const page = await record(env, ann, analyzer.id);
    expect(page.next_cursor).toBeNull();
    expect(page.entries).toEqual([
      { id: expect.stringMatching(/^kal_/), type: "single", action: "edit", client: null, at: "2026-11-24T04:05:00.000Z", item_id: id, title: "Tea" },
      { id: expect.stringMatching(/^kal_/), type: "single", action: "mark", client: "AgentA/1.0", at: "2026-11-24T04:04:00.000Z", item_id: id, title: "Tea" },
      { id: expect.stringMatching(/^kal_/), type: "daily", action: "analyze", client: "AgentA/1.0", day: "2026-11-24", count: 1, last_at: "2026-11-24T04:03:00.000Z" },
      { id: expect.stringMatching(/^kal_/), type: "daily", action: "read", client: "AgentA/1.0", day: "2026-11-24", count: 4, last_at: "2026-11-24T04:02:00.000Z" },
      { id: expect.stringMatching(/^kal_/), type: "daily", action: "read", client: "AgentB/2.0", day: "2026-11-24", count: 1, last_at: "2026-11-24T04:01:00.000Z" },
    ]);
    expect(await used(env, ann, analyzer.id)).toEqual(["2026-11-24T04:05:00.000Z", null, "edit"]);
    // The next day of the user is another line. (The day is the user's: 16:00 UTC is midnight in Shanghai.)
    advance(12 * HOUR);
    await call(env, "GET", "/v1/items?state=today", { token: analyzer.key, headers: ua("AgentA/1.0") });
    const next = await record(env, ann, analyzer.id, "?limit=2");
    expect(next.entries.map((e: any) => [e.type, e.action, e.day ?? null, e.count ?? null])).toEqual([["daily", "read", "2026-11-25", 1], ["single", "edit", null, null]]);
    expect(next.next_cursor).not.toBeNull();
    const rest = await record(env, ann, analyzer.id, `?limit=50&cursor=${next.next_cursor}`);
    expect(rest.entries).toHaveLength(4);
    expect(rest.next_cursor).toBeNull();
    // The record holds no address, no text and no file of an item: the title is read from the item when it is shown.
    const kept = [...(await db(env, "SELECT * FROM key_activity")), ...(await db(env, "SELECT * FROM key_activity_daily"))];
    expect(wordsIn(kept, ["Tea", "thought"])).toEqual([]);
    await call(env, "DELETE", `/v1/items/${id}`, { token: ann.token });
    expect((await record(env, ann, analyzer.id)).entries.filter((e: any) => e.type === "single").map((e: any) => [e.item_id, e.title])).toEqual([[id, null], [id, null]]);
  });

  it("K33 record: the look for an item's words in the record passes over an id that spells one, and over nothing else", () => {
    // The first id is one the core made: with it the look at the rows as one text was red.
    const row = { id: "kal_P-yeZag4j4TeaJXr", user_id: "usr_AAAAthoughtAAAAA", key_id: "key_AAAAAAAAAAAAAAAA", at: 1, action: "edit", client: null, item_id: "itm_TeaTeaTeaTeaTeaT", title: null, expires_at: 2 };
    expect(JSON.stringify([row])).toContain("Tea");
    expect(JSON.stringify([row])).toContain("thought");
    expect(wordsIn([row], ["Tea", "thought"])).toEqual([]);
    // Anywhere else a word is found: the title, the caller, a number, the name of a column.
    expect(wordsIn([{ ...row, title: "Tea" }], ["Tea", "thought"])).toEqual(["title: Tea"]);
    expect(wordsIn([{ ...row, client: "A thought/1.0" }], ["Tea", "thought"])).toEqual(["client: thought"]);
    expect(wordsIn([{ ...row, at: 42 }], ["42"])).toEqual(["at: 42"]);
    expect(wordsIn([row], ["expires"])).toEqual(["expires_at: expires"]);
    // And in a column of ids, as soon as what it holds is not an id and nothing else.
    expect(wordsIn([{ ...row, item_id: "Tea" }], ["Tea", "thought"])).toEqual(["item_id: Tea"]);
    expect(wordsIn([{ ...row, id: "kal_Tea" }], ["Tea", "thought"])).toEqual(["id: Tea"]);
    expect(wordsIn([{ ...row, item_id: "itm_TeaTeaTeaTeaTeaT, a thought" }], ["Tea", "thought"])).toEqual(["item_id: Tea", "item_id: thought"]);
    expect(wordsIn([{ ...row, user_id: "Tea_AAAAthoughtAAAAA" }], ["Tea", "thought"])).toEqual(["user_id: Tea", "user_id: thought"]);
  });

  it("K33 record: a call that is refused or answered with an error leaves no line of what was done and is not a use; only what a key may not do leaves `blocked` (K39)", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const writer = await makeKey(env, ann, "writer");
    const analyzer = await makeKey(env, ann, "analyzer");
    const id = await saveText(env, ann.token, "A thought.");
    const tries: [string, number][] = [];
    const go = async (key: string, method: string, path: string, opts: any = {}) => tries.push([`${method} ${path.replace(id, "{id}")}`, (await call(env, method, path, { token: key, headers: ua("Agent/1"), ...opts })).status]);
    await go(writer.key, "GET", "/v1/items?state=today"); // not a writer key's
    await go(writer.key, "POST", "/v1/items", { body: { kind: "text" }, idem: idem() }); // no text
    await go(writer.key, "POST", "/v1/items", { body: { kind: "text", text: "x" }, idem: false }); // no key of the request
    await go(writer.key, "POST", `/v1/items/${id}/attachments`, { body: { clip_text: "more" }, idem: idem() }); // not its item
    await go(analyzer.key, "GET", "/v1/keys"); // manages
    await go(analyzer.key, "DELETE", `/v1/items/${id}`); // behind its switch
    await go(analyzer.key, "GET", "/v1/items/itm_nope"); // not there
    await go(analyzer.key, "GET", "/v1/items"); // a parameter is missing
    await go(analyzer.key, "PUT", `/v1/items/${id}/signal`, { body: { signal: "nonsense" } });
    expect(tries).toEqual([
      ["GET /v1/items?state=today", 403],
      ["POST /v1/items", 400],
      ["POST /v1/items", 400],
      ["POST /v1/items/{id}/attachments", 403],
      ["GET /v1/keys", 403],
      ["DELETE /v1/items/{id}", 403],
      ["GET /v1/items/itm_nope", 404],
      ["GET /v1/items", 400],
      ["PUT /v1/items/{id}/signal", 400],
    ]);
    // On the assistant endpoint: a tool that comes back as an error result (HTTP 200), and a tool that is not listed.
    expect((await tool(env, analyzer.key, "get_item", { id: "itm_nope" })).status).toBe(404);
    expect((await tool(env, writer.key, "list_items", { state: "today" })).status).toBe(403);
    expect((await rpc(env, analyzer.key, "tools/call", { name: "no_such_tool", arguments: {} })).json.error.code).toBe(-32602);
    expect((await rpc(env, analyzer.key, "resources/list")).json.error.code).toBe(-32601);
    // A notification alone is answered with nothing: not a use either.
    expect((await rpc(env, analyzer.key, "notifications/initialized", undefined, null)).status).toBe(202);
    // Of all those, four were refused because the key may not do that: of the writer key an operation outside its
    // kind and a tool that is not listed, of the analyzer key an operation that is open to no key and one behind a
    // switch that is off (core#250). They leave `blocked`, the first of each key as it is answered and the rest
    // within the hour (test/key-refusals.test.ts), and it is no use of the key. Everything else left nothing: the
    // gate of adding to the item just saved (403 too), 400, 404, a tool's error result, an unknown tool.
    for (const key of [writer, analyzer]) {
      expect((await record(env, ann, key.id)).entries.map((e: any) => [e.type, e.action, e.client, e.count])).toEqual([["daily", "blocked", "Agent/1", 1]]);
      expect(await used(env, ann, key.id)).toEqual([null, null, null]);
    }
    expect(await db(env, "SELECT COUNT(*) AS n FROM key_activity")).toEqual([{ n: 0 }]);
    await runHourly(env);
    expect(await db(env, "SELECT key_id = ? AS writer, action, client, count FROM key_activity_daily ORDER BY writer DESC, client DESC", writer.id)).toEqual([
      { writer: 1, action: "blocked", client: "Agent/1", count: 1 },
      { writer: 1, action: "blocked", client: "", count: 1 },
      { writer: 0, action: "blocked", client: "Agent/1", count: 2 },
    ]);
    for (const key of [writer, analyzer]) expect(await used(env, ann, key.id)).toEqual([null, null, null]);
    expect(await db(env, "SELECT COUNT(*) AS n FROM key_activity")).toEqual([{ n: 0 }]);
  });

  it("K33 record: a save is a line with the item; a save that was there already too; carrying bytes moves only the moment", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const writer = await makeKey(env, ann, "writer");
    const body = { kind: "link", url: "https://example.org/tea", title: "Tea handbook" };
    const first = await call(env, "POST", "/v1/items", { token: writer.key, body, idem: idem(), headers: ua("Clipper/3") });
    expect([first.status, first.json.status]).toEqual([201, "saved"]);
    advance(MINUTE);
    const second = await call(env, "POST", "/v1/items", { token: writer.key, body, idem: idem(), headers: ua("Clipper/3") });
    expect([second.status, second.json.status, second.json.item_id]).toEqual([200, "duplicate", first.json.item_id]);
    expect((await record(env, ann, writer.id)).entries).toEqual([
      { id: expect.any(String), type: "single", action: "save", client: "Clipper/3", at: "2026-11-24T04:01:00.000Z", item_id: first.json.item_id, title: "Tea handbook" },
      { id: expect.any(String), type: "single", action: "save", client: "Clipper/3", at: T, item_id: first.json.item_id, title: "Tea handbook" },
    ]);
    expect(await used(env, ann, writer.id)).toEqual(["2026-11-24T04:01:00.000Z", "Clipper/3", "save"]);
    // The two operations that carry the bytes of a save: no line, the moment moves, who came and what was done stay.
    advance(MINUTE);
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]);
    const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const up = await call(env, "POST", "/v1/assets", { token: writer.key, body: { sha256, bytes: bytes.byteLength, content_type: "image/png" }, headers: ua("Uploader/9") });
    expect(up.status).toBe(200);
    expect((await record(env, ann, writer.id)).entries).toHaveLength(2);
    expect(await used(env, ann, writer.id)).toEqual(["2026-11-24T04:02:00.000Z", "Clipper/3", "save"]);
    await call(env, "PUT", up.json.upload_url, { raw: bytes, headers: { "content-type": "image/png" } });
    advance(MINUTE);
    expect((await call(env, "POST", `/v1/assets/${up.json.asset_id}/complete`, { token: writer.key, headers: ua("Uploader/9") })).status).toBe(204);
    expect(await used(env, ann, writer.id)).toEqual(["2026-11-24T04:03:00.000Z", "Clipper/3", "save"]);
    // The picture added to the item just saved is a line: `attach`, with the item.
    advance(MINUTE);
    expect((await call(env, "POST", `/v1/items/${first.json.item_id}/attachments`, { token: writer.key, body: { asset_id: up.json.asset_id }, idem: idem() })).status).toBe(201);
    expect((await record(env, ann, writer.id)).entries[0]).toMatchObject({ type: "single", action: "attach", client: null, item_id: first.json.item_id });
    expect(await used(env, ann, writer.id)).toEqual(["2026-11-24T04:04:00.000Z", null, "attach"]);
  });

  it("K33 record: on the assistant endpoint a request that calls no tool is a use without a line, under the name the assistant gave", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const analyzer = await makeKey(env, ann, "analyzer");
    const mcp = (method: string, params: unknown, headers: Record<string, string> = {}) => call(env, "POST", "/mcp", { token: analyzer.key, body: { jsonrpc: "2.0", id: 1, method, params }, headers });

    // `initialize` itself goes by the name it gives, not by its User-Agent: it cannot carry the header yet.
    const init = await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "Desk helper", version: "1" } }, ua("node-fetch/3"));
    expect(init.status).toBe(200);
    const session = init.headers.get("mcp-session-id")!;
    expect(session).toMatch(/^[\x21-\x7e]+$/);
    expect(await used(env, ann, analyzer.id)).toEqual([T, "Desk helper", null]);
    expect(await record(env, ann, analyzer.id)).toEqual({ entries: [], next_cursor: null });
    // `tools/list` and `ping`: a use, no line; with the header sent back, under the name; what was done stays empty.
    advance(MINUTE);
    expect((await mcp("tools/list", undefined, { ...ua("node-fetch/3"), "mcp-session-id": session })).status).toBe(200);
    expect(await used(env, ann, analyzer.id)).toEqual(["2026-11-24T04:01:00.000Z", "Desk helper", null]);
    advance(MINUTE);
    expect((await mcp("ping", undefined, ua("node-fetch/3"))).status).toBe(200);
    expect(await used(env, ann, analyzer.id)).toEqual(["2026-11-24T04:02:00.000Z", "node-fetch/3", null]);
    expect(await record(env, ann, analyzer.id)).toEqual({ entries: [], next_cursor: null });
    // A tool call with the header: written under the name. Without it, or with one this core did not sign: under
    // the User-Agent, and refused for nothing.
    advance(MINUTE);
    const args = { name: "list_items", arguments: { state: "today" } };
    expect((await mcp("tools/call", args, { ...ua("node-fetch/3"), "mcp-session-id": session })).json.result.isError).toBe(false);
    expect((await mcp("tools/call", args, ua("node-fetch/3"))).json.result.isError).toBe(false);
    const forged = session.slice(0, -4) + (session.endsWith("0000") ? "1111" : "0000");
    expect((await mcp("tools/call", args, { ...ua("other/1"), "mcp-session-id": forged })).json.result.isError).toBe(false);
    expect((await mcp("tools/call", args, { ...ua("other/1"), "mcp-session-id": "x".repeat(700) })).json.result.isError).toBe(false);
    expect((await record(env, ann, analyzer.id)).entries.map((e: any) => [e.action, e.client, e.count]).sort()).toEqual([["read", "Desk helper", 1], ["read", "node-fetch/3", 1], ["read", "other/1", 2]]);
    expect((await used(env, ann, analyzer.id))[2]).toBe("read");
    // The header is no credential: with a key that does not work it opens nothing, and with another key it only names.
    expect((await call(env, "POST", "/mcp", { body: { jsonrpc: "2.0", id: 1, method: "tools/list" }, headers: { "mcp-session-id": session } })).status).toBe(401);
    const writer = await makeKey(env, ann, "writer");
    expect((await call(env, "POST", "/mcp", { token: writer.key, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: args }, headers: { "mcp-session-id": session } })).json.result._meta.status).toBe(403);
    // An `initialize` that gives no name goes by its User-Agent; a request without either says nobody.
    const quiet = await makeKey(env, ann, "analyzer", "Quiet");
    await call(env, "POST", "/mcp", { token: quiet.key, body: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, headers: ua("curl/8") });
    expect((await used(env, ann, quiet.id))[1]).toBe("curl/8");
    await call(env, "POST", "/mcp", { token: quiet.key, body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
    expect((await used(env, ann, quiet.id))[1]).toBeNull();
  });

  it("K35 session header: visible ASCII whatever the name, for an assistant with its own credential too; a Chinese name comes back whole", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const analyzer = await makeKey(env, ann, "analyzer");
    const name = "读书助手 📚 (第二版)";
    const init = await call(env, "POST", "/mcp", { token: analyzer.key, body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name } } } });
    const session = init.headers.get("mcp-session-id")!;
    expect(session).toMatch(/^[\x21-\x7e]+$/);
    expect(session.length).toBeLessThan(300);
    expect((await used(env, ann, analyzer.id))[1]).toBe(name);
    await call(env, "POST", "/mcp", { token: analyzer.key, body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_items", arguments: { state: "today" } } }, headers: { "mcp-session-id": session, ...ua("node") } });
    expect((await record(env, ann, analyzer.id)).entries.map((e: any) => e.client)).toEqual([name]);
    // A name is one line of at most 80 characters.
    const long = await call(env, "POST", "/mcp", { token: analyzer.key, body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: `  two\nlines ${"字".repeat(100)}` } } } });
    expect(long.headers.get("mcp-session-id")).toMatch(/^[\x21-\x7e]+$/);
    const by = (await used(env, ann, analyzer.id))[1] as string;
    expect([...by]).toHaveLength(80);
    expect(by.startsWith("two lines 字")).toBe(true);
    // Only `initialize` is answered with the header.
    expect((await rpc(env, analyzer.key, "tools/list")).headers.get("mcp-session-id")).toBeNull();
    // An assistant that came with its own credential gets the header as well; nothing is recorded for it.
    const { connectAssistant } = await import("./helpers");
    const helper = await connectAssistant(env, ann, { name: "Helper" });
    const own = await call(env, "POST", "/mcp", { token: helper.access, body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "助手" } } } });
    expect(own.headers.get("mcp-session-id")).toMatch(/^[\x21-\x7e]+$/);
    expect(await db(env, "SELECT COUNT(*) AS n FROM keys WHERE assistant_id = ?", helper.assistantId)).toEqual([{ n: 0 }]);
    // The CORS answer lets a page send the header and read it.
    const pre = await call(env, "OPTIONS", "/mcp", { headers: { origin: "https://app.test", "access-control-request-method": "POST", "access-control-request-headers": "mcp-session-id" } });
    expect((pre.headers.get("access-control-allow-headers") ?? "").toLowerCase()).toContain("mcp-session-id");
  });

  it("K33 record: at most ten callers of a key are told apart in a day; the calls of a further one go to the line without a name", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const analyzer = await makeKey(env, ann, "analyzer");
    for (let i = 1; i <= 12; i++) await call(env, "GET", "/v1/items?state=today", { token: analyzer.key, headers: ua(`Agent-${i}`) });
    await call(env, "GET", "/v1/items?state=today", { token: analyzer.key, headers: ua("Agent-3") }); // one of the ten: its own line
    await call(env, "GET", "/v1/items?state=today", { token: analyzer.key }); // no name at all
    const lines = (await record(env, ann, analyzer.id)).entries.map((e: any) => [e.client, e.count]);
    expect(lines).toHaveLength(11);
    expect(lines.filter(([c]: [string | null]) => c !== null).map(([c]: [string]) => c).sort()).toEqual(Array.from({ length: 10 }, (_, i) => `Agent-${i + 1}`).sort());
    expect(lines.find(([c]: [string | null]) => c === null)).toEqual([null, 3]);
    expect(lines.find(([c]: [string | null]) => c === "Agent-3")).toEqual(["Agent-3", 2]);
    // The next day the ten are counted anew.
    advance(DAY);
    await call(env, "GET", "/v1/items?state=today", { token: analyzer.key, headers: ua("Agent-12") });
    expect((await record(env, ann, analyzer.id)).entries[0]).toMatchObject({ client: "Agent-12", count: 1 });
  });

  it("K33 record: a copy is a line under the name of the device that asked, and no use of the key", async () => {
    const master = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const env = makeEnv({ KEY_COPY: "1", KEY_MASTER_KEYS: `1:${master}` } as Partial<Env>);
    const ann = await signIn(env);
    const made = (await call(env, "POST", "/v1/keys", { token: ann.token, body: { kind: "writer", name: "Clipper" } })).json;
    const key: string = (await call(env, "POST", `/v1/keys/${made.id}/copy`, { token: ann.token })).json.key;
    expect((await record(env, ann, made.id)).entries).toEqual([{ id: expect.any(String), type: "single", action: "copy", client: "Test browser", at: T, item_id: null, title: null }]);
    expect(await used(env, ann, made.id)).toEqual([null, null, null]);
    advance(MINUTE);
    await call(env, "POST", "/v1/items", { token: key, body: { kind: "text", text: "Saved." }, idem: idem(), headers: ua("Clipper/3") });
    advance(MINUTE);
    await call(env, "POST", `/v1/keys/${made.id}/copy`, { token: ann.token });
    expect((await record(env, ann, made.id)).entries.map((e: any) => [e.action, e.client])).toEqual([["copy", "Test browser"], ["save", "Clipper/3"], ["copy", "Test browser"]]);
    expect(await used(env, ann, made.id)).toEqual(["2026-11-24T04:01:00.000Z", "Clipper/3", "save"]);
    // The record never holds the key.
    expect(JSON.stringify(await db(env, "SELECT * FROM key_activity"))).not.toContain(key.slice(8, 30));
  });

  it("K33 record: kept thirty days; the user clears one line or all of a key's; a revoked key stays listed until nothing is left of it", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const analyzer = await makeKey(env, ann, "analyzer");
    const id = await saveText(env, ann.token, "A thought.", "Thought");
    await call(env, "GET", "/v1/items?state=today", { token: analyzer.key, headers: ua("Agent/1") });
    advance(MINUTE);
    await call(env, "PUT", `/v1/items/${id}/pin`, { token: analyzer.key, headers: ua("Agent/1") });
    advance(DAY);
    await call(env, "DELETE", `/v1/items/${id}/pin`, { token: analyzer.key, headers: ua("Agent/1") });
    const lines = (await record(env, ann, analyzer.id)).entries;
    expect(lines.map((e: any) => e.action)).toEqual(["mark", "mark", "read"]);

    // A line is cleared in the record of the key it is a line of: named under another key of the same account it is
    // not there, and stays.
    const other = await makeKey(env, ann, "writer", "Other");
    for (const line of lines) expect((await call(env, "DELETE", `/v1/keys/${other.id}/activity/${line.id}`, { token: ann.token })).status).toBe(404);
    expect((await record(env, ann, analyzer.id)).entries.map((e: any) => e.id)).toEqual(lines.map((e: any) => e.id));
    await call(env, "DELETE", `/v1/keys/${other.id}`, { token: ann.token });
    // One line: gone, the others stay; an id that is not a line of this key is not there.
    expect((await call(env, "DELETE", `/v1/keys/${analyzer.id}/activity/${lines[1].id}`, { token: ann.token })).status).toBe(204);
    expect((await call(env, "DELETE", `/v1/keys/${analyzer.id}/activity/${lines[1].id}`, { token: ann.token })).status).toBe(404);
    expect((await call(env, "DELETE", `/v1/keys/${analyzer.id}/activity/${lines[2].id}`, { token: ann.token })).status).toBe(204); // a merged line
    expect((await record(env, ann, analyzer.id)).entries.map((e: any) => e.id)).toEqual([lines[0].id]);
    expect(await used(env, ann, analyzer.id)).toEqual(["2026-11-25T04:01:00.000Z", "Agent/1", "mark"]);
    // Only a manage device reads or clears the record; a key never.
    const reader = await connectDevice(env, ann, "read");
    for (const token of [reader.token, analyzer.key]) {
      expect((await call(env, "GET", `/v1/keys/${analyzer.id}/activity`, { token })).status).toBe(403);
      expect((await call(env, "DELETE", `/v1/keys/${analyzer.id}/activity`, { token })).status).toBe(403);
    }

    // The key is revoked: it stays in the list with its record, which is read and cleared as before.
    await call(env, "DELETE", `/v1/keys/${analyzer.id}`, { token: ann.token });
    const revoked = await listed(env, ann, analyzer.id);
    expect(revoked).toMatchObject({ id: analyzer.id, revoked_at: "2026-11-25T04:01:00.000Z", can_copy: false, last_action: "mark" });
    // The one line that was left, and what was refused to the key itself a moment ago (it may not read or clear a
    // record: `blocked`, core#250), which is no use of it: what was done last is still the mark.
    expect((await record(env, ann, analyzer.id)).entries.map((e: any) => e.action).sort()).toEqual(["blocked", "mark"]);
    // All of it: who came last and what was done go with the record, when it was used stays.
    expect((await call(env, "DELETE", `/v1/keys/${analyzer.id}/activity`, { token: ann.token })).status).toBe(204);
    expect(await listed(env, ann, analyzer.id)).toBeUndefined(); // revoked, and nothing left of it: no longer listed
    expect(await db(env, "SELECT last_used_at IS NOT NULL AS used, last_used_by, last_action FROM keys WHERE id = ?", analyzer.id)).toEqual([{ used: 1, last_used_by: null, last_action: null }]);
    await runHourly(env);
    expect(await db(env, "SELECT COUNT(*) AS n FROM keys")).toEqual([{ n: 0 }]);

    // Thirty days: a line is shown until then and removed by the hourly job after; the revoked key goes with its last line.
    const writer = await makeKey(env, ann, "writer");
    await call(env, "POST", "/v1/items", { token: writer.key, body: { kind: "text", text: "Saved." }, idem: idem() });
    await call(env, "DELETE", `/v1/keys/${writer.id}`, { token: ann.token });
    const keep = async (days: number) => {
      advance(days * DAY);
      await call(env, "GET", "/v1/devices/me", { token: ann.token });
    };
    await keep(29);
    await runHourly(env);
    expect((await record(env, ann, writer.id)).entries).toHaveLength(1);
    expect(await listed(env, ann, writer.id)).toMatchObject({ id: writer.id, revoked_at: expect.any(String) });
    await keep(1);
    expect((await record(env, ann, writer.id)).entries).toEqual([]); // over: not shown, even before the job ran
    expect(await listed(env, ann, writer.id)).toBeUndefined();
    await runHourly(env);
    expect(await db(env, "SELECT COUNT(*) AS n FROM key_activity")).toEqual([{ n: 0 }]);
    expect(await db(env, "SELECT COUNT(*) AS n FROM keys")).toEqual([{ n: 0 }]);
    expect((await call(env, "GET", `/v1/keys/${writer.id}/activity`, { token: ann.token })).status).toBe(404);
    // A merged line is kept thirty days from the end of its day.
    const again = await makeKey(env, ann, "analyzer", "Again");
    await call(env, "GET", "/v1/items?state=today", { token: again.key });
    await keep(30);
    await runHourly(env);
    expect((await record(env, ann, again.id)).entries).toHaveLength(1);
    await keep(1);
    await runHourly(env);
    expect((await record(env, ann, again.id)).entries).toEqual([]);
    expect(await db(env, "SELECT COUNT(*) AS n FROM key_activity_daily")).toEqual([{ n: 0 }]);
    expect((await listed(env, ann, again.id)).revoked_at).toBeNull(); // a key that works stays, record or not
  });

  it("K34 record: the title of an item deleted with a key is kept only while its switch is on", async () => {
    const plain = makeEnv({ ANALYZER_KEY_DELETE: "1" } as Partial<Env>);
    const keeps = makeEnv({ ANALYZER_KEY_DELETE: "1", KEY_DELETE_KEEPS_TITLE: "1" } as Partial<Env>);
    const ann = await signIn(plain);
    const analyzer = await makeKey(plain, ann, "analyzer");
    const one = await saveText(plain, ann.token, "First text.", "First title");
    const two = await saveText(plain, ann.token, "Second text.", "Second title");
    expect((await call(plain, "DELETE", `/v1/items/${one}`, { token: analyzer.key, headers: ua("Agent/1") })).status).toBe(204);
    advance(MINUTE);
    expect((await call(keeps, "DELETE", `/v1/items/${two}`, { token: analyzer.key, headers: ua("Agent/1") })).status).toBe(204);
    expect((await record(plain, ann, analyzer.id)).entries).toEqual([
      { id: expect.any(String), type: "single", action: "delete", client: "Agent/1", at: "2026-11-24T04:01:00.000Z", item_id: two, title: "Second title" },
      { id: expect.any(String), type: "single", action: "delete", client: "Agent/1", at: T, item_id: one, title: null },
    ]);
    expect((await db(plain, "SELECT title FROM key_activity ORDER BY at")).map((r) => r.title)).toEqual([null, "Second title"]);
    // A delete that did not happen keeps nothing.
    expect((await call(keeps, "DELETE", "/v1/items/itm_nope", { token: analyzer.key })).status).toBe(404);
    expect((await record(plain, ann, analyzer.id)).entries).toHaveLength(2);
    // The kept title goes with its line.
    await call(plain, "DELETE", `/v1/keys/${analyzer.id}/activity`, { token: ann.token });
    expect(await db(plain, "SELECT COUNT(*) AS n FROM key_activity")).toEqual([{ n: 0 }]);
  });
});

// ---------------------------------------------------------------- devices connected earlier

describe("K30 a device connected earlier with the save tier is listed as a writer key", () => {
  it("K30 old device: listed with the prefix of its credential alone, never copied, renamed with its own limit, revoked as a key", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const old = await connectDevice(env, ann, "save", "shortcut");
    const reader = await connectDevice(env, ann, "read");
    const made = await makeKey(env, ann, "writer");
    const keys = (await call(env, "GET", "/v1/keys", { token: ann.token })).json.keys;
    // The read device and the browser are devices, not keys.
    expect(keys.map((k: any) => k.id).sort()).toEqual([old.deviceId, made.id].sort());
    expect(keys.find((k: any) => k.id === old.deviceId)).toEqual({
      id: old.deviceId,
      name: "save device",
      kind: "writer",
      masked: "kd_…",
      source: "shortcut",
      created_at: T,
      last_used_at: null,
      last_used_by: null,
      last_action: null,
      can_copy: false,
      assistant_id: null,
      expired: false,
      revoked_at: null,
    });
    expect(reader.deviceId).not.toBe(old.deviceId);
    // Among the devices it is the device it was, and says which key it is.
    const devices = (await call(env, "GET", "/v1/devices", { token: ann.token })).json.devices;
    expect(devices.find((d: any) => d.id === old.deviceId)).toMatchObject({ tier: "save", key_id: old.deviceId });
    expect(devices.find((d: any) => d.id === reader.deviceId).key_id).toBeNull();

    // Its use is recorded like a key's, from now on.
    const saved = await call(env, "POST", "/v1/items", { token: old.token, body: { kind: "text", text: "From the shortcut." }, idem: idem(), headers: ua("Shortcuts/1") });
    expect(saved.status).toBe(201);
    expect((await record(env, ann, old.deviceId)).entries).toEqual([{ id: expect.any(String), type: "single", action: "save", client: "Shortcuts/1", at: T, item_id: saved.json.item_id, title: expect.any(String) }]);
    expect(await used(env, ann, old.deviceId)).toEqual([T, "Shortcuts/1", "save"]);
    // What a device may call is its tier's, as before: this one may ask who it is, which no key may.
    expect((await call(env, "GET", "/v1/devices/me", { token: old.token })).status).toBe(200);
    expect((await call(env, "GET", "/v1/items?state=today", { token: old.token })).status).toBe(403);
    expect((await record(env, ann, old.deviceId)).entries).toHaveLength(1);

    // Its name keeps the limit a device's name has, on both ways of renaming it; a made key's stays 40.
    const sixty = "名".repeat(60);
    expect((await call(env, "PATCH", `/v1/keys/${old.deviceId}`, { token: ann.token, body: { name: sixty } })).json).toMatchObject({ id: old.deviceId, name: sixty, masked: "kd_…" });
    expect((await call(env, "PATCH", `/v1/keys/${old.deviceId}`, { token: ann.token, body: { name: sixty + "名" } })).status).toBe(400);
    expect((await call(env, "PATCH", `/v1/devices/${old.deviceId}`, { token: ann.token, body: { name: "Phone shortcut" } })).json).toMatchObject({ name: "Phone shortcut", key_id: old.deviceId });
    expect((await call(env, "PATCH", `/v1/devices/${old.deviceId}`, { token: ann.token, body: { name: sixty } })).status).toBe(200);
    expect((await call(env, "PATCH", `/v1/devices/${old.deviceId}`, { token: ann.token, body: { name: sixty + "名" } })).status).toBe(400);
    expect((await call(env, "PATCH", `/v1/keys/${made.id}`, { token: ann.token, body: { name: "名".repeat(41) } })).status).toBe(400);
    expect((await listed(env, ann, old.deviceId)).name).toBe(sixty);
    expect((await call(env, "POST", `/v1/keys/${old.deviceId}/copy`, { token: ann.token })).status).toBe(409);

    // Revoked on the keys page: the device's credential stops at the next request; listed as revoked with its record.
    expect((await call(env, "DELETE", `/v1/keys/${old.deviceId}`, { token: ann.token })).status).toBe(204);
    expect((await call(env, "POST", "/v1/items", { token: old.token, body: { kind: "text", text: "After." }, idem: idem() })).status).toBe(401);
    expect(await listed(env, ann, old.deviceId)).toMatchObject({ id: old.deviceId, revoked_at: T, masked: "kd_…" });
    expect((await record(env, ann, old.deviceId)).entries).toHaveLength(1);
    expect((await call(env, "DELETE", `/v1/keys/${old.deviceId}`, { token: ann.token })).status).toBe(204);
    expect((await call(env, "PATCH", `/v1/keys/${old.deviceId}`, { token: ann.token, body: { name: "x" } })).status).toBe(409);
    await call(env, "DELETE", `/v1/keys/${old.deviceId}/activity`, { token: ann.token });
    expect(await listed(env, ann, old.deviceId)).toBeUndefined();
    // A read or manage device is no key: its id is not one.
    expect((await call(env, "DELETE", `/v1/keys/${reader.deviceId}`, { token: ann.token })).status).toBe(404);
    expect((await call(env, "GET", `/v1/keys/${ann.deviceId}/activity`, { token: ann.token })).status).toBe(404);
    expect((await call(env, "GET", "/v1/devices/me", { token: reader.token })).status).toBe(200);
  });

  it("K30 old device: revoked among the devices, or signed out by itself, it is a revoked key with its record", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const one = await connectDevice(env, ann, "save");
    const two = await connectDevice(env, ann, "save");
    const never = await connectDevice(env, ann, "save");
    for (const d of [one, two]) await call(env, "POST", "/v1/items", { token: d.token, body: { kind: "text", text: "Saved " + d.deviceId }, idem: idem() });
    expect((await call(env, "DELETE", `/v1/devices/${one.deviceId}`, { token: ann.token })).status).toBe(204);
    expect((await call(env, "DELETE", "/v1/devices/me", { token: two.token })).status).toBe(204);
    expect((await call(env, "DELETE", `/v1/devices/${never.deviceId}`, { token: ann.token })).status).toBe(204);
    const keys = (await call(env, "GET", "/v1/keys", { token: ann.token })).json.keys;
    // The one that was never used has no record: nothing is left to list.
    expect(keys.map((k: any) => [k.id, k.revoked_at]).sort()).toEqual([[one.deviceId, T], [two.deviceId, T]].sort());
    for (const d of [one, two]) expect((await call(env, "POST", "/v1/items", { token: d.token, body: { kind: "text", text: "x" }, idem: idem() })).status).toBe(401);
  });

  it("K30 old device: raised from the save tier it is no key and is not recorded; its record stays; lowered again it goes on in it", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const old = await connectDevice(env, ann, "save");
    await call(env, "POST", "/v1/items", { token: old.token, body: { kind: "text", text: "While it could only save." }, idem: idem() });
    expect((await call(env, "PATCH", `/v1/devices/${old.deviceId}`, { token: ann.token, body: { tier: "read" } })).status).toBe(200);
    expect(await listed(env, ann, old.deviceId)).toBeUndefined();
    advance(MINUTE);
    expect((await call(env, "GET", "/v1/items?state=today", { token: old.token })).status).toBe(200);
    expect((await call(env, "POST", "/v1/items", { token: old.token, body: { kind: "text", text: "While it could read." }, idem: idem() })).status).toBe(201);
    // Read and cleared under the same id while it is higher; nothing was added.
    const while_ = (await record(env, ann, old.deviceId)).entries;
    expect(while_.map((e: any) => [e.action, e.at])).toEqual([["save", T]]);
    // As a key it is not there for anything else.
    expect((await call(env, "PATCH", `/v1/keys/${old.deviceId}`, { token: ann.token, body: { name: "x" } })).status).toBe(404);
    expect((await call(env, "DELETE", `/v1/keys/${old.deviceId}`, { token: ann.token })).status).toBe(404);
    expect((await call(env, "GET", "/v1/devices/me", { token: old.token })).status).toBe(200);
    // Lowered: listed again, and the next save is the next line of the same record.
    expect((await call(env, "PATCH", `/v1/devices/${old.deviceId}`, { token: ann.token, body: { tier: "save" } })).status).toBe(200);
    advance(MINUTE);
    await call(env, "POST", "/v1/items", { token: old.token, body: { kind: "text", text: "Saving again." }, idem: idem() });
    expect((await record(env, ann, old.deviceId)).entries.map((e: any) => [e.action, e.at])).toEqual([["save", "2026-11-24T04:02:00.000Z"], ["save", T]]);
    expect(await listed(env, ann, old.deviceId)).toMatchObject({ id: old.deviceId, last_action: "save", last_used_at: "2026-11-24T04:02:00.000Z" });
    // Raised and cleared: the record is cleared while it is higher too.
    await call(env, "PATCH", `/v1/devices/${old.deviceId}`, { token: ann.token, body: { tier: "manage" } });
    expect((await call(env, "DELETE", `/v1/keys/${old.deviceId}/activity`, { token: ann.token })).status).toBe(204);
    expect((await record(env, ann, old.deviceId)).entries).toEqual([]);
  });

  it("K30 old device: idle for 90 days its credential is no longer taken; it stays listed as expired and does not count as a key", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const old = await connectDevice(env, ann, "save");
    await call(env, "POST", "/v1/items", { token: old.token, body: { kind: "text", text: "Once." }, idem: idem() });
    for (let i = 0; i < 3; i++) {
      advance(30 * DAY);
      await call(env, "GET", "/v1/devices/me", { token: ann.token });
    }
    advance(DAY);
    expect((await call(env, "POST", "/v1/items", { token: old.token, body: { kind: "text", text: "Too late." }, idem: idem() })).status).toBe(401);
    expect(await listed(env, ann, old.deviceId)).toMatchObject({ id: old.deviceId, expired: true, revoked_at: null });
    const { workingKeys } = await import("../src/handlers/keys");
    expect(await workingKeys(env, ann.userId)).toBe(0);
    const made = await makeKey(env, ann, "writer");
    expect(await workingKeys(env, ann.userId)).toBe(1);
    expect((await listed(env, ann, made.id)).expired).toBe(false); // a made key never expires
    // It can still be revoked from the keys page.
    expect((await call(env, "DELETE", `/v1/keys/${old.deviceId}`, { token: ann.token })).status).toBe(204);
    expect(await listed(env, ann, old.deviceId)).toBeUndefined(); // its one line was over thirty days ago
  });

  it("K30 sign-in: a device that signs in again and hands its old credential has the old device revoked, of this user only", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bob = await signIn(env, "bob@example.com");
    const { loginCode } = await import("./helpers");
    const again = async (previous: string) => call(env, "POST", "/v1/auth/sessions", { body: { email: "ann@example.com", code: await loginCode(env, "ann@example.com"), device_name: "Test browser", client: "web", timezone: "Asia/Shanghai", previous_credential: previous } });
    // Somebody else's credential: nothing of theirs is touched.
    expect((await again(bob.token)).status).toBe(201);
    expect((await call(env, "GET", "/v1/devices/me", { token: bob.token })).status).toBe(200);
    expect((await call(env, "GET", "/v1/devices/me", { token: ann.token })).status).toBe(200);
    // Its own: the old device is gone, the new one works.
    const fresh = await again(ann.token);
    expect(fresh.status).toBe(201);
    expect((await call(env, "GET", "/v1/devices/me", { token: ann.token })).status).toBe(401);
    expect((await call(env, "GET", "/v1/devices/me", { token: fresh.json.credential })).status).toBe(200);
    // A value that is no credential is passed over.
    expect((await again("not-a-credential")).status).toBe(201);
  });
});

// ---------------------------------------------------------------- the data download

describe("K33 the account's data download", () => {
  it("K33 export: each key with its name, kind, dates, whether it is revoked and its record; never a key, a hash or a copy", async () => {
    const master = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const env = makeEnv({ KEY_COPY: "1", KEY_MASTER_KEYS: `1:${master}` } as Partial<Env>);
    const ann = await signIn(env);
    const old = await connectDevice(env, ann, "save", "shortcut");
    advance(MINUTE);
    const writer = (await call(env, "POST", "/v1/keys", { token: ann.token, body: { kind: "writer", name: "Clipper" } })).json;
    const key: string = (await call(env, "POST", `/v1/keys/${writer.id}/copy`, { token: ann.token })).json.key;
    advance(MINUTE);
    const analyzer = (await call(env, "POST", "/v1/keys", { token: ann.token, body: { kind: "analyzer", name: "Reader" } })).json;
    const saved = await call(env, "POST", "/v1/items", { token: key, body: { kind: "text", text: "Saved.", title: "A title" }, idem: idem(), headers: ua("Clipper/3") });
    await call(env, "POST", "/v1/items", { token: old.token, body: { kind: "text", text: "From the shortcut." }, idem: idem() });
    await call(env, "DELETE", `/v1/keys/${writer.id}`, { token: ann.token });
    const doc = await call(env, "GET", "/v1/export", { token: ann.token });
    expect(doc.status).toBe(200);
    expect(doc.json.keys).toEqual([
      { name: "save device", kind: "writer", created_at: T, last_used_at: "2026-11-24T04:02:00.000Z", revoked: false, activity: [expect.objectContaining({ action: "save", type: "single" })] },
      {
        name: "Clipper",
        kind: "writer",
        created_at: "2026-11-24T04:01:00.000Z",
        last_used_at: "2026-11-24T04:02:00.000Z",
        revoked: true,
        activity: [
          { id: expect.any(String), type: "single", action: "save", client: "Clipper/3", at: "2026-11-24T04:02:00.000Z", item_id: saved.json.item_id, title: "A title" },
          { id: expect.any(String), type: "single", action: "copy", client: "Test browser", at: "2026-11-24T04:01:00.000Z", item_id: null, title: null },
        ],
      },
      { name: "Reader", kind: "analyzer", created_at: "2026-11-24T04:02:00.000Z", last_used_at: null, revoked: false, activity: [] },
    ]);
    const row = (await db(env, "SELECT key_hash, cipher FROM keys WHERE id = ?", analyzer.id))[0];
    for (const secret of [key, key.slice(3), key.slice(8, 30), row.key_hash, row.cipher, master]) expect(doc.text).not.toContain(secret);
    expect(doc.text).not.toContain("key_hash");
    expect(doc.text).not.toContain("cipher");
    // The key that was revoked has its hash kept aside in its row (core#250). That is not in the download either,
    // by name or by value; compared as true or false, so that no hash is printed should this fail.
    const aside = (await db(env, "SELECT revoked_hash FROM keys WHERE id = ?", writer.id))[0].revoked_hash;
    expect([typeof aside, doc.text.includes(aside), doc.text.includes("revoked_hash")]).toEqual(["string", false, false]);
  });
});
