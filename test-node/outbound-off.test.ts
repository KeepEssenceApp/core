// OUTBOUND=off: nothing leaves the server, and the work that needs to waits as it is (src/env.ts, outboundOff).
// One world for every test: every key and address a real deployment has is set, in the environment and in the
// database, and one stand-in answers everything and writes down what it was asked. With the switch off it must
// never be asked; with it on again the work that waited is done.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { advance, HOUR, MINUTE, now } from "../src/clock";
import { reportWaiting, runHourly, runMinute } from "../src/cron";
import { outbound, outboundOff, type Env } from "../src/env";
import { outboundSwitch } from "../src/node/request";
import { b64url } from "../src/util";
import { ADMIN, builtinModel, call, db, idem, invite, LLM, loginCode, makeEnv, saveText, signIn, type Outbound } from "../test/helpers";

const RUNNER = "https://runner.example.net";
const REDIRECT = "https://assistant.example/callback";
const DOC = "https://assistant.example/oauth/client.json";
const PAGE = "https://blog.example.org/a-long-read";
const PAGE_TEXT = "A page with enough words to count as content. ".repeat(20);

async function world() {
  const asked: string[] = [];
  const model = builtinModel();
  const stub: Outbound = async (url, init) => {
    asked.push(`${init?.method ?? "GET"} ${url}`);
    if (url.startsWith("https://model.test/")) return model(url, init);
    if (url.startsWith(`${RUNNER}/jobs/`)) return Response.json({ state: "reading" });
    if (url.startsWith(`${RUNNER}/`)) return Response.json({ data: { title: "A long read", content: PAGE_TEXT } });
    if (url === "https://api.resend.com/emails") return Response.json({ id: "1" });
    if (url.startsWith("https://api.github.com/")) return Response.json({ html_url: "https://github.com/acme/feedback/issues/7" }, { status: 201 });
    if (url === DOC) return Response.json({ client_id: DOC, client_name: "Document client", redirect_uris: [REDIRECT] });
    if (url.startsWith("https://push.example.net/")) return new Response(null, { status: 201 });
    return new Response("<html><title>Direct</title><body><p>" + PAGE_TEXT + "</p></body></html>", { headers: { "content-type": "text/html" } });
  };
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const on = makeEnv({
    ...LLM,
    OUTBOUND: stub,
    RESEND_API_KEY: "re_test",
    EMAIL_FROM: "Sign in <login@example.com>",
    FEEDBACK_GITHUB_REPO: "acme/feedback",
    FEEDBACK_GITHUB_TOKEN: "test-issue-token",
    VAPID_PRIVATE_KEY: ((await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey).d!,
    VAPID_PUBLIC_KEY: b64url(new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer)),
  });
  // The runner's address and key live in the database (core_state, `fetch.settings`), not in the environment.
  const set = await call(on, "PUT", "/admin/fetch", { token: ADMIN, body: { order: ["jina", "direct", "firecrawl"], jina: { enabled: true, endpoint: RUNNER, key: "runner-key-0123456789" } } });
  expect(set.status).toBe(200);
  expect((await db(on, "SELECT value FROM core_state WHERE key = 'fetch.settings'"))[0].value).toContain(RUNNER);
  const off: Env = { ...on, OUTBOUND_SWITCH: "off" };
  return { on, off, asked };
}

const item = async (env: Env, id: string) => (await db(env, "SELECT * FROM items WHERE id = ?", id))[0];
async function minutes(env: Env, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    advance(MINUTE);
    await runMinute(env);
  }
}

let logs: string[] = [];
beforeEach(() => {
  logs = [];
  const keep = (...args: unknown[]) => void logs.push(args.map(String).join(" "));
  vi.spyOn(console, "log").mockImplementation(keep);
  vi.spyOn(console, "warn").mockImplementation(keep);
});
afterEach(() => vi.restoreAllMocks());
const said = (pattern: RegExp) => logs.filter((l) => pattern.test(l));

