// The router. Every route comes from the generated contract: the path, who may call it
// (tier or assistant), its parameters and its body schema. A handler exists per operationId.
import { Hono } from "hono";
import { CONTRACT } from "./generated/contract";
import type { ContractOperation } from "./contract-types";
import { LIMITS, type Env } from "./env";
import { ApiError, err, pickLang, type Lang } from "./errors";
import { handleDownload, handleUpload, completeUpload, getAsset, requestUpload } from "./handlers/assets";
import * as account from "./handlers/account";
import * as feedback from "./handlers/feedback";
import { ASSISTANT_HANDLERS } from "./handlers/assistant";
import * as devices from "./handlers/devices";
import * as items from "./handlers/items";
import * as oauth from "./handlers/oauth";
import * as reading from "./handlers/reading";
import * as settings from "./handlers/settings";
import * as thread from "./handlers/thread";
import { ADMIN_ROUTES, runAdmin } from "./handlers/admin";
import { getMeta, requestLoginCode, signIn } from "./handlers/signin";
import { handleMcp } from "./mcp";
import { authAssistant, authDevice, bearerOf, tierAllows } from "./services/accounts";
import { letIn, noteRefusal } from "./services/key-refusals";
import { authKey, callerOf, keyAsDevice, keyMay, recorded } from "./services/keys";
import * as keys from "./handlers/keys";
import { kindOf, kindOfType, noteLastSave } from "./services/last-save";
import { noteCode, noteDevice, noteRoute, noteRoutePaths } from "./services/request-log";
import type { Cx, Handler, Result } from "./types";
import { assertValid, coerce } from "./validate";

export const HANDLERS: Record<string, Handler> = {
  getMeta,
  requestLoginCode,
  signIn,
  createDeviceCode: devices.createDeviceCode,
  pollDeviceCode: devices.pollDeviceCode,
  getDeviceCodeRequest: devices.getDeviceCodeRequest,
  approveDeviceCode: devices.approveDeviceCode,
  denyDeviceCode: devices.denyDeviceCode,
  listDevices: devices.listDevices,
  getThisDevice: devices.getThisDevice,
  signOutThisDevice: devices.signOutThisDevice,
  registerPush: devices.registerPush,
  unregisterPush: devices.unregisterPush,
  updateDevice: devices.updateDevice,
  revokeDevice: devices.revokeDevice,
  getPushKey: devices.getPushKey,
  listDeviceGroups: keys.listDeviceGroups,
  renameDeviceGroup: keys.renameDeviceGroup,
  revokeDeviceGroup: keys.revokeDeviceGroup,
  revokeStaleDeviceGroups: keys.revokeStaleDeviceGroups,
  listKeys: keys.listKeys,
  createKey: keys.createKey,
  renameKey: keys.renameKey,
  revokeKey: keys.revokeKey,
  copyKey: keys.copyKey,
  listKeyActivity: keys.listKeyActivity,
  clearKeyActivity: keys.clearKeyActivity,
  clearKeyActivityEntry: keys.clearKeyActivityEntry,
  getAssistantGuide: keys.getAssistantGuide,
  saveItem: items.saveItem,
  addItemAttachment: items.addItemAttachment,
  listItems: items.listItems,
  searchItems: items.searchItems,
  getItem: items.getItem,
  ...thread,
  updateItem: items.updateItem,
  deleteItem: items.deleteItem,
  pinItem: items.pinItem,
  unpinItem: items.unpinItem,
  setSignal: items.setSignal,
  clearSignal: items.clearSignal,
  listDigests: reading.listDigests,
  getDigest: reading.getDigest,
  markDigestRead: reading.markDigestRead,
  listQueue: reading.listQueue,
  getQueueEntry: reading.getQueueEntry,
  addToQueue: reading.addToQueue,
  removeFromQueue: reading.removeFromQueue,
  startDeepDive: reading.startDeepDive,
  previewDeepDive: reading.previewDeepDive,
  listNotes: reading.listNotes,
  pasteNote: reading.pasteNote,
  getNote: reading.getNote,
  deleteNote: reading.deleteNote,
  requestUpload,
  completeUpload,
  getAsset,
  getStatus: reading.getStatus,
  getCalendar: reading.getCalendar,
  getStats: reading.getStats,
  getUsage: reading.getUsage,
  getSettings: settings.getSettings,
  updateSettings: settings.updateSettings,
  rotateCalendarImage: settings.rotateCalendarImage,
  exportData: account.exportData,
  deleteAccount: account.deleteOwnAccount,
  sendFeedback: feedback.sendFeedback,
  listAssistants: settings.listAssistantsHandler,
  createConnectCredential: settings.createConnectCredential,
  updateAssistant: settings.updateAssistant,
  revokeAssistant: settings.revokeAssistantHandler,
  getAuthorizationRequest: oauth.getAuthorizationRequest,
  decideAuthorizationRequest: oauth.decideAuthorizationRequest,
  ...ASSISTANT_HANDLERS,
  getAuthorizationServerMetadata: oauth.getAuthorizationServerMetadata,
  getProtectedResourceMetadata: oauth.getProtectedResourceMetadata,
  // The same document at the address RFC 9728 forms from the path of the assistant endpoint.
  getProtectedResourceMetadataForEndpoint: oauth.getProtectedResourceMetadata,
  registerClient: oauth.registerClient,
  authorize: oauth.authorize,
  token: oauth.token,
  revoke: oauth.revoke,
  // The assistant endpoint authenticates itself (its 401 carries a WWW-Authenticate header).
  assistantEndpoint: async (cx) => handleMcp(cx.env, cx.request!, cx.lang, cx.origin, { exec: cx.exec, run: (tool) => checked(tool, HANDLERS[tool.op.operationId]!) }),
  getCalendarImage: async (cx) => settings.calendarImage(cx.env, cx.path.secret.replace(/\.svg$/, ""), new URL(cx.request!.url).searchParams),
};

