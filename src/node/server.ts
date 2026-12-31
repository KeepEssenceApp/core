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
//   CRON            "0" turns the scheduled work off (default: on), and the worker of the jobs table with it,
//                   whatever ROLE and JOBS say
//   ROLE            all (the default), api or worker. api: answers requests, and runs neither the scheduled work
//                   nor the worker. worker: runs those two and listens on no port. Any other value stops the start.
//   STOP_JOBS_MS    default 5000: how long, after SIGTERM or SIGINT, the jobs the worker is running have to end.
//                   Those left then are given back, to be done by the next process. Always less than
//                   STOP_REQUESTS_MS: set to that or more, half of STOP_REQUESTS_MS is used, and a line says so.
//   WEB_DIR         the built web app (the `dist` of the web repository). Set: every request that is not the core's
//                   own is answered from it, as the WEB binding does on Workers (web.ts). Not set: those requests
//                   answer 404, as on Workers without the binding. Read once at start. A version.json in it
//                   names the version of the web app: it is in the line logged at start and in /admin/overview.
//   TRUSTED_PROXY   "1" when the only way in is a reverse proxy that sets cf-connecting-ip (a Cloudflare tunnel).
//                   Then the caller's address is that header, and the peer of the connection when it is missing.
//                   Otherwise it is always the peer: a client could name any address and slip past the rate limits.
//                   See request.ts.
//   STOP_REQUESTS_MS  default 10000: how long, after SIGTERM or SIGINT, the requests being answered have to finish,
//                   and their callers to read the answers to the end. Those left then are cut off, and the process
//                   exits. See `stop` at the end of this file.
import "./globals";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { join, resolve } from "node:path";
import { serve, type HttpBindings } from "@hono/node-server";
import { archiveRetention, runHourly, runMinute } from "../cron";
import { writeRefusals } from "../services/key-refusals";
import { keyCopyWarning, removeExpiredRevokedHashes, removeKeyCopiesWhenOff, switchWarnings } from "../services/keys";
import type { Env } from "../env";
import { handle } from "../index";
import { jobsOn } from "../services/job-runner";
import { flushRequestCounts } from "../services/request-log";
import { tickWork } from "./cron-claim";
import { NodeD1Database } from "./d1";
import { closeToOthers, unfinishedRestore } from "./data-dir";
import { openFiles } from "./files";
import { logEmptier } from "./log";
import { applyMigrations, readMigrations } from "./migrate";
import { JobRunner } from "./job-runner";
import { incoming } from "./request";
import { openWeb } from "./web";

// The Workers runtime is always in UTC.
process.env.TZ = "UTC";

/** Every setting of Env that is a string. Bindings (DB, FILES, WEB, EMAIL) are not read from the environment. */
const SETTINGS = [
  "APP_ORIGIN", "PUBLIC_ORIGIN", "ALLOWED_ORIGINS", "ALLOW_HTTP", "LLM_BASE_URL", "LLM_MODEL", "LLM_MODEL_TRIAGE",
  "LLM_MODEL_WORKER", "LLM_EFFORT_TRIAGE", "LLM_EFFORT_WORKER", "TRIAGE_BATCH", "TRIAGE_USERS_PER_RUN",
  "ANALYSIS_BATCH", "ANALYSIS_BUDGET_MS", "ANALYSIS_USERS_PER_RUN", "ANALYSIS_PER_USER_PER_DAY",
  "DIGEST_PER_USER_PER_DAY", "ASK_PER_USER_PER_DAY", "ASK_RATE_PER_MINUTE", "ASK_TIMEOUT_MS", "ASK_CONTENT_CHARS", "BODY_MAX_CHARS", "SAVE_RATE_PER_MINUTE", "SAVE_HOLD_SECONDS", "PUBLIC_RATE_PER_10_MIN",
  "DELETE_COPIES_ON_USER_DELETE", "ARCHIVE_RETENTION_DAYS", "PAGE_FETCH_TIMEOUT_MS", "CORE_VERSION", "LLM_API_KEY",
  "ADMIN_SECRET", "SIGNING_KEY", "VAPID_PRIVATE_KEY", "VAPID_PUBLIC_KEY", "RESEND_API_KEY", "FEEDBACK_GITHUB_REPO",
  "FEEDBACK_GITHUB_TOKEN", "EMAIL_FROM", "JOBS", "KEY_COPY", "ANALYZER_KEY_DELETE", "KEY_DELETE_KEEPS_TITLE", "KEY_MASTER_KEYS",
] as const satisfies readonly (keyof Env)[];

