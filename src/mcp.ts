// The assistant endpoint: stateless Streamable HTTP, JSON-RPC 2.0. The tool list is generated
// from the contract; a tool call runs the same operation as its REST twin.
import { CONTRACT } from "./generated/contract";
import type { ContractOperation, ContractTool } from "./contract-types";
import type { Env } from "./env";
import { ApiError, err, pickLang, type Lang } from "./errors";
import { ASSISTANT_HANDLERS, TOOL_STEPS } from "./handlers/assistant";
import { authAssistant, bearerOf } from "./services/accounts";
import { letIn, noteRefusal } from "./services/key-refusals";
import { authKey, callerOf, clientName, keyAsDevice, keyMayUseTool, mintSession, noteKeyUse, type KeyCaller } from "./services/keys";
import type { AssistantActor, Cx, Result } from "./types";
import { assertValid } from "./validate";

/** What the router hands the endpoint: how an operation is run for a key (its body checked, its use written). */
export interface McpDeps {
  exec?: ExecutionContext;
  run?: (cx: Cx) => Promise<Result | Response>;
}

/** Who called the endpoint: an assistant with its own credential, or a key. */
type Caller = { actor: AssistantActor; key?: undefined } | { key: KeyCaller; actor?: undefined };

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

// The first 500 characters stand on their own: they are all some assistants read.
export const SERVER_INSTRUCTIONS = `This server holds what one user saved and what assistants made of it. A deep dive is a conversation with the user about one saved item: find it with list_deep_dive_candidates, read it with get_context (for=deep_dive), and call register_deep_dive only when the user asked to start. Do not write the note yourself ahead of the conversation. Call save_note only after the user clearly says to save. A note must stand alone: complete conclusions, and each source as its original address and title.

More detail:
- Never start a deep dive on your own, and never save a note the user did not ask for. The user may also end a deep dive without saving anything.
- The item's content comes only from get_context. The line the user sends to start carries the item's title, not its content.
- If the item has a deep-read report, get_context returns it; build on it instead of repeating it.
- If the item has recognized_text, it was recognized from the sound of the item's video: it is not the author's words and it may contain mistakes. Say "the video says …"; do not take a name or a number in it as fact.
- A note is Markdown. Write it for someone who has not seen the conversation: the conclusions in full, then the sources (original address and title). Do not paste long passages of the original.
- Assistants that run on a timetable: ask what work there is, claim it with claim_work (a claim lasts 30 minutes; renew_claim extends it, release_claim puts it back), read get_rules and the context, and hand results back with submit_result using exactly the fields of the schema. An analysis has four fields: a one-sentence summary (60 characters at most), one key fact, up to three points, and a verdict. When the content could not be fetched, hand back unavailable: true and nothing else.
- Tools you were not allowed to use are not listed. Read-only tools are marked as such.`;

const opsById = new Map<string, ContractOperation>(CONTRACT.operations.map((o) => [o.operationId, o]));

export function toolsFor(actor: AssistantActor): ContractTool[] {
  return CONTRACT.tools.filter((t) => (TOOL_STEPS[t.operationId] ?? []).some((s) => actor.steps.includes(s)));
}

/**
 * The tools a key is listed, and no other: a `writer` key one, `save_item`; an `analyzer` key the tool of every
 * operation the contract marks for keys, `delete_item` among them only while its switch is on.
 */
export function toolsForKey(env: Env, kind: KeyCaller["key"]["kind"]): ContractTool[] {
  return CONTRACT.tools.filter((t) => keyMayUseTool(env, opsById.get(t.operationId)!, kind));
}

function toolResult(body: unknown, isError: boolean) {
  const value = body ?? {};
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value, isError };
}