/** Checks that answer with a more exact status than the general "bad request" of schema validation. */
const PRECHECKS: Record<string, (body: Record<string, any>) => void> = {
  requestUpload(body) {
    if (typeof body.bytes === "number" && body.bytes > LIMITS.asset_max_bytes) throw err("too_large");
    if (typeof body.content_type === "string" && !CONTRACT.enums.AssetType.includes(body.content_type)) throw err("unsupported_type");
  },
};

/**
 * The operations that give something a name, another one (core#207) or its first (core#209), and the field of the
 * body that carries it; `registerClient` is the name a client gives itself (core#211). The name is looked at before
 * the body is held against the contract, by `givenNameHeld` below.
 */
const NAMED = new Map<string, "name" | "device_name" | "client_name">([
  ["updateDevice", "name"],
  ["updateAssistant", "name"],
  ["renameKey", "name"],
  ["renameDeviceGroup", "name"],
  ["signIn", "device_name"],
  ["createDeviceCode", "device_name"],
  ["approveDeviceCode", "device_name"],
  ["createKey", "name"],
  ["createConnectCredential", "name"],
  ["decideAuthorizationRequest", "name"],
  ["registerClient", "client_name"],
]);

/**
 * Nothing to see: nothing is left once the blanks and the format characters (Unicode Cf: the zero width space and
 * joiner, the word joiner, the soft hyphen, ...) are taken out of it, wherever they stand.
 */
const NOTHING_TO_SEE = /^[\s\p{Cf}]*$/u;
/** A control character (Unicode Cc: NUL, a tab, a newline, U+0085, ...), or a surrogate that is not half of a pair. */
const NOT_IN_A_NAME = /[\p{Cc}\p{Cs}]/u;
/** The words a name with such a character in it is refused in: the person sees them, and cannot see the character. */
const NOT_IN_A_NAME_WORDS = {
  zh: "名字里有不能用的字，可能是看不见的。把名字重新打一遍再试。",
  en: "That name has a character that can’t be used. It may be invisible. Type the name again.",
};

