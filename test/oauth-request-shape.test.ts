// What the authorization server asks of the shape of a request and of the addresses a client gives: a parameter is
// given once, and an address is written the plain way. The client names, addresses and credentials here are made up.
import { describe, expect, it } from "vitest";
import { now } from "../src/clock";
import { b64url } from "../src/util";
import { call, connectAssistant, db, makeEnv, refresh, signIn, type Reply, type Session } from "./helpers";

const REDIRECT = "https://made-up.example/callback";
const CHALLENGE = "a".repeat(43);
const FORM = { "content-type": "application/x-www-form-urlencoded" };
/** The answer of the authorization endpoint, and of the endpoint that gives a credential up, to a name given twice. */
const ONCE = { code: "bad_request", message: "A parameter is given more than once." };
/** The same of the token endpoint, in its own words. */
const ONCE_TOKEN = { error: "invalid_request", error_description: "a parameter is given more than once" };
const INSERT = "INSERT INTO oauth_clients (client_id, client_name, client_uri, redirect_uris, created_at) VALUES (?, ?, ?, ?, ?)";
/** What the contract takes as an address before any rule here is asked. */
const CONTRACT_URI = /^[a-z][a-z0-9+.-]*:\S+$/i;

type Pairs = [string, string][];

/** These cases send many requests from one address; the limit on the public endpoints is not what they are about. */
const roomy = (extra: Record<string, unknown> = {}) => makeEnv({ PUBLIC_RATE_PER_10_MIN: "1000", ...extra });

const register = (env: any, body: Record<string, unknown>) => call(env, "POST", "/oauth/register", { body });
const withRedirect = (env: any, uri: string) => register(env, { client_name: "Made-up reader", redirect_uris: [uri] });

async function client(env: any): Promise<string> {
  const reg = await withRedirect(env, REDIRECT);
  expect(reg.status).toBe(201);
  return reg.json.client_id;
}

/** A client as a registration wrote it before a rule was there. */
async function earlier(env: any, clientId: string, uris: string[], clientUri: string | null = null): Promise<void> {
  await env.DB.prepare(INSERT).bind(clientId, "Made-up earlier client", clientUri, JSON.stringify(uris), now()).run();
}