describe("outbound off: the switch", () => {
  it("is off only for the word off; the OUTBOUND variable of the process takes on and off and nothing else", () => {
    expect(outboundOff(makeEnv({ OUTBOUND_SWITCH: "off" }))).toBe(true);
    for (const value of [undefined, "", "on", "OFF", "0", "false"]) expect(outboundOff(makeEnv({ OUTBOUND_SWITCH: value }))).toBe(false);
    expect([undefined, "", "on", "ON", " on "].map(outboundSwitch)).toEqual(["on", "on", "on", "on", "on"]);
    expect(["off", "OFF", " off\n"].map(outboundSwitch)).toEqual(["off", "off", "off"]);
    // A misspelt "off" must not be read as "on".
    for (const value of ["of", "0", "false", "no", "disabled", "offf"]) expect(() => outboundSwitch(value)).toThrow(/OUTBOUND must be "on" or "off"/);
  });

  it("behind every way out: a request is refused before it is sent, and the log names the host and nothing more", async () => {
    const { on, off, asked } = await world();
    asked.length = 0;
    await expect(outbound(off, "https://runner.example.net/https://private.example/page?token=SECRET", { headers: { authorization: "Bearer KEY" } })).rejects.toThrow(/outbound requests are turned off/);
    await expect(outbound(off, "not an address")).rejects.toThrow(/turned off/);
    expect(asked).toEqual([]);
    expect(said(/^outbound off: a request to runner\.example\.net was not sent$/)).toHaveLength(1);
    expect(logs.join("\n")).not.toMatch(/SECRET|KEY|private\.example/);
    // On, the same call goes out.
    await outbound(on, "https://runner.example.net/x");
    expect(asked).toEqual(["GET https://runner.example.net/x"]);
  });
});

describe("outbound off: the model", () => {
  it("the built-in assistants do nothing; items stay unanalysed with no attempt counted, and are analysed once it is on", async () => {
    const { on, off, asked } = await world();
    const ann = await signIn(on);
    asked.length = 0;
    const id = await saveText(off, ann.token, "Green tea likes cooler water.", "Brewing green tea");
    await minutes(off, 3);
    expect(asked).toEqual([]);
    expect(await item(off, id)).toMatchObject({ triaged_at: null, analysed_at: null, analysis_attempts: 0, claim_id: null });
    // The core's own triage defaults need no model: they still apply after 10 minutes.
    await minutes(off, 9);
    expect((await item(off, id)).triaged_at).not.toBeNull();
    expect((await item(off, id)).analysed_at).toBeNull();
    expect((await db(off, "SELECT count(*) AS n FROM usage_records"))[0].n).toBe(0);
    expect(asked).toEqual([]);
    // The item is still readable and listed.
    expect((await call(off, "GET", `/v1/items/${id}`, { token: ann.token })).status).toBe(200);

    await minutes(on, 2);
    expect(asked.filter((a) => a.startsWith("POST https://model.test/")).length).toBeGreaterThan(0);
    expect((await item(on, id)).analysed_at).not.toBeNull();
  });
});

describe("outbound off: sign-in mail", () => {
  it("the code is made and works, and is not mailed; the operator's code works as always", async () => {
    const { on, off, asked } = await world();
    await invite(on, "ann@example.com");
    asked.length = 0;
    const r = await call(off, "POST", "/v1/auth/email-codes", { body: { email: "ann@example.com", lang: "en" } });
    expect(r.status).toBe(202);
    expect(asked).toEqual([]);
    expect(await db(off, "SELECT count(*) AS n FROM login_codes")).toEqual([{ n: 1 }]);
    expect(said(/^outbound off: a sign-in code was not mailed$/)).toHaveLength(1);
    // Nothing is recorded as a failed mail.
    expect(await db(off, "SELECT value FROM core_state WHERE key = 'mail.last'")).toEqual([]);

    // The operator hands a code out (this is how the tests sign in), and it signs the account in.
    const code = await loginCode(off, "ann@example.com");
    expect(code).toMatch(/^\d{6}$/);
    const session = await call(off, "POST", "/v1/auth/sessions", { body: { email: "ann@example.com", code, device_name: "Test browser", client: "web", timezone: "Australia/Sydney" } });
    expect(session.status).toBe(201);
    expect(asked).toEqual([]);

    // On, a code is mailed.
    await call(on, "POST", "/v1/auth/email-codes", { body: { email: "ann@example.com", lang: "en" } });
    expect(asked).toEqual(["POST https://api.resend.com/emails"]);
  });
});