/**
 * One rule for a name, whichever operation of `NAMED` gives it, in this order (core#207, core#209, core#211):
 *   1. A name with nothing to see in it, however long it is, is an empty name. One blank is put in its place, which
 *      gets past the lengths of the body, and the handler refuses it in the words that handler has for a missing
 *      name. An empty string is left as it came: the body says whether the field may be empty.
 *   2. The blanks at its two ends are taken off. Nothing else is taken out of a name: format characters beside
 *      something to see are kept where they stand (an emoji is joined with them).
 *   3. A name with a control character in it (a name is one line: a tab or a newline inside it is one too), or with
 *      a surrogate that is not half of a pair (the database would keep U+FFFD in its place), is refused here.
 *   4. What is left goes on to the body of the operation, where its length is counted in characters. The limit holds
 *      the name that is kept and not the blanks around it: a name of exactly the limit with a blank after it is taken.
 * The name a client gives itself when it registers is not asked for, and a client must not fail to register over it:
 * one that is empty by 1 or would be refused by 3 is left out, and the client registers without a name.
 */
function givenNameHeld(cx: Cx): void {
  const field = NAMED.get(cx.op.operationId);
  if (!field || typeof cx.body[field] !== "string") return;
  const given: string = cx.body[field];
  const optional = cx.op.operationId === "registerClient";
  if (NOTHING_TO_SEE.test(given)) {
    if (optional) delete cx.body[field];
    else if (given) cx.body[field] = " ";
    return;
  }
  const name = given.trim();
  if (NOT_IN_A_NAME.test(name)) {
    if (!optional) throw new ApiError("bad_request", NOT_IN_A_NAME_WORDS);
    delete cx.body[field];
    return;
  }
  cx.body[field] = name;
}

/**
 * A save that was refused before its handler ran, on the device's row (`last_save`, core#102): a body the schema does
 * not take, when its `kind` can still be read, and a file announced with more bytes than one file may have. Anything
 * else that fails here is not a refusal of a save and is not written.
 */
async function noteRefusedEarly(cx: Cx, e: unknown): Promise<void> {
  if (!(e instanceof ApiError) || !cx.device) return;
  if (cx.op.operationId === "saveItem" && e.code === "bad_request") {
    const kind = kindOf(cx.body);
    if (kind) await noteLastSave(cx, { result: "refused", kind, reason: "invalid" });
  }
  // A file announced with more bytes than one file may have, or of a type the core does not take (asking again gets
  // the same answer, which is why the second has a word of its own).
  if (cx.op.operationId === "requestUpload" && (e.code === "too_large" || e.code === "unsupported_type")) {
    const kind = kindOfType(cx.body.content_type);
    if (kind) await noteLastSave(cx, { result: "refused", kind, reason: e.code === "too_large" ? "too_large" : "unsupported" });
  }
}

/**
 * What stands between a caller that was let in and the handler, for a plain request and for a tool a key calls
 * alike: the body against the contract, and, for a caller that is a key, the record of its use (services/keys.ts).
 */
async function checked(cx: Cx, handler: Handler): Promise<Result | Response> {
  try {
    PRECHECKS[cx.op.operationId]?.(cx.body);
    givenNameHeld(cx);
    if (cx.op.body && cx.op.operationId !== "assistantEndpoint") assertValid(cx.body, cx.op.body, cx.op.operationId === "submitResult" ? "invalid_result" : "bad_request");
  } catch (e) {
    await noteRefusedEarly(cx, e);
    throw e;
  }
  return recorded(cx, () => handler(cx));
}