/** The parameters of an authorisation request that gets through, each given once. A case adds to them. */
const asked = (clientId: string, redirectUri = REDIRECT, scope = "analysis"): Pairs => [
  ["response_type", "code"],
  ["client_id", clientId],
  ["redirect_uri", redirectUri],
  ["code_challenge", CHALLENGE],
  ["code_challenge_method", "S256"],
  ["state", "made-up-state"],
  ["scope", scope],
  ["resource", "https://core.test/mcp"],
];
const without = (pairs: Pairs, name: string): Pairs => pairs.filter(([n]) => n !== name);
const written = (pairs: Pairs) => pairs.map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`).join("&");
const authorize = (env: any, pairs: Pairs, lang = "en") => call(env, "GET", `/oauth/authorize?${written(pairs)}`, { headers: { "accept-language": lang } });
const post = (env: any, path: string, pairs: Pairs, lang = "en") => call(env, "POST", path, { raw: written(pairs), headers: { ...FORM, "accept-language": lang } });

/** The steps the allow page will show for a request that got through. */
async function stepsOf(env: any, r: Reply): Promise<string[]> {
  expect(r.status, r.text).toBe(302);
  const id = new URL(r.headers.get("location")!).searchParams.get("request");
  return JSON.parse((await db(env, "SELECT steps FROM oauth_requests WHERE id = ?", id))[0].steps);
}

/** A registered client taken through the allow page: its one-time code, not yet exchanged. */
async function allowed(env: any, ann: Session): Promise<{ clientId: string; code: string; verifier: string }> {
  const clientId = await client(env);
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const auth = await authorize(
    env,
    asked(clientId).map(([name, value]): [string, string] => [name, name === "code_challenge" ? challenge : value]),
  );
  expect(auth.status, auth.text).toBe(302);
  const requestId = new URL(auth.headers.get("location")!).searchParams.get("request")!;
  const decision = await call(env, "POST", `/v1/oauth/requests/${requestId}/decision`, { token: ann.token, body: { allow: true, name: "Made-up helper" } });
  expect(decision.status, decision.text).toBe(200);
  return { clientId, code: new URL(decision.json.redirect_to).searchParams.get("code")!, verifier };
}

/**
 * Redirect addresses that are not taken: not at registration, not from a client metadata document, and not when an
 * authorisation starts for a client that was registered with one earlier. Nothing is kept, and that client's row stays.
 */
async function refusedRedirect(uris: string[]): Promise<void> {
  const env = roomy();
  for (const uri of uris) {
    const shown = JSON.stringify(uri);
    const r = await withRedirect(env, uri);
    expect(r.status, shown).toBe(400);
    if (CONTRACT_URI.test(uri)) expect(r.json.error.message, shown).toBe("redirect_uris contains an address that is not allowed.");
    // One such address among good ones refuses the whole registration.
    expect((await register(env, { client_name: "Made-up reader", redirect_uris: [REDIRECT, uri] })).status, shown).toBe(400);
  }
  expect(await db(env, "SELECT client_id FROM oauth_clients")).toEqual([]);

  await earlier(env, "client_made_up_earlier", [...uris, REDIRECT]);
  const before = await db(env, "SELECT * FROM oauth_clients");
  for (const uri of uris) {
    const shown = JSON.stringify(uri);
    const r = await authorize(env, asked("client_made_up_earlier", uri));
    expect(r.status, shown).toBe(400);
    expect(r.json.error.message, shown).toBe("redirect_uri is not an address that is allowed.");
    expect(r.headers.get("location"), shown).toBeNull();
  }
  expect(await db(env, "SELECT id FROM oauth_requests")).toEqual([]);
  // An address of the same client that keeps the rules still works.
  expect(await stepsOf(env, await authorize(env, asked("client_made_up_earlier")))).toEqual(["analysis"]);
  expect(await db(env, "SELECT * FROM oauth_clients")).toEqual(before);

  const doc = "https://made-up.example/oauth/client.json";
  const withDocument = roomy({ OUTBOUND: async () => Response.json({ client_id: doc, client_name: "Made-up document client", redirect_uris: [...uris, REDIRECT] }) });
  for (const uri of uris) expect((await authorize(withDocument, asked(doc, uri))).status, JSON.stringify(uri)).toBe(400);
  expect(await stepsOf(withDocument, await authorize(withDocument, asked(doc)))).toEqual(["analysis"]);
  expect(JSON.parse((await db(withDocument, "SELECT redirect_uris FROM oauth_clients WHERE client_id = ?", doc))[0].redirect_uris)).toEqual([REDIRECT]);
}

/** Redirect addresses that are taken as they are written, and an authorisation with each of them starts. */
async function takenRedirect(uris: string[]): Promise<void> {
  const env = roomy();
  for (const uri of uris) {
    const r = await withRedirect(env, uri);
    expect(r.status, uri).toBe(201);
    expect(r.json.redirect_uris, uri).toEqual([uri]);
    expect(await stepsOf(env, await authorize(env, asked(r.json.client_id, uri))), uri).toEqual(["analysis"]);
  }
}

describe("K19 connecting an assistant: a parameter is given once", () => {
  it("K19 oauth: an authorisation request that gives a parameter more than once is refused before anything is looked up or kept", async () => {
    const doc = "https://made-up.example/oauth/client.json";
    const fetched: string[] = [];
    const env = roomy({
      OUTBOUND: async (url: string) => {
        fetched.push(url);
        return Response.json({ client_id: doc, client_name: "Made-up document client", redirect_uris: [REDIRECT] });
      },
    });
    const id = await client(env);
    const once = asked(id);
    const twice: [string, Pairs][] = [
      ["scope: a step, then a word that is no step", [...once, ["scope", "made-up-word"]]],
      ["scope: a word that is no step, then a step", [...without(once, "scope"), ["scope", "made-up-word"], ["scope", "analysis"]]],
      // The same value twice is twice as well, for every parameter this server reads.
      ...once.map(([name, value]): [string, Pairs] => [`${name}: the same value`, [...once, [name, value]]]),
      ["resource: this core, written two ways", [...once, ["resource", "https://core.test/"]]],
      ["a name this server does not read", [...once, ["made_up", "1"], ["made_up", "2"]]],
      ["a name with nothing after it", [...once, ["made_up", ""], ["made_up", ""]]],
      ["an empty name", [...once, ["", "1"], ["", "2"]]],
      // What would be refused for another reason is refused for this one: it is asked first.
      ["response_type: a value that is not taken", [...without(once, "response_type"), ["response_type", "made-up"], ["response_type", "made-up"]]],
      ["a required parameter left out", [...without(once, "code_challenge"), ["state", "again"]]],
      ["a client that is not registered", [...asked("client_made_up_unknown"), ["state", "again"]]],
      ["a client that is a metadata document", [...asked(doc), ["state", "again"]]],
    ];
    for (const [what, pairs] of twice) {
      const r = await authorize(env, pairs);
      expect(r.status, what).toBe(400);
      expect(r.json.error, what).toEqual(ONCE);
      expect(r.headers.get("location"), what).toBeNull();
    }
    // A name written another way in the address is the same name.
    expect((await call(env, "GET", `/oauth/authorize?${written(once)}&sc%6Fpe=digest`)).json.error).toEqual(ONCE);
    expect((await authorize(env, [...once, ["scope", "digest"]], "zh")).json.error.message).toBe("同一个参数出现了不止一次。");
    expect(await db(env, "SELECT id FROM oauth_requests")).toEqual([]);
    expect(await db(env, "SELECT client_id FROM oauth_clients WHERE client_id = ?", doc)).toEqual([]);
    expect(fetched).toEqual([]);

    // Given once, each gets through as before: names this server does not read, a name that differs by a capital, and a step named twice in one scope.
    expect(await stepsOf(env, await authorize(env, once))).toEqual(["analysis"]);
    expect(await stepsOf(env, await authorize(env, [...once, ["made_up", "1"], ["other_made_up", "1"], ["Scope", "made-up-word"]]))).toEqual(["analysis"]);
    expect(await stepsOf(env, await authorize(env, asked(id, REDIRECT, "digest digest")))).toEqual(["digest"]);
    expect(await stepsOf(env, await authorize(env, asked(doc)))).toEqual(["analysis"]);
    expect(fetched).toEqual([doc]);
  });

  it("K19 oauth: a request for credentials that gives a parameter more than once is refused in the token endpoint's own words, and the code or the refresh credential is not used up", async () => {
    const env = roomy();
    const ann = await signIn(env);
    const { clientId, code, verifier } = await allowed(env, ann);
    const once: Pairs = [
      ["grant_type", "authorization_code"],
      ["code", code],
      ["code_verifier", verifier],
      ["client_id", clientId],
      ["redirect_uri", REDIRECT],
    ];
    const refused = async (what: string, r: Reply) => {
      expect(r.status, what).toBe(400);
      expect(r.json, what).toEqual(ONCE_TOKEN);
      expect(r.headers.get("cache-control"), what).toBe("no-store");
    };
    const twice: [string, Pairs][] = [
      ...once.map(([name, value]): [string, Pairs] => [`${name}: the same value`, [...once, [name, value]]]),
      ["code: a made-up one, then the one that was given", [["code", "made-up-code"], ...once]],
      ["code: the one that was given, then a made-up one", [...once, ["code", "made-up-code"]]],
      ["resource", [...once, ["resource", "https://core.test/mcp"], ["resource", "https://core.test/mcp"]]],
      ["a name this server does not read", [...once, ["made_up", "1"], ["made_up", "2"]]],
      // What the contract would refuse on its own is refused for this, and in these words.
      ["grant_type: a value that is not taken", [["grant_type", "made-up"], ["grant_type", "made-up"]]],
    ];
    for (const [what, pairs] of twice) await refused(what, await post(env, "/oauth/token", pairs));
    await refused("in the address of the request", await post(env, "/oauth/token?made_up=1&made_up=2", once));

    // The code was not used up. Given once, with one resource beside it (which is not read here), it is exchanged.
    const got = await post(env, "/oauth/token", [...once, ["resource", "https://core.test/mcp"]]);
    expect(got.status, got.text).toBe(200);
    expect(got.json.scope).toBe("analysis");

    const renew: Pairs = [
      ["grant_type", "refresh_token"],
      ["refresh_token", got.json.refresh_token],
      ["client_id", clientId],
    ];
    await refused("refresh_token: the same value", await post(env, "/oauth/token", [...renew, ["refresh_token", got.json.refresh_token]]));
    await refused("refresh_token: a made-up one, then the one that was given", await post(env, "/oauth/token", [["refresh_token", "made-up-credential"], ...renew]));
    await refused("client_id: the same value", await post(env, "/oauth/token", [...renew, ["client_id", clientId]]));
    // The refresh credential was not used up either, and nothing was withdrawn.
    const renewed = await post(env, "/oauth/token", renew);
    expect(renewed.status, renewed.text).toBe(200);
    expect(renewed.json.refresh_token).not.toBe(got.json.refresh_token);
  });

  it("K19 oauth: a request to give up a credential that gives a parameter more than once is refused, and the credential still works", async () => {
    const env = roomy();
    const ann = await signIn(env);
    const helper = await connectAssistant(env, ann, { name: "Made-up helper" });
    const twice: [string, Pairs][] = [
      ["token: the same value", [["token", helper.refresh], ["token", helper.refresh]]],
      ["token: a made-up one, then the real one", [["token", "made-up-credential"], ["token", helper.refresh]]],
      ["token: the real one, then a made-up one", [["token", helper.refresh], ["token", "made-up-credential"]]],
      ["token: the access credential, twice", [["token", helper.access], ["token", helper.access]]],
      ["token_type_hint", [["token", helper.refresh], ["token_type_hint", "refresh_token"], ["token_type_hint", "refresh_token"]]],
      ["a name this server does not read", [["token", helper.refresh], ["made_up", "1"], ["made_up", "2"]]],
    ];
    for (const [what, pairs] of twice) {
      const r = await post(env, "/oauth/revoke", pairs);
      expect(r.status, what).toBe(400);
      expect(r.json.error, what).toEqual(ONCE);
    }
    expect((await post(env, "/oauth/revoke?made_up=1&made_up=2", [["token", helper.refresh]])).json.error).toEqual(ONCE);
    expect((await post(env, "/oauth/revoke", twice[0][1], "zh")).json.error.message).toBe("同一个参数出现了不止一次。");
    // Nothing was given up: the assistant renews its credentials as before.
    await refresh(env, helper);
    expect((await call(env, "GET", "/v1/assistants", { token: ann.token })).json.assistants.map((a: any) => a.name)).toContain("Made-up helper");

    // Given once, with a hint beside it (which is not read), the credential is given up as before.
    const done = await post(env, "/oauth/revoke", [["token", helper.refresh], ["token_type_hint", "refresh_token"]]);
    expect(done.status).toBe(200);
    expect(done.json).toEqual({});
    const after = await call(env, "POST", "/oauth/token", { form: { grant_type: "refresh_token", refresh_token: helper.refresh, client_id: helper.clientId } });
    expect(after.json.error).toBe("invalid_grant");
  });

  it("K19 oauth: a request that gives a parameter more than once is counted like any other request to its endpoint, and past the endpoint's limit it is answered 429", async () => {
    // An address may send 4 requests in 10 minutes to the authorization endpoint, and 40 to each of the other two.
    const env = makeEnv({ PUBLIC_RATE_PER_10_MIN: "4" });
    const id = await client(env);
    const HERE = "203.0.113.7";
    const THERE = "203.0.113.8";
    const get = (address: string, pairs: Pairs) => call(env, "GET", `/oauth/authorize?${written(pairs)}`, { headers: { "cf-connecting-ip": address } });
    const form = (address: string, path: string, pairs: Pairs) => call(env, "POST", path, { raw: written(pairs), headers: { ...FORM, "cf-connecting-ip": address } });
    const start = asked(id);
    const exchange: Pairs = [
      ["grant_type", "authorization_code"],
      ["code", "made-up-code"],
      ["code_verifier", "made-up-verifier"],
      ["client_id", id],
      ["redirect_uri", REDIRECT],
    ];
    const giveUp: Pairs = [["token", "made-up-credential"]];
    const AGAIN = "?made_up=1&made_up=2";
    const endpoints: {
      counted: string;
      limit: number;
      /** Each parameter once, and what that is answered. */
      once: (address: string) => Promise<Reply>;
      usual: (r: Reply) => void;
      /** A name more than once: one this server reads, one it does not, and (the two that take a form) one in the address. */
      twice: ((address: string) => Promise<Reply>)[];
      refused: (r: Reply) => void;
    }[] = [
      {
        counted: "oauth-authorize",
        limit: 4,
        once: (address) => get(address, start),
        usual: (r) => expect(r.status, r.text).toBe(302),
        twice: [(address) => get(address, [...start, ["scope", "digest"]]), (address) => get(address, [...start, ["made_up", "1"], ["made_up", "2"]]), (address) => get(address, [...start, ["state", "made-up-state"]])],
        refused: (r) => expect(r.json, r.text).toEqual({ error: ONCE }),
      },
      {
        counted: "oauth-token",
        limit: 40,
        once: (address) => form(address, "/oauth/token", exchange),
        usual: (r) => expect(r.json?.error, r.text).toBe("invalid_grant"),
        twice: [
          (address) => form(address, "/oauth/token", [...exchange, ["code", "made-up-code"]]),
          (address) => form(address, "/oauth/token", [...exchange, ["made_up", "1"], ["made_up", "2"]]),
          (address) => form(address, `/oauth/token${AGAIN}`, exchange),
        ],
        refused: (r) => expect(r.json, r.text).toEqual(ONCE_TOKEN),
      },
      {
        counted: "oauth-revoke",
        limit: 40,
        once: (address) => form(address, "/oauth/revoke", giveUp),
        usual: (r) => expect(r.status, r.text).toBe(200),
        twice: [
          (address) => form(address, "/oauth/revoke", [...giveUp, ...giveUp]),
          (address) => form(address, "/oauth/revoke", [...giveUp, ["made_up", "1"], ["made_up", "2"]]),
          (address) => form(address, `/oauth/revoke${AGAIN}`, giveUp),
        ],
        refused: (r) => expect(r.json, r.text).toEqual({ error: ONCE }),
      },
    ];
    for (const e of endpoints) {
      // One request that gives each parameter once, then requests that give one more than once, up to the limit: each gets its own answer.
      e.usual(await e.once(HERE));
      for (let i = 1; i < e.limit; i++) {
        const r = await e.twice[i % e.twice.length](HERE);
        expect(r.status, `${e.counted} ${i}`).toBe(400);
        e.refused(r);
      }
      // The next one of either kind gets what the endpoint answers past its limit, and is told when to ask again.
      for (const over of [await e.twice[0](HERE), await e.twice[2](HERE), await e.once(HERE)]) {
        expect(over.status, e.counted).toBe(429);
        expect(over.json, e.counted).toEqual({ error: { code: "rate_limited", message: "Too many requests. Try again later." } });
        expect(Number(over.headers.get("retry-after")), e.counted).toBeGreaterThan(0);
        expect(Number(over.headers.get("retry-after")), e.counted).toBeLessThanOrEqual(600);
      }
      // The count is kept by address: from another one, each kind gets its own answer.
      const elsewhere = await e.twice[0](THERE);
      expect(elsewhere.status, e.counted).toBe(400);
      e.refused(elsewhere);
      e.usual(await e.once(THERE));
    }
    // What is kept of all of them: each endpoint's own count, one an address. (The registration at the start has its own.)
    const counts = (await db(env, "SELECT key, count FROM rate_limits")).map((row: any) => `${row.key.replace(/:[0-9a-f]{32}$/, "")} ${row.count}`);
    expect(counts.sort()).toEqual(["oauth-authorize 2", "oauth-authorize 7", "oauth-register 1", "oauth-revoke 2", "oauth-revoke 43", "oauth-token 2", "oauth-token 43"]);
    // And of the requests that gave a parameter more than once nothing else: the two authorisations are the ones that gave each once.
    expect((await db(env, "SELECT id FROM oauth_requests")).length).toBe(2);
    expect((await db(env, "SELECT client_id FROM oauth_clients")).length).toBe(1);
  });

  it("K19 oauth: a request the contract does not take is counted like any other request to its endpoint, once, and past the endpoint's limit it is answered 429", async () => {
    // An address may send 4 requests in 10 minutes to the authorization endpoint, and 40 to each of the other two.
    const env = makeEnv({ PUBLIC_RATE_PER_10_MIN: "4" });
    const id = await client(env);
    const [HERE, MIXED, THERE] = ["203.0.113.7", "203.0.113.8", "203.0.113.9"];
    const get = (address: string, query: string) => call(env, "GET", `/oauth/authorize${query}`, { headers: { "cf-connecting-ip": address } });
    const form = (address: string, path: string, pairs: Pairs) => call(env, "POST", path, { raw: written(pairs), headers: { ...FORM, "cf-connecting-ip": address } });
    const start = asked(id);
    const exchange: Pairs = [
      ["grant_type", "authorization_code"],
      ["code", "made-up-code"],
      ["code_verifier", "made-up-verifier"],
      ["client_id", id],
      ["redirect_uri", REDIRECT],
    ];
    const giveUp: Pairs = [["token", "made-up-credential"]];
    type Sent = (address: string) => Promise<Reply>;
    /** What the contract's own check answers, in the error shape of every operation (the token endpoint's too). */
    const notTaken = (message: string) => (r: Reply) => {
      expect(r.status, r.text).toBe(400);
      expect(r.json, r.text).toEqual({ error: { code: "bad_request", message } });
    };
    const endpoints: {
      counted: string;
      limit: number;
      /** Each parameter once, as the contract takes it, and what that is answered. */
      once: [Sent, (r: Reply) => void];
      /** A name more than once. */
      twice: [Sent, (r: Reply) => void];
      /** What the contract does not take: a parameter left out, a value that is not taken, nothing at all. */
      refused: [Sent, (r: Reply) => void][];
    }[] = [
      {
        counted: "oauth-authorize",
        limit: 4,
        once: [(address) => get(address, `?${written(start)}`), (r) => expect(r.status, r.text).toBe(302)],
        twice: [(address) => get(address, `?${written([...start, ["scope", "digest"]])}`), (r) => expect(r.json, r.text).toEqual({ error: ONCE })],
        refused: [
          [(address) => get(address, `?${written(without(start, "client_id"))}`), notTaken("The parameter client_id is missing.")],
          [(address) => get(address, `?${written([...without(start, "response_type"), ["response_type", "token"]])}`), notTaken("Field response_type: must be one of code.")],
          [(address) => get(address, ""), notTaken("The parameter response_type is missing.")],
        ],
      },
      {
        counted: "oauth-token",
        limit: 40,
        once: [(address) => form(address, "/oauth/token", exchange), (r) => expect(r.json?.error, r.text).toBe("invalid_grant")],
        twice: [(address) => form(address, "/oauth/token", [...exchange, ["code", "made-up-code"]]), (r) => expect(r.json, r.text).toEqual(ONCE_TOKEN)],
        refused: [
          [(address) => form(address, "/oauth/token", without(exchange, "grant_type")), notTaken("Field grant_type: is required.")],
          [(address) => form(address, "/oauth/token", [["grant_type", "made-up"], ...without(exchange, "grant_type")]), notTaken("Field grant_type: must be one of authorization_code, refresh_token.")],
          [(address) => form(address, "/oauth/token", []), notTaken("The request body is missing.")],
        ],
      },
      {
        counted: "oauth-revoke",
        limit: 40,
        once: [(address) => form(address, "/oauth/revoke", giveUp), (r) => expect(r.status, r.text).toBe(200)],
        twice: [(address) => form(address, "/oauth/revoke", [...giveUp, ...giveUp]), (r) => expect(r.json, r.text).toEqual({ error: ONCE })],
        refused: [
          [(address) => form(address, "/oauth/revoke", [["token_type_hint", "refresh_token"]]), notTaken("Field token: is required.")],
          [(address) => form(address, "/oauth/revoke", []), notTaken("The request body is missing.")],
        ],
      },
    ];
    const limited = (r: Reply, what: string) => {
      expect(r.status, what).toBe(429);
      expect(r.json, what).toEqual({ error: { code: "rate_limited", message: "Too many requests. Try again later." } });
      expect(Number(r.headers.get("retry-after")), what).toBeGreaterThan(0);
      expect(Number(r.headers.get("retry-after")), what).toBeLessThanOrEqual(600);
    };
    for (const e of endpoints) {
      // One request the contract takes, then requests it does not take, up to the limit: each gets its own answer.
      e.once[1](await e.once[0](HERE));
      for (let i = 1; i < e.limit; i++) {
        const [send, answered] = e.refused[i % e.refused.length];
        answered(await send(HERE));
      }
      // The next one of either kind gets what the endpoint answers past its limit, and is told when to ask again.
      for (const send of [e.refused[0][0], e.refused[e.refused.length - 1][0], e.once[0]]) limited(await send(HERE), e.counted);

      // Every kind of request is in the one count, once: what the contract takes, a name more than once, what the
      // contract does not take. Taken in turn from another address, the limit is reached after as many requests.
      const kinds = [e.once, e.twice, ...e.refused];
      for (let i = 0; i < e.limit; i++) {
        const [send, answered] = kinds[i % kinds.length];
        answered(await send(MIXED));
      }
      for (const [send] of kinds) limited(await send(MIXED), `${e.counted}, every kind`);

      // The count is kept by address: from a third one, each kind gets its own answer.
      e.refused[0][1](await e.refused[0][0](THERE));
      e.once[1](await e.once[0](THERE));
    }
    // What is kept of all of them: each endpoint's own count, one an address. (The registration at the start has its own.)
    const counts = (await db(env, "SELECT key, count FROM rate_limits")).map((row: any) => `${row.key.replace(/:[0-9a-f]{32}$/, "")} ${row.count}`);
    expect(counts.sort()).toEqual([
      "oauth-authorize 2",
      "oauth-authorize 7",
      "oauth-authorize 9",
      "oauth-register 1",
      "oauth-revoke 2",
      "oauth-revoke 43",
      "oauth-revoke 44",
      "oauth-token 2",
      "oauth-token 43",
      "oauth-token 45",
    ]);
    // And of the requests that were refused nothing else: the three authorisations are the ones the contract took.
    expect((await db(env, "SELECT id FROM oauth_requests")).length).toBe(3);
    expect((await db(env, "SELECT client_id FROM oauth_clients")).length).toBe(1);
  });
});

describe("K19 connecting an assistant: the addresses a client gives are written the plain way", () => {
  it("K19 oauth: a redirect address with an `@` in the part that names the host is refused, however many slashes stand before that part", async () => {
    await refusedRedirect([
      // Nothing before the `@`, and no two slashes before it: a browser still reads a host after it.
      "https:@made-up.example/cb",
      "https:/@made-up.example/cb",
      "https:///@made-up.example/cb",
      "https:////@made-up.example/cb",
      "https:\\\\@made-up.example/cb",
      "https:/\\@made-up.example/cb",
      "http:@127.0.0.1:7777/cb",
      "http:/@localhost:7777/cb",
      " https://@made-up.example/cb",
      // Something before it.
      "https:name@made-up.example/cb",
      "https:/name:word@made-up.example/cb",
      "https://made-up.example@other.made-up.example/cb",
      // An app's own scheme has such a part after two slashes.
      "made-up-app://@callback/done",
      "made-up-app://name@callback/done",
      " made-up-app://@callback/done",
      "made-up-app:\\\\name@callback",
    ]);
    // An `@` in the path or in the query is not one, nor is one after an app's own scheme with no two slashes.
    await takenRedirect([
      "https://made-up.example/cb?to=name@made-up.example",
      "https://made-up.example/@name/cb",
      "http://localhost:7777/cb?to=a@b",
      "made-up-app://callback?to=a@b",
      "made-up-app:path@x",
      "made-up-app:/path@x",
      "com.made-up.app:/oauth@done",
    ]);
  });

  it("K19 oauth: the scheme of a redirect address may be written in capitals, and an `@` in the part that names the host is refused all the same", async () => {
    await refusedRedirect(["HTTPS://@made-up.example/cb", "Https:@made-up.example/cb", "HTTPS:/@made-up.example/cb", "HTTP://@localhost:7777/cb", "MADE-UP-APP://@callback/done"]);
    await takenRedirect(["HTTPS://made-up.example/cb", "Made-Up-App://callback/done"]);
  });

  it("K19 oauth: only openid, offline_access, profile and email are left out of a scope; any other word that is no step refuses it", async () => {
    const env = roomy();
    const id = await client(env);
    for (const scope of ["address", "phone", "openid address", "analysis phone", "address phone", "roles", "groups", "offline", "name"]) {
      const r = await authorize(env, asked(id, REDIRECT, scope));
      expect(r.status, scope).toBe(400);
      expect(r.json.error.message, scope).toBe("scope names a step this server does not know. The steps that can be asked for: analysis, digest, deep_read, deep_dive.");
    }
    expect(await db(env, "SELECT id FROM oauth_requests")).toEqual([]);
    expect(await stepsOf(env, await authorize(env, asked(id, REDIRECT, "openid offline_access profile email digest")))).toEqual(["digest"]);
  });

  it("K19 oauth: a redirect address with a `#` is refused, an empty one at its end too", async () => {
    await refusedRedirect([
      "https://made-up.example/cb#",
      "https://made-up.example/cb#done",
      "https://made-up.example/cb?x=1#",
      "https://made-up.example#",
      "http://localhost:7777/cb#",
      "made-up-app://callback/done#",
      "made-up-app:/done#",
      "made-up-app:done#x",
    ]);
    // Written as %23 it is part of the path.
    await takenRedirect(["https://made-up.example/cb%23done", "made-up-app://callback/done%23"]);
  });

  it("K19 oauth: a redirect address may not have a scheme of the list that is not an app's own; any other scheme is taken", async () => {
    await refusedRedirect([
      "javascript:alert(1)",
      "data:text/html,made-up",
      "file:///made-up/cb",
      "vbscript:made-up",
      "blob:https://made-up.example/made-up-id",
      "about:blank",
      "ftp://made-up.example/cb",
      "ws://made-up.example/cb",
      "wss://made-up.example/cb",
      "view-source:https://made-up.example/cb",
      "jar:https://made-up.example/made-up.jar!/cb",
      "filesystem:https://made-up.example/temporary/cb",
      "mailto:made-up@made-up.example",
      "tel:+10000000000",
      // In capitals they are the same schemes.
      "FTP://made-up.example/cb",
      "Wss://made-up.example/cb",
      "MailTo:made-up@made-up.example",
      "View-Source:https://made-up.example/cb",
    ]);
    // A scheme that only begins like one of the list is an app's own.
    await takenRedirect(["made-up-app://callback/done", "com.made-up.app:/oauth", "made-up+app.v2://callback", "telephone-made-up://callback", "data-made-up://callback", "wss-made-up://callback"]);
  });

  it("K19 oauth: a redirect address with a control character is refused, wherever it stands", async () => {
    await refusedRedirect([
      "https://made-up.example/cb\u0000",
      "https://made-up.example/c\u0001b",
      "https://made-up.example/cb\u001f",
      "https://made-up.example/cb\u007f",
      "\u0000https://made-up.example/cb",
      "https://made-up.example/c\tb",
      "https://made-up.example/cb\n",
      "ht\ttps://made-up.example/cb",
      "made-up-app://callback/done\u0000",
      "made-up-app:done\u001b",
    ]);
    await takenRedirect(["https://made-up.example/caf\u00e9", "https://made-up.example/cb%00"]);
  });

  it("K19 oauth: a client_uri is taken only as http:// or https:// and a host with no `@` before it, with no backslash, white space or control character", async () => {
    const env = roomy();
    const notPlain = [
      "https://name@made-up.example/about",
      "https://name:word@made-up.example/",
      "https://@made-up.example/",
      // No two slashes: a browser reads these as a path on the page they stand on.
      "https:/about",
      "https:about",
      "http:/localhost:3000",
      "https:///made-up.example/about",
      "https:\\\\made-up.example\\about",
      "https://made-up.example\\about",
      "https://made-up.example/a\u0000b",
      "https://made-up.example/\u007f",
      "https://made-up.example/a b",
      " https://made-up.example/",
      "https://made-up.example/a\tb",
      "https://made-up.example/a\u00a0b",
    ];
    for (const uri of notPlain) {
      const shown = JSON.stringify(uri);
      const r = await register(env, { client_name: "Made-up reader", client_uri: uri, redirect_uris: [REDIRECT] });
      expect(r.status, shown).toBe(400);
      if (CONTRACT_URI.test(uri)) expect(r.json.error.message, shown).toBe("client_uri must be an http or https address of 1024 characters at most.");
    }
    expect(await db(env, "SELECT client_id FROM oauth_clients")).toEqual([]);
    for (const uri of ["https://made-up.example", "HTTPS://Made-Up.Example/About?to=a@b#top", "http://localhost:3000", "https://[::1]:8443/", "https://made-up.example:8443/about/@name"]) {
      expect((await register(env, { client_name: "Made-up reader", client_uri: uri, redirect_uris: [REDIRECT] })).json.client_uri, uri).toBe(uri);
    }

    // A client metadata document cannot bring one in: the client is taken, without it.
    for (const [n, uri] of notPlain.entries()) {
      const doc = `https://made-up.example/oauth/client-${n}.json`;
      const withDocument = roomy({ OUTBOUND: async () => Response.json({ client_id: doc, client_name: "Made-up document client", client_uri: uri, redirect_uris: [REDIRECT] }) });
      expect(await stepsOf(withDocument, await authorize(withDocument, asked(doc)))).toEqual(["analysis"]);
      expect(await db(withDocument, "SELECT client_uri FROM oauth_clients WHERE client_id = ?", doc), JSON.stringify(uri)).toEqual([{ client_uri: null }]);
    }

    // One kept earlier is not passed on to the allow page, and its row stays as it is.
    const ann = await signIn(env);
    const kept: [string, string, string | null][] = [
      ...notPlain.map((uri, n): [string, string, null] => [`client_made_up_earlier_${n}`, uri, null]),
      ["client_made_up_earlier_plain", "https://made-up.example/about", "https://made-up.example/about"],
    ];
    for (const [clientId, uri] of kept) await earlier(env, clientId, [REDIRECT], uri);
    const before = await db(env, "SELECT * FROM oauth_clients ORDER BY client_id");
    for (const [clientId, uri, given] of kept) {
      const auth = await authorize(env, asked(clientId));
      expect(auth.status, clientId).toBe(302);
      const requestId = new URL(auth.headers.get("location")!).searchParams.get("request")!;
      const shown = await call(env, "GET", `/v1/oauth/requests/${requestId}`, { token: ann.token });
      expect(shown.json.client_uri, JSON.stringify(uri)).toBe(given);
    }
    expect(await db(env, "SELECT * FROM oauth_clients ORDER BY client_id")).toEqual(before);
  });

  it("K19 oauth: policy_uri and logo_uri are held to the same way of writing, as https", async () => {
    const env = roomy();
    const notPlain = [
      "https://name@made-up.example/policy",
      "https://@made-up.example/policy",
      "https:/policy",
      "https:policy",
      "https:///made-up.example/policy",
      "https:\\\\made-up.example\\policy",
      "https://made-up.example/a\u0000b",
      "https://made-up.example/a b",
      " https://made-up.example/policy",
    ];
    for (const name of ["policy_uri", "logo_uri"]) {
      for (const uri of notPlain) {
        const r = await register(env, { client_name: "Made-up reader", redirect_uris: [REDIRECT], [name]: uri });
        expect(r.status, `${name} ${JSON.stringify(uri)}`).toBe(400);
        expect(r.json.error.message, `${name} ${JSON.stringify(uri)}`).toBe(`${name} must be an https address of 1024 characters at most.`);
      }
    }
    expect(await db(env, "SELECT client_id FROM oauth_clients")).toEqual([]);
    const taken = { policy_uri: "HTTPS://Made-Up.Example/Policy?to=a@b#top", logo_uri: "https://made-up.example:8443/logo.png" };
    expect((await register(env, { client_name: "Made-up reader", redirect_uris: [REDIRECT], ...taken })).status).toBe(201);
  });
});
