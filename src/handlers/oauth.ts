// The authorization server for assistants: metadata (RFC 8414, RFC 9728), dynamic registration
// (RFC 7591), client metadata documents, authorization code with PKCE (S256), opaque access
// credentials (one hour, stored hashed), refresh rotation with reuse detection, revocation.
// The one fixed credential, the connect credential, is created in handlers/settings.ts; here it can only be given up.
import { CONTRACT } from "../generated/contract";
import { HOUR, MINUTE, now } from "../clock";
import { num, outbound, type Env } from "../env";
import { ApiError, err } from "../errors";
import { ok, type AssistantRow, type Cx, type Handler, type Result, type Step } from "../types";
import { b64url, newId, parseJson, randomToken, sha256Hex } from "../util";
import { dropAssistantCredentials, getUser, hasConnectCredential, isSuspended, revokeAssistant } from "../services/accounts";
import { isPublicUrl } from "../services/fetchpage";
import { ipKey, rateLimit } from "../services/guard";

const STEPS = CONTRACT.steps as Step[];
/** The steps a connecting assistant can be granted. Triage belongs to the built-in dispatch assistant. */
const GRANTABLE = STEPS.filter((s) => s !== "triage");
/** The longest address a client may give about itself, in characters. */
const URI_MAX = 1024;
/** Words of OpenID Connect that a client may send in `scope` beside the steps. They ask for nothing here and are left out, written exactly so. */
const IGNORED_SCOPE_WORDS = ["openid", "offline_access", "profile", "email"];
const REQUEST_MINUTES = 10;
const CODE_MINUTES = 5;
const ACCESS_SECONDS = 3600;