/** Routes the core serves that are not operations of the contract. Kept short and listed in one place. */
export const EXTRA_ROUTES: { method: string; path: string; why: string }[] = [
  { method: "PUT", path: "/v1/uploads/{id}", why: "the signed upload address that POST /v1/assets hands out" },
  { method: "GET", path: "/v1/downloads/{id}", why: "the signed download addresses: the account's own that GET /v1/assets/{id} hands out, and a file's that the model and assistants are given" },
  // The operator (admin) interface: docs/admin-api.md. One list, in handlers/admin.ts.
  ...ADMIN_ROUTES.map((r) => ({ method: r.method, path: r.path, why: r.why })),
];

/** `/v1/items/{id}` → `/v1/items/:id`; `/c/{secret}.svg` → `/c/:secret{[^/]+\\.svg}`. */
export function honoPath(path: string): string {
  return path.replace(/\{(\w+)\}\.svg/g, ":$1{[^/]+\\.svg}").replace(/\{(\w+)\}/g, ":$1");
}

// The log writes the fixed words of these paths too, for a request no route took (services/request-log.ts).
noteRoutePaths(EXTRA_ROUTES.map((route) => route.path));

function respond(result: Result | Response): Response {
  if (result instanceof Response) return result;
  if (result.body === undefined) return new Response(null, { status: result.status, headers: result.headers });
  return Response.json(result.body, { status: result.status, headers: result.headers });
}

/** The answer for an error, and its code noted for the log's line of this request (services/request-log.ts). */
export function errorResponse(e: unknown, lang: Lang, request: Request): Response {
  if (e instanceof ApiError) {
    noteCode(request, e.code);
    return Response.json(e.body(lang), { status: e.status, headers: e.headers });
  }
  console.error("unhandled", e);
  noteCode(request, "server_error");
  return Response.json(err("server_error").body(lang), { status: 500 });
}

/**
 * What a device is told when its permission is below what the operation asks for (core#220), in the words given
 * for it: "Manage" is what the page of the devices calls that permission. It is said to a device only. A key that
 * may not call an operation, and the gate of adding to the item just saved, keep the one sentence of the code: the
 * caller there is not a device that another permission would let through. Of those two, only the first leaves the
 * line `blocked` in the record of a key (core#250): the gate refuses one request, not what a key of that kind may do.
 */
const DEVICE_MAY_NOT = {
  zh: "这台设备没有做这件事的权限。在一台有「管理」权限的设备上再试。",
  en: "This device isn’t allowed to do that. Try again on a device with Manage permission.",
};

/** A name that stands more than once in a query string or in a form. */
function hasRepeatedName(params: URLSearchParams): boolean {
  const seen = new Set<string>();
  for (const name of params.keys()) {
    if (seen.has(name)) return true;
    seen.add(name);
  }
  return false;
}

