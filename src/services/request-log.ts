// What the log says of a request that was answered 4xx or 5xx: one line, written when the answer is known.
//
//   request failed 2026-12-05T03:10:00.123Z POST /v1/items/{id} 404 code=not_found device=dev_… client=shortcut
//
// The time, the method, the path, the status, the error's code, the device that asked and what kind of client it
// is. Nothing else: not the query, not a header, not the body of the request or of the answer, not a credential,
// not an email address, not the address the request came from.
//
// The code is one of the contract's fixed ones (ErrorCode in errors.ts: `idempotency_key_required`, `too_large`,
// …), taken from the error that was thrown, never read out of the answer: the `message` beside it in the answer
// is free text that may quote what the caller sent, and it is not written. An answer that is not the core's own
// error shape (the OAuth and JSON-RPC errors, a missing file of the web app) has `code=-`.
//
// The path is the route's own, with its parameters as the contract names them (`/v1/items/{id}`,
// `/c/{secret}.svg`, `/v1/uploads/{id}`): an id in a path may be all that protects what is behind it (the address
// of the calendar image, a signed upload), so none is written. A request no route took has its path written with
// every part that is not one of the fixed words of the routes' own paths replaced by `{}` (shownPath): what a
// caller typed where a route has a parameter, in small letters as well, is never written.
//
// 401 and 429 are not written one by one: they are what a wrong credential tried over and over, or a caller over
// its limit, produces by the hundred. They are counted, and each minute that had any gets one line:
//
//   requests refused 2026-12-05T03:10Z 401 x 12 (POST /v1/items x 10, GET /v1/status x 2); 429 x 3 (POST /v1/auth/login-codes x 3)
//
// A 4xx to a request that no device's credential came with (an address that is nobody's, a method the address
// does not take, a body that is not what the route asks for) can be produced by anyone, as fast as they can ask.
// The first ANONYMOUS_LINES_A_MINUTE of a minute are written one by one; the rest of that minute are counted in
// the same line as the 401s and 429s, by status. A 4xx to a device, and every 5xx, is always written.
//
// The line of a minute is written by the first failed request after it, and by flushRequestCounts(), which the
// Node server calls on its minute timer and when it stops. Every running server counts and writes for itself.
import { MINUTE, now } from "../clock";
import { DEFAULT_TEXTS, type ErrorCode } from "../errors";
import { CONTRACT } from "../generated/contract";

interface Caller {
  route?: string;
  device?: string;
  client?: string;
  code?: ErrorCode;
}

// What is known of a request while it is being answered. Keyed by the request: gone with it.
const callers = new WeakMap<Request, Caller>();
function callerOf(request: Request): Caller {
  let caller = callers.get(request);
  if (!caller) callers.set(request, (caller = {}));
  return caller;
}

/** The route that took the request, as the contract writes its path. */
export function noteRoute(request: Request, route: string): void {
  callerOf(request).route = route;
}

/** The device the request's credential belongs to. */
export function noteDevice(request: Request, device: { id: string; client: string }): void {
  const caller = callerOf(request);
  caller.device = device.id;
  caller.client = device.client;
}

/** The code of the error the request is being answered with. */
export function noteCode(request: Request, code: ErrorCode): void {
  callerOf(request).code = code;
}

const SHOWN_PATH_MAX = 120;
// The parts of a path that are written as they are: the fixed words of the routes' own paths (`v1`, `items`,
// `device-codes`, `.well-known`, `admin`, …), and no other. Whether a part looks like a word says nothing: a
// pairing code typed in small letters is one, and so is a secret of small letters.
const FIXED_WORDS = new Set<string>();
/** The paths of routes, as the contract writes them: their fixed parts are the words shownPath writes. */
export function noteRoutePaths(paths: readonly string[]): void {
  for (const path of paths) for (const part of path.split("/")) if (part !== "" && !part.includes("{")) FIXED_WORDS.add(part);
}
noteRoutePaths(CONTRACT.operations.map((op) => op.path));

/** The path of a request no route took: the fixed words of the routes' paths, and `{}` for every other part. */
export function shownPath(pathname: string): string {
  const parts = pathname.split("/").map((part) => (part === "" || FIXED_WORDS.has(part) ? part : "{}"));
  const shown = parts.join("/") || "/";
  return shown.length > SHOWN_PATH_MAX ? `${shown.slice(0, SHOWN_PATH_MAX)}…` : shown;
}

