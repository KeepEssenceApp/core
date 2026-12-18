// What the authorization server turns away before it keeps anything: a scope that names something other than a
// step, and addresses a client may not register. The client names and addresses here are made up.
import { describe, expect, it } from "vitest";
import { now } from "../src/clock";
import { b64url } from "../src/util";
import { call, db, makeEnv, signIn, type Reply } from "./helpers";

const REDIRECT = "https://made-up.example/callback";
const CHALLENGE = "a".repeat(43);
const GRANTABLE = ["analysis", "digest", "deep_read", "deep_dive"];
const URI_MAX = 1024;
/** The words of OpenID Connect that are left out of a scope instead of refusing it. */
const IGNORED = ["openid", "offline_access", "profile", "email"];

/** These cases send many requests from one address; the limit on the public endpoints is not what they are about. */
const roomy = (extra: Record<string, unknown> = {}) => makeEnv({ PUBLIC_RATE_PER_10_MIN: "1000", ...extra });

const register = (env: any, body: Record<string, unknown>) => call(env, "POST", "/oauth/register", { body });

async function client(env: any): Promise<string> {
  const reg = await register(env, { client_name: "Made-up reader", redirect_uris: [REDIRECT] });
  expect(reg.status).toBe(201);
  return reg.json.client_id;
}

function authorize(env: any, clientId: string, scope?: string, redirectUri = REDIRECT, lang = "en", challenge = CHALLENGE): Promise<Reply> {
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: "S256", state: "made-up-state" });
  if (scope !== undefined) q.set("scope", scope);
  return call(env, "GET", `/oauth/authorize?${q}`, { headers: { "accept-language": lang } });
}

/** The steps the allow page will show for a request that got through. */
async function stepsOf(env: any, r: Reply): Promise<string[]> {
  expect(r.status, r.text).toBe(302);
  const id = new URL(r.headers.get("location")!).searchParams.get("request");
  return JSON.parse((await db(env, "SELECT steps FROM oauth_requests WHERE id = ?", id))[0].steps);
}

/** An address of exactly `length` characters. */
const ofLength = (length: number, start: string) => start + "x".repeat(length - start.length);

