// The fallback way to connect an assistant: a connect credential (core#43).
// A manage device creates an assistant the user runs themselves together with one fixed
// credential, shown in that answer only. No test here holds a real credential: each one is made
// by the core under test and thrown away with the test database.
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import raw from "../contract/openapi.yaml?raw";
import { advance, DAY, HOUR, MINUTE } from "../src/clock";
import { runHourly } from "../src/cron";
import { LIMITS } from "../src/env";
import { CONNECT_CREDENTIAL_EXPIRES_AT } from "../src/handlers/settings";
import { check } from "../src/validate";
import { ADMIN, T0, analysis, call, claim, connectAssistant, connectDevice, coreTriage, db, leap, makeEnv, refresh, rpc, saveText, sha256Hex, signIn, submit, tool, type Reply, type Session } from "./helpers";

const doc = parse(raw);

/** The contract's schema with every `$ref` replaced by what it points at. */
function deref(node: any): any {
  if (Array.isArray(node)) return node.map(deref);
  if (node === null || typeof node !== "object") return node;
  if (typeof node.$ref === "string") return deref(node.$ref.replace(/^#\//, "").split("/").reduce((o: any, k: string) => o[k], doc));
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, deref(v)]));
}
const ASSISTANT = deref(doc.components.schemas.Assistant);
const GRANT = deref(doc.components.schemas.ConnectCredentialGrant);

const SHAPE = /^ke_[A-Za-z0-9_-]{43}$/;
const CHAT = { name: "Desk bot", kind: "chat", steps: ["deep_dive"] };
const DEEP_DIVE_TOOLS = ["get_context", "list_deep_dive_candidates", "register_deep_dive", "save_note"];

const create = (env: any, token: string | null, body: unknown = CHAT): Promise<Reply> => call(env, "POST", "/v1/assistants/credentials", { token, body });

async function created(env: any, session: Session, body: Record<string, unknown> = CHAT): Promise<{ credential: string; id: string }> {
  const r = await create(env, session.token, body);
  if (r.status !== 201) throw new Error("create failed " + r.status + " " + r.json?.error?.code);
  return { credential: r.json.credential, id: r.json.assistant.id };
}

const toolNames = async (env: any, token: string) => (await rpc(env, token, "tools/list")).json.result.tools.map((t: any) => t.name).sort();
const candidates = (env: any, token: string) => call(env, "GET", "/v1/assistant/deep-dive-candidates", { token });
const listed = async (env: any, session: Session) => (await call(env, "GET", "/v1/assistants", { token: session.token })).json.assistants as any[];