describe("outbound off: push", () => {
  it("a notification that is due stays in its batch, and goes out once when the switch is on again", async () => {
    const { on, off, asked } = await world();
    const ann = await signIn(on);
    const sub = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
    const target = {
      kind: "webpush",
      endpoint: "https://push.example.net/send/ann-browser",
      keys: { p256dh: b64url(new Uint8Array((await crypto.subtle.exportKey("raw", sub.publicKey)) as ArrayBuffer)), auth: b64url(crypto.getRandomValues(new Uint8Array(16))) },
    };
    expect((await call(on, "PUT", "/v1/devices/me/push", { token: ann.token, body: target })).status).toBe(204);
    await saveText(on, ann.token, "Green tea likes cooler water.", "Brewing green tea");
    await runMinute(on); // sorted and analysed by the built-in assistant: a batch starts waiting
    expect(await db(on, "SELECT count(*) AS n FROM notify_batches")).toEqual([{ n: 1 }]);
    asked.length = 0;

    await minutes(off, 15);
    expect(asked).toEqual([]);
    expect(await db(off, "SELECT count(*) AS n FROM notify_batches")).toEqual([{ n: 1 }]);
    expect(await db(off, "SELECT count(*) AS n FROM push_targets")).toEqual([{ n: 1 }]);

    await minutes(on, 1);
    expect(asked.filter((a) => a.includes("push.example.net"))).toEqual(["POST https://push.example.net/send/ann-browser"]);
    expect(await db(on, "SELECT count(*) AS n FROM notify_batches")).toEqual([{ n: 0 }]);
    await minutes(on, 5);
    expect(asked.filter((a) => a.includes("push.example.net"))).toHaveLength(1);
  });
});

describe("outbound off: pages and video", () => {
  const saveLink = async (env: Env, token: string, url: string) => {
    const r = await call(env, "POST", "/v1/items", { token, body: { kind: "link", url }, idem: idem() });
    expect(r.status).toBe(201);
    return r.json.item_id as string;
  };

  it("a saved link waits as pending with no attempt counted; neither the runner in the database nor a direct read is asked", async () => {
    const { on, off, asked } = await world();
    const ann = await signIn(on);
    asked.length = 0;
    const id = await saveLink(off, ann.token, PAGE);
    expect(await item(off, id)).toMatchObject({ fetch_state: "pending", fetch_attempts: 0, content_unavailable: 0, body: null });
    expect(said(/^outbound off: a page was not read; the item waits$/)).toHaveLength(1);
    // The minute job would give up after three tries. Off, it does not try, however long it runs.
    await minutes(off, 30);
    expect(asked).toEqual([]);
    expect(await item(off, id)).toMatchObject({ fetch_state: "pending", fetch_attempts: 0, content_unavailable: 0, analysed_at: null });
    // The item is there for its owner meanwhile.
    expect((await call(off, "GET", `/v1/items/${id}`, { token: ann.token })).json).toMatchObject({ id, kind: "link", url: PAGE, content_unavailable: false });

    await minutes(on, 1);
    expect(asked[0]).toBe(`GET ${RUNNER}/${PAGE}`);
    expect(await item(on, id)).toMatchObject({ fetch_state: "done", content_unavailable: 0 });
    expect((await item(on, id)).body).toContain("A page with enough words");
  });

  it("with no runner set, the core's own direct read is not made either", async () => {
    const { on, off, asked } = await world();
    await call(on, "PUT", "/admin/fetch", { token: ADMIN, body: { jina: { enabled: false } } });
    const ann = await signIn(on);
    asked.length = 0;
    const id = await saveLink(off, ann.token, PAGE);
    await minutes(off, 5);
    expect(asked).toEqual([]);
    expect(await item(off, id)).toMatchObject({ fetch_state: "pending", fetch_attempts: 0 });
  });

  it("a video being read stays waiting and its job is not asked about; deleting the item works, and the cancel is not sent", async () => {
    const { on, off, asked } = await world();
    const ann = await signIn(on);
    const id = await saveLink(off, ann.token, PAGE);
    await db(on, "UPDATE items SET fetch_state = 'video_wait', video_state = 'reading', fetch_job = 'job-1', fetch_deadline = ? WHERE id = ?", now() + 60 * MINUTE, id);
    asked.length = 0;
    await minutes(off, 10);
    expect(asked).toEqual([]);
    expect(await item(off, id)).toMatchObject({ fetch_state: "video_wait", fetch_job: "job-1", video_state: "reading" });
    // On, the job is asked about again.
    await minutes(on, 1);
    expect(asked).toEqual([`GET ${RUNNER}/jobs/job-1`]);
    asked.length = 0;
    expect((await call(off, "DELETE", `/v1/items/${id}`, { token: ann.token })).status).toBe(204);
    expect(asked).toEqual([]);
    expect(await db(off, "SELECT count(*) AS n FROM items WHERE id = ?", id)).toEqual([{ n: 0 }]);
    expect(said(/^outbound off: a request to runner\.example\.net was not sent$/)).toHaveLength(1);
  });

  it("the operator's test read says it could not be made, and makes none", async () => {
    const { off, asked } = await world();
    asked.length = 0;
    const r = await call(off, "POST", "/admin/fetch/test", { token: ADMIN, body: { provider: "jina", url: PAGE } });
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(false);
    expect(r.json.error).toMatch(/outbound requests are turned off/);
    expect(asked).toEqual([]);
  });
});