const role = process.env.ROLE || "all";
if (role !== "all" && role !== "api" && role !== "worker") {
  console.error(`ROLE is "${role}": it has to be all, api or worker`);
  process.exit(1);
}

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
// Read back from the connection the requests are served on, not repeated from the code that set it.
const durability = db.durability();
console.log(`database ${database}: journal_mode ${durability.journalMode}, synchronous ${durability.synchronous}, secure_delete ${db.secureDelete() ? 1 : 0}`);

const env: Env = { DB: db as unknown as D1Database, FILES: openFiles(process.env.FILES_DIR || join(dataDir, "files")) };
if (process.env.WEB_DIR) {
  const web = openWeb(resolve(process.env.WEB_DIR));
  env.WEB = web;
  // Not a setting: read from the directory, never from the environment.
  if (web.version !== undefined) env.WEB_VERSION = web.version;
}
for (const name of SETTINGS) {
  const value = process.env[name];
  if (value !== undefined) env[name] = value;
}
// A value that turns nothing on is said once, here, and not every hour.
const retention = archiveRetention(env.ARCHIVE_RETENTION_DAYS);
if (retention.warning) console.warn(retention.warning);
for (const unread of switchWarnings(env)) console.warn(unread);
const copying = keyCopyWarning(env);
if (copying) console.warn(copying);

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

// The responses being written, from the request's arrival until the response is finished or its connection gone.
// Finished is the response's `finish`: its last byte is handed to the system. `end()` having been called is not
// that: the bytes may still wait in Node, for a caller that reads slower than the server writes (core#159).
const answering = new Set<ServerResponse>();
// What is owed on each connection that is open. The stop closes a connection only when nothing is, and it goes by
// this account. Node's own `closeIdleConnections()` is not used: it takes a response for finished as soon as
// `end()` was called, and cut such responses short.
type Connection = {
  /** The responses on it that are not finished. */
  unfinished: number;
  /**
   * `bytesRead` of its socket when the last request on it had arrived whole and its response was finished. More
   * has come in since: a request is arriving. (A caller that sends its next request before the answer to the one
   * before is not told apart: nothing that calls this server does that.)
   */
  read: number;
  /** It was told that it ends here (`endUnused`). */
  ended: boolean;
};
const connections = new Map<Socket, Connection>();
let stopping = false;
// The wait before the page of a link that was just saved is asked for (SAVE_HOLD_SECONDS, core#141). A stop ends
// every such wait at once and the page is then not asked for: the item stays `pending`, and the minute job of the
// next process takes it. Without this a stop would sit out what is left of the hold, and the page fetch after it.
const held = new Set<() => void>();
env.WAIT = (ms) =>
  new Promise<void>((over, ended) => {
    const end = () => {
      clearTimeout(waiting);
      held.delete(end);
      ended(new Error("stopping: the page is left to the next process"));
    };
    const waiting = setTimeout(() => {
      held.delete(end);
      over();
    }, ms);
    held.add(end);
    if (stopping) end();
  });