async function everyTable(env: any, except: string[] = []): Promise<string> {
  const tables = (await db(env, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'notes_fts%' AND name NOT LIKE 'd1_%'")).map((t) => t.name);
  expect(tables.length).toBeGreaterThan(20);
  let dump = "";
  for (const t of tables.filter((name) => !except.includes(name))) dump += `${t}:` + JSON.stringify(await db(env, `SELECT * FROM ${t}`));
  return dump;
}

const giveUp = (env: any, token: string | undefined): Promise<Reply> => call(env, "POST", "/oauth/revoke", { form: token === undefined ? {} : { token } });

/**
 * A user whose scheduled connect-credential assistant is in the middle of things: it is the default for analysis, deep
 * read and deep dive, it holds a claim on an item and one on a queued item, and another item waits for it.
 */
async function busyBot(env: any, email: string): Promise<{ user: Session; bot: { credential: string; id: string } }> {
  const user = await signIn(env, email);
  const bot = await created(env, user, { name: "Night bot", kind: "scheduled", steps: ["analysis", "deep_read", "deep_dive"] });
  const roles = await call(env, "PATCH", "/v1/settings", { token: user.token, body: { roles: { analysis: bot.id, deep_read: bot.id, deep_dive: bot.id } } });
  if (roles.status !== 200) throw new Error("roles failed " + roles.status);
  await saveText(env, user.token, "Claimed by the bot.", "Claimed");
  const queued = await saveText(env, user.token, "Queued for the bot.", "Queued");
  await saveText(env, user.token, "Waiting for the bot.", "Waiting");
  await coreTriage(env);
  await call(env, "PUT", `/v1/deep-read-queue/${queued}`, { token: user.token });
  await claim(env, bot.credential, "analysis", 1);
  await claim(env, bot.credential, "deep_read");
  return { user, bot };
}

/** Everything a revocation is to change, with ids replaced by what they stand for, so two accounts can be compared. */
async function after(env: any, user: Session, botId: string) {
  const assistants = await listed(env, user);
  const who = (id: string | null) => (id === null ? null : id === botId ? "the bot" : (assistants.find((a) => a.id === id)?.name ?? "someone not in the list"));
  const roles = (await call(env, "GET", "/v1/settings", { token: user.token })).json.roles as Record<string, string | null>;
  const devices = (await call(env, "GET", "/v1/devices", { token: user.token })).json.devices as any[];
  return {
    listed: assistants.map((a) => a.name),
    among_devices: devices.some((d) => d.id === botId),
    row: (await db(env, "SELECT revoked_at IS NOT NULL AS revoked FROM assistants WHERE id = ?", botId))[0],
    access: (await db(env, "SELECT 1 FROM oauth_access WHERE assistant_id = ?", botId)).length,
    refresh: (await db(env, "SELECT 1 FROM oauth_refresh WHERE assistant_id = ?", botId)).length,
    codes: (await db(env, "SELECT 1 FROM oauth_codes WHERE assistant_id = ?", botId)).length,
    claims: (await db(env, "SELECT kind, status FROM claims WHERE user_id = ? ORDER BY kind", user.userId)).map((c) => `${c.kind} ${c.status}`),
    items: (await db(env, "SELECT title, claim_id, dispatch_to FROM items WHERE user_id = ? ORDER BY title", user.userId)).map((i) => ({ title: i.title, claimed: i.claim_id !== null, dispatch_to: who(i.dispatch_to) })),
    queue: (await db(env, "SELECT claim_id FROM deep_read_queue WHERE user_id = ?", user.userId)).map((q) => q.claim_id !== null),
    roles: Object.fromEntries(Object.entries(roles).map(([step, id]) => [step, who(id)])),
  };
}

describe("K19 connect credential: the fallback for an assistant that can only be given a fixed request header", () => {
  it("K19 connect credential: a manage device creates one, and the credential is in that answer only", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const said: unknown[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void said.push(...args)));
    try {
      const r = await create(env, ann.token);
      expect(r.status).toBe(201);
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(Object.keys(r.json).sort()).toEqual(["assistant", "credential"]);
      expect(check(r.json, GRANT)).toBeNull();
      const credential: string = r.json.credential;
      expect(credential).toMatch(SHAPE);
      expect(r.json.assistant).toEqual({
        id: r.json.assistant.id,
        name: "Desk bot",
        kind: "chat",
        steps: ["deep_dive"],
        built_in: false,
        connected_at: new Date(T0).toISOString(),
        last_seen_at: null,
        runs_at: null,
        fixed_credential: true,
        // core#186: it stands for no key, did not come through the allow page, and its credential works.
        key_id: null,
        client_name: null,
        status: "in_use",
      });
      const id: string = r.json.assistant.id;

      // It works as the bearer value of the assistant, on the endpoint and on the plain operations.
      expect((await rpc(env, credential, "ping")).status).toBe(200);
      expect((await candidates(env, credential)).status).toBe(200);

      // No later answer holds it: lists, the assistant itself after a change, devices, settings, status, the export.
      const later = [
        await call(env, "GET", "/v1/assistants", { token: ann.token }),
        await call(env, "PATCH", `/v1/assistants/${id}`, { token: ann.token, body: { name: "Desk bot 2" } }),
        await call(env, "GET", "/v1/devices", { token: ann.token }),
        await call(env, "GET", "/v1/settings", { token: ann.token }),
        await call(env, "GET", "/v1/status", { token: ann.token }),
        await call(env, "GET", "/v1/export", { token: ann.token }),
        await rpc(env, credential, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } }),
        await rpc(env, credential, "tools/list"),
      ];
      for (const answer of later) {
        expect(answer.status).toBe(200);
        expect(answer.text).not.toContain(credential);
        expect(answer.text).not.toContain(credential.slice(3));
      }
      const mine = (await listed(env, ann)).find((a) => a.id === id);
      expect(Object.keys(mine).sort()).toEqual(["built_in", "client_name", "connected_at", "fixed_credential", "id", "key_id", "kind", "last_seen_at", "name", "runs_at", "status", "steps"]);
      // There is no operation that gives it again: the address answers only POST, and that makes another one.
      expect((await call(env, "GET", "/v1/assistants/credentials", { token: ann.token })).status).toBe(405);
      expect((await call(env, "GET", `/v1/assistants/${id}`, { token: ann.token })).status).toBe(405);
      const second = await create(env, ann.token, { ...CHAT, name: "Second bot" });
      expect(second.status).toBe(201);
      expect(second.json.credential).toMatch(SHAPE);
      expect(second.json.credential).not.toBe(credential);
      // Refusals do not hold it either.
      const again = await create(env, ann.token, { ...CHAT, name: "Second bot" });
      expect(again.status).toBe(409);
      expect(again.text).not.toContain("ke_");
      // Nothing the core printed holds it.
      const printed = said.map((x) => (typeof x === "string" ? x : x instanceof Error ? `${x.message} ${x.stack}` : JSON.stringify(x))).join("\n");
      expect(printed).not.toContain(credential);
      expect(printed).not.toContain(second.json.credential);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("K19 connect credential: only the manage tier may create one — a lower device is 403, an assistant's credential of either kind is 401", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const reader = await connectDevice(env, ann, "read");
    const saver = await connectDevice(env, ann, "save");
    const helper = await connectAssistant(env, ann, { name: "Helper" });
    const bot = await created(env, ann);
    const before = { assistants: (await db(env, "SELECT id FROM assistants")).length, access: (await db(env, "SELECT credential_hash FROM oauth_access")).length };

    for (const [who, token, status, code] of [
      ["a read device", reader.token, 403, "forbidden"],
      ["a save-only device", saver.token, 403, "forbidden"],
      ["an assistant's access credential", helper.access, 401, "unauthorized"],
      ["an assistant's refresh credential", helper.refresh, 401, "unauthorized"],
      ["a connect credential", bot.credential, 401, "unauthorized"],
      ["an invented value of the same shape", "ke_" + "A".repeat(43), 401, "unauthorized"],
      ["no credential", null, 401, "unauthorized"],
    ] as [string, string | null, number, string][]) {
      const r = await create(env, token, { ...CHAT, name: "Sneaked in" });
      expect(`${who}: ${r.status} ${r.json.error.code}`).toBe(`${who}: ${status} ${code}`);
      expect(r.json.credential).toBeUndefined();
    }
    expect((await db(env, "SELECT id FROM assistants")).length).toBe(before.assistants);
    expect((await db(env, "SELECT credential_hash FROM oauth_access")).length).toBe(before.access);
    expect((await listed(env, ann)).some((a) => a.name === "Sneaked in")).toBe(false);

    // The reverse: a connect credential is not a device credential and opens nothing of the user's interface.
    for (const [method, path] of [
      ["GET", "/v1/items?state=today"],
      ["GET", "/v1/assistants"],
      ["GET", "/v1/devices"],
      ["GET", "/v1/settings"],
      ["DELETE", `/v1/assistants/${bot.id}`],
      ["PATCH", `/v1/assistants/${bot.id}`],
    ] as [string, string][]) {
      const r = await call(env, method, path, { token: bot.credential, ...(method === "PATCH" ? { body: { name: "Renamed by itself" } } : {}) });
      expect(`${method} ${path} ${r.status}`).toBe(`${method} ${path} 401`);
    }
    expect((await candidates(env, bot.credential)).status).toBe(200);
  });

  it("K19 connect credential: the core stores only its hash in the existing access table", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const helper = await connectAssistant(env, ann, { name: "Helper" });
    const bot = await created(env, ann);
    const dump = await everyTable(env);
    expect(dump).not.toContain(bot.credential);
    expect(dump).not.toContain(bot.credential.slice(3));
    // It lives where the hourly access credentials live, bound to this user and this assistant.
    const rows = await db(env, "SELECT credential_hash, user_id, assistant_id, expires_at FROM oauth_access WHERE assistant_id = ?", bot.id);
    expect(rows).toEqual([{ credential_hash: await sha256Hex(bot.credential), user_id: ann.userId, assistant_id: bot.id, expires_at: CONNECT_CREDENTIAL_EXPIRES_AT }]);
    expect(rows[0].credential_hash).toMatch(/^[0-9a-f]{64}$/);
    // The assistant is an ordinary row: no client asked for it, and nobody knows where it runs.
    expect(await db(env, "SELECT user_id, name, kind, steps, built_in, client_id, runs_at, connected_at, last_seen_at, revoked_at FROM assistants WHERE id = ?", bot.id)).toEqual([
      { user_id: ann.userId, name: "Desk bot", kind: "chat", steps: '["deep_dive"]', built_in: null, client_id: null, runs_at: null, connected_at: T0, last_seen_at: null, revoked_at: null },
    ]);
    // It has no refresh credential and no code: there is nothing to renew it with.
    expect(await db(env, "SELECT 1 FROM oauth_refresh WHERE assistant_id = ?", bot.id)).toEqual([]);
    expect(await db(env, "SELECT 1 FROM oauth_codes WHERE assistant_id = ?", bot.id)).toEqual([]);
    // The assistant connected through the allow page keeps its own hourly credential next to it.
    const hourly = await db(env, "SELECT expires_at FROM oauth_access WHERE assistant_id = ?", helper.assistantId);
    expect(hourly).toEqual([{ expires_at: T0 + HOUR }]);
  });

  it("K19 connect credential: every assistant says whether it has one — false for the built-in and the allow-page ones, true for this one", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const helper = await connectAssistant(env, ann, { name: "Helper" });
    const bot = await created(env, ann, { name: "Night bot", kind: "scheduled", steps: ["analysis", "deep_dive"] });
    const all = await listed(env, ann);
    expect(all.map((a) => [a.name, a.built_in, a.fixed_credential])).toEqual([
      ["Built-in assistant", true, false],
      ["Helper", false, false],
      ["Night bot", false, true],
    ]);
    // Each one is what the contract calls an Assistant; without the flag it is not.
    for (const a of all) {
      expect(check(a, ASSISTANT)).toBeNull();
      expect(typeof a.fixed_credential).toBe("boolean");
      const { fixed_credential: _dropped, ...without } = a;
      expect(check(without, ASSISTANT)?.path).toBe("fixed_credential");
      expect(check({ ...a, fixed_credential: null }, ASSISTANT)).not.toBeNull();
    }
    // The other operation that answers with an Assistant carries it too, for both kinds.
    const renamedHelper = await call(env, "PATCH", `/v1/assistants/${helper.assistantId}`, { token: ann.token, body: { name: "Helper 2" } });
    expect(renamedHelper.json.fixed_credential).toBe(false);
    expect(check(renamedHelper.json, ASSISTANT)).toBeNull();
    const changed = await call(env, "PATCH", `/v1/assistants/${bot.id}`, { token: ann.token, body: { name: "Night bot 2", steps: ["deep_dive"] } });
    expect(changed.status).toBe(200);
    expect(changed.json).toMatchObject({ name: "Night bot 2", steps: ["deep_dive"], fixed_credential: true, runs_at: null });
    expect(check(changed.json, ASSISTANT)).toBeNull();
    // Renaming and changing steps leave the credential as it was, and the new steps apply to it at once.
    expect(await toolNames(env, bot.credential)).toEqual(DEEP_DIVE_TOOLS);
    // The dispatch assistant stays out of the list, as before.
    expect((await db(env, "SELECT built_in FROM assistants WHERE user_id = ? AND built_in = 'dispatch'", ann.userId)).length).toBe(1);
    // The device list shows it as an assistant that can be revoked there.
    const devices = (await call(env, "GET", "/v1/devices", { token: ann.token })).json.devices;
    expect(devices.some((d: any) => d.id === bot.id)).toBe(true);
  });

  it("K19 connect credential: with it alone a separate client initializes, lists exactly the tools of its steps and calls one", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bot = await created(env, ann);
    expect((await listed(env, ann)).find((a) => a.id === bot.id).last_seen_at).toBeNull();

    const init = await rpc(env, bot.credential, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "separate client", version: "1" } }, 41);
    expect(init.status).toBe(200);
    expect(init.json.id).toBe(41);
    expect(init.json.error).toBeUndefined();
    expect(init.json.result).toMatchObject({ protocolVersion: "2025-03-26", capabilities: { tools: {} } });

    const list = await rpc(env, bot.credential, "tools/list", undefined, 42);
    expect(list.status).toBe(200);
    expect(list.json.id).toBe(42);
    expect(list.json.error).toBeUndefined();
    expect(list.json.result.tools.map((t: any) => t.name).sort()).toEqual(DEEP_DIVE_TOOLS);

    // An empty list is a successful call.
    const empty = await rpc(env, bot.credential, "tools/call", { name: "list_deep_dive_candidates", arguments: {} }, 43);
    expect(empty.status).toBe(200);
    expect(empty.json.id).toBe(43);
    expect(empty.json.error).toBeUndefined();
    expect(empty.json.result.isError ?? false).toBe(false);
    expect(empty.json.result.structuredContent.candidates).toEqual([]);

    // With something in the deep-read queue the same call lists it, and its content can be read.
    const itemId = await saveText(env, ann.token, "Green tea wants cooler water.", "Tea");
    await call(env, "PUT", `/v1/deep-read-queue/${itemId}`, { token: ann.token });
    const found = await tool(env, bot.credential, "list_deep_dive_candidates");
    expect(found.isError).toBe(false);
    expect(found.data.candidates.map((c: any) => c.item_id)).toEqual([itemId]);
    expect((await tool(env, bot.credential, "get_context", { id: itemId, for: "deep_dive" })).isError).toBe(false);
    expect((await candidates(env, bot.credential)).json.candidates.map((c: any) => c.item_id)).toEqual([itemId]);

    // Outside its steps it is refused, on the plain operation and as a tool.
    const refused = await call(env, "POST", "/v1/assistant/claims", { token: bot.credential, body: { kind: "analysis" } });
    expect(refused.status).toBe(403);
    expect(refused.json.error.code).toBe("forbidden");
    // As a tool the refusal is an error result inside an HTTP 200: a client must read isError, not the status alone.
    const viaTool = await rpc(env, bot.credential, "tools/call", { name: "claim_work", arguments: { kind: "analysis" } });
    expect(viaTool.status).toBe(200);
    expect(viaTool.json.error).toBeUndefined();
    expect(viaTool.json.result.isError).toBe(true);
    expect(viaTool.json.result._meta.status).toBe(403);
    expect(viaTool.json.result.structuredContent.error.code).toBe("forbidden");

    // It has come now, and the list says when.
    expect((await listed(env, ann)).find((a) => a.id === bot.id).last_seen_at).toBe(new Date(T0).toISOString());
  });

  it("K19 connect credential: a scheduled one gets the same tools as an allow-page assistant with the same steps, and does the work", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const steps = ["analysis", "digest", "deep_read"];
    const helper = await connectAssistant(env, ann, { name: "Helper", kind: "scheduled", steps });
    const bot = await created(env, ann, { name: "Night bot", kind: "scheduled", steps });
    expect(await toolNames(env, bot.credential)).toEqual(await toolNames(env, helper.access));
    expect(await toolNames(env, bot.credential)).not.toContain("save_note");
    // The user gives it the analysis, as for any other assistant.
    expect((await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { roles: { analysis: bot.id } } })).status).toBe(200);
    const itemId = await saveText(env, ann.token, "Oolong sits in between.");
    await coreTriage(env);
    // "Is there work" is a plain request, with no model and no endpoint in between.
    expect((await call(env, "GET", "/v1/assistant/work", { token: bot.credential })).json.work).toEqual([expect.objectContaining({ kind: "analysis", count: 1 })]);
    const c = await claim(env, bot.credential, "analysis");
    expect(c.work.map((w: any) => w.ref)).toEqual([itemId]);
    const handed = await submit(env, bot.credential, c.claim_id, [analysis(itemId)]);
    expect(handed.status).toBe(200);
    expect(handed.json.outcomes).toEqual([expect.objectContaining({ accepted: true })]);
    // The analysis is signed with its name.
    expect((await call(env, "GET", `/v1/items/${itemId}`, { token: ann.token })).json.analysis.assistant).toEqual({ id: bot.id, name: "Night bot" });
  });

  it("K19 connect credential: name, kind and steps follow the rules of the allow page", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    await connectAssistant(env, ann, { name: "Helper" });
    for (const [why, body, status, code] of [
      ["a chat assistant can only deep dive", { name: "A", kind: "chat", steps: ["analysis"] }, 400, "bad_request"],
      ["a chat assistant can only deep dive, even next to deep_dive", { name: "A", kind: "chat", steps: ["deep_dive", "digest"] }, 400, "bad_request"],
      ["triage is never given", { name: "A", kind: "scheduled", steps: ["triage"] }, 400, "bad_request"],
      ["at least one step", { name: "A", kind: "scheduled", steps: [] }, 400, "bad_request"],
      ["an unknown step", { name: "A", kind: "scheduled", steps: ["read_everything"] }, 400, "bad_request"],
      ["an unknown kind", { name: "A", kind: "robot", steps: ["deep_dive"] }, 400, "bad_request"],
      ["no kind", { name: "A", steps: ["deep_dive"] }, 400, "bad_request"],
      ["no steps", { name: "A", kind: "chat" }, 400, "bad_request"],
      ["no name", { kind: "chat", steps: ["deep_dive"] }, 400, "bad_request"],
      ["an empty name", { name: "", kind: "chat", steps: ["deep_dive"] }, 400, "bad_request"],
      ["a name of spaces", { name: "   ", kind: "chat", steps: ["deep_dive"] }, 400, "bad_request"],
      ["a name of 41 characters", { name: "x".repeat(41), kind: "chat", steps: ["deep_dive"] }, 400, "bad_request"],
      ["a field the contract does not have", { ...CHAT, name: "A", expires_in_days: 30 }, 400, "bad_request"],
      ["the client may not choose the credential", { ...CHAT, name: "A", credential: "ke_" + "B".repeat(43) }, 400, "bad_request"],
      ["the name of an allow-page assistant", { ...CHAT, name: "Helper" }, 409, "conflict"],
      ["the name of the built-in assistant", { ...CHAT, name: "Built-in assistant" }, 409, "conflict"],
    ] as [string, unknown, number, string][]) {
      const r = await create(env, ann.token, body);
      expect(`${why}: ${r.status} ${r.json.error.code}`).toBe(`${why}: ${status} ${code}`);
    }
    expect((await call(env, "POST", "/v1/assistants/credentials", { token: ann.token })).status).toBe(400);
    expect((await listed(env, ann)).map((a) => a.name)).toEqual(["Built-in assistant", "Helper"]);
    expect((await db(env, "SELECT credential_hash FROM oauth_access")).length).toBe(1);

    // What is allowed: the longest name, surrounding spaces dropped, a step named twice counted once.
    const long = await create(env, ann.token, { name: "y".repeat(40), kind: "scheduled", steps: ["analysis", "digest", "deep_read", "deep_dive"] });
    expect(long.status).toBe(201);
    const trimmed = await create(env, ann.token, { name: "  Desk bot  ", kind: "chat", steps: ["deep_dive", "deep_dive"] });
    expect(trimmed.status).toBe(201);
    expect(trimmed.json.assistant).toMatchObject({ name: "Desk bot", steps: ["deep_dive"] });
    // The same name again is refused, whatever the spaces; another user may use it.
    expect((await create(env, ann.token, { ...CHAT, name: "Desk bot " })).status).toBe(409);
    const bob = await signIn(env, "bob@example.com");
    expect((await create(env, bob.token)).status).toBe(201);
    // Once revoked, the name is free again and the new one has a credential of its own.
    expect((await call(env, "DELETE", `/v1/assistants/${trimmed.json.assistant.id}`, { token: ann.token })).status).toBe(204);
    const reused = await create(env, ann.token);
    expect(reused.status).toBe(201);
    expect(reused.json.credential).not.toBe(trimmed.json.credential);
    expect((await candidates(env, trimmed.json.credential)).status).toBe(401);
    expect((await candidates(env, reused.json.credential)).status).toBe(200);
  });

  it("K19 connect credential: it has no expiry — years later and after every clean-up it still works, while an hourly credential is long gone", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const helper = await connectAssistant(env, ann, { name: "Helper" });
    const bot = await created(env, ann);
    expect((await candidates(env, helper.access)).status).toBe(200);

    advance(HOUR + MINUTE);
    await runHourly(env);
    expect((await candidates(env, helper.access)).status).toBe(401);
    expect((await candidates(env, bot.credential)).status).toBe(200);

    // Three years on, never used in between; the hourly clean-up has run.
    await leap(env, ann, 3 * 365 * DAY);
    await runHourly(env);
    expect(await db(env, "SELECT expires_at FROM oauth_access")).toEqual([{ expires_at: CONNECT_CREDENTIAL_EXPIRES_AT }]);
    const late = await rpc(env, bot.credential, "tools/call", { name: "list_deep_dive_candidates", arguments: {} });
    expect(late.status).toBe(200);
    expect(late.json.result.isError ?? false).toBe(false);
    expect((await listed(env, ann)).find((a) => a.id === bot.id).last_seen_at).toBe(new Date(T0 + HOUR + MINUTE + 3 * 365 * DAY).toISOString());
    // The instant it is stored with is later than any date the core can be asked about.
    expect(new Date(CONNECT_CREDENTIAL_EXPIRES_AT).toISOString()).toBe("9999-12-31T23:59:59.000Z");
  });

  it("K19 connect credential: revoking the assistant refuses the same credential at once and puts back what it had claimed", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bot = await created(env, ann, { name: "Night bot", kind: "scheduled", steps: ["analysis", "deep_dive"] });
    await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { roles: { analysis: bot.id } } });
    const itemId = await saveText(env, ann.token, "Claimed by the bot.");
    await coreTriage(env);
    const c = await claim(env, bot.credential, "analysis");
    expect((await db(env, "SELECT id FROM items WHERE claim_id IS NOT NULL")).length).toBe(1);

    // Before: 200 with this credential.
    const before = await rpc(env, bot.credential, "tools/call", { name: "list_deep_dive_candidates", arguments: {} });
    expect(before.status).toBe(200);
    expect(before.json.result.isError ?? false).toBe(false);
    expect((await candidates(env, bot.credential)).status).toBe(200);

    expect((await call(env, "DELETE", `/v1/assistants/${bot.id}`, { token: ann.token })).status).toBe(204);

    // After: 401 with the same credential, on the endpoint and on the plain operations, and the answer does not repeat it.
    const after = await rpc(env, bot.credential, "tools/call", { name: "list_deep_dive_candidates", arguments: {} });
    expect(after.status).toBe(401);
    expect(after.headers.get("www-authenticate")).toContain("resource_metadata=");
    expect(after.text).not.toContain(bot.credential);
    const plain = await candidates(env, bot.credential);
    expect(plain.status).toBe(401);
    expect(plain.json.error.code).toBe("unauthorized");
    expect(plain.text).not.toContain(bot.credential);
    expect((await submit(env, bot.credential, c.claim_id, [analysis(itemId)])).status).toBe(401);
    // Its hash is gone, its claim is back, and the step it was the default for falls back to the built-in assistant.
    expect(await db(env, "SELECT 1 FROM oauth_access WHERE assistant_id = ?", bot.id)).toEqual([]);
    expect(await db(env, "SELECT id FROM items WHERE claim_id IS NOT NULL")).toEqual([]);
    expect(await db(env, "SELECT id FROM claims WHERE status = 'active'")).toEqual([]);
    const left = await listed(env, ann);
    expect(left.map((a) => a.name)).toEqual(["Built-in assistant"]);
    expect((await call(env, "GET", "/v1/settings", { token: ann.token })).json.roles.analysis).toBe(left[0].id);
    // Revoking twice finds nothing.
    expect((await call(env, "DELETE", `/v1/assistants/${bot.id}`, { token: ann.token })).status).toBe(404);

    // The device list revokes it the same way.
    const viaDevices = await created(env, ann, { ...CHAT, name: "Second bot" });
    expect((await candidates(env, viaDevices.credential)).status).toBe(200);
    expect((await call(env, "DELETE", `/v1/devices/${viaDevices.id}`, { token: ann.token })).status).toBe(204);
    expect((await candidates(env, viaDevices.credential)).status).toBe(401);

    // Whoever holds it can also give it up at the revocation endpoint: that revokes the assistant too (the tests further down).
    const givenUp = await created(env, ann, { ...CHAT, name: "Third bot" });
    expect((await giveUp(env, givenUp.credential)).status).toBe(200);
    expect((await candidates(env, givenUp.credential)).status).toBe(401);
    expect(await db(env, "SELECT 1 FROM oauth_access WHERE assistant_id = ?", givenUp.id)).toEqual([]);
    expect((await listed(env, ann)).map((a) => a.name)).toEqual(["Built-in assistant"]);
  });

  it("K19 connect credential: it reads only the account that created it, and another account can neither see nor revoke the assistant", async () => {
    const env = makeEnv();
    const ann = await signIn(env, "ann@example.com");
    const bob = await signIn(env, "bob@example.com");
    const annsItem = await saveText(env, ann.token, "Ann's private thought about tea.", "Ann's tea");
    const bobsItem = await saveText(env, bob.token, "Bob's private thought about coffee.", "Bob's coffee");
    await call(env, "PUT", `/v1/deep-read-queue/${annsItem}`, { token: ann.token });
    await call(env, "PUT", `/v1/deep-read-queue/${bobsItem}`, { token: bob.token });
    const annsBot = await created(env, ann, { ...CHAT, name: "Ann's bot" });
    const bobsBot = await created(env, bob, { ...CHAT, name: "Bob's bot" });

    // Each credential lists its own account's item and nothing of the other. The list holds the id of the item,
    // and sixteen characters drawn from sixty-four spell "tea" about once in 18,700 ids, so the list is looked
    // through without the ids that are in the database, whichever table holds them. Only a whole run of id
    // characters that is one of these ids is left out: anything else stays in, however much it looks like an id
    // (core#208).
    const ids = new Set<string>();
    for (const { name } of await db(env, "SELECT name FROM sqlite_master WHERE type = 'table'")) {
      if (/^(sqlite_|_cf_|d1_)/i.test(name)) continue;
      const rows = await db(env, `SELECT id FROM "${name}"`).catch(() => []); // a table without an id column
      for (const row of rows) if (typeof row.id === "string") ids.add(row.id);
    }
    expect([ids.has(annsItem), ids.has(bobsItem)]).toEqual([true, true]);
    const withoutIds = (text: string) => text.replace(/[\w-]+/g, (run) => (ids.has(run) ? "" : run));
    expect(withoutIds(`{"item_id":"${annsItem}","title":"itm_tea_is_no_id"}`)).toBe('{"item_id":"","title":"itm_tea_is_no_id"}');
    for (const [bot, own, other, word] of [
      [annsBot, annsItem, bobsItem, "coffee"],
      [bobsBot, bobsItem, annsItem, "tea"],
    ] as [typeof annsBot, string, string, string][]) {
      const list = await tool(env, bot.credential, "list_deep_dive_candidates");
      expect(list.data.candidates.map((c: any) => c.item_id)).toEqual([own]);
      expect(withoutIds(JSON.stringify(list.data))).not.toContain(word);
      expect((await tool(env, bot.credential, "get_context", { id: own, for: "deep_dive" })).isError).toBe(false);
      expect((await tool(env, bot.credential, "get_context", { id: other, for: "deep_dive" })).status).toBe(404);
      expect((await call(env, "GET", `/v1/assistant/items/${other}/context?for=deep_dive`, { token: bot.credential })).status).toBe(404);
      expect((await call(env, "POST", "/v1/assistant/deep-dive-requests", { token: bot.credential, body: { item_id: other } })).status).toBe(404);
      const note = await call(env, "POST", "/v1/assistant/notes", { token: bot.credential, body: { title: "Stolen", body: "Should not be stored.", item_id: other }, idem: "isolation-" + own });
      expect(note.status).toBe(404);
    }
    expect(await db(env, "SELECT id FROM notes")).toEqual([]);

    // Bob cannot list Ann's assistant, in the assistants or among the devices.
    for (const path of ["/v1/assistants", "/v1/devices", "/v1/status", "/v1/settings"]) {
      const r = await call(env, "GET", path, { token: bob.token });
      expect(r.status).toBe(200);
      expect(r.text).not.toContain(annsBot.id);
      expect(r.text).not.toContain("Ann's bot");
    }
    expect((await listed(env, bob)).map((a) => a.name)).toEqual(["Built-in assistant", "Bob's bot"]);
    // Nor rename it, change its steps, revoke it, or give it a step of his own account.
    for (const [method, path, body] of [
      ["PATCH", `/v1/assistants/${annsBot.id}`, { name: "Bob's now" }],
      ["PATCH", `/v1/assistants/${annsBot.id}`, { steps: ["deep_dive"] }],
      ["DELETE", `/v1/assistants/${annsBot.id}`],
      ["DELETE", `/v1/devices/${annsBot.id}`],
    ] as [string, string, unknown?][]) {
      const r = await call(env, method, path, { token: bob.token, body });
      expect(`${method} ${path} ${r.status}`).toBe(`${method} ${path} 404`);
    }
    expect((await call(env, "PATCH", "/v1/settings", { token: bob.token, body: { roles: { deep_dive: annsBot.id } } })).status).not.toBe(200);
    // Ann's assistant is as it was, and its credential still works.
    expect((await listed(env, ann)).find((a) => a.id === annsBot.id)).toMatchObject({ name: "Ann's bot", steps: ["deep_dive"], fixed_credential: true });
    expect((await candidates(env, annsBot.credential)).json.candidates.map((c: any) => c.item_id)).toEqual([annsItem]);
    // Revoking Bob's own leaves Ann's alone.
    expect((await call(env, "DELETE", `/v1/assistants/${bobsBot.id}`, { token: bob.token })).status).toBe(204);
    expect((await candidates(env, bobsBot.credential)).status).toBe(401);
    expect((await candidates(env, annsBot.credential)).status).toBe(200);
  });

  it("K19 connect credential: a user creates at most the day's limit; a refused name does not count; another user and the next day are not affected", async () => {
    const env = makeEnv();
    const ann = await signIn(env, "ann@example.com");
    const bob = await signIn(env, "bob@example.com");
    const limit = LIMITS.connect_credentials_per_user_per_day;
    expect(limit).toBe(10);
    for (let i = 1; i <= 3; i++) expect((await create(env, ann.token, { ...CHAT, name: `Bot ${i}` })).status).toBe(201);
    // Names already in use, and requests that break the rules, are answered without counting.
    for (let i = 0; i < 12; i++) expect((await create(env, ann.token, { ...CHAT, name: "Bot 1" })).status).toBe(409);
    for (let i = 0; i < 12; i++) expect((await create(env, ann.token, { name: "Odd", kind: "chat", steps: ["digest"] })).status).toBe(400);
    for (let i = 4; i <= limit; i++) expect((await create(env, ann.token, { ...CHAT, name: `Bot ${i}` })).status).toBe(201);

    const over = await create(env, ann.token, { ...CHAT, name: "One too many" });
    expect(over.status).toBe(429);
    expect(over.json.error.code).toBe("rate_limited");
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(over.json.credential).toBeUndefined();
    expect((await listed(env, ann)).filter((a) => a.fixed_credential).length).toBe(limit);
    // Revoking one does not give a place back the same day.
    const first = (await listed(env, ann)).find((a) => a.name === "Bot 1");
    expect((await call(env, "DELETE", `/v1/assistants/${first.id}`, { token: ann.token })).status).toBe(204);
    expect((await create(env, ann.token, { ...CHAT, name: "One too many" })).status).toBe(429);
    // The limit is per user, and the key that counts holds no credential.
    expect((await create(env, bob.token)).status).toBe(201);
    const keys = (await db(env, "SELECT key, count FROM rate_limits WHERE key LIKE 'connect-credential:%'")).map((k) => k.key).sort();
    expect(keys).toEqual([`connect-credential:${ann.userId}`, `connect-credential:${bob.userId}`].sort());
    // The next day it works again.
    advance(DAY);
    expect((await create(env, ann.token, { ...CHAT, name: "Next day" })).status).toBe(201);
  });

  it("K19 connect credential: it stops with a suspended account and with a deleted one", async () => {
    const env = makeEnv();
    const ann = await signIn(env, "ann@example.com");
    const bob = await signIn(env, "bob@example.com");
    const annsBot = await created(env, ann, { ...CHAT, name: "Ann's bot" });
    const bobsBot = await created(env, bob, { ...CHAT, name: "Bob's bot" });

    expect((await call(env, "POST", `/admin/users/${ann.userId}/suspend`, { token: ADMIN })).status).toBeLessThan(300);
    expect((await candidates(env, annsBot.credential)).status).toBe(401);
    expect((await rpc(env, annsBot.credential, "ping")).status).toBe(401);
    expect((await candidates(env, bobsBot.credential)).status).toBe(200);
    // Nothing was used up: the operator restores the account and the same credential works again, as for the other credentials of an assistant.
    expect((await call(env, "POST", `/admin/users/${ann.userId}/restore`, { token: ADMIN })).status).toBeLessThan(300);
    expect((await candidates(env, annsBot.credential)).status).toBe(200);

    // The user deletes the account: the assistant and the hash go with everything else.
    const gone = await call(env, "DELETE", "/v1/account", { token: bob.token, body: { confirm_email: bob.email } });
    expect(gone.status).toBe(204);
    expect((await candidates(env, bobsBot.credential)).status).toBe(401);
    expect(await db(env, "SELECT 1 FROM oauth_access WHERE user_id = ?", bob.userId)).toEqual([]);
    expect(await db(env, "SELECT 1 FROM assistants WHERE user_id = ?", bob.userId)).toEqual([]);
    expect((await candidates(env, annsBot.credential)).status).toBe(200);
  });

  it("K19 connect credential at the revocation endpoint: giving it up is the user's own revoke, item for item", async () => {
    const env = makeEnv();
    // Two accounts made the same way; one revokes in the list, the other's assistant hands its credential in.
    const viaList = await busyBot(env, "ann@example.com");
    const before = await after(env, viaList.user, viaList.bot.id);
    expect(before).toEqual({
      listed: ["Built-in assistant", "Night bot"],
      among_devices: true,
      row: { revoked: 0 },
      access: 1,
      refresh: 0,
      codes: 0,
      claims: ["analysis active", "deep_read active"],
      items: [
        { title: "Claimed", claimed: true, dispatch_to: "the bot" },
        { title: "Queued", claimed: false, dispatch_to: "the bot" },
        { title: "Waiting", claimed: false, dispatch_to: "the bot" },
      ],
      queue: [true],
      roles: { analysis: "the bot", digest: "Built-in assistant", deep_read: "the bot", deep_dive: "the bot" },
    });
    expect((await call(env, "DELETE", `/v1/assistants/${viaList.bot.id}`, { token: viaList.user.token })).status).toBe(204);
    const listWay = await after(env, viaList.user, viaList.bot.id);

    const viaEndpoint = await busyBot(env, "bob@example.com");
    expect(await after(env, viaEndpoint.user, viaEndpoint.bot.id)).toEqual(before);
    const r = await giveUp(env, viaEndpoint.bot.credential);
    expect(r.status).toBe(200);
    expect(r.json).toEqual({});
    const endpointWay = await after(env, viaEndpoint.user, viaEndpoint.bot.id);

    // The same in every respect: gone from both lists, credential deleted, claims back, steps and waiting items fallen back.
    expect(endpointWay).toEqual(listWay);
    expect(endpointWay).toEqual({
      listed: ["Built-in assistant"],
      among_devices: false,
      row: { revoked: 1 },
      access: 0,
      refresh: 0,
      codes: 0,
      claims: ["analysis released", "deep_read released"],
      items: [
        { title: "Claimed", claimed: false, dispatch_to: "Built-in assistant" },
        { title: "Queued", claimed: false, dispatch_to: "Built-in assistant" },
        { title: "Waiting", claimed: false, dispatch_to: "Built-in assistant" },
      ],
      queue: [false],
      roles: { analysis: "Built-in assistant", digest: "Built-in assistant", deep_read: null, deep_dive: null },
    });
    // The same credential is refused from then on, on the endpoint and on the plain operations.
    for (const bot of [viaList.bot, viaEndpoint.bot]) {
      expect((await rpc(env, bot.credential, "tools/call", { name: "list_deep_dive_candidates", arguments: {} })).status).toBe(401);
      expect((await candidates(env, bot.credential)).status).toBe(401);
      expect((await call(env, "GET", "/v1/assistant/work", { token: bot.credential })).status).toBe(401);
    }
  });

  it("K19 connect credential at the revocation endpoint: handing it in again changes nothing, and the assistant is as gone as a revoked one", async () => {
    const env = makeEnv();
    const { user, bot } = await busyBot(env, "ann@example.com");
    expect((await giveUp(env, bot.credential)).status).toBe(200);
    const once = await after(env, user, bot.id);
    const tables = await everyTable(env, ["rate_limits"]);
    const again = await giveUp(env, bot.credential);
    expect(again.status).toBe(200);
    expect(again.json).toEqual({});
    expect(await after(env, user, bot.id)).toEqual(once);
    expect(await everyTable(env, ["rate_limits"])).toBe(tables);
    // To the manage device it is a revoked assistant: not found, by either door.
    expect((await call(env, "DELETE", `/v1/assistants/${bot.id}`, { token: user.token })).status).toBe(404);
    expect((await call(env, "DELETE", `/v1/devices/${bot.id}`, { token: user.token })).status).toBe(404);
    expect((await call(env, "PATCH", `/v1/assistants/${bot.id}`, { token: user.token, body: { name: "Back again" } })).status).toBe(404);
    // Its name is free for a new one.
    expect((await create(env, user.token, { name: "Night bot", kind: "scheduled", steps: ["analysis"] })).status).toBe(201);
  });

  it("K19 connect credential at the revocation endpoint: an allow-page assistant is treated as before — its credentials go, it stays in the list with its steps", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    for (const [which, name] of [["refresh", "Helper R"], ["access", "Helper A"]] as const) {
      const helper = await connectAssistant(env, ann, { name, kind: "scheduled", steps: ["analysis", "deep_read", "deep_dive"] });
      expect((await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { roles: { analysis: helper.assistantId, deep_read: helper.assistantId, deep_dive: helper.assistantId } } })).status).toBe(200);
      await saveText(env, ann.token, `Claimed by ${name}.`, `Claimed by ${name}`);
      await coreTriage(env);
      await refresh(env, helper); // the clock moved; the assistant renews on its own
      await claim(env, helper.access, "analysis");
      const before = await after(env, ann, helper.assistantId);
      expect(before.claims).toContain("analysis active");

      const r = await giveUp(env, helper[which]);
      expect(`${which}: ${r.status} ${JSON.stringify(r.json)}`).toBe(`${which}: 200 {}`);
      // Both of its credentials stop, and the refresh credential gets no new one.
      expect((await candidates(env, helper.access)).status).toBe(401);
      expect((await rpc(env, helper.access, "ping")).status).toBe(401);
      expect((await call(env, "POST", "/oauth/token", { form: { grant_type: "refresh_token", refresh_token: helper.refresh, client_id: helper.clientId } })).json.error).toBe("invalid_grant");
      // It stays: in the list, not revoked, the default for the same steps, with the item still waiting for it. Only its claim went back.
      const now = await after(env, ann, helper.assistantId);
      expect(now).toEqual({ ...before, access: 0, refresh: 0, claims: before.claims.map((c) => c.replace("analysis active", "analysis released")), items: before.items.map((i) => ({ ...i, claimed: false })) });
      expect(now.listed).toContain(name);
      expect(now.among_devices).toBe(true);
      expect(now.row).toEqual({ revoked: 0 });
      expect(now.roles).toMatchObject({ analysis: "the bot", deep_read: "the bot", deep_dive: "the bot" });
      expect((await listed(env, ann)).find((a) => a.id === helper.assistantId)).toMatchObject({ fixed_credential: false, runs_at: "assistant.example" });
    }
  });

  it("K19 connect credential at the revocation endpoint: a value it does not know, an empty one or none is 200 and changes nothing", async () => {
    const env = makeEnv();
    const { user, bot } = await busyBot(env, "ann@example.com");
    const helper = await connectAssistant(env, user, { name: "Helper" });
    const tables = await everyTable(env, ["rate_limits"]);
    for (const [what, token] of [
      ["a value of the same shape", "ke_" + "A".repeat(43)],
      ["the credential without its prefix", bot.credential.slice(3)],
      ["the credential with a character more", bot.credential + "x"],
      ["the hash the core keeps", await sha256Hex(bot.credential)],
      ["the assistant's id", bot.id],
      ["an empty value", ""],
    ] as [string, string][]) {
      const r = await giveUp(env, token);
      expect(`${what}: ${r.status} ${JSON.stringify(r.json)}`).toBe(`${what}: 200 {}`);
    }
    // A request with no body at all is refused by the contract's own check, as before, and changes nothing either.
    expect((await giveUp(env, undefined)).status).toBe(400);
    expect(await everyTable(env, ["rate_limits"])).toBe(tables);
    expect((await candidates(env, bot.credential)).status).toBe(200);
    expect((await candidates(env, helper.access)).status).toBe(200);
    expect((await listed(env, user)).map((a) => a.name)).toEqual(["Built-in assistant", "Night bot", "Helper"]);
  });

  it("K19 connect credential at the revocation endpoint: it touches the one assistant — the account's others and another account's go on working", async () => {
    const env = makeEnv();
    const ann = await signIn(env, "ann@example.com");
    const bob = await signIn(env, "bob@example.com");
    const givenUp = await created(env, ann, { ...CHAT, name: "Ann's first bot" });
    const annsOther = await created(env, ann, { ...CHAT, name: "Ann's second bot" });
    const annsHelper = await connectAssistant(env, ann, { name: "Ann's helper" });
    const bobsBot = await created(env, bob, { ...CHAT, name: "Bob's bot" });
    const bobsHelper = await connectAssistant(env, bob, { name: "Bob's helper" });
    expect((await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { roles: { deep_dive: annsOther.id } } })).status).toBe(200);
    expect((await call(env, "PATCH", "/v1/settings", { token: bob.token, body: { roles: { deep_dive: bobsBot.id } } })).status).toBe(200);
    const bobBefore = await after(env, bob, bobsBot.id);

    expect((await giveUp(env, givenUp.credential)).status).toBe(200);

    expect((await candidates(env, givenUp.credential)).status).toBe(401);
    for (const [whose, token] of [["Ann's second bot", annsOther.credential], ["Ann's helper", annsHelper.access], ["Bob's bot", bobsBot.credential], ["Bob's helper", bobsHelper.access]] as const) {
      expect(`${whose}: ${(await candidates(env, token)).status}`).toBe(`${whose}: 200`);
    }
    expect((await listed(env, ann)).map((a) => a.name)).toEqual(["Built-in assistant", "Ann's second bot", "Ann's helper"]);
    expect((await call(env, "GET", "/v1/settings", { token: ann.token })).json.roles.deep_dive).toBe(annsOther.id);
    expect(await after(env, bob, bobsBot.id)).toEqual(bobBefore);
    expect((await db(env, "SELECT credential_hash FROM oauth_access")).length).toBe(4);
    expect((await call(env, "POST", "/oauth/token", { form: { grant_type: "refresh_token", refresh_token: annsHelper.refresh, client_id: annsHelper.clientId } })).status).toBe(200);
  });

  it("K19 connect credential at the revocation endpoint: neither the answers nor what the core prints hold the credential", async () => {
    const env = makeEnv();
    const { bot } = await busyBot(env, "ann@example.com");
    const said: unknown[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void said.push(...args)));
    try {
      const answers = [await giveUp(env, bot.credential), await giveUp(env, bot.credential), await candidates(env, bot.credential), await rpc(env, bot.credential, "ping"), await giveUp(env, bot.credential + "x")];
      expect(answers.map((a) => a.status)).toEqual([200, 200, 401, 401, 200]);
      for (const a of answers) {
        expect(a.text).not.toContain(bot.credential);
        expect(a.text).not.toContain(bot.credential.slice(3));
        expect(JSON.stringify([...a.headers])).not.toContain(bot.credential.slice(3));
      }
      expect(answers[0].text).toBe("{}");
      const printed = said.map((x) => (typeof x === "string" ? x : x instanceof Error ? `${x.message} ${x.stack}` : JSON.stringify(x))).join("\n");
      expect(printed).not.toContain(bot.credential.slice(3));
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("K19 oauth: the protected resource metadata is also served at the address formed from the endpoint's path", async () => {
    const env = makeEnv();
    const root = await call(env, "GET", "/.well-known/oauth-protected-resource");
    const withPath = await call(env, "GET", "/.well-known/oauth-protected-resource/mcp");
    expect(withPath.status).toBe(200);
    expect(withPath.json).toEqual(root.json);
    expect(withPath.json).toMatchObject({ resource: "https://core.test/mcp", authorization_servers: ["https://core.test"] });
    // The 401 of the endpoint keeps pointing at the root address.
    expect((await rpc(env, null, "initialize", {})).headers.get("www-authenticate")).toBe('Bearer resource_metadata="https://core.test/.well-known/oauth-protected-resource"');
  });
});