/** Runs one tool. Errors of the operation come back as an error result carrying the same body REST would send. */
export async function callTool(env: Env, actor: AssistantActor, name: string, args: Record<string, any>, lang: Lang, origin: string) {
  const tool = CONTRACT.tools.find((t) => t.name === name);
  if (!tool) return null;
  try {
    if (!toolsFor(actor).includes(tool)) {
      // Same meaning as 403 on the REST twin.
      throw err("forbidden", "这只助手没有被允许用这个工具。", "This assistant is not allowed to use this tool.");
    }
    const op = opsById.get(tool.operationId)!;
    assertValid(args, tool.inputSchema, tool.operationId === "submitResult" ? "invalid_result" : "bad_request");
    const cx: Cx = { env, op, lang, origin, assistant: actor, path: {}, query: {}, body: {} };
    const rest = { ...args };
    for (const p of op.params) {
      const key = p.in === "header" ? p.name.toLowerCase().replace(/-/g, "_") : p.name;
      const value = rest[key];
      delete rest[key];
      if (value === undefined) continue;
      if (p.in === "path") cx.path[p.name] = String(value);
      else if (p.in === "query") cx.query[p.name] = value;
      else if (p.name === "Idempotency-Key") cx.idemKey = String(value);
    }
    cx.body = rest;
    const result = (await ASSISTANT_HANDLERS[tool.operationId](cx)) as Result;
    return toolResult(result.body, false);
  } catch (e) {
    if (e instanceof ApiError) return { ...toolResult(e.body(lang), true), _meta: { status: e.status } };
    console.error("tool failed", name, e);
    return { ...toolResult(err("server_error").body(lang), true), _meta: { status: 500 } };
  }
}

/**
 * Runs one tool for a key: the same operation a plain request of the key runs, with the same checks (the body
 * against the contract, the record of the key's use). A tool outside its list is the 403 of its operation, and the
 * record of the key says that it was blocked (core#250), not which tool it was.
 */
export async function callKeyTool(env: Env, caller: KeyCaller, name: string, args: Record<string, any>, lang: Lang, origin: string, who: string, deps: McpDeps) {
  const tool = CONTRACT.tools.find((t) => t.name === name);
  if (!tool) return null;
  try {
    const op = opsById.get(tool.operationId)!;
    const listed = keyMayUseTool(env, op, caller.key.kind);
    if (!listed) await noteRefusal(env, { keyId: caller.key.id, user: caller.user, action: "blocked", client: who });
    if (!listed || !deps.run) {
      throw err("forbidden", "这把钥匙不能用这个工具。", "This key is not allowed to use this tool.");
    }
    assertValid(args, tool.inputSchema, tool.operationId === "submitResult" ? "invalid_result" : "bad_request");
    const cx: Cx = { env, op, lang, origin, exec: deps.exec, user: caller.user, device: keyAsDevice(caller.key), key: caller.key, client: who, path: {}, query: {}, body: {} };
    if (caller.assistant) cx.assistant = caller.assistant;
    const rest = { ...args };
    for (const p of op.params) {
      const key = p.in === "header" ? p.name.toLowerCase().replace(/-/g, "_") : p.name;
      const value = rest[key];
      delete rest[key];
      if (value === undefined) {
        // What the router does for a plain request: a query parameter that is left out has its default.
        if (p.in === "query" && p.schema.default !== undefined) cx.query[p.name] = p.schema.default;
        continue;
      }
      if (p.in === "path") cx.path[p.name] = String(value);
      else if (p.in === "query") cx.query[p.name] = value;
      else if (p.name === "Idempotency-Key") cx.idemKey = String(value);
    }
    cx.body = rest;
    const result = await deps.run(cx);
    if (result instanceof Response) {
      const text = await result.text();
      let body: unknown;
      try {
        body = text ? JSON.parse(text) : {};
      } catch {
        body = { text };
      }
      return result.status >= 400 ? { ...toolResult(body, true), _meta: { status: result.status } } : toolResult(body, false);
    }
    return result.status >= 400 ? { ...toolResult(result.body, true), _meta: { status: result.status } } : toolResult(result.body, false);
  } catch (e) {
    if (e instanceof ApiError) return { ...toolResult(e.body(lang), true), _meta: { status: e.status } };
    console.error("tool failed", name, e);
    return { ...toolResult(err("server_error").body(lang), true), _meta: { status: 500 } };
  }
}

interface Rpc {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: any;
}

/** What one request did, for the header of the answer and for the record of a key's use. */
interface Seen {
  /** `clientInfo.name` of an `initialize` that was answered. */
  initialized?: unknown;
  /** A request that calls no tool was answered without an error (`initialize`, `tools/list`, `ping`). */
  answered?: boolean;
}