/** The request's body as an object. `repeated`: it is a form, and a name stands in it more than once (the object then holds the last). */
async function readBody(op: ContractOperation, request: Request): Promise<{ body: Record<string, any>; repeated: boolean }> {
  if (!op.bodyType) return { body: {}, repeated: false };
  const text = new TextDecoder().decode(await request.arrayBuffer());
  if (!text.trim()) {
    if (op.bodyRequired) throw err("bad_request", "缺少请求内容。", "The request body is missing.");
    return { body: {}, repeated: false };
  }
  if (op.bodyType === "application/x-www-form-urlencoded") {
    const form = new URLSearchParams(text);
    return { body: Object.fromEntries(form), repeated: hasRepeatedName(form) };
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw err("bad_request", "请求内容不是合法的 JSON。", "The request body is not valid JSON.");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw err("bad_request", "请求内容应为 JSON 对象。", "The request body must be a JSON object.");
  return { body: body as Record<string, any>, repeated: false };
}

async function run(op: ContractOperation, handler: Handler, env: Env, request: Request, pathParams: Record<string, string>, exec?: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const header = request.headers.get("accept-language");
  // The language of this request, by the contract's one rule (core#226): the one `Accept-Language` names; when it
  // names neither, the language of the account the credential belongs to, from the moment it is known whose it is;
  // English until then, and for a request nobody is behind. One language for everything this request is answered
  // with: a refusal's sentence and whatever else the handler words for the user (`cx.lang`).
  let lang = pickLang(header);
  try {
    const cx: Cx = {
      env,
      op,
      lang,
      origin: env.PUBLIC_ORIGIN || url.origin,
      exec,
      request,
      bearer: bearerOf(request),
      path: {},
      query: {},
      body: {},
    };
    // Who is calling, and may they.
    // A key first (core#186): whether the value is a key is asked of the table of keys, by its hash. One that is
    // not found there, or is found and does not work, goes on to the credentials there were before, which answer
    // 401 for what they do not know. No credential is told from another by how it begins. One 401 is not theirs: a
    // key the user made and revoked is told that it was revoked (core#250; `letIn`, services/key-refusals.ts).
    const caller = op.auth === "device" || (op.auth === "assistant" && op.operationId !== "assistantEndpoint") ? await authKey(env, cx.bearer) : null;
    if (caller) {
      cx.key = caller.key;
      cx.user = caller.user;
      cx.device = keyAsDevice(caller.key);
      if (caller.assistant) cx.assistant = caller.assistant;
      noteDevice(request, cx.device);
      cx.lang = lang = pickLang(header, caller.user.lang);
      // What a key may call is what the contract marks for its kind, and nothing else: not the tier, not the steps.
      // Refused here, the record of the key says that it was blocked (core#250), and not what it asked for.
      if (!keyMay(env, op, caller.key.kind)) {
        await noteRefusal(env, { keyId: caller.key.id, user: caller.user, action: "blocked", client: await callerOf(env, request) });
        throw err("forbidden");
      }
    } else if (op.auth === "device") {
      const { device, user } = await letIn(env, request, cx.bearer, () => authDevice(env, cx.bearer ?? null));
      noteDevice(request, device);
      cx.device = device;
      cx.user = user;
      cx.lang = lang = pickLang(header, user.lang);
      if (!tierAllows(device.tier, op.tier ?? "manage")) throw err("forbidden", DEVICE_MAY_NOT.zh, DEVICE_MAY_NOT.en);
    } else if (op.auth === "assistant" && op.operationId !== "assistantEndpoint") {
      const who = await letIn(env, request, cx.bearer, () => authAssistant(env, cx.bearer ?? null));
      cx.assistant = who.actor;
      cx.lang = lang = pickLang(header, who.lang);
    }
    if (cx.key || cx.device?.tier === "save") cx.client = await callerOf(env, request);
    // The operations that count the requests of one address (handlers/oauth.ts) count here, before anything of the
    // request is looked at: a request that is refused below is counted like one that reaches its handler.
    await oauth.COUNTED[op.operationId]?.(cx);
    // A name given more than once, in the query string or in a form: the operations that take a parameter once only
    // (handlers/oauth.ts) answer here, before the contract is asked and before anything is looked up.
    const repeated = oauth.REPEATED_PARAMETER[op.operationId];
    if (repeated && hasRepeatedName(url.searchParams)) return respond(repeated());
    // Parameters, checked against the contract.
    for (const p of op.params) {
      if (p.in === "path") {
        let value: string;
        try {
          value = decodeURIComponent(pathParams[p.name] ?? "");
        } catch {
          // Percent-encoding that cannot be decoded: a `%` without two hex digits after it, bytes that are not
          // UTF-8. The router leaves such a part as it came; this is the one place that throws on it. The sentence
          // is fixed and names nothing: what stood in the path is not in the answer, and the log gets the line of
          // every 4xx, which has the route's own path (services/request-log.ts).
          throw err("bad_request", "地址里有解不开的百分号编码。", "The address has percent-encoding that cannot be decoded.");
        }
        assertValid(value, p.schema, "bad_request", p.name);
        cx.path[p.name] = value;
      } else if (p.in === "query") {
        const raw = url.searchParams.get(p.name);
        if (raw === null) {
          if (p.required) throw err("bad_request", `缺少参数 ${p.name}。`, `The parameter ${p.name} is missing.`);
          if (p.schema.default !== undefined) cx.query[p.name] = p.schema.default;
          continue;
        }
        const value = coerce(raw, p.schema);
        assertValid(value, p.schema, "bad_request", p.name);
        cx.query[p.name] = value;
      } else if (p.name === "Idempotency-Key") {
        cx.idemKey = request.headers.get("idempotency-key") ?? undefined;
        if (!cx.idemKey) throw err("idempotency_key_required");
      }
    }
    // The assistant endpoint reads its own body: JSON-RPC has its own error shape.
    if (op.operationId !== "assistantEndpoint") {
      const read = await readBody(op, request);
      if (repeated && read.repeated) return respond(repeated());
      cx.body = read.body;
    }
    return respond(await checked(cx, handler));
  } catch (e) {
    return errorResponse(e, lang, request);
  }
}

export function buildApp(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  for (const op of CONTRACT.operations) {
    const handler = HANDLERS[op.operationId];
    if (!handler) continue; // the route test fails loudly when a handler is missing
    app.on(op.method, honoPath(op.path), (c) => {
      noteRoute(c.req.raw, op.path);
      let exec: ExecutionContext | undefined;
      try {
        exec = c.executionCtx as ExecutionContext;
      } catch {
        exec = undefined;
      }
      return run(op, handler, c.env, c.req.raw, c.req.param() as Record<string, string>, exec);
    });
  }
  const guarded = (route: string, fn: (env: Env, request: Request, id: string) => Promise<Response>) => async (c: any) => {
    noteRoute(c.req.raw, route);
    try {
      return await fn(c.env, c.req.raw, c.req.param("id") ?? "");
    } catch (e) {
      // Do not leave an unread upload hanging.
      if (c.req.raw.body && !c.req.raw.body.locked) await c.req.raw.body.cancel().catch(() => {});
      return errorResponse(e, pickLang(c.req.header("accept-language")), c.req.raw);
    }
  };
  app.put("/v1/uploads/:id", guarded("/v1/uploads/{id}", handleUpload));
  app.get("/v1/downloads/:id", guarded("/v1/downloads/{id}", handleDownload));
  for (const route of ADMIN_ROUTES) {
    app.on(route.method, honoPath(route.path), async (c) => {
      noteRoute(c.req.raw, route.path);
      try {
        return await runAdmin(route, c.env, c.req.raw, c.req.param() as Record<string, string>);
      } catch (e) {
        return errorResponse(e, pickLang(c.req.header("accept-language")), c.req.raw);
      }
    });
  }

  const known = CONTRACT.operations.map((op) => ({ method: op.method, path: op.path, match: new RegExp("^" + op.path.replace(/\{\w+\}/g, "[^/]+").replace(/\./g, "\\.") + "$") }));
  app.notFound((c) => {
    const lang = pickLang(c.req.header("accept-language"));
    const path = new URL(c.req.url).pathname;
    const routes = known.filter((k) => k.match.test(path));
    const allowed = routes.map((k) => k.method);
    if (allowed.length > 0) {
      // The path exists, the method does not (for example GET on the assistant endpoint). The log has the route's
      // own path, with its parameters by name: what stands in their place is not written.
      noteRoute(c.req.raw, routes[0]!.path);
      noteCode(c.req.raw, "bad_request");
      return Response.json(err("bad_request", "这个地址不支持这种请求方法。", "This address does not support this method.").body(lang), {
        status: 405,
        headers: { allow: [...new Set(allowed)].join(", ") },
      });
    }
    return errorResponse(err("not_found"), lang, c.req.raw);
  });
  app.onError((e, c) => errorResponse(e, pickLang(c.req.header("accept-language")), c.req.raw));
  return app;
}
