// Entry point of the Worker: HTTPS only, CORS, routing to the API or on to the web app, cron.
import { buildApp, errorResponse } from "./app";
import { runHourly, runMinute } from "./cron";
import type { Env } from "./env";
import { err, pickLang } from "./errors";
import { logAnswer, noteCode } from "./services/request-log";

const app = buildApp();

/** Paths the core answers itself. Everything else belongs to the web app. */
export function isCorePath(path: string): boolean {
  return (
    // The page an assistant reads first (core#186): the core's own, before the web app is asked.
    path === "/llms.txt" ||
    path.startsWith("/v1/") ||
    path === "/v1" ||
    path.startsWith("/oauth/") ||
    path.startsWith("/.well-known/oauth-") ||
    path === "/mcp" ||
    path.startsWith("/mcp/") ||
    path.startsWith("/admin/") ||
    path.startsWith("/c/")
  );
}

/**
 * Whether an address outside the core's own looks like a page of the app: its last part has no dot in it, and it
 * is not under `/.well-known/`. Only such an address is answered with a page of the app when it names no file.
 */
export function looksLikePage(path: string): boolean {
  if (path.startsWith("/.well-known/") || path === "/.well-known") return false;
  return !path.slice(path.lastIndexOf("/") + 1).includes(".");
}

/**
 * The answer to an address that has no content: 404, plain text, one line. An assistant that was only given the
 * address of the host and reads this is told where to read how to connect; it is never handed a page of the app
 * with status 200, which it would take for the thing it asked for (core#140, core#186).
 */
export function noContent(request: Request, origin: string): Response {
  // The log's line of this request says what it said before this answer was plain text (services/request-log.ts).
  noteCode(request, "not_found");
  const line = `Not found. AI assistants: to connect to a user's KeepEssence, read ${origin}/llms.txt and follow it.\n`;
  return new Response(request.method === "HEAD" ? null : line, { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}

function isLocal(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

/** Browser extensions and the web origin may call the API; the OAuth and assistant endpoints are open to any origin. */
function corsHeaders(env: Env, request: Request, path: string): Record<string, string> {
  const origin = request.headers.get("origin");
  if (!origin) return {};
  const open = path.startsWith("/v1/uploads/") || path.startsWith("/v1/downloads/") || path.startsWith("/oauth/") || path.startsWith("/.well-known/") || path === "/mcp" || path.startsWith("/c/");
  const listed = [env.APP_ORIGIN, ...(env.ALLOWED_ORIGINS ?? "").split(",")].map((o) => (o ?? "").trim()).filter(Boolean);
  let allowed = open || listed.includes(origin) || /^(chrome-extension|moz-extension|safari-web-extension):\/\//.test(origin);
  if (!allowed && env.ALLOW_HTTP === "1") {
    try {
      allowed = isLocal(new URL(origin).hostname);
    } catch {}
  }
  if (!allowed) return {};
  return {
    "access-control-allow-origin": origin,
    vary: "Origin",
    "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "access-control-allow-headers": "Authorization, Content-Type, Idempotency-Key, Accept-Language, Accept, MCP-Protocol-Version, Mcp-Session-Id",
    "access-control-expose-headers": "Retry-After, WWW-Authenticate, Idempotent-Replay, Mcp-Session-Id",
    "access-control-max-age": "86400",
  };
}

/** Answers the request, and says in the log when the answer is 4xx or 5xx (services/request-log.ts). */
export async function handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const response = await answer(request, env, ctx);
  logAnswer(request, response.status);
  return response;
}

async function answer(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const lang = pickLang(request.headers.get("accept-language"));
  // HTTPS only. Plain http is redirected (reads) or refused (writes); local development may opt out.
  const proto = request.headers.get("x-forwarded-proto") ?? url.protocol.replace(":", "");
  if (proto === "http" && !(env.ALLOW_HTTP === "1" && isLocal(url.hostname))) {
    if (request.method === "GET" || request.method === "HEAD") {
      url.protocol = "https:";
      return new Response(null, { status: 308, headers: { location: url.toString() } });
    }
    return errorResponse(err("bad_request", "只接受 HTTPS。", "HTTPS only."), lang, request);
  }
  if (!isCorePath(url.pathname)) {
    // A share from the phone's share sheet normally stops in the web app's service worker.
    // When that worker is not active yet the POST arrives here; send the browser to the page,
    // which says the share could not be read, instead of answering an error.
    if (request.method === "POST" && new URL(request.url).pathname === "/share") {
      return new Response(null, { status: 303, headers: { location: "/share" } });
    }
    const origin = env.PUBLIC_ORIGIN || url.origin;
    // No app on this host: nothing outside the core's own addresses has content.
    if (!env.WEB) return noContent(request, origin);
    const page = await env.WEB.fetch(request);
    if (looksLikePage(url.pathname) || (request.method !== "GET" && request.method !== "HEAD")) return page;
    // An address that looks like a file: answered only when the app has that file. What the app answers for a
    // file it does not have is its page (status 200, HTML: a file of that type is never served at an address with
    // a dot, the asset server redirects it) or a 404 of its own; neither is the content that was asked for.
    const html = (page.headers.get("content-type") ?? "").toLowerCase().startsWith("text/html");
    if (page.status === 404 || (page.status === 200 && html)) {
      await page.body?.cancel().catch(() => {});
      return noContent(request, origin);
    }
    return page;
  }
  const cors = corsHeaders(env, request, url.pathname);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  let response: Response;
  try {
    response = await app.fetch(request, env, ctx);
  } catch (e) {
    response = errorResponse(e, lang, request);
  }
  const out = new Response(response.body, response);
  for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
  out.headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
  if (!out.headers.has("cache-control")) out.headers.set("cache-control", "no-store");
  return out;
}

export default {
  fetch: handle,
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(event.cron === "0 * * * *" ? runHourly(env) : runMinute(env));
  },
} satisfies ExportedHandler<Env>;

export { app };
