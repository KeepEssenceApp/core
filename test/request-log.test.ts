// What the log says of a request answered 4xx or 5xx (src/services/request-log.ts): one line with the time, the
// method, the route, the status, the error's code, the device and its kind of client, and nothing a caller sent besides. 401 and 429
// are counted, one line for a minute.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { advance, MINUTE } from "../src/clock";
import { ANONYMOUS_LINES_A_MINUTE, flushRequestCounts, logAnswer, noteCode, shownPath } from "../src/services/request-log";
import { ADMIN, call, connectDevice, db, makeEnv, saveText, signIn } from "./helpers";

let lines: string[];
beforeEach(() => {
  lines = [];
  vi.spyOn(console, "log").mockImplementation((...words: unknown[]) => void lines.push(words.join(" ")));
});
afterEach(() => vi.restoreAllMocks());
const failed = () => lines.filter((l) => l.startsWith("request failed "));
const refused = () => lines.filter((l) => l.startsWith("requests refused "));

describe("the log of failed requests", () => {
  it("one line for a request answered 4xx: time, method, the route as the contract writes it, status, device, client", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const shortcut = await connectDevice(env, ann, "save", "shortcut");
    const [device] = await db(env, "SELECT id FROM devices WHERE client = 'shortcut'");
    lines.length = 0;

    // A save without its Idempotency-Key: 400.
    const r = await call(env, "POST", "/v1/items?source=widget", { token: shortcut.token, body: { kind: "text", text: "SECRET-TEXT-OF-THE-BODY" }, idem: false });
    expect(r.status).toBe(400);
    expect(failed()).toEqual([`request failed 2026-11-24T04:00:00.000Z POST /v1/items 400 code=idempotency_key_required device=${device.id} client=shortcut`]);

    // A device of the save tier asks for what it may not read: 403. An item that is not there: 404, and its id is not written.
    lines.length = 0;
    expect((await call(env, "GET", "/v1/items", { token: shortcut.token })).status).toBe(403);
    expect((await call(env, "GET", "/v1/items/itm_NOSUCHITEM0000?x=QUERY-VALUE", { token: ann.token })).status).toBe(404);
    expect(failed().map((l) => l.split(" ").slice(3).join(" "))).toEqual([
      `GET /v1/items 403 code=forbidden device=${device.id} client=shortcut`,
      expect.stringMatching(/^GET \/v1\/items\/\{id\} 404 code=not_found device=\S+ client=web$/),
    ]);
  });

  it("a request that is answered below 400 writes nothing", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    await saveText(env, ann.token, "a note");
    expect((await call(env, "GET", "/v1/meta")).status).toBe(200);
    expect((await call(env, "GET", "/v1/status", { token: ann.token })).status).toBe(200);
    flushRequestCounts(true);
    expect([failed(), refused()]).toEqual([[], []]);
  });

  it("nothing a caller sent is written: not the credential, the email, the body, the query, a header, the address", async () => {
    const env = makeEnv();
    const ann = await signIn(env, "ann.secret@example.com");
    lines.length = 0;
    const headers = { "cf-connecting-ip": "203.0.113.77", "x-forwarded-for": "203.0.113.77", "user-agent": "AGENT-NAME/9", referer: "https://referer.example/REFERER" };
    await call(env, "POST", "/v1/items?q=QUERY-VALUE", { token: ann.token, body: { kind: "text", text: "BODY-TEXT" }, idem: false, headers });
    await call(env, "PATCH", "/v1/items/itm_PATHID0000?q=QUERY-VALUE", { token: ann.token, body: { title: "BODY-TEXT" }, headers });
    await call(env, "POST", "/v1/auth/email-codes", { body: { email: "not an address ann.secret@example.com" }, headers });
    await call(env, "GET", "/c/CALENDARSECRET0000000000.svg", { headers });
    await call(env, "PUT", "/v1/uploads/UPLOADSIGNATURE0000", { raw: "BODY-TEXT", headers });
    await call(env, "GET", "/v1/downloads/DOWNLOADSIGNATURE00", { headers });
    await call(env, "GET", `/v1/nothing/${ann.token}`, { headers });
    await call(env, "GET", "/admin/users/usr_PATHID0000", { token: ADMIN, headers });
    await call(env, "GET", "/v1/items", { token: "WRONG-CREDENTIAL", headers });
    flushRequestCounts(true);
    const all = lines.filter((l) => l.startsWith("request")).join("\n");
    expect(failed().map((l) => l.split(" ").slice(3, 6).join(" "))).toEqual([
      "POST /v1/items 400",
      "PATCH /v1/items/{id} 404",
      "POST /v1/auth/email-codes 400",
      "GET /c/{secret}.svg 404",
      "GET /v1/{}/{} 404",
      "GET /admin/users/{id} 404",
    ]);
    // The upload, the download and the wrong credential were answered 401: in the minute's line.
    expect(refused()).toEqual(["requests refused 2026-11-24T04:00Z 401 x 3 (GET /v1/downloads/{id} x 1, GET /v1/items x 1, PUT /v1/uploads/{id} x 1)"]);
    for (const never of [ann.token, "WRONG-CREDENTIAL", "ann.secret", "example.com", "BODY-TEXT", "QUERY-VALUE", "203.0.113", "AGENT-NAME", "REFERER", "CALENDARSECRET", "UPLOADSIGNATURE", "DOWNLOADSIGNATURE", "PATHID", "?"]) {
      expect(all).not.toContain(never);
    }
    // The paths are the routes'.
    for (const route of ["PATCH /v1/items/{id} ", "GET /c/{secret}.svg ", "PUT /v1/uploads/{id} ", "GET /v1/downloads/{id} ", "GET /v1/{}/{} 404", "GET /admin/users/{id} "]) {
      expect(all).toContain(route);
    }
  });

  it("401 and 429 are counted, not written one by one: one line for the minute, by request, the most frequent first", async () => {
    const env = makeEnv({ PUBLIC_RATE_PER_10_MIN: "2" });
    for (let i = 0; i < 3; i++) expect((await call(env, "GET", "/v1/items", { token: `wrong-${i}` })).status).toBe(401);
    expect((await call(env, "GET", "/v1/status")).status).toBe(401);
    expect((await call(env, "POST", "/admin/invites", { token: "not-the-admin", body: { email: "x@example.com" } })).status).toBe(401);
    let limited = 0;
    for (let i = 0; i < 5; i++) if ((await call(env, "POST", "/v1/auth/email-codes", { body: { email: "nobody@example.com" } })).status === 429) limited++;
    expect(limited).toBe(3);
    // Nothing yet: the minute is not over.
    expect([failed(), refused()]).toEqual([[], []]);
    flushRequestCounts();
    expect(refused()).toEqual([]);

    advance(MINUTE);
    flushRequestCounts();
    expect(refused()).toEqual([
      "requests refused 2026-11-24T04:00Z 401 x 5 (GET /v1/items x 3, GET /v1/status x 1, POST /admin/invites x 1); 429 x 3 (POST /v1/auth/email-codes x 3)",
    ]);
    // Written once; a minute without any has no line.
    advance(MINUTE);
    flushRequestCounts();
    expect(refused()).toHaveLength(1);

    // Without the timer (Workers): the first failed request after the minute writes the line of that minute.
    expect((await call(env, "GET", "/v1/items", { token: "wrong" })).status).toBe(401);
    advance(3 * MINUTE);
    expect((await call(env, "GET", "/v1/nothing")).status).toBe(404);
    expect(refused()[1]).toBe("requests refused 2026-11-24T04:02Z 401 x 1 (GET /v1/items x 1)");
    expect(failed()).toEqual(["request failed 2026-11-24T04:05:00.000Z GET /v1/{} 404 code=not_found device=- client=-"]);
  });

  it("a minute's line names ten requests for a status and sums the rest", async () => {
    const env = makeEnv();
    void env;
    // Twelve addresses, each of words the routes have (any other word is written `{}`, and they would be one).
    const paths = ["account", "devices", "digests", "export", "feedback", "items", "meta", "rules", "search", "settings", "status", "usage"];
    for (const [i, path] of paths.entries()) for (let n = 0; n <= i; n++) logAnswer(new Request(`https://core.test/v1/${path}`), 401);
    flushRequestCounts(true);
    const [line] = refused();
    const named = line!.slice(line!.indexOf("(") + 1, -1).split(", ");
    expect(named).toHaveLength(11);
    expect(named[0]).toBe("GET /v1/usage x 12");
    expect(named.at(-1)).toBe("other x 3"); // /v1/account once and /v1/devices twice
    const total = Number(/401 x (\d+)/.exec(line!)![1]);
    expect(named.reduce((sum, part) => sum + Number(part.split(" x ")[1]), 0)).toBe(total);
  });

  it("an error the core did not foresee is a 500 with its line", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    lines.length = 0;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const broken = { ...env, DB: { prepare: () => { throw new Error("the database is gone"); } } as unknown as D1Database };
    const r = await call(broken, "GET", "/v1/items", { token: ann.token });
    expect(r.status).toBe(500);
    expect(failed()).toEqual(["request failed 2026-11-24T04:00:00.000Z GET /v1/items 500 code=server_error device=- client=-"]);
    expect(failed()[0]).not.toContain("the database is gone");
  });

  it("the code is the error's own, one of the fixed list, and never the words of the message", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    lines.length = 0;
    const codes = () => failed().map((l) => l.split(" ").slice(3, 7).join(" "));

    // The message of this 400 names the field the caller got wrong; the line has the code only.
    const r = await call(env, "POST", "/v1/items", { token: ann.token, body: { kind: "text", text: "a note", MADE_UP_FIELD: 1 }, idem: "key-1" });
    expect(r.status).toBe(400);
    expect(r.text).toContain("MADE_UP_FIELD");
    // The method the address does not take, plain http for a write, a path that is nobody's.
    expect((await call(env, "DELETE", "/v1/status", { token: ann.token })).status).toBe(405);
    expect((await call(env, "POST", "/v1/items", { token: ann.token, body: {}, idem: "key-2", headers: { "x-forwarded-proto": "http" } })).status).toBe(400);
    expect((await call(env, "GET", "/v1/nothing")).status).toBe(404);
    // An OAuth error has its own shape, not the core's: no code.
    expect((await call(env, "POST", "/oauth/token", { form: { grant_type: "refresh_token", refresh_token: "no-such-credential" } })).status).toBe(400);
    expect(codes()).toEqual([
      "POST /v1/items 400 code=bad_request",
      "DELETE /v1/status 405 code=bad_request",
      "POST /v1/items 400 code=bad_request",
      "GET /v1/{} 404 code=not_found",
      "POST /oauth/token 400 code=-",
    ]);
    expect(failed().join("\n")).not.toContain("MADE_UP_FIELD");

    // What is not on the list is not written, whoever noted it.
    lines.length = 0;
    const request = new Request("https://core.test/v1/items");
    noteCode(request, "free words\nrequest failed forged" as never);
    logAnswer(request, 400);
    noteCode(request, "toString" as never);
    logAnswer(request, 400);
    expect(codes()).toEqual(["GET /v1/items 400 code=-", "GET /v1/items 400 code=-"]);
    expect(lines).toHaveLength(2);
  });

  it("a path no route took is written with the fixed words of the routes' paths and nothing else", () => {
    expect(shownPath("/v1/items")).toBe("/v1/items");
    expect(shownPath("/.well-known/oauth-authorization-server")).toBe("/.well-known/oauth-authorization-server");
    expect(shownPath("/.well-known/oauth-nothing")).toBe("/.well-known/{}");
    expect(shownPath("/assets/index-Ab12Cd.js")).toBe("/assets/{}");
    expect(shownPath("/v1/items/itm_01HXABC/pin")).toBe("/v1/items/{}/pin");
    expect(shownPath("/v1/x/ke_live_abcdefghijklmnop")).toBe("/v1/{}/{}");
    expect(shownPath("/admin/users/someone/suspend")).toBe("/admin/users/{}/suspend");
    // A word of small letters is not written because it looks like a word: a pairing code typed small is one.
    expect(shownPath("/v1/device-codes/abc-def/approvee")).toBe("/v1/device-codes/{}/{}");
    expect(shownPath("/mcp/word")).toBe("/mcp/{}");
    expect(shownPath("/a b/%41/ü/UPPER")).toBe("/{}/{}/{}/{}");
    expect(shownPath("/")).toBe("/");
    expect(shownPath(`/${"word/".repeat(60)}`).length).toBeLessThanOrEqual(121);
  });

  it("what stands where a route has a parameter is not written when the method is wrong or the path is nobody's, small letters or not", async () => {
    const env = makeEnv();
    const asked: [string, string, number][] = [
      ["DELETE", "/v1/device-codes/abc-def", 405],
      ["GET", "/v1/device-codes/abc-def/approve", 405],
      ["GET", "/v1/device-codes/abc-def/approvee", 404],
      ["POST", "/c/calsecretmarkerlower.svg", 405],
      ["GET", "/mcp/mcpmarkerlower", 404],
    ];
    for (const [method, path, status] of asked) expect((await call(env, method, path)).status, `${method} ${path}`).toBe(status);
    flushRequestCounts(true);
    expect(failed().map((l) => l.split(" ").slice(3, 7).join(" "))).toEqual([
      "DELETE /v1/device-codes/{code} 405 code=bad_request",
      "GET /v1/device-codes/{code}/approve 405 code=bad_request",
      "GET /v1/device-codes/{}/{} 404 code=not_found",
      "POST /c/{secret}.svg 405 code=bad_request",
      "GET /mcp/{} 404 code=not_found",
    ]);
    const all = lines.join("\n");
    for (const never of ["abc-def", "abc", "approvee", "calsecretmarkerlower", "mcpmarkerlower"]) expect(all).not.toContain(never);
  });

  it("a 4xx to a request without a device: the first twenty of a minute one by one, the rest counted in the minute's line", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    lines.length = 0;
    expect(ANONYMOUS_LINES_A_MINUTE).toBe(20);
    // Nobody's address, a wrong method, a body that is not what the route asks for: all without a credential.
    for (let i = 0; i < 30; i++) expect((await call(env, "GET", `/nobody-${i}`)).status).toBe(404);
    for (let i = 0; i < 4; i++) expect((await call(env, "DELETE", "/v1/meta")).status).toBe(405);
    expect((await call(env, "POST", "/v1/auth/email-codes", { body: { email: "not an address" } })).status).toBe(400);
    expect(failed()).toHaveLength(20);
    expect(refused()).toEqual([]);
    // A device's 4xx is written whatever the minute has had, and so is a 500.
    for (let i = 0; i < 25; i++) expect((await call(env, "GET", `/v1/items/itm_NOSUCH${i}`, { token: ann.token })).status).toBe(404);
    logAnswer(new Request("https://core.test/v1/meta"), 500);
    expect(failed()).toHaveLength(20 + 25 + 1);

    // The next minute starts its own twenty, and writes the line of the one before.
    advance(MINUTE);
    expect((await call(env, "GET", "/nobody")).status).toBe(404);
    expect(refused()).toEqual(["requests refused 2026-11-24T04:00Z 400 x 1 (POST /v1/auth/email-codes x 1); 404 x 10 (GET /{} x 10); 405 x 4 (DELETE /v1/meta x 4)"]);
    expect(failed()).toHaveLength(20 + 25 + 1 + 1);
    expect(failed().at(-1)).toBe("request failed 2026-11-24T04:01:00.000Z GET /{} 404 code=not_found device=- client=-");
  });

  it("a code that is not a string is not written, whatever it turns into", () => {
    const request = new Request("https://core.test/v1/items");
    noteCode(request, ["not_found"] as never);
    logAnswer(request, 400);
    let asked = 0;
    noteCode(request, { toString: () => (asked++ === 0 ? "not_found" : "forged\nrequest failed forged") } as never);
    logAnswer(request, 400);
    expect(lines).toEqual([expect.stringMatching(/ GET \/v1\/items 400 code=- device=- client=-$/), expect.stringMatching(/ GET \/v1\/items 400 code=- device=- client=-$/)]);
  });
});