// After a user's delete the log beside the database is emptied, so that the pages the item was first written to
// do not stay in `-wal` (core#141, log.ts). Asked for by the handler, done after its answer; when another
// connection is in the way it is written down, and the timer below tries at every minute until it is done.
const log = logEmptier(db);
env.EMPTY_LOG = log.afterDelete;
// And once as the process starts: one that was killed in the milliseconds after a delete emptied nothing and wrote
// nothing down, and whatever is started in its place is the one that comes back for it. Like after a delete: not
// done while another connection is in the way (the other process of an upgrade), written down, and done by the timer.
log.afterDelete();
// The encrypted copies of keys (core#186): while the switch `key_copy` is off the database is to hold none. One that
// was made while it was on goes as the process starts, and again every hour (cron.ts).
keep(removeKeyCopiesWhenOff(env));
/** The connection of this response is closed after it, and the peer told so: nothing more arrives on it. */
function lastOnItsConnection(response: ServerResponse): void {
  if (!response.headersSent) response.setHeader("Connection", "close");
}
/** A request has arrived: its response is owed, on its connection too, until it is finished or the connection gone. */
function owe(message: IncomingMessage, response: ServerResponse, connection: Connection | undefined): void {
  answering.add(response);
  if (connection) connection.unfinished++;
  const over = () => {
    if (!answering.delete(response) || !connection) return;
    connection.unfinished--;
    // What has come in on the connection is this request, once all of it is here (a refusal can be finished
    // before the body it refuses has arrived).
    const whole = () => {
      connection.read = message.socket.bytesRead;
    };
    if (message.complete) whole();
    else message.once("end", whole).once("close", whole);
  };
  // `close` without `finish`: the connection went before the response was written.
  response.once("finish", over).once("close", over);
}
/**
 * A connection is told that it ends here: our side of it is closed, and it is gone when its caller, having read
 * what was still on its way and then the end, closes its own side. Not `destroy()`: what the caller has not read
 * yet is then left to the system, and is lost when the process is in a container that stops right after
 * (measured, core#159; docs/pitfalls.md).
 */
function endHere(socket: Socket, connection: Connection): void {
  if (connection.ended) return;
  connection.ended = true;
  // Node closes a connection that is kept alive 6 s after its last response (5 s, and a second on top), with
  // `destroy()`. From here on only its caller closes this one, or the cut at STOP_REQUESTS_MS.
  socket.setTimeout(0);
  socket.end();
}
/** Every connection on which nothing is owed is told that it ends here. */
function endUnused(): void {
  for (const [socket, connection] of connections) {
    if (connection.unfinished > 0 || socket.bytesRead > connection.read) continue;
    endHere(socket, connection);
  }
}

const server = role === "worker" ? undefined : (serve(
  {
    fetch: (request, bindings) => {
      const { incoming: message } = bindings as Partial<HttpBindings>;
      if (message && connections.get(message.socket)?.ended) {
        // It was sent on a connection that had been told it ends: there is nothing left to answer it on. It is not
        // looked at, and the connection is gone at once: to its caller, a request that was not taken.
        message.socket.destroy();
        return new Response(null, { status: 503 });
      }
      return handle(incoming(request, { peer: message?.socket?.remoteAddress, trustedProxy }), env, ctx);
    },
    port: Number(process.env.PORT || 8801),
    hostname: process.env.HOST || "127.0.0.1",
    overrideGlobalObjects: false,
  },
  (info) => console.log(`keepessence core listening on http://${info.address}:${info.port} (data in ${dataDir})`),
) as Server);
if (server) {
  server.on("connection", (socket: Socket) => {
    connections.set(socket, { unfinished: 0, read: 0, ended: false });
    socket.once("close", () => connections.delete(socket));
  });
  // Every request is put on the account here, as it arrives and before the HTTP adapter has it, and not in `fetch`
  // above: the adapter answers some requests itself and never calls `fetch` for them (400: a backslash in the
  // path, a Host header that is no host, `OPTIONS *`). Counted in `fetch`, such a request was never known to have
  // arrived whole and been answered: its connection looked as if a request were arriving on it for as long as it
  // was open, and a stop waited until Node closed it, 6 s after that answer, and printed nothing (core#161).
  // First of the listeners (`prependListener`), so that `Connection: close` is set before anything is written.
  // What Node answers without this event is not on the account: 417, to an `Expect` header that does not say
  // `100-continue` (docs/pitfalls.md). The other answers of Node's own close their connection.
  server.prependListener("request", (message: IncomingMessage, response: ServerResponse) => {
    owe(message, response, connections.get(message.socket));
    // A request that came in on an open connection after the stop began is answered, and is the last one there.
    if (stopping) lastOnItsConnection(response);
  });
  // Node's `close()` closes the idle connections itself, and does it by calling this method of the server: now it
  // gets ours. Nothing in Node's documentation says that it goes through the method; a case of
  // test-node/stop.test.ts fails when it no longer does.
  server.closeIdleConnections = endUnused;
}