export const getAuthorizationServerMetadata: Handler = async (cx) =>
  ok({
    issuer: cx.origin,
    authorization_endpoint: `${cx.origin}/oauth/authorize`,
    token_endpoint: `${cx.origin}/oauth/token`,
    registration_endpoint: `${cx.origin}/oauth/register`,
    revocation_endpoint: `${cx.origin}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: GRANTABLE,
    client_id_metadata_document_supported: true,
  });

export const getProtectedResourceMetadata: Handler = async (cx) =>
  ok({
    resource: `${cx.origin}/mcp`,
    authorization_servers: [cx.origin],
    scopes_supported: GRANTABLE,
    bearer_methods_supported: ["header"],
  });

/** A control character: U+0000 to U+001F, and U+007F. */
const CONTROL = /[\u0000-\u001f\u007f]/;
/** Schemes a redirect address may not have, written with the colon. Any other is an app's own. Names are added to this list, never taken off it. */
const REFUSED_SCHEMES = ["javascript:", "data:", "file:", "vbscript:", "blob:", "about:", "ftp:", "ws:", "wss:", "view-source:", "jar:", "filesystem:", "mailto:", "tel:"];

/**
 * An `@` in the part that names the host, with something before it or with nothing: `https://name@host/`,
 * `https://@host/`. For http and https that part starts after the colon and any run of slashes of either kind, none
 * included, as a browser reads it (`https:@host`, `https:/@host`, `https:///@host`). For an app's own scheme there is
 * such a part only after two of them (`app://@host`): `app:path@x` and `app:/path@x` have the `@` in the path. An `@`
 * in the path or in the query is not one.
 */
function hasUserInfo(uri: string, url: URL): boolean {
  if (url.username !== "" || url.password !== "") return true;
  const web = url.protocol === "http:" || url.protocol === "https:";
  const host = (web ? /^[\u0000-\u0020]*[a-z][a-z0-9+.-]*:[\\/]*([^\\/?#]*)/i : /^[\u0000-\u0020]*[a-z][a-z0-9+.-]*:[\\/]{2}([^\\/?#]*)/i).exec(uri);
  return host !== null && host[1].includes("@");
}

/**
 * https anywhere, http only on the loopback interface, or an app's own scheme. Never with an `@` in the part that
 * names the host, never with a `#` (an empty one at the end is one), never with a control character, and never longer
 * than URI_MAX.
 */
function redirectAllowed(uri: string): boolean {
  if (uri.length > URI_MAX) return false;
  if (uri.includes("#") || CONTROL.test(uri)) return false;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (hasUserInfo(uri, url)) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return !REFUSED_SCHEMES.includes(url.protocol) && /^[a-z][a-z0-9+.-]*:$/.test(url.protocol);
}

/**
 * An http address on the loopback interface, written the plain way, in its three parts: `http://` and the host, in
 * exactly these letters; the port, when one is written, as a number with no zero before it; and what follows, which
 * is nothing or begins a path or a query. It is read from the text itself, never through `new URL`: that makes one
 * address of many that are written differently (`127.1` and `0x7f.0.0.1` become `127.0.0.1`, capitals become small
 * letters, `:80` goes, `/a/../b` is folded, `\` becomes `/`).
 */
const LOOPBACK_HTTP = /^(http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]))(?::([1-9][0-9]{0,4}))?((?:[/?][\s\S]*)?)$/;

/** Such an address with its port left out. Null for any other address, and for a port that is none: above 65535. */
function withoutLoopbackPort(uri: string): string | null {
  const parts = LOOPBACK_HTTP.exec(uri);
  if (parts === null || (parts[2] !== undefined && Number(parts[2]) > 65535)) return null;
  return parts[1] + parts[3];
}

/**
 * Whether the address a request asks with is one of those the client registered. They are compared letter for
 * letter. One thing is not compared (RFC 8252 7.3): the port, when both are http addresses on the loopback interface
 * written the plain way, because a program on the user's own machine listens on whichever port is free. Scheme, host,
 * path and query are compared as written there too: `localhost` is not `127.0.0.1`, https is not http, and an
 * address written another way (`LOCALHOST`, `127.1`, a port of `0`, `:` and no number) is compared whole, port
 * included. What an address may be at all is another question (redirectAllowed), asked after this one.
 */
function registeredRedirect(registered: string[], asked: string): boolean {
  if (registered.includes(asked)) return true;
  const plain = withoutLoopbackPort(asked);
  // Only text is an address: the pattern would read anything else in a row as the text it turns into.
  return plain !== null && registered.some((uri) => typeof uri === "string" && withoutLoopbackPort(uri) === plain);
}

/**
 * An address on the web, written the plain way: one of these schemes (written with the colon), then `//`, then a host
 * with no `@` before it; no backslash, no white space and no control character anywhere; URI_MAX characters at most.
 * `https:/path` and `https:path` are not: a browser reads those as a path on the page they stand on.
 */
function addressWith(schemes: string[], value: unknown): value is string {
  if (typeof value !== "string" || value.length > URI_MAX) return false;
  if (/[\s\\]/.test(value) || CONTROL.test(value)) return false;
  const host = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(value);
  if (host === null || host[1] === "" || host[1].includes("@")) return false;
  try {
    return schemes.includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

const httpsAddress = (value: unknown) => addressWith(["https:"], value);
/** What a client_uri may be: where the client's own page is, on the web. */
const webAddress = (value: unknown) => addressWith(["http:", "https:"], value);

/**
 * RFC 6749 3.1: a parameter is given once. What each of these operations answers when a name stands more than once in
 * its query string or in its form, whatever the name (one this server reads or not) and whatever the values (the
 * same one twice too). It is asked before the contract and before the handler (app.ts), so nothing has been looked
 * up, and nothing is kept but the count (COUNTED). The words are fixed: nothing of the request is in them.
 */
export const REPEATED_PARAMETER: Record<string, () => Result> = {
  authorize: () => {
    throw repeatedParameter();
  },
  token: () => oauthError("invalid_request", "a parameter is given more than once"),
  revoke: () => {
    throw repeatedParameter();
  },
};
const repeatedParameter = () => err("bad_request", "同一个参数出现了不止一次。", "A parameter is given more than once.");

/** Counts a request to a public operation by the address it comes from; `times` the public limit in 10 minutes, then 429. */
async function limitPublic(cx: Cx, name: string, times = 1): Promise<void> {
  await rateLimit(cx.env, `${name}:${await ipKey(cx.env, cx.request)}`, num(cx.env.PUBLIC_RATE_PER_10_MIN, 30) * times, 10 * MINUTE);
}

/**
 * The count each of these operations keeps of the requests of one address. It is taken when the request arrives
 * (app.ts), before anything of the request is looked at, and not again by the handler: a request that is refused
 * before its handler, for a name given more than once or by the contract (a parameter left out, a value that is not
 * taken, a body that is missing), is counted once, like one that reaches the handler, and past the limit the answer
 * is 429.
 */
export const COUNTED: Record<string, (cx: Cx) => Promise<void>> = {
  authorize: (cx) => limitPublic(cx, "oauth-authorize"),
  token: (cx) => limitPublic(cx, "oauth-token", 10),
  revoke: (cx) => limitPublic(cx, "oauth-revoke", 10),
};

export const registerClient: Handler = async (cx) => {
  await limitPublic(cx, "oauth-register");
  const uris: string[] = cx.body.redirect_uris;
  if (!uris.every(redirectAllowed)) {
    throw err("bad_request", "redirect_uris 里有不允许的地址。", "redirect_uris contains an address that is not allowed.");
  }
  if (typeof cx.body.client_uri === "string" && !webAddress(cx.body.client_uri)) {
    throw err("bad_request", `client_uri 只接受 http 或 https 地址，最长 ${URI_MAX} 个字符。`, `client_uri must be an http or https address of ${URI_MAX} characters at most.`);
  }
  // Nothing is kept of these two. A client that gives one gives an https address.
  for (const name of ["policy_uri", "logo_uri"]) {
    const value = cx.body[name];
    if (value === undefined || value === null || value === "") continue;
    if (!httpsAddress(value)) throw err("bad_request", `${name} 只接受 https 地址，最长 ${URI_MAX} 个字符。`, `${name} must be an https address of ${URI_MAX} characters at most.`);
  }
  const clientId = "client_" + randomToken(18);
  await cx.env.DB.prepare("INSERT INTO oauth_clients (client_id, client_name, client_uri, redirect_uris, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(clientId, cx.body.client_name ?? null, cx.body.client_uri ?? null, JSON.stringify(uris), now())
    .run();
  return ok(
    {
      client_id: clientId,
      client_id_issued_at: Math.floor(now() / 1000),
      client_name: cx.body.client_name,
      client_uri: cx.body.client_uri,
      redirect_uris: uris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    },
    201,
  );
};

interface Client {
  client_id: string;
  client_name: string | null;
  client_uri: string | null;
  redirect_uris: string[];
}

/** A registered id, or an https URL of a client metadata document (fetched, checked, cached for an hour). */
async function resolveClient(env: Env, clientId: string): Promise<Client | null> {
  const row = await env.DB.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").bind(clientId).first<any>();
  const isDocument = /^https:\/\/[^/]+\/.+/.test(clientId);
  if (row && (!isDocument || now() - row.created_at < HOUR)) {
    return { client_id: row.client_id, client_name: row.client_name, client_uri: row.client_uri, redirect_uris: parseJson<string[]>(row.redirect_uris, []) };
  }
  if (!isDocument || !isPublicUrl(clientId)) return null;
  try {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 5000);
    const response = await outbound(env, clientId, { redirect: "error", signal: abort.signal, headers: { accept: "application/json" } });
    const text = response.ok ? (await response.text()).slice(0, 65536) : "";
    clearTimeout(timer);
    const doc = JSON.parse(text);
    if (doc.client_id !== clientId || !Array.isArray(doc.redirect_uris) || doc.redirect_uris.length === 0) return null;
    const uris = doc.redirect_uris.filter((u: unknown): u is string => typeof u === "string" && redirectAllowed(u)).slice(0, 10);
    const client: Client = {
      client_id: clientId,
      client_name: typeof doc.client_name === "string" ? doc.client_name.slice(0, 80) : null,
      client_uri: webAddress(doc.client_uri) ? doc.client_uri.slice(0, 300) : null,
      redirect_uris: uris,
    };
    await env.DB.prepare("INSERT OR REPLACE INTO oauth_clients (client_id, client_name, client_uri, redirect_uris, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(client.client_id, client.client_name, client.client_uri, JSON.stringify(uris), now())
      .run();
    return client;
  } catch {
    return null;
  }
}

/** Start of the flow: validate, remember the request for 10 minutes, send the browser to the allow page. */
export const authorize: Handler = async (cx) => {
  const q = cx.query;
  const client = await resolveClient(cx.env, q.client_id);
  if (!client) throw err("bad_request", "不认识这个 client_id。", "Unknown client_id.");
  if (!registeredRedirect(client.redirect_uris, q.redirect_uri)) {
    throw err("bad_request", "redirect_uri 和这个客户端登记的不一致。", "redirect_uri does not match the ones this client registered.");
  }
  // The rules of registration, asked again: a client registered before a rule was added is held to it too. From here
  // on the address is the one the request asked with, its port included: it is the one kept and the one sent back to.
  if (!redirectAllowed(q.redirect_uri)) throw err("bad_request", "redirect_uri 不是允许的地址。", "redirect_uri is not an address that is allowed.");
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(q.code_challenge)) throw err("bad_request", "code_challenge 格式不对。", "code_challenge has the wrong format.");
  if (q.resource && !String(q.resource).startsWith(cx.origin)) throw err("bad_request", "resource 不是这个核心。", "resource is not this core.");
  const words = String(q.scope ?? "")
    .split(/\s+/)
    .filter((w) => w !== "" && !IGNORED_SCOPE_WORDS.includes(w));
  // A word that is not a step is refused here, before anything is kept and before the allow page.
  if (words.some((w) => !(STEPS as string[]).includes(w))) {
    throw err("bad_request", `scope 里有不认识的步骤。可以请求的步骤：${GRANTABLE.join("、")}。`, `scope names a step this server does not know. The steps that can be asked for: ${GRANTABLE.join(", ")}.`);
  }
  const asked = words as Step[];
  // Triage belongs to the built-in dispatch assistant; a connecting assistant cannot ask for it.
  const steps = (asked.length > 0 ? asked : STEPS).filter((s) => s !== "triage");
  if (steps.length === 0) throw err("bad_request", "scope 里没有可以授权的步骤。", "scope names no step that can be granted.");
  const id = "req_" + randomToken(24);
  await cx.env.DB.prepare(
    `INSERT INTO oauth_requests (id, client_id, client_name, client_uri, redirect_uri, state, code_challenge, steps, resource, status, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
  )
    .bind(id, client.client_id, client.client_name ?? new URL(q.redirect_uri).hostname, client.client_uri, q.redirect_uri, q.state ?? null, q.code_challenge, JSON.stringify([...new Set(steps)]), q.resource ?? null, now() + REQUEST_MINUTES * MINUTE, now())
    .run();
  const app = cx.env.APP_ORIGIN || cx.origin;
  return new Response(null, { status: 302, headers: { location: `${app}/authorize?request=${id}`, "cache-control": "no-store" } });
};

interface RequestRow {
  id: string;
  client_id: string;
  client_name: string;
  client_uri: string | null;
  redirect_uri: string;
  state: string | null;
  code_challenge: string;
  steps: string;
  status: string;
  expires_at: number;
}

async function pendingRequest(cx: Cx): Promise<RequestRow> {
  const row = await cx.env.DB.prepare("SELECT * FROM oauth_requests WHERE id = ?").bind(cx.path.request_id).first<RequestRow>();
  if (!row || row.status !== "pending" || row.expires_at <= now()) throw err("gone");
  return row;
}

function hostOf(uri: string): string {
  const url = new URL(uri);
  return url.host || url.protocol.replace(/:$/, "");
}

/** What the allow page shows: who asks, which steps, and where the content will be sent. */
export const getAuthorizationRequest: Handler = async (cx) => {
  const row = await pendingRequest(cx);
  // A client_uri kept before registration asked for an http or https address is not passed on.
  return ok({ client_name: row.client_name, client_uri: webAddress(row.client_uri) ? row.client_uri : null, redirect_host: hostOf(row.redirect_uri), steps_requested: parseJson<Step[]>(row.steps, []) });
};

function redirectWith(uri: string, params: Record<string, string | null>): string {
  const url = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== null) url.searchParams.set(k, v);
  return url.toString();
}

/** The user allows or refuses. Allowing creates the assistant (name, kind, steps) and a one-time code. */
export const decideAuthorizationRequest: Handler = async (cx) => {
  const row = await pendingRequest(cx);
  const user = cx.user!;
  const requested = parseJson<Step[]>(row.steps, []);
  if (!cx.body.allow) {
    await cx.env.DB.prepare("UPDATE oauth_requests SET status = 'denied' WHERE id = ? AND status = 'pending'").bind(row.id).run();
    return ok({ redirect_to: redirectWith(row.redirect_uri, { error: "access_denied", state: row.state }) });
  }
  const name = (cx.body.name ?? "").trim();
  if (!name) throw err("bad_request", "允许时要给助手起个名字。", "A name for the assistant is required when allowing.");
  let steps: Step[] = cx.body.steps ? [...new Set<Step>(cx.body.steps)] : requested;
  const kind: "scheduled" | "chat" = cx.body.kind ?? (steps.every((s) => s === "deep_dive") ? "chat" : "scheduled");
  if (cx.body.steps === undefined && kind === "chat") steps = steps.filter((s) => s === "deep_dive");
  if (steps.some((s) => !requested.includes(s))) {
    throw err("bad_request", "步骤可以勾掉，不能比对方请求的多。", "Steps may be removed, never added beyond what was requested.");
  }
  if (kind === "chat" && steps.some((s) => s !== "deep_dive")) throw err("bad_request", "对话型助手只能深挖。", "A chat assistant can only deep dive.");
  if (steps.length === 0) throw err("bad_request", "至少要允许一步。", "At least one step must be allowed.");
  const taken = await cx.env.DB.prepare("UPDATE oauth_requests SET status = 'allowed' WHERE id = ? AND status = 'pending'").bind(row.id).run();
  if (taken.meta.changes === 0) throw err("gone");
  const assistantId = newId("ast");
  const code = "kc_" + randomToken(32);
  try {
    await cx.env.DB.batch([
      cx.env.DB.prepare(
        "INSERT INTO assistants (id, user_id, name, kind, steps, client_id, runs_at, connected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind(assistantId, user.id, name, kind, JSON.stringify(steps), row.client_id, hostOf(row.redirect_uri), now()),
      cx.env.DB.prepare(
        "INSERT INTO oauth_codes (code_hash, user_id, assistant_id, client_id, redirect_uri, code_challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).bind(await sha256Hex(code), user.id, assistantId, row.client_id, row.redirect_uri, row.code_challenge, now() + CODE_MINUTES * MINUTE),
    ]);
  } catch (e) {
    await cx.env.DB.prepare("UPDATE oauth_requests SET status = 'pending' WHERE id = ?").bind(row.id).run();
    if (String(e).includes("UNIQUE")) throw err("conflict", "已经有一只助手叫这个名字。", "Another assistant already has this name.");
    throw e;
  }
  return ok({ redirect_to: redirectWith(row.redirect_uri, { code, state: row.state, iss: cx.origin }) });
};

// ---------------------------------------------------------------- token endpoint

function oauthError(error: string, description: string): Result {
  return { status: 400, body: { error, error_description: description }, headers: { "cache-control": "no-store" } };
}

async function issue(env: Env, userId: string, assistant: AssistantRow, clientId: string): Promise<Result> {
  const access = "ka_" + randomToken(32);
  const refresh = "kr_" + randomToken(32);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO oauth_access (credential_hash, user_id, assistant_id, expires_at) VALUES (?, ?, ?, ?)").bind(await sha256Hex(access), userId, assistant.id, now() + ACCESS_SECONDS * 1000),
    env.DB.prepare("INSERT INTO oauth_refresh (credential_hash, user_id, assistant_id, client_id, created_at) VALUES (?, ?, ?, ?, ?)").bind(await sha256Hex(refresh), userId, assistant.id, clientId, now()),
  ]);
  return {
    status: 200,
    body: { access_token: access, token_type: "Bearer", expires_in: ACCESS_SECONDS, refresh_token: refresh, scope: parseJson<string[]>(assistant.steps, []).join(" ") },
    headers: { "cache-control": "no-store" },
  };
}

/**
 * A suspended account gets no credentials. The answer is 401 and nothing is used up: the code or
 * the refresh credential still works once the operator restores the account.
 */
const SUSPENDED: Result = {
  status: 401,
  body: { error: "access_denied", error_description: "the account is suspended" },
  headers: { "cache-control": "no-store" },
};

async function liveAssistant(env: Env, userId: string, assistantId: string): Promise<AssistantRow | null> {
  return env.DB.prepare("SELECT * FROM assistants WHERE id = ? AND user_id = ? AND revoked_at IS NULL").bind(assistantId, userId).first<AssistantRow>();
}

export const token: Handler = async (cx) => {
  const b = cx.body;
  if (b.grant_type === "authorization_code") {
    if (!b.code || !b.code_verifier) return oauthError("invalid_request", "code and code_verifier are required");
    const hash = await sha256Hex(b.code);
    const row = await cx.env.DB.prepare("SELECT * FROM oauth_codes WHERE code_hash = ?").bind(hash).first<any>();
    if (!row) return oauthError("invalid_grant", "unknown code");
    if (row.used_at) {
      // A code presented twice: whatever was issued from it is withdrawn.
      await dropAssistantCredentials(cx.env, row.user_id, row.assistant_id);
      return oauthError("invalid_grant", "code already used");
    }
    if (row.expires_at <= now()) return oauthError("invalid_grant", "code expired");
    if (b.client_id !== undefined && b.client_id !== row.client_id) return oauthError("invalid_grant", "client_id does not match");
    // Compared with the address this authorisation was asked with, not with the registered ones: the whole of it, port included.
    if (b.redirect_uri !== undefined && b.redirect_uri !== row.redirect_uri) return oauthError("invalid_grant", "redirect_uri does not match");
    const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(b.code_verifier)));
    if (challenge !== row.code_challenge) return oauthError("invalid_grant", "code_verifier does not match");
    if (await isSuspended(cx.env, row.user_id)) return SUSPENDED;
    const used = await cx.env.DB.prepare("UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL").bind(now(), hash).run();
    if (used.meta.changes === 0) return oauthError("invalid_grant", "code already used");
    const assistant = await liveAssistant(cx.env, row.user_id, row.assistant_id);
    if (!assistant) return oauthError("invalid_grant", "the assistant was disconnected");
    return issue(cx.env, row.user_id, assistant, row.client_id);
  }
  // refresh_token: every use rotates. Presenting an old one again means it leaked: everything goes.
  if (!b.refresh_token) return oauthError("invalid_request", "refresh_token is required");
  const hash = await sha256Hex(b.refresh_token);
  const row = await cx.env.DB.prepare("SELECT * FROM oauth_refresh WHERE credential_hash = ?").bind(hash).first<any>();
  if (!row) return oauthError("invalid_grant", "unknown refresh credential");
  if (b.client_id !== undefined && b.client_id !== row.client_id) return oauthError("invalid_grant", "client_id does not match");
  if (await isSuspended(cx.env, row.user_id)) return SUSPENDED;
  const rotated = row.rotated_at ? { meta: { changes: 0 } } : await cx.env.DB.prepare("UPDATE oauth_refresh SET rotated_at = ? WHERE credential_hash = ? AND rotated_at IS NULL").bind(now(), hash).run();
  if (rotated.meta.changes === 0) {
    await dropAssistantCredentials(cx.env, row.user_id, row.assistant_id);
    return oauthError("invalid_grant", "refresh credential was already used; all credentials of this assistant were withdrawn");
  }
  const assistant = await liveAssistant(cx.env, row.user_id, row.assistant_id);
  if (!assistant) return oauthError("invalid_grant", "the assistant was disconnected");
  // The access credentials issued with the old refresh credential stop with it.
  await cx.env.DB.prepare("DELETE FROM oauth_access WHERE assistant_id = ? AND user_id = ?").bind(assistant.id, row.user_id).run();
  return issue(cx.env, row.user_id, assistant, row.client_id);
};

/**
 * RFC 7009: always 200, whatever was presented, so the answer never says whether a value was known.
 *
 * - A refresh or an access credential of an assistant connected through the allow page: the assistant loses its
 *   credentials and its claims go back. It stays in the list, because it can come back through the allow page.
 * - A connect credential: there is one per assistant and it cannot be issued again, so an assistant without it could
 *   never connect. Giving it up is therefore the same as the user revoking the assistant (`revokeAssistant`): it
 *   leaves the lists, its claims go back, and the steps and waiting items it was the default for fall back.
 */
export const revoke: Handler = async (cx) => {
  const hash = await sha256Hex(String(cx.body.token ?? ""));
  const row =
    (await cx.env.DB.prepare("SELECT user_id, assistant_id FROM oauth_refresh WHERE credential_hash = ?").bind(hash).first<any>()) ??
    (await cx.env.DB.prepare("SELECT user_id, assistant_id FROM oauth_access WHERE credential_hash = ?").bind(hash).first<any>());
  if (row) {
    const assistant = await liveAssistant(cx.env, row.user_id, row.assistant_id);
    if (assistant && hasConnectCredential(assistant)) {
      try {
        await revokeAssistant(cx.env, await getUser(cx.env, row.user_id), assistant);
      } catch (e) {
        // A refusal with a meaning of its own must not turn this answer into something other than 200: the
        // credential that was given up stops working all the same. Anything else (the database) is a real failure.
        if (!(e instanceof ApiError)) throw e;
        await dropAssistantCredentials(cx.env, row.user_id, row.assistant_id);
      }
    } else {
      await dropAssistantCredentials(cx.env, row.user_id, row.assistant_id);
    }
  }
  return { status: 200, body: {} };
};
