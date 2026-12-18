// A path whose percent-encoding cannot be decoded (a `%` without two hex digits after it, bytes that are not
// UTF-8) is answered 400 `bad_request` wherever a route reads a parameter out of its path (src/app.ts, `run`).
// What stood in the path is nowhere: not in the answer, not in anything the console is given. Every value here is
// made up.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONTRACT } from "../src/generated/contract";
import { flushRequestCounts, resetRequestLog } from "../src/services/request-log";
import type { Env } from "../src/env";
import { ADMIN, call, connectAssistant, idem, makeEnv, signIn, T0, type Reply } from "./helpers";
import { CODE, KINDS, NUMBER, QUERY, REFUSAL, SECRET, times } from "./malformed-paths";

// Everything the console is given while a case runs: the line of a failed request goes through console.log, an
// error nobody caught through console.error. An Error is taken with its message and its stack.
const SINKS = ["log", "info", "warn", "error", "debug"] as const;
type Written = { sink: string; text: string };
let written: Written[];
const asText = (word: unknown): string =>
  word instanceof Error ? `${word.name}: ${word.message}\n${word.stack}` : typeof word === "string" ? word : (JSON.stringify(word) ?? String(word));
beforeEach(() => {
  written = [];
  for (const sink of SINKS) {
    vi.spyOn(console, sink).mockImplementation((...words: unknown[]) => void written.push({ sink, text: words.map(asText).join(" ") }));
  }
});
afterEach(() => vi.restoreAllMocks());

/** The address the request is said to come from (TEST-NET-3). */
const CALLER = "203.0.113.77";
const HOST = "core.test";

const AT = new Date(T0).toISOString();
const NOBODY = "device=- client=-";

interface Got {
  reply: Reply;
  written: Written[];
}

/**
 * One request, with a query and a caller's address of its own, and what the console was given for it. The log
 * writes the first lines of a minute one by one and counts the rest: every request here is the first of its minute.
 */
async function ask(env: Env, method: string, path: string, opts: Parameters<typeof call>[3] = {}): Promise<Got> {
  resetRequestLog();
  written.length = 0;
  const reply = await call(env, method, `${path}?q=${QUERY}`, { ...opts, headers: { "cf-connecting-ip": CALLER, ...(opts.headers ?? {}) } });
  return { reply, written: [...written] };
}

/** How often something of the request is in the answer (body and headers) and in what the console was given. */
function found(got: Got, value: string): Record<string, number> {
  const answer = got.reply.text + "\n" + [...got.reply.headers].map(([name, v]) => `${name}: ${v}`).join("\n");
  const console_ = got.written.map((w) => w.text).join("\n");
  const count: Record<string, number> = {};
  for (const [what, needle] of [["the value", value], ["the query", QUERY], ["the caller's address", CALLER], ["the host", HOST], ["a percent sign", "%"]] as const) {
    count[`${what} in the answer`] = times(answer, needle);
    count[`${what} in the console`] = times(console_, needle);
  }
  return count;
}
const NOWHERE = Object.fromEntries(
  ["the value", "the query", "the caller's address", "the host", "a percent sign"].flatMap((what) => [[`${what} in the answer`, 0], [`${what} in the console`, 0]]),
);

/**
 * The fixed 400 and nothing besides; the console got one line, the one every 4xx gets, with the route as the
 * contract writes it; nothing through console.error.
 */
function expectRefused(got: Got, route: string, value: string, who = NOBODY, lang: "en" | "zh" = "en"): void {
  expect(got.reply.status).toBe(400);
  expect(got.reply.json).toEqual(REFUSAL[lang]);
  expect(got.written).toEqual([{ sink: "log", text: `request failed ${AT} ${route} 400 code=bad_request ${who}` }]);
  expect(found(got, value)).toEqual(NOWHERE);
}