// Workers' cron triggers: "* * * * *" and "0 * * * *". One timer, set to the start of each minute.
// Another server process on the same database (the other one of an upgrade) has the same timer: each claims the
// minute, and the hour, before running its work, and only the one that got the claim runs it (cron-claim.ts).
let timer: NodeJS.Timeout | undefined;
function tick(): void {
  // The 401s and 429s of the minute that is over, in one line (services/request-log.ts).
  flushRequestCounts();
  // A log that could not be emptied after a delete, by this process or another one on the same database.
  log.again();
  for (const started of tickWork(env.DB, Date.now(), { minute: () => runMinute(env), hourly: () => runHourly(env) })) keep(started);
  schedule();
}
function schedule(): void {
  timer = setTimeout(tick, 60_000 - (Date.now() % 60_000) + 50);
}
// The scheduled work and the worker go together: both are background work, and both are what CRON=0 and ROLE=api
// turn off (a rehearsal on a copy of the live data sets CRON=0 so that nothing goes out with the live credentials).
const backgroundWork = process.env.CRON !== "0" && role !== "api";
if (backgroundWork) schedule();
// What was refused to keys is counted in the memory of the process that refused it (services/key-refusals.ts), so
// every process that answers requests writes its own at each full hour, whether the hour's work is its to run or
// not (ROLE=api, CRON=0, the other process of an upgrade that claimed the hour). Where the hour's work ran here, it
// wrote them a few seconds earlier and this finds nothing.
// On the same clock, the hash kept of a revoked key goes once its thirty days are over (services/keys.ts). The
// hour's work does that too; done here as well, a deployment whose scheduled work is off removes them all the same,
// and none keeps such a hash for good. What a key is answered does not wait for this: that is read against the
// moment it was revoked at, at each request.
let refusalsTimer: NodeJS.Timeout | undefined;
function refusalsHour(): void {
  refusalsTimer = setTimeout(() => {
    keep(writeRefusals(env));
    keep(removeExpiredRevokedHashes(env));
    refusalsHour();
  }, 3_600_000 - (Date.now() % 3_600_000) + 5000);
}
if (server) refusalsHour();
const jobs = backgroundWork && jobsOn(env) ? new JobRunner(env) : undefined;
jobs?.start();