describe("K19 connecting an assistant: what is refused before anything is kept", () => {
  it("K19 oauth: a scope that names anything but a step is refused before the allow page, and nothing is kept", async () => {
    const env = roomy();
    const id = await client(env);
    const unknown = [
      "admin",
      "read write",
      "analysis admin",
      "deep_dive admin",
      "triage admin",
      "triage analysis digest deep_read deep_dive admin",
      // Written another way than the step is.
      "Analysis",
      "analysis,digest",
      // Near an ignored word, and not it: these are matched exactly.
      "OpenID",
      "Offline_Access",
      "openid2",
      "offline",
      "profile:read",
      "emails",
      // An ignored word does not carry an unknown one through.
      ...IGNORED.map((word) => `${word} admin`),
      ...IGNORED.map((word) => `analysis ${word} admin`),
      `${IGNORED.join(" ")} admin`,
    ];
    for (const scope of unknown) {
      const r = await authorize(env, id, scope);
      expect(r.status, scope).toBe(400);
      expect(r.json.error, scope).toEqual({ code: "bad_request", message: "scope names a step this server does not know. The steps that can be asked for: analysis, digest, deep_read, deep_dive." });
      expect(r.headers.get("location"), scope).toBeNull();
    }
    expect((await authorize(env, id, "admin", REDIRECT, "zh")).json.error.message).toBe("scope 里有不认识的步骤。可以请求的步骤：analysis、digest、deep_read、deep_dive。");
    expect(await db(env, "SELECT id FROM oauth_requests")).toEqual([]);
  });

  it("K19 oauth: openid, offline_access, profile and email in a scope are left out, alone or beside steps, and the rest is taken as if they were not there", async () => {
    const env = roomy();
    const id = await client(env);
    for (const word of IGNORED) {
      // Alone: the same as no scope at all.
      expect(await stepsOf(env, await authorize(env, id, word)), word).toEqual(GRANTABLE);
      // Beside steps, before and after them.
      expect(await stepsOf(env, await authorize(env, id, `${word} analysis digest`)), word).toEqual(["analysis", "digest"]);
      expect(await stepsOf(env, await authorize(env, id, `deep_dive ${word}`)), word).toEqual(["deep_dive"]);
      expect(await stepsOf(env, await authorize(env, id, `triage analysis ${word} digest deep_read deep_dive`)), word).toEqual(GRANTABLE);
      // Beside triage and nothing else: what triage alone answers.
      const onlyTriage = await authorize(env, id, `${word} triage`);
      expect(onlyTriage.status, word).toBe(400);
      expect(onlyTriage.json.error.message, word).toBe("scope names no step that can be granted.");
    }
    expect(await stepsOf(env, await authorize(env, id, IGNORED.join(" ")))).toEqual(GRANTABLE);
    expect(await stepsOf(env, await authorize(env, id, `${IGNORED.join(" ")} deep_read`))).toEqual(["deep_read"]);
    expect((await authorize(env, id, `${IGNORED.join(" ")} triage`)).status).toBe(400);
  });

  it("K19 oauth: a left-out word is not kept, not shown on the allow page and not in the scope that is granted", async () => {
    const env = roomy();
    const ann = await signIn(env);
    const id = await client(env);
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const auth = await authorize(env, id, "openid offline_access profile email analysis deep_dive", REDIRECT, "en", challenge);
    expect(auth.status).toBe(302);
    const requestId = new URL(auth.headers.get("location")!).searchParams.get("request")!;
    const kept = await db(env, "SELECT * FROM oauth_requests WHERE id = ?", requestId);
    expect(JSON.parse(kept[0].steps)).toEqual(["analysis", "deep_dive"]);
    for (const word of IGNORED) expect(JSON.stringify(kept), word).not.toContain(word);
    const shown = await call(env, "GET", `/v1/oauth/requests/${requestId}`, { token: ann.token });
    expect(shown.json).toEqual({ client_name: "Made-up reader", client_uri: null, redirect_host: "made-up.example", steps_requested: ["analysis", "deep_dive"] });
    const decision = await call(env, "POST", `/v1/oauth/requests/${requestId}/decision`, { token: ann.token, body: { allow: true, name: "Made-up helper", kind: "scheduled" } });
    expect(decision.status).toBe(200);
    const code = new URL(decision.json.redirect_to).searchParams.get("code")!;
    const tok = await call(env, "POST", "/oauth/token", { form: { grant_type: "authorization_code", code, code_verifier: verifier, client_id: id, redirect_uri: REDIRECT } });
    expect(tok.status).toBe(200);
    expect(tok.json.scope).toBe("analysis deep_dive");
    const mine = (await call(env, "GET", "/v1/assistants", { token: ann.token })).json.assistants.find((a: any) => a.name === "Made-up helper");
    expect(mine.steps).toEqual(["analysis", "deep_dive"]);
  });

  it("K19 oauth: steps asked for by name get through as before — none at all, extra spaces, twice, and all five with triage left out", async () => {
    const env = roomy();
    const id = await client(env);
    expect(await stepsOf(env, await authorize(env, id))).toEqual(GRANTABLE);
    expect(await stepsOf(env, await authorize(env, id, ""))).toEqual(GRANTABLE);
    expect(await stepsOf(env, await authorize(env, id, "   "))).toEqual(GRANTABLE);
    expect(await stepsOf(env, await authorize(env, id, "  analysis   digest "))).toEqual(["analysis", "digest"]);
    expect(await stepsOf(env, await authorize(env, id, "deep_dive deep_dive"))).toEqual(["deep_dive"]);
    expect(await stepsOf(env, await authorize(env, id, "triage analysis digest deep_read deep_dive"))).toEqual(GRANTABLE);
    const alone = await authorize(env, id, "triage");
    expect(alone.status).toBe(400);
    expect(alone.json.error.message).toBe("scope names no step that can be granted.");
  });

  it("K19 oauth: the authorization server's metadata lists the steps a client can be granted, and each of them can be asked for", async () => {
    const env = roomy();
    const id = await client(env);
    const listed = (await call(env, "GET", "/.well-known/oauth-authorization-server")).json.scopes_supported;
    expect(listed).toEqual(GRANTABLE);
    expect(await stepsOf(env, await authorize(env, id, listed.join(" ")))).toEqual(listed);
    for (const step of listed) expect(await stepsOf(env, await authorize(env, id, step))).toEqual([step]);
  });

  it("K19 oauth: the protected resource's metadata lists the same steps at both of its addresses, and each of them can be asked for", async () => {
    const env = roomy();
    const id = await client(env);
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const listed = (await call(env, "GET", path)).json.scopes_supported;
      expect(listed, path).toEqual(GRANTABLE);
      expect(await stepsOf(env, await authorize(env, id, listed.join(" ")))).toEqual(listed);
      for (const step of listed) expect(await stepsOf(env, await authorize(env, id, step))).toEqual([step]);
    }
  });

  it("K19 oauth: registration refuses a redirect address with user information before the host", async () => {
    const env = roomy();
    const disguised = "https://made-up.example@other.made-up.example/cb";
    for (const uri of [disguised, "https://name:word@made-up.example/cb", "https://@made-up.example/cb", "https://:@made-up.example/cb", "http://name@127.0.0.1:7777/cb", "made-up-app://name@callback/done"]) {
      const r = await register(env, { client_name: "Made-up reader", redirect_uris: [uri] });
      expect(r.status, uri).toBe(400);
      expect(r.json.error.message, uri).toBe("redirect_uris contains an address that is not allowed.");
    }
    // One such address among good ones refuses the whole registration.
    expect((await register(env, { client_name: "Made-up reader", redirect_uris: [REDIRECT, disguised] })).status).toBe(400);
    expect(await db(env, "SELECT client_id FROM oauth_clients")).toEqual([]);
    // An `@` after the part that names the host is not user information.
    const fine = ["https://made-up.example/cb?to=name@made-up.example", "https://made-up.example/@name/cb", "made-up-app://callback?to=a@b"];
    expect((await register(env, { client_name: "Made-up reader", redirect_uris: fine })).json.redirect_uris).toEqual(fine);
    // A client metadata document cannot bring such an address in either.
    const doc = "https://made-up.example/oauth/client.json";
    const withDocument = roomy({ OUTBOUND: async () => Response.json({ client_id: doc, client_name: "Made-up document client", redirect_uris: [disguised, REDIRECT] }) });
    expect((await authorize(withDocument, doc, "deep_dive", disguised)).status).toBe(400);
    expect(await stepsOf(withDocument, await authorize(withDocument, doc, "deep_dive"))).toEqual(["deep_dive"]);
  });

  it("K19 oauth: a redirect address is 1024 characters at most", async () => {
    const env = roomy();
    const longest = ofLength(URI_MAX, "https://made-up.example/cb?p=");
    const tooLong = longest + "x";
    const r = await register(env, { client_name: "Made-up reader", redirect_uris: [REDIRECT, tooLong] });
    expect(r.status).toBe(400);
    expect(r.json.error.message).toBe("redirect_uris contains an address that is not allowed.");
    expect((await register(env, { client_name: "Made-up reader", redirect_uris: [ofLength(URI_MAX + 1, "made-up-app://callback/")] })).status).toBe(400);
    expect(await db(env, "SELECT client_id FROM oauth_clients")).toEqual([]);
    expect((await register(env, { client_name: "Made-up reader", redirect_uris: [longest] })).json.redirect_uris).toEqual([longest]);
    // Nor through a client metadata document.
    const doc = "https://made-up.example/oauth/client.json";
    const withDocument = roomy({ OUTBOUND: async () => Response.json({ client_id: doc, client_name: "Made-up document client", redirect_uris: [tooLong, longest] }) });
    expect((await authorize(withDocument, doc, "deep_dive", tooLong)).status).toBe(400);
    expect(await stepsOf(withDocument, await authorize(withDocument, doc, "deep_dive", longest))).toEqual(["deep_dive"]);
  });

  it("K19 oauth: registration takes a client_uri only as an http or https address", async () => {
    const env = roomy();
    for (const uri of ["javascript:alert(1)", "data:text/html,made-up", "made-up-app://about", "ftp://made-up.example/about", "file:///made-up/about.html", "mailto:made-up@made-up.example"]) {
      const r = await register(env, { client_name: "Made-up reader", client_uri: uri, redirect_uris: [REDIRECT] });
      expect(r.status, uri).toBe(400);
      expect(r.json.error.message, uri).toBe("client_uri must be an http or https address of 1024 characters at most.");
    }
    expect(await db(env, "SELECT client_id FROM oauth_clients")).toEqual([]);
    for (const uri of ["https://made-up.example/about", "http://made-up.example/about", "http://localhost:3000"]) {
      expect((await register(env, { client_name: "Made-up reader", client_uri: uri, redirect_uris: [REDIRECT] })).json.client_uri, uri).toBe(uri);
    }
    // A client metadata document cannot bring another kind of address in: the client is taken, without it.
    const doc = "https://made-up.example/oauth/client.json";
    const withDocument = roomy({ OUTBOUND: async () => Response.json({ client_id: doc, client_name: "Made-up document client", client_uri: "javascript:alert(1)", redirect_uris: [REDIRECT] }) });
    expect(await stepsOf(withDocument, await authorize(withDocument, doc, "deep_dive"))).toEqual(["deep_dive"]);
    expect(await db(withDocument, "SELECT client_name, client_uri FROM oauth_clients WHERE client_id = ?", doc)).toEqual([{ client_name: "Made-up document client", client_uri: null }]);
  });

  it("K19 oauth: the allow page is not given a client_uri kept earlier that is not an http or https address, or is too long; the rows stay as they are", async () => {
    const env = roomy();
    const ann = await signIn(env);
    const insert = "INSERT INTO oauth_clients (client_id, client_name, client_uri, redirect_uris, created_at) VALUES (?, ?, ?, ?, ?)";
    const tooLong = ofLength(URI_MAX + 1, "https://made-up.example/about?p=");
    // Rows as a registration wrote them before it asked for an http or https address.
    const earlier: [string, string | null, string | null][] = [
      ["client_made_up_script", "javascript:alert(1)", null],
      ["client_made_up_data", "data:text/html,made-up", null],
      ["client_made_up_scheme", "made-up-app://about", null],
      ["client_made_up_long", tooLong, null],
      ["client_made_up_none", null, null],
      ["client_made_up_https", "https://made-up.example/about", "https://made-up.example/about"],
      ["client_made_up_http", "http://localhost:3000", "http://localhost:3000"],
    ];
    for (const [clientId, kept] of earlier) await env.DB.prepare(insert).bind(clientId, "Made-up earlier client", kept, JSON.stringify([REDIRECT]), now()).run();
    const before = await db(env, "SELECT * FROM oauth_clients ORDER BY client_id");
    for (const [clientId, kept, given] of earlier) {
      const auth = await authorize(env, clientId, "deep_dive");
      expect(auth.status, clientId).toBe(302);
      const requestId = new URL(auth.headers.get("location")!).searchParams.get("request")!;
      const shown = await call(env, "GET", `/v1/oauth/requests/${requestId}`, { token: ann.token });
      expect(shown.json, clientId).toEqual({ client_name: "Made-up earlier client", client_uri: given, redirect_host: "made-up.example", steps_requested: ["deep_dive"] });
      expect((await db(env, "SELECT client_uri FROM oauth_requests WHERE id = ?", requestId))[0].client_uri, clientId).toBe(kept);
    }
    expect(await db(env, "SELECT * FROM oauth_clients ORDER BY client_id")).toEqual(before);
  });

  it("K19 oauth: a client_uri is 1024 characters at most", async () => {
    const env = roomy();
    const longest = ofLength(URI_MAX, "https://made-up.example/about?p=");
    const r = await register(env, { client_name: "Made-up reader", client_uri: longest + "x", redirect_uris: [REDIRECT] });
    expect(r.status).toBe(400);
    expect(r.json.error.message).toBe("client_uri must be an http or https address of 1024 characters at most.");
    expect(await db(env, "SELECT client_id FROM oauth_clients")).toEqual([]);
    expect((await register(env, { client_name: "Made-up reader", client_uri: longest, redirect_uris: [REDIRECT] })).json.client_uri).toBe(longest);
  });

  it("K19 oauth: policy_uri and logo_uri are taken only as https addresses", async () => {
    const env = roomy();
    const refused: [string, unknown][] = [
      ["policy_uri", "javascript:alert(1)"],
      ["policy_uri", "http://made-up.example/policy"],
      ["policy_uri", "made-up-app://policy"],
      ["policy_uri", "/policy"],
      ["policy_uri", "made-up.example/policy"],
      ["policy_uri", 7],
      ["policy_uri", ["https://made-up.example/policy"]],
      ["policy_uri", ofLength(URI_MAX + 1, "https://made-up.example/policy?p=")],
      ["logo_uri", "data:image/png;base64,AAAA"],
      ["logo_uri", "http://made-up.example/logo.png"],
      ["logo_uri", "file:///made-up/logo.png"],
      ["logo_uri", true],
      ["logo_uri", {}],
      ["logo_uri", ofLength(URI_MAX + 1, "https://made-up.example/logo.png?p=")],
    ];
    for (const [name, value] of refused) {
      const r = await register(env, { client_name: "Made-up reader", redirect_uris: [REDIRECT], [name]: value });
      expect(r.status, `${name} ${JSON.stringify(value).slice(0, 60)}`).toBe(400);
      expect(r.json.error.message, name).toBe(`${name} must be an https address of 1024 characters at most.`);
    }
    // A good one does not carry a bad one through.
    expect((await register(env, { client_name: "Made-up reader", redirect_uris: [REDIRECT], policy_uri: "https://made-up.example/policy", logo_uri: "http://made-up.example/logo.png" })).status).toBe(400);
    expect(await db(env, "SELECT client_id FROM oauth_clients")).toEqual([]);
    const taken = [
      { policy_uri: "https://made-up.example/policy", logo_uri: "https://made-up.example/logo.png" },
      { policy_uri: ofLength(URI_MAX, "https://made-up.example/policy?p="), logo_uri: ofLength(URI_MAX, "https://made-up.example/logo.png?p=") },
      // Not given, in the three ways a client writes that.
      {},
      { policy_uri: null, logo_uri: null },
      { policy_uri: "", logo_uri: "" },
    ];
    for (const extra of taken) expect((await register(env, { client_name: "Made-up reader", redirect_uris: [REDIRECT], ...extra })).status, JSON.stringify(extra).slice(0, 80)).toBe(201);
  });

  it("K19 oauth: a client registered earlier is held to the same rules when an authorisation starts, and its row is left as it is", async () => {
    const doc = "https://made-up.example/oauth/earlier-client.json";
    const fetched: string[] = [];
    const env = roomy({
      OUTBOUND: async (url: string) => {
        fetched.push(url);
        return new Response("", { status: 404 });
      },
    });
    const disguised = "https://made-up.example@other.made-up.example/cb";
    const tooLong = ofLength(URI_MAX + 1, "https://made-up.example/cb?p=");
    // Rows as a registration wrote them before these rules were there.
    const insert = "INSERT INTO oauth_clients (client_id, client_name, client_uri, redirect_uris, created_at) VALUES (?, ?, ?, ?, ?)";
    await env.DB.prepare(insert).bind("client_made_up_earlier", "Made-up earlier client", null, JSON.stringify([disguised, tooLong, REDIRECT]), now()).run();
    await env.DB.prepare(insert).bind(doc, "Made-up earlier document client", null, JSON.stringify([disguised]), now()).run();
    const before = await db(env, "SELECT * FROM oauth_clients ORDER BY client_id");
    for (const [clientId, uri] of [["client_made_up_earlier", disguised], ["client_made_up_earlier", tooLong], [doc, disguised]]) {
      const r = await authorize(env, clientId, "deep_dive", uri);
      expect(r.status, `${clientId} ${uri.slice(0, 60)}`).toBe(400);
      expect(r.json.error.message).toBe("redirect_uri is not an address that is allowed.");
      expect(r.headers.get("location")).toBeNull();
    }
    expect(await db(env, "SELECT id FROM oauth_requests")).toEqual([]);
    // An address of the same client that keeps the rules still works.
    expect(await stepsOf(env, await authorize(env, "client_made_up_earlier", "deep_dive"))).toEqual(["deep_dive"]);
    expect(await db(env, "SELECT * FROM oauth_clients ORDER BY client_id")).toEqual(before);
    expect(fetched).toEqual([]);
  });
});
