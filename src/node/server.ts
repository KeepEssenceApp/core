// Entry point on Node: the same application as src/index.ts serves on Workers, with a local SQLite file
// behind `env.DB`, a local directory behind `env.FILES`, and a timer where Workers has cron triggers.
//
// Settings come from the process environment (the names of wrangler.toml's [vars] and secrets), plus:
//   PORT            default 8801
//   HOST            default 127.0.0.1: only this machine can connect. Listening on any other address has to be
//                   asked for here.
//   DATA_DIR        default ./data; holds core.sqlite and files/ unless DB_PATH or FILES_DIR say otherwise. Made 0700
//                   at every start, and the database file 0600 (data-dir.ts). A `.restore-…` in it, left by a restore
//                   that is running or stopped half way, stops the start (exit status 1).
//   MIGRATIONS_DIR  default ./migrations; applied at start
//   CRON            "0" turns the scheduled work off (default: on)
//   WEB_DIR         the built web app (the `dist` of the web repository). Set: every request that is not the core's
//                   own is answered from it, as the WEB binding does on Workers (web.ts). Not set: those requests
//                   answer 404, as on Workers without the binding. Read once at start.
//   TRUSTED_PROXY   "1" when the only way in is a reverse proxy that sets cf-connecting-ip (a Cloudflare tunnel).
//                   Then the caller's address is that header, and the peer of the connection when it is missing.
//                   Otherwise it is always the peer: a client could name any address and slip past the rate limits.
//                   See request.ts.
import "./globals";
import { join, resolve } from "node:path";
import { serve, type HttpBindings } from "@hono/node-server";
import { runHourly, runMinute } from "../cron";
import type { Env } from "../env";
import { handle } from "../index";
import { tickWork } from "./cron-claim";
import { NodeD1Database } from "./d1";
import { closeToOthers, unfinishedRestore } from "./data-dir";
import { openFiles } from "./files";
import { applyMigrations, readMigrations } from "./migrate";
import { incoming } from "./request";
import { openWeb } from "./web";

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
const database = process.env.DB_PATH || join(dataDir, "core.sqlite");
// A restore at work in the data directory, or one that stopped half way: nothing is opened or made, not even the
// directory. With `restart: unless-stopped` the container comes back and says it again until the restore is done.
const restoring = unfinishedRestore(dataDir, database);
if (restoring) {
  console.error(restoring);
  process.exit(1);
}
// 0700 and 0600, whatever the umask: the database is every user's content.
closeToOthers(dataDir, database);
const db = new NodeD1Database(database);
const applied = applyMigrations(db, readMigrations(resolve(process.env.MIGRATIONS_DIR || "migrations")));
if (applied.length > 0) console.log(`migrations applied: ${applied.join(", ")}`);

const env: Env = { DB: db as unknown as D1Database, FILES: openFiles(process.env.FILES_DIR || join(dataDir, "files")) };
if (process.env.WEB_DIR) env.WEB = openWeb(resolve(process.env.WEB_DIR));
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

const server = serve(
  {
    fetch: (request, bindings) =>
      handle(incoming(request, { peer: (bindings as HttpBindings).incoming?.socket?.remoteAddress, trustedProxy }), env, ctx),
    port: Number(process.env.PORT || 8801),
    hostname: process.env.HOST || "127.0.0.1",
    overrideGlobalObjects: false,
  },
  (info) => console.log(`keepessence core listening on http://${info.address}:${info.port} (data in ${dataDir})`),
);

// Workers' cron triggers: "* * * * *" and "0 * * * *". One timer, set to the start of each minute.
// Another server process on the same database (the other one of an upgrade) has the same timer: each claims the
// minute, and the hour, before running its work, and only the one that got the claim runs it (cron-claim.ts).
let timer: NodeJS.Timeout | undefined;
function tick(): void {
  for (const started of tickWork(env.DB, Date.now(), { minute: () => runMinute(env), hourly: () => runHourly(env) })) keep(started);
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