describe("a path whose percent-encoding cannot be decoded is answered 400", () => {
  describe.each(KINDS)("%s", (_kind, bad) => {
    it("the calendar picture, which nobody signs in for", async () => {
      const env = makeEnv();
      expectRefused(await ask(env, "GET", `/c/${bad(SECRET)}.svg`), "GET /c/{secret}.svg", SECRET);
    });

    it("a pairing code: asked about with nobody signed in, read and decided by a signed-in device", async () => {
      const env = makeEnv();
      expectRefused(await ask(env, "GET", `/v1/device-codes/${bad(CODE)}`), "GET /v1/device-codes/{code}", CODE);
      const ann = await signIn(env);
      const who = `device=${ann.deviceId} client=web`;
      expectRefused(await ask(env, "GET", `/v1/device-codes/${bad(CODE)}/request`, { token: ann.token }), "GET /v1/device-codes/{code}/request", CODE, who);
      expectRefused(await ask(env, "POST", `/v1/device-codes/${bad(CODE)}/approve`, { token: ann.token, body: {} }), "POST /v1/device-codes/{code}/approve", CODE, who);
      expectRefused(await ask(env, "POST", `/v1/device-codes/${bad(CODE)}/deny`, { token: ann.token, body: {} }), "POST /v1/device-codes/{code}/deny", CODE, who);
    });

    it("an authorisation request: read and decided by a signed-in device", async () => {
      const env = makeEnv();
      const ann = await signIn(env);
      const who = `device=${ann.deviceId} client=web`;
      expectRefused(await ask(env, "GET", `/v1/oauth/requests/${bad(NUMBER)}`, { token: ann.token }), "GET /v1/oauth/requests/{request_id}", NUMBER, who);
      expectRefused(
        await ask(env, "POST", `/v1/oauth/requests/${bad(NUMBER)}/decision`, { token: ann.token, body: { allow: false } }),
        "POST /v1/oauth/requests/{request_id}/decision",
        NUMBER,
        who,
      );
    });
  });

  it("the sentence is in the caller's language, and is the same whatever was sent", async () => {
    const env = makeEnv();
    const [, bad] = KINDS[0]!;
    const zh = await ask(env, "GET", `/c/${bad(SECRET)}.svg`, { headers: { "accept-language": "zh" } });
    expectRefused(zh, "GET /c/{secret}.svg", SECRET, NOBODY, "zh");
    const answers = new Set<string>();
    for (const [, other] of KINDS) answers.add((await ask(env, "GET", `/v1/device-codes/${other(CODE)}`)).reply.text);
    expect([...answers]).toEqual([JSON.stringify(REFUSAL.en)]);
  });

  it("on every route of the contract that has a parameter in its path, for each of its parameters", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const helper = await connectAssistant(env, ann, { name: "Helper" });
    const [, bad] = KINDS[0]!;
    const answered: string[] = [];
    const expected: string[] = [];
    for (const op of CONTRACT.operations) {
      for (const name of op.params.filter((p) => p.in === "path").map((p) => p.name)) {
        // The other parameters of the path are plain; this one is the made-up value with a byte that is not UTF-8.
        const path = op.path.replace(/\{(\w+)\}/g, (_all, n: string) => (n === name ? bad(SECRET) : "plain1"));
        const token = op.auth === "device" ? ann.token : op.auth === "assistant" ? helper.access : null;
        const got = await ask(env, op.method, path, { token, body: op.bodyType ? {} : undefined, idem: idem() });
        const who = op.auth === "device" ? `device=${ann.deviceId} client=web` : NOBODY;
        const line = `request failed ${AT} ${op.method} ${op.path} 400 code=bad_request ${who}`;
        answered.push(`${op.method} ${op.path} {${name}}: ${got.reply.status} ${got.reply.text} | ${got.written.map((w) => `${w.sink}: ${w.text}`).join(" | ")} | ${JSON.stringify(found(got, SECRET))}`);
        expected.push(`${op.method} ${op.path} {${name}}: 400 ${JSON.stringify(REFUSAL.en)} | log: ${line} | ${JSON.stringify(NOWHERE)}`);
      }
    }
    expect(answered).toEqual(expected);
    // The three kinds of route whose path holds a credential are among them, and a route with two parameters twice.
    for (const route of ["GET /c/{secret}.svg {secret}", "GET /v1/device-codes/{code} {code}", "GET /v1/oauth/requests/{request_id} {request_id}", "POST /v1/items/{id}/thread/{turn_id} {id}", "POST /v1/items/{id}/thread/{turn_id} {turn_id}"]) {
      expect(answered.filter((a) => a.startsWith(`${route}: `))).toHaveLength(1);
    }
  });
});

