// Entry point on Node: the same application as src/index.ts serves on Workers, with a local SQLite file
// behind `env.DB`, a local directory behind `env.FILES`, and a timer where Workers has cron triggers.
//
// Settings come from the process environment (the names of wrangler.toml's [vars] and secrets), plus:
//   PORT            default 8801
//   HOST            default 127.0.0.1
//   DATA_DIR        default ./data; holds core.sqlite and files/ unless DB_PATH or FILES_DIR say otherwise
//   MIGRATIONS_DIR  default ./migrations; applied at start
//   CRON            "0" turns the scheduled work off (default: on)
//   TRUSTED_PROXY   "1" when a reverse proxy in front sets cf-connecting-ip / x-forwarded-for and
//                   x-forwarded-proto. Otherwise those headers are taken from nobody: a client could
//                   name any address and slip past the rate limits.
import "./globals";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { serve, type HttpBindings } from "@hono/node-server";
import { runHourly, runMinute } from "../cron";
import type { Env } from "../env";
import { handle } from "../index";
import { NodeD1Database } from "./d1";
import { openFiles } from "./files";
import { applyMigrations, readMigrations } from "./migrate";

// The Workers runtime is always in UTC.
process.env.TZ = "UTC";

/** Every setting of Env that is a string. Bindings (DB, FILES, WEB, EMAIL) are not read from the environment. */
const SETTINGS = [
  "APP_ORIGIN", "PUBLIC_ORIGIN", "ALLOWED_ORIGINS", "ALLOW_HTTP", "LLM_BASE_URL", "LLM_MODEL", "LLM_MODEL_TRIAGE",
  "LLM_MODEL_WORKER", "LLM_EFFORT_TRIAGE", "LLM_EFFORT_WORKER", "TRIAGE_BATCH", "TRIAGE_USERS_PER_RUN",
  "ANALYSIS_BATCH", "ANALYSIS_BUDGET_MS", "ANALYSIS_USERS_PER_RUN", "ANALYSIS_PER_USER_PER_DAY",
  "DIGEST_PER_USER_PER_DAY", "BODY_MAX_CHARS", "SAVE_RATE_PER_MINUTE", "PUBLIC_RATE_PER_10_MIN",
  "DELETE_COPIES_ON_USER_DELETE", "ARCHIVE_RETENTION_DAYS", "PAGE_FETCH_TIMEOUT_MS", "CORE_VERSION", "LLM_API_KEY",
  "ADMIN_SECRET", "SIGNING_KEY", "VAPID_PRIVATE_KEY", "VAPID_PUBLIC_KEY", "RESEND_API_KEY", "FEEDBACK_GITHUB_REPO",
  "FEEDBACK_GITHUB_TOKEN", "EMAIL_FROM",
] as const satisfies readonly (keyof Env)[];

const dataDir = resolve(process.env.DATA_DIR || "data");
mkdirSync(dataDir, { recursive: true });
const db = new NodeD1Database(process.env.DB_PATH || join(dataDir, "core.sqlite"));
const applied = applyMigrations(db, readMigrations(resolve(process.env.MIGRATIONS_DIR || "migrations")));
if (applied.length > 0) console.log(`migrations applied: ${applied.join(", ")}`);

const env: Env = { DB: db as unknown as D1Database, FILES: openFiles(process.env.FILES_DIR || join(dataDir, "files")) };
for (const name of SETTINGS) {
  const value = process.env[name];
  if (value !== undefined) env[name] = value;
}

// Work that outlives its request or timer tick. Kept so that a shutdown can wait for it.
const background = new Set<Promise<unknown>>();
function keep(promise: Promise<unknown>): void {
  const tracked = Promise.resolve(promise)
    .catch((e) => console.error("background work failed", e))
    .finally(() => background.delete(tracked));
  background.add(tracked);
}
const ctx = { waitUntil: keep, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;

const trustedProxy = process.env.TRUSTED_PROXY === "1";
const PROXY_HEADERS = ["cf-connecting-ip", "x-forwarded-for", "x-forwarded-proto", "x-real-ip"];

/**
 * The request as the application sees it on Workers: a plain Request (the server's own is a lightweight stand-in
 * that cannot be copied with `new Request(request)`), the caller's address in cf-connecting-ip, the outside
 * scheme in the URL.
 */
function incoming(request: Request, bindings: HttpBindings): Request {
  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  if (trustedProxy) {
    if (headers.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https") url.protocol = "https:";
  } else {
    for (const name of PROXY_HEADERS) headers.delete(name);
    const address = bindings.incoming?.socket?.remoteAddress;
    if (address) headers.set("cf-connecting-ip", address);
  }
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  return new Request(url, {
    method: request.method,
    headers,
    body: hasBody ? request.body : undefined,
    redirect: "manual",
    signal: request.signal,
    // Node asks for this when the body is a stream.
    ...(hasBody ? { duplex: "half" } : {}),
  } as RequestInit);
}

const server = serve(
  {
    fetch: (request, bindings) => handle(incoming(request, bindings as HttpBindings), env, ctx),
    port: Number(process.env.PORT || 8801),
    hostname: process.env.HOST || "127.0.0.1",
    overrideGlobalObjects: false,
  },
  (info) => console.log(`keepessence core listening on http://${info.address}:${info.port} (data in ${dataDir})`),
);

// Workers' cron triggers: "* * * * *" and "0 * * * *". One timer, set to the start of each minute.
let timer: NodeJS.Timeout | undefined;
function tick(): void {
  const at = new Date();
  keep(runMinute(env));
  if (at.getUTCMinutes() === 0) keep(runHourly(env));
  schedule();
}
function schedule(): void {
  timer = setTimeout(tick, 60_000 - (Date.now() % 60_000) + 50);
}
if (process.env.CRON !== "0") schedule();

let stopping = false;
async function stop(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`${signal}: stopping`);
  clearTimeout(timer);
  await new Promise<void>((done) => server.close(() => done()));
  await Promise.allSettled([...background]);
  db.close();
  process.exit(0);
}
process.on("SIGTERM", () => void stop("SIGTERM"));
process.on("SIGINT", () => void stop("SIGINT"));