// SIGTERM (`docker stop`, an upgrade) and SIGINT. In order:
//   1. No new connection is accepted, and the connections nobody is using are told that they end here (`endUnused`).
//      Nobody is using a connection when no response on it is unfinished and no request is arriving on it. A
//      response is finished when its last byte is handed to the system, not when `end()` is called.
//   2. A request that is being answered is answered. Its response says `Connection: close`, and its connection is
//      told that it ends the moment the response is finished. Without that, a caller that keeps its connection
//      and goes on sending on it (a reverse proxy, the tunnel) is never idle, and the process would wait for it
//      until it is killed. Told, and not closed for good as Node does after such a response (`destroySoon()`):
//      what the caller has not read of it yet would be left to the system.
//   3. A connection that nobody is using any more (its response had begun before the stop, so it could not say
//      `Connection: close`) is told that it ends, within 100 ms of its response being finished. A connection that
//      was told is gone when its caller has read to the end and closed its side; a request sent on it after that
//      is not taken.
//   4. After STOP_REQUESTS_MS (default 10 s) every connection still open is closed, whatever is on it: the
//      requests still being answered are cut off, and so is a caller that has not read its answer to the end. A
//      line says how many of each. A caller that never reads is waited for until then, and no longer.
//   5. The background work is waited for (model calls, the scheduled work that had started), what was refused to
//      keys and is counted but not written yet is written (services/key-refusals.ts), the database is closed, exit
//      status 0. Whoever stops the process decides how long that may take (compose: stop_grace_period).
//      A link saved in the last seconds, whose page is not asked for yet (SAVE_HOLD_SECONDS), is not waited for:
//      its wait ends with the signal, and the next process asks for the page.
// The worker of the jobs table stops beside 1 to 4, from the same moment: it takes nothing more, what it is running
// has STOP_JOBS_MS to end, and what is left then is given back (job-runner.ts). That is over before 4 is, so the
// jobs never make a stop longer; step 5 does not wait for a job's handler.
const asked = Number(process.env.STOP_REQUESTS_MS || NaN);
const stopRequestsMs = Number.isFinite(asked) && asked >= 0 ? asked : 10_000;
const askedJobs = Number(process.env.STOP_JOBS_MS || NaN);
let stopJobsMs = Number.isFinite(askedJobs) && askedJobs >= 0 ? askedJobs : 5000;
if (stopJobsMs >= stopRequestsMs && stopRequestsMs > 0) {
  const half = Math.floor(stopRequestsMs / 2);
  if (process.env.STOP_JOBS_MS) console.log(`STOP_JOBS_MS (${stopJobsMs}) is not less than STOP_REQUESTS_MS (${stopRequestsMs}): ${half} is used`);
  stopJobsMs = half;
} else if (stopRequestsMs === 0) {
  stopJobsMs = 0;
}
async function stop(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`${signal}: stopping`);
  clearTimeout(timer);
  clearTimeout(refusalsTimer);
  for (const end of [...held]) end();
  const jobsStopped = jobs?.stop(stopJobsMs);
  if (server) {
    // After a response that says `Connection: close` Node closes the connection itself, the moment the response
    // is finished: it calls the socket's `destroySoon()`, which is `end()` and then `destroy()`. From here on
    // every open connection has `endHere` in that method's place. Nothing in Node's documentation says that it
    // goes through the method; a case of test-node/stop.test.ts fails when it no longer does. The HTTP adapter
    // calls the same method, for a request whose body has not arrived half a second after it was answered: that
    // connection is told that it ends as well, and is gone when its caller closes its side, or at the cut.
    for (const [socket, connection] of connections) socket.destroySoon = () => endHere(socket, connection);
    const closed = new Promise<void>((done) => server.close(() => done()));
    // Node's `close()` has done this already, through the method that was put in its place. Done again here, so
    // that step 1 does not depend on Node calling it.
    endUnused();
    for (const response of answering) lastOnItsConnection(response);
    const idle = setInterval(endUnused, 100);
    const cut = setTimeout(() => {
      const open = [...connections.values()].filter((connection) => connection.unfinished === 0).length;
      if (answering.size > 0) console.log(`${answering.size} request(s) still being answered after ${stopRequestsMs} ms: their connections are closed`);
      if (open > 0) console.log(`${open} connection(s) still open after ${stopRequestsMs} ms with no request being answered on them: they are closed`);
      server.closeAllConnections();
    }, stopRequestsMs);
    await closed;
    clearInterval(idle);
    clearTimeout(cut);
  }
  flushRequestCounts(true); // what was counted in the minute that will not end here
  await jobsStopped;
  await Promise.allSettled([...background]);
  // Every request is answered by now: what this process counted of refusals of keys is all there, and is written
  // before the database is closed. A process that is killed instead loses what it had not written.
  await writeRefusals(env);
  db.close();
  process.exit(0);
}
process.on("SIGTERM", () => void stop("SIGTERM"));
process.on("SIGINT", () => void stop("SIGINT"));
// The worker says that it is up here, as the last thing of its start: the two lines above are in place, so a SIGTERM
// that follows this line is listened to. It was written before them: a signal that came in between ended the
// process by the signal, with no status (core#258). A process that listens says so when it listens (`listening
// on`, above), which is later than this.
if (!server) {
  console.log(`keepessence core worker: no port (ROLE=worker), scheduled work ${backgroundWork ? "on" : "off"}, jobs ${jobs ? "on" : "off"} (data in ${dataDir})`);
  // With CRON=0 nothing else keeps the process alive: it stays, idle, until it is told to stop.
  if (!backgroundWork) setInterval(() => {}, 60_000);
}