/** Statuses that are counted by the minute instead of written one by one. */
const COUNTED: readonly number[] = [401, 429];
/** How many 4xx to requests without a device are written one by one in a minute; the rest are counted. */
export const ANONYMOUS_LINES_A_MINUTE = 20;
/** How many different requests one minute's line names for a status; the rest are summed as "other". */
const NAMED_IN_A_LINE = 10;
/** How many different requests are counted apart in one minute; more are counted together. */
const COUNTED_APART = 200;

let minute: number | null = null;
let counts = new Map<number, Map<string, number>>();
// The minute the anonymous lines are being counted in, and how many it has had.
let anonymousMinute = -1;
let anonymousLines = 0;

function write(line: string): void {
  console.log(line);
}

/**
 * Writes the line of the minute that was being counted, when that minute is over (or, with `whatever`, even when
 * it is not: the server stops). Nothing is written for a minute in which nothing was counted.
 */
export function flushRequestCounts(whatever = false): void {
  if (minute === null) return;
  if (!whatever && Math.floor(now() / MINUTE) <= minute) return;
  const parts: string[] = [];
  for (const status of [...counts.keys()].sort((a, b) => a - b)) {
    const by = counts.get(status)!;
    const sorted = [...by.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    const total = sorted.reduce((sum, [, n]) => sum + n, 0);
    const named = sorted.filter(([what]) => what !== "other").slice(0, NAMED_IN_A_LINE);
    const rest = total - named.reduce((sum, [, n]) => sum + n, 0);
    const shown = named.map(([what, n]) => `${what} x ${n}`);
    if (rest > 0) shown.push(`other x ${rest}`);
    parts.push(`${status} x ${total} (${shown.join(", ")})`);
  }
  const at = new Date(minute * MINUTE).toISOString().slice(0, 16);
  minute = null;
  counts = new Map();
  if (parts.length > 0) write(`requests refused ${at}Z ${parts.join("; ")}`);
}

/** Called once for every request, with the status it was answered. Below 400 it does nothing. */
export function logAnswer(request: Request, status: number): void {
  if (status < 400) return;
  flushRequestCounts();
  const caller = callers.get(request) ?? {};
  let path = caller.route;
  if (path === undefined) {
    try {
      path = shownPath(new URL(request.url).pathname);
    } catch {
      path = "{}";
    }
  }
  const method = /^[A-Z]{1,16}$/.test(request.method) ? request.method : "?";
  const thisMinute = Math.floor(now() / MINUTE);
  let counted = COUNTED.includes(status);
  if (!counted && status < 500 && caller.device === undefined) {
    if (anonymousMinute !== thisMinute) [anonymousMinute, anonymousLines] = [thisMinute, 0];
    counted = ++anonymousLines > ANONYMOUS_LINES_A_MINUTE;
  }
  if (counted) {
    minute ??= thisMinute;
    let by = counts.get(status);
    if (!by) counts.set(status, (by = new Map()));
    const what = `${method} ${path}`;
    const key = by.has(what) || by.size < COUNTED_APART ? what : "other";
    by.set(key, (by.get(key) ?? 0) + 1);
    return;
  }
  // A client is one of the contract's kinds; anything else in that column is not written.
  const client = caller.client !== undefined && /^[a-z]{1,20}$/.test(caller.client) ? caller.client : "-";
  const device = caller.device !== undefined && /^[A-Za-z0-9_-]{1,64}$/.test(caller.device) ? caller.device : "-";
  // Only a code of the fixed list is written, whatever a caller of noteCode passed: a string, and one of the list
  // (an array or an object can pass for a name of the list and be written as something else).
  const code = typeof caller.code === "string" && Object.hasOwn(DEFAULT_TEXTS, caller.code) ? caller.code : "-";
  write(`request failed ${new Date(now()).toISOString()} ${method} ${path} ${status} code=${code} device=${device} client=${client}`);
}

/** Tests: forget what was being counted. */
export function resetRequestLog(): void {
  minute = null;
  counts = new Map();
  anonymousMinute = -1;
  anonymousLines = 0;
}