describe("outbound off: feedback", () => {
  it("is stored and not passed on, with no attempt counted; it is passed on once the switch is on", async () => {
    const { on, off, asked } = await world();
    const ann = await signIn(on);
    asked.length = 0;
    const r = await call(off, "POST", "/v1/feedback", { token: ann.token, body: { wrong: "The popup closes too fast." } });
    expect(r.status).toBe(201);
    await minutes(off, 20);
    expect(asked).toEqual([]);
    expect(await db(off, "SELECT issue_url, forward_attempts, forward_error FROM feedback")).toEqual([{ issue_url: null, forward_attempts: 0, forward_error: null }]);
    expect(said(/^outbound off: feedback was stored and not passed on$/)).toHaveLength(1);
    // The operator still reads it.
    expect((await call(off, "GET", "/admin/feedback", { token: ADMIN })).json.feedback).toHaveLength(1);

    await minutes(on, 1);
    expect(asked).toEqual(["POST https://api.github.com/repos/acme/feedback/issues"]);
    expect((await db(on, "SELECT issue_url FROM feedback"))[0].issue_url).toBe("https://github.com/acme/feedback/issues/7");
  });
});

describe("outbound off: an OAuth client's metadata document", () => {
  const authorize = async (env: Env, clientId: string) => {
    const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("verifier")));
    const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "xyz" });
    return call(env, "GET", `/oauth/authorize?${q}`);
  };

  it("is not fetched: an unknown client is refused, one fetched before is used as stored however old", async () => {
    const { on, off, asked } = await world();
    asked.length = 0;
    expect((await authorize(off, DOC)).status).toBe(400);
    expect(asked).toEqual([]);
    expect(said(/^outbound off: a client metadata document was not fetched; the client is not known$/)).toHaveLength(1);

    expect((await authorize(on, DOC)).status).toBe(302);
    expect(asked).toEqual([`GET ${DOC}`]);
    // An hour later the document would be fetched again. Off, the stored one stands.
    advance(3 * HOUR);
    asked.length = 0;
    expect((await authorize(off, DOC)).status).toBe(302);
    expect(asked).toEqual([]);
    expect((await authorize(on, DOC)).status).toBe(302);
    expect(asked).toEqual([`GET ${DOC}`]);
  });
});

describe("outbound off: the log", () => {
  it("once an hour, one line says what is waiting, in counts; on, it says nothing", async () => {
    const { on, off } = await world();
    const ann = await signIn(on);
    await call(off, "POST", "/v1/items", { token: ann.token, body: { kind: "link", url: PAGE }, idem: idem() });
    await saveText(off, ann.token, "A thought.");
    await call(off, "POST", "/v1/feedback", { token: ann.token, body: { wrong: "Something." } });
    logs = [];
    await runHourly(off);
    expect(said(/^outbound off: waiting are/)).toEqual([
      "outbound off: waiting are 1 pages to read, 0 videos being read, 2 items not sorted and 0 not analysed, 0 notifications, 1 feedback entries not passed on",
    ]);
    logs = [];
    await runHourly(on);
    await reportWaiting(on);
    expect(said(/outbound off/)).toEqual([]);
  });

  it("a whole day of minute and hourly runs with everything waiting asks for nothing", async () => {
    const { on, off, asked } = await world();
    const ann = await signIn(on);
    asked.length = 0;
    await call(off, "POST", "/v1/items", { token: ann.token, body: { kind: "link", url: PAGE }, idem: idem() });
    await saveText(off, ann.token, "A thought.");
    await call(off, "POST", "/v1/feedback", { token: ann.token, body: { wrong: "Something." } });
    await call(off, "POST", "/v1/auth/email-codes", { body: { email: "ann@example.com" } });
    for (let hour = 0; hour < 24; hour++) {
      await minutes(off, 3);
      advance(57 * MINUTE);
      await runHourly(off);
    }
    expect(asked).toEqual([]);
  });
});