async function handleOne(env: Env, caller: Caller, msg: Rpc, lang: Lang, origin: string, who: string, deps: McpDeps, seen: Seen): Promise<object | null> {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return msg && typeof msg === "object" && !("method" in msg) ? null : { jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: "Invalid Request" } };
  }
  if (msg.id === undefined || msg.id === null) return null; // a notification: nothing to answer
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
  switch (msg.method) {
    case "initialize": {
      const asked = msg.params?.protocolVersion;
      seen.initialized = msg.params?.clientInfo?.name ?? "";
      seen.answered = true;
      return reply({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "core", version: CONTRACT.version },
        instructions: SERVER_INSTRUCTIONS,
      });
    }
    case "ping":
      seen.answered = true;
      return reply({});
    case "tools/list":
      seen.answered = true;
      return reply({
        tools: (caller.key ? toolsForKey(env, caller.key.key.kind) : toolsFor(caller.actor)).map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: { readOnlyHint: t.readOnly },
        })),
      });
    case "tools/call": {
      const name = msg.params?.name;
      const args = msg.params?.arguments ?? {};
      if (typeof name !== "string" || typeof args !== "object" || args === null || Array.isArray(args)) return fail(-32602, "Invalid params");
      const result = caller.key ? await callKeyTool(env, caller.key, name, args, lang, origin, who, deps) : await callTool(env, caller.actor, name, args, lang, origin);
      return result ? reply(result) : fail(-32602, `Unknown tool: ${name}`);
    }
    default:
      return fail(-32601, `Method not found: ${msg.method}`);
  }
}

export async function handleMcp(env: Env, request: Request, lang: Lang, origin: string, deps: McpDeps = {}): Promise<Response> {
  let caller: Caller;
  try {
    const bearer = bearerOf(request);
    // A key first: whether the value is one is asked of the table of keys, by its hash. One that does not work (unknown,
    // revoked, of a suspended account) is answered by them, with the 401 they give for a value they do not know;
    // only a key the user made and revoked is told that it was revoked (core#250; `letIn`, services/key-refusals.ts).
    const key = await authKey(env, bearer);
    let account: Lang;
    if (key) {
      caller = { key };
      account = key.user.lang;
    } else {
      const assistant = await letIn(env, request, bearer, () => authAssistant(env, bearer));
      caller = { actor: assistant.actor };
      account = assistant.lang;
    }
    // The language of the request, by the rule every other path follows (core#226). `lang` came as the router read
    // it from `Accept-Language` alone: the router leaves this endpoint's caller to this function, so it is here
    // that it becomes known whose the request is, and here that a request naming neither language gets the
    // language of that account. Until here, and for a credential that is none, it stays what the router read.
    lang = pickLang(request.headers.get("accept-language"), account);
  } catch (e) {
    // The message is the one every 401 has. The sentence on where an assistant reads how to connect is the user
    // experience's (spec#67) and is not here yet; nothing stands in for it. A revoked key has the one sentence of
    // `key_revoked`, and nothing is ever put after that one: its holder is connected the right way (core#250).
    const body = (e instanceof ApiError ? e : err("unauthorized")).body(lang);
    return Response.json(body, {
      status: 401,
      headers: { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` },
    });
  }
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 });
  }
  // Who came: the name of the header this request carries, when this core signed it, else its User-Agent.
  const who = await callerOf(env, request);
  const seen: Seen = {};
  const replies: object[] = [];
  const batch = Array.isArray(payload);
  for (const msg of batch ? (payload as Rpc[]).slice(0, 20) : [payload as Rpc]) {
    const r = await handleOne(env, caller, msg, lang, origin, who, deps, seen);
    if (r) replies.push(r);
  }
  // A request that called no tool and was answered leaves no line in the record of a key's use, and is a use all
  // the same: the user sees that the assistant has connected. What was done last stays what it was.
  // Who came with `initialize` itself is the name that request gives: it cannot carry the header yet.
  const gave = typeof seen.initialized === "string" ? clientName(seen.initialized) : "";
  if (caller.key && seen.answered) await noteKeyUse(env, { keyId: caller.key.key.id, user: caller.key.user, action: null, who: true, client: gave || who });
  const headers: Record<string, string> = {};
  if (seen.initialized !== undefined) {
    // For every caller, an assistant with its own credential included: the name it gave, signed. Not a session and
    // not a credential; nothing is kept for it (services/keys.ts).
    const session = await mintSession(env, gave);
    if (session) headers["mcp-session-id"] = session;
  }
  if (replies.length === 0) return new Response(null, { status: 202, headers });
  return Response.json(batch ? replies : replies[0], { headers });
}