describe("what such a path is answered where no parameter is read out of it stays as it was", () => {
  it("a route that asks for a credential answers 401 without one, before it reads the path", async () => {
    const env = makeEnv();
    const [, bad] = KINDS[0]!;
    const asked: Got[] = [];
    for (const [method, path, value] of [
      ["GET", `/v1/device-codes/${bad(CODE)}/request`, CODE],
      ["POST", `/v1/device-codes/${bad(CODE)}/approve`, CODE],
      ["GET", `/v1/oauth/requests/${bad(NUMBER)}`, NUMBER],
      ["POST", `/v1/oauth/requests/${bad(NUMBER)}/decision`, NUMBER],
    ] as const) {
      const got = await ask(env, method, path, method === "POST" ? { body: {} } : {});
      // A 401 is counted, not written by itself: the line of its minute is asked for here.
      flushRequestCounts(true);
      got.written = [...written];
      expect([got.reply.status, got.reply.json?.error?.code]).toEqual([401, "unauthorized"]);
      expect(found(got, value)).toEqual(NOWHERE);
      asked.push(got);
    }
    expect(asked.map((got) => got.written.map((w) => w.text))).toEqual([
      [`requests refused ${AT.slice(0, 16)}Z 401 x 1 (GET /v1/device-codes/{code}/request x 1)`],
      [`requests refused ${AT.slice(0, 16)}Z 401 x 1 (POST /v1/device-codes/{code}/approve x 1)`],
      [`requests refused ${AT.slice(0, 16)}Z 401 x 1 (GET /v1/oauth/requests/{request_id} x 1)`],
      [`requests refused ${AT.slice(0, 16)}Z 401 x 1 (POST /v1/oauth/requests/{request_id}/decision x 1)`],
    ]);
  });

  it("an address no route takes answers 404, and its line has `{}` where the path had the sequence", async () => {
    const env = makeEnv();
    for (const [, bad] of KINDS) {
      for (const [path, shown, value] of [
        [`/v1/${bad(CODE)}`, "/v1/{}", CODE],
        [`/c/${bad(SECRET)}`, "/c/{}", SECRET],
        [`/c/${bad(SECRET)}.svg/more`, "/c/{}/{}", SECRET],
        [`/v1/device-codes/plain1/${bad(CODE)}`, "/v1/device-codes/{}/{}", CODE],
        [`/v1/oauth/requests/plain1/decision/${bad(NUMBER)}`, "/v1/oauth/requests/{}/decision/{}", NUMBER],
      ] as const) {
        const got = await ask(env, "GET", path);
        expect([path, got.reply.status, got.reply.json?.error?.code]).toEqual([path, 404, "not_found"]);
        expect(got.written).toEqual([{ sink: "log", text: `request failed ${AT} GET ${shown} 404 code=not_found ${NOBODY}` }]);
        expect(found(got, value)).toEqual(NOWHERE);
      }
    }
  });

  it("the routes outside the contract with a parameter in their path take it as the router gives it, and answer as before", async () => {
    const env = makeEnv();
    for (const [, bad] of KINDS) {
      for (const [method, path, token, status, code] of [
        ["PUT", `/v1/uploads/${bad(CODE)}`, null, 401, "unauthorized"],
        ["GET", `/v1/downloads/${bad(CODE)}`, null, 401, "unauthorized"],
        ["GET", `/admin/users/${bad(CODE)}`, ADMIN, 404, "not_found"],
        ["DELETE", `/admin/users/plain1/devices/${bad(CODE)}`, ADMIN, 404, "not_found"],
      ] as const) {
        const got = await ask(env, method, path, { token, ...(method === "PUT" ? { raw: "made up" } : {}) });
        flushRequestCounts(true);
        got.written = [...written];
        expect([path, got.reply.status, got.reply.json?.error?.code]).toEqual([path, status, code]);
        expect(got.written.filter((w) => w.sink !== "log")).toEqual([]);
        expect(found(got, CODE)).toEqual(NOWHERE);
      }
    }
  });

  it("a path that does decode is read as before: the calendar picture is found by its address written with percent signs", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const on = await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { calendar_image_enabled: true } });
    const address = new URL(on.json.calendar_image.url as string).pathname;
    const secret = /^\/c\/([\w-]+)\.svg$/.exec(address)![1]!;
    // Every character of the secret as its two hex digits: the same address, written another way.
    const encoded = [...secret].map((ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`).join("");
    for (const path of [address, `/c/${encoded}.svg`]) {
      const got = await ask(env, "GET", path);
      expect([got.reply.status, got.reply.headers.get("content-type")]).toEqual([200, "image/svg+xml; charset=utf-8"]);
      expect(got.written).toEqual([]);
    }
    // One character off: not this account's picture, and not a 400 either.
    expect((await ask(env, "GET", `/c/${encoded}%41.svg`)).reply.status).toBe(404);
  });
});
