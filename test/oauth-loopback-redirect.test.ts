// The address an authorisation asks with, compared with the ones its client registered: letter for letter, except the
// port of an http address on the loopback interface (RFC 8252 7.3). The client names and addresses here are made up,
// and a client metadata document is answered from a list in the case: nothing outside is asked.
import { describe, expect, it } from "vitest";
import { now } from "../src/clock";
import { b64url } from "../src/util";
import { call, db, makeEnv, sha256Hex, signIn, type Reply } from "./helpers";

const CHALLENGE = "a".repeat(43);
const INSERT = "INSERT INTO oauth_clients (client_id, client_name, client_uri, redirect_uris, created_at) VALUES (?, ?, ?, ?, ?)";
const NO_MATCH = "redirect_uri does not match the ones this client registered.";
const NOT_ALLOWED = "redirect_uri is not an address that is allowed.";
const NOT_REGISTERED = "redirect_uris contains an address that is not allowed.";
/** What the contract takes as an address before any rule of the server is asked. */
const CONTRACT_URI = /^[a-z][a-z0-9+.-]*:\S+$/i;
/** The three hosts of the loopback interface, as they are written. */
const HOSTS = ["localhost", "127.0.0.1", "[::1]"];

type Kind = "registered" | "document";
const KINDS: Kind[] = ["registered", "document"];
/** Counts the made-up clients of this file: two environments of one case share the database, so no id comes twice. */
let made = 0;

/**
 * One environment for a case, and the two kinds of client in it. These cases send many requests from one address; the
 * limit on the public endpoints is not what they are about.
 */
function world() {
  const documents = new Map<string, string[]>();
  const env = makeEnv({
    PUBLIC_RATE_PER_10_MIN: "100000",
    OUTBOUND: async (url: string) => {
      const uris = documents.get(url);
      return uris ? Response.json({ client_id: url, client_name: "Made-up document client", redirect_uris: uris }) : new Response("", { status: 404 });
    },
  });
  /** A client whose row holds these addresses as a registration wrote it, also one written before a rule was there. */
  const row = async (uris: string[]): Promise<string> => {
    const id = `client_made_up_${++made}`;
    await env.DB.prepare(INSERT).bind(id, "Made-up client", null, JSON.stringify(uris), now()).run();
    return id;
  };
  /** A client that is a metadata document listing these addresses. */
  const document = (uris: string[]): string => {
    const id = `https://made-up.example/oauth/client-${++made}.json`;
    documents.set(id, uris);
    return id;
  };
  /** A client of this kind with these addresses; the registered one through the registration endpoint. */
  const client = async (kind: Kind, uris: string[]): Promise<string> => {
    if (kind === "document") return document(uris);
    const reg = await call(env, "POST", "/oauth/register", { body: { client_name: "Made-up client", redirect_uris: uris } });
    expect(reg.status, reg.text).toBe(201);
    expect(reg.json.redirect_uris).toEqual(uris);
    return reg.json.client_id;
  };
  /** One client of each kind holding these addresses, whatever they are: a row, and a document. */
  const both = async (uris: string[]): Promise<string[]> => [await row(uris), document(uris)];
  return { env, row, document, client, both };
}

function authorize(env: any, clientId: string, redirectUri: string, challenge = CHALLENGE): Promise<Reply> {
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: "S256", state: "made-up-state", scope: "deep_dive" });
  return call(env, "GET", `/oauth/authorize?${q}`);
}

/** The request is refused with these words, and the browser is sent nowhere. */
async function refused(env: any, clientId: string, uri: string, message: string, about = ""): Promise<void> {
  const shown = `${about} ${clientId.slice(0, 40)} asked ${JSON.stringify(uri).slice(0, 120)}`;
  const r = await authorize(env, clientId, uri);
  expect(r.status, shown).toBe(400);
  expect(r.json.error, shown).toEqual({ code: "bad_request", message });
  expect(r.headers.get("location"), shown).toBeNull();
}

/** The request gets through, and the address that is kept is the one it asked with, letter for letter. Its id. */
async function started(env: any, clientId: string, uri: string, challenge = CHALLENGE): Promise<string> {
  const shown = `${clientId.slice(0, 40)} asked ${JSON.stringify(uri)}`;
  const r = await authorize(env, clientId, uri, challenge);
  expect(r.status, `${shown}: ${r.text}`).toBe(302);
  const id = new URL(r.headers.get("location")!).searchParams.get("request")!;
  expect((await db(env, "SELECT redirect_uri FROM oauth_requests WHERE id = ?", id))[0].redirect_uri, shown).toBe(uri);
  return id;
}

/** Each of these, as [registered, asked], is refused as not matching for a client of either kind, and nothing is kept. */
async function noneMatches(pairs: [string, string][]): Promise<void> {
  const { env, both } = world();
  for (const [registered, asked] of pairs) {
    for (const clientId of await both([registered])) await refused(env, clientId, asked, NO_MATCH, `registered ${JSON.stringify(registered).slice(0, 120)}`);
  }
  expect(await db(env, "SELECT id FROM oauth_requests")).toEqual([]);
}

/** A URL parser reads the two as one address: what makes a case here worth asking. */
const readAlike = (a: string, b: string) => expect(new URL(a).href, `${JSON.stringify(a)} and ${JSON.stringify(b)}`).toBe(new URL(b).href);

describe("K19 connecting an assistant: the port of an http address on the loopback interface is not compared", () => {
  it("K19 oauth: a client that registered an http address on localhost, 127.0.0.1 or [::1] may ask with any port, and the address kept is the one it asked with", async () => {
    const { env, client } = world();
    const tails = ["/callback", "/callback?from=made-up", "", "/", "/a/b/callback?x=1&y=2"];
    const ports = ["1", "80", "443", "8080", "50250", "65535"];
    for (const host of HOSTS) {
      for (const kind of KINDS) {
        const uris = tails.map((tail) => `http://${host}${tail}`);
        const clientId = await client(kind, uris);
        for (const tail of tails) {
          for (const port of ports) await started(env, clientId, `http://${host}:${port}${tail}`);
          // Without a port, as it is registered: as before.
          await started(env, clientId, `http://${host}${tail}`);
        }
        // What the client registered stays as it registered it.
        expect(JSON.parse((await db(env, "SELECT redirect_uris FROM oauth_clients WHERE client_id = ?", clientId))[0].redirect_uris), `${kind} ${host}`).toEqual(uris);
      }
    }
  });

  it("K19 oauth: a registered address that names a port matches a request with another port, and one with none", async () => {
    const { env, client } = world();
    for (const host of HOSTS) {
      for (const kind of KINDS) {
        const clientId = await client(kind, [`http://${host}:7777/cb`, `http://${host}:80/done?x=1`]);
        for (const asked of [`http://${host}:7777/cb`, `http://${host}:8888/cb`, `http://${host}/cb`, `http://${host}:80/cb`, `http://${host}:80/done?x=1`, `http://${host}/done?x=1`, `http://${host}:9/done?x=1`]) {
          await started(env, clientId, asked);
        }
        // The two it registered are still two: the path and the query of one do not go with the other.
        for (const asked of [`http://${host}:7777/done`, `http://${host}:80/cb?x=1`, `http://${host}/done?x=2`]) await refused(env, clientId, asked, NO_MATCH);
      }
    }
  });

  it("K19 oauth: a client that lists http://localhost/callback and http://127.0.0.1/callback, in a metadata document or by registration, is taken through with a port on each: to the allow page, back to that port, and to its credentials", async () => {
    const { env, client } = world();
    const ann = await signIn(env);
    const registered = ["http://localhost/callback", "http://127.0.0.1/callback"];
    /** What is asked with, and beside it addresses that are not that one: the registered one, another port, the other host, one letter more. */
    const walks: [string, string[]][] = [
      ["http://localhost:50250/callback", ["http://localhost/callback", "http://localhost:50251/callback", "http://127.0.0.1:50250/callback", "http://localhost:50250/callback/"]],
      ["http://127.0.0.1:61234/callback", ["http://127.0.0.1/callback", "http://127.0.0.1:61235/callback", "http://localhost:61234/callback", "http://127.0.0.1:61234/callback?"]],
    ];
    for (const kind of KINDS) {
      const clientId = await client(kind, registered);
      for (const [asked, others] of walks) {
        const about = `${kind} ${asked}`;
        const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
        const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
        const requestId = await started(env, clientId, asked, challenge);
        // The allow page names the host and the port the content will be sent to.
        const shown = await call(env, "GET", `/v1/oauth/requests/${requestId}`, { token: ann.token });
        expect(shown.json, about).toEqual({ client_name: kind === "document" ? "Made-up document client" : "Made-up client", client_uri: null, redirect_host: asked.slice("http://".length, asked.indexOf("/callback")), steps_requested: ["deep_dive"] });
        const name = `Made-up helper ${++made}`;
        const decision = await call(env, "POST", `/v1/oauth/requests/${requestId}/decision`, { token: ann.token, body: { allow: true, name, kind: "chat" } });
        expect(decision.status, decision.text).toBe(200);
        // The browser goes back to the address that was asked with, port and all.
        expect(decision.json.redirect_to.startsWith(`${asked}?code=`), `${about}: ${decision.json.redirect_to.slice(0, 60)}`).toBe(true);
        const back = new URL(decision.json.redirect_to);
        expect(back.searchParams.get("state"), about).toBe("made-up-state");
        const code = back.searchParams.get("code")!;
        expect(await db(env, "SELECT redirect_uri FROM oauth_codes WHERE code_hash = ?", await sha256Hex(code)), about).toEqual([{ redirect_uri: asked }]);

        // The exchange names the address of this authorisation, the whole of it: any other is refused, the registered
        // one too, and the code is not used up by that.
        const form = { grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId };
        for (const other of others) {
          const tok = await call(env, "POST", "/oauth/token", { form: { ...form, redirect_uri: other } });
          expect(tok.status, `${about} exchanged with ${other}`).toBe(400);
          expect(tok.json, `${about} exchanged with ${other}`).toEqual({ error: "invalid_grant", error_description: "redirect_uri does not match" });
        }
        const tok = await call(env, "POST", "/oauth/token", { form: { ...form, redirect_uri: asked } });
        expect(tok.status, `${about}: ${tok.text}`).toBe(200);
        expect(tok.json, about).toMatchObject({ token_type: "Bearer", scope: "deep_dive" });
        const mine = (await call(env, "GET", "/v1/assistants", { token: ann.token })).json.assistants.find((a: any) => a.name === name);
        expect(mine.runs_at, about).toBe(asked.slice("http://".length, asked.indexOf("/callback")));
      }
      // Refusing on the allow page sends the browser back to the asked port too, with the error.
      const requestId = await started(env, clientId, "http://localhost:50252/callback");
      const denied = await call(env, "POST", `/v1/oauth/requests/${requestId}/decision`, { token: ann.token, body: { allow: false } });
      expect(denied.json.redirect_to, kind).toBe("http://localhost:50252/callback?error=access_denied&state=made-up-state");
    }
  });

  it("K19 oauth: only the port is left out — another host, also another of the three, another path or another query is refused", async () => {
    const pairs: [string, string][] = [];
    // The three hosts are three hosts: one does not stand for another, with a port or without.
    for (const registered of HOSTS) {
      for (const asked of HOSTS.filter((host) => host !== registered)) {
        pairs.push([`http://${registered}/cb`, `http://${asked}:5/cb`], [`http://${registered}/cb`, `http://${asked}/cb`], [`http://${registered}:5/cb`, `http://${asked}:5/cb`]);
      }
    }
    for (const host of HOSTS) {
      const at = (rest: string) => `http://${host}${rest}`;
      pairs.push(
        // Another path.
        [at("/cb"), at(":5/cb2")],
        [at("/cb"), at(":5/c")],
        [at("/cb"), at(":5/")],
        [at("/cb"), at(":5")],
        [at("/cb"), at(":5/cb/")],
        [at("/cb"), at(":5/cb/x")],
        [at("/cb"), at(":5//cb")],
        [at("/cb"), at(":5/CB")],
        [at("/cb"), at(":5/c%62")],
        [at("/cb/"), at(":5/cb")],
        // No path and the path `/` are written differently.
        [at(""), at(":5/")],
        [at("/"), at(":5")],
        // Another query.
        [at("/cb"), at(":5/cb?x=1")],
        [at("/cb?x=1"), at(":5/cb")],
        [at("/cb?x=1"), at(":5/cb?x=2")],
        [at("/cb?x=1"), at(":5/cb?x=1&")],
        [at("/cb?x=1"), at(":5/cb?X=1")],
        [at("/cb?x=1&y=2"), at(":5/cb?y=2&x=1")],
        [at("/cb"), at(":5/cb?")],
        [at("/cb?"), at(":5/cb")],
        [at("?x=1"), at(":5/?x=1")],
        // A host that only begins like one of the three, or has one of them written into it.
        [at("/cb"), `http://${host}.made-up.example:5/cb`],
        [at("/cb"), `http://${host}:5.made-up.example/cb`],
        [at("/cb"), `http://${host}:5@made-up.example/cb`],
        [at("/cb"), `http://${host}0:5/cb`],
        [at("/cb"), `http://made-up.example/http://${host}:5/cb`],
        [at("/cb"), `http://made-up.example:5/cb?to=http://${host}/cb`],
        [`http://${host}.made-up.example/cb`, `http://${host}.made-up.example:5/cb`],
        [`http://${host}@made-up.example/cb`, `http://${host}:5@made-up.example/cb`],
      );
    }
    await noneMatches(pairs);

    // An entry of a client's row that is not text is no address, whatever it would read as when turned into text.
    const { env, row } = world();
    for (const host of HOSTS) {
      for (const entry of [[`http://${host}/cb`], [`http://${host}:7/cb`], { toString: `http://${host}/cb` }, 5, null]) {
        expect(String([`http://${host}/cb`]), host).toBe(`http://${host}/cb`);
        const clientId = await row([entry] as any);
        await refused(env, clientId, `http://${host}:5/cb`, NO_MATCH, JSON.stringify(entry));
        await refused(env, clientId, `http://${host}/cb`, NO_MATCH, JSON.stringify(entry));
      }
    }
    expect(await db(env, "SELECT id FROM oauth_requests")).toEqual([]);
  });

  it("K19 oauth: only http is loosened — an https address on the loopback interface, an app's own scheme and any other scheme are compared whole, port included", async () => {
    const pairs: [string, string][] = [];
    for (const host of HOSTS) {
      pairs.push(
        // https on the loopback interface: the port is part of what is compared.
        [`https://${host}/cb`, `https://${host}:5/cb`],
        [`https://${host}:5/cb`, `https://${host}:6/cb`],
        [`https://${host}:5/cb`, `https://${host}/cb`],
        [`https://${host}:443/cb`, `https://${host}/cb`],
        [`https://${host}/cb`, `https://${host}:443/cb`],
        // One is http and the other https.
        [`http://${host}/cb`, `https://${host}:5/cb`],
        [`http://${host}/cb`, `https://${host}/cb`],
        [`https://${host}/cb`, `http://${host}:5/cb`],
        [`https://${host}/cb`, `http://${host}/cb`],
        [`http://${host}:5/cb`, `https://${host}:5/cb`],
        // An app's own scheme, and others.
        [`made-up-app://${host}/cb`, `made-up-app://${host}:5/cb`],
        [`made-up-app://${host}/cb`, `http://${host}:5/cb`],
        [`http://${host}/cb`, `made-up-app://${host}:5/cb`],
        [`http://${host}/cb`, `ws://${host}:5/cb`],
        [`http://${host}/cb`, `ftp://${host}:5/cb`],
        [`http://${host}/cb`, `httpx://${host}:5/cb`],
        [`http://${host}/cb`, `xhttp://${host}:5/cb`],
      );
    }
    await noneMatches(pairs);
  });

  it("K19 oauth: an address on the loopback interface and one that is not never match, whichever of the two was registered; off the loopback interface the port is compared", async () => {
    const pairs: [string, string][] = [];
    for (const host of HOSTS) {
      pairs.push(
        // Registered on the loopback interface, asked off it.
        [`http://${host}/cb`, "http://made-up.example:5/cb"],
        [`http://${host}/cb`, "http://made-up.example/cb"],
        [`http://${host}/cb`, "https://made-up.example:5/cb"],
        [`http://${host}/cb`, "https://made-up.example/cb"],
        [`http://${host}:5/cb`, "http://made-up.example:5/cb"],
        [`http://${host}/cb`, "http://192.168.0.1:5/cb"],
        [`http://${host}/cb`, "http://127.0.0.2:5/cb"],
        [`http://${host}/cb`, "http://[::2]:5/cb"],
        [`http://${host}/cb`, "http://0.0.0.0:5/cb"],
        // Registered off it, asked on it.
        ["https://made-up.example/cb", `http://${host}:5/cb`],
        ["https://made-up.example/cb", `http://${host}/cb`],
        ["http://made-up.example/cb", `http://${host}:5/cb`],
        ["http://made-up.example:5/cb", `http://${host}:5/cb`],
        ["http://127.0.0.2/cb", `http://${host}:5/cb`],
        ["made-up-app://callback/cb", `http://${host}:5/cb`],
      );
    }
    pairs.push(
      // Neither is on the loopback interface: as before, the port is compared.
      ["https://made-up.example/cb", "https://made-up.example:5/cb"],
      ["https://made-up.example:8443/cb", "https://made-up.example:8444/cb"],
      ["https://made-up.example:8443/cb", "https://made-up.example/cb"],
      ["http://made-up.example/cb", "http://made-up.example:5/cb"],
      ["http://127.0.0.2/cb", "http://127.0.0.2:5/cb"],
      ["http://[::2]/cb", "http://[::2]:5/cb"],
      ["made-up-app://callback/cb", "made-up-app://callback:5/cb"],
    );
    await noneMatches(pairs);
  });

  it("K19 oauth: the addresses are compared as they are written, not as a URL parser reads them — another way of writing the host, the scheme, the slashes or the path does not match, with a port or without", async () => {
    /** Other ways of writing one of the three hosts, the scheme or the slashes, with the port's place left open. */
    const otherwise: [string, (port: string) => string][] = [
      ["localhost", (p) => `http://LOCALHOST${p}/cb`],
      ["localhost", (p) => `HTTP://localhost${p}/cb`],
      ["localhost", (p) => `Http://LocalHost${p}/cb`],
      ["localhost", (p) => `http://localhost${p}\\cb`],
      ["localhost", (p) => `http:\\\\localhost${p}/cb`],
      ["localhost", (p) => `http:/localhost${p}/cb`],
      ["localhost", (p) => `http:localhost${p}/cb`],
      ["localhost", (p) => `http:///localhost${p}/cb`],
      ["localhost", (p) => ` http://localhost${p}/cb`],
      ["localhost", (p) => `ht\ntp://localhost${p}/cb`],
      ["localhost", (p) => `http://local\thost${p}/cb`],
      ["localhost", (p) => `http://loc%61lhost${p}/cb`],
      ["localhost", (p) => `http://\uff4c\uff4f\uff43\uff41\uff4c\uff48\uff4f\uff53\uff54${p}/cb`],
      ["127.0.0.1", (p) => `http://127.1${p}/cb`],
      ["127.0.0.1", (p) => `http://127.0.1${p}/cb`],
      ["127.0.0.1", (p) => `http://0x7f.0.0.1${p}/cb`],
      ["127.0.0.1", (p) => `http://0x7f000001${p}/cb`],
      ["127.0.0.1", (p) => `http://2130706433${p}/cb`],
      ["127.0.0.1", (p) => `http://0177.0.0.1${p}/cb`],
      ["127.0.0.1", (p) => `http://127.000.000.001${p}/cb`],
      ["127.0.0.1", (p) => `http://127.0.0.1.${p}/cb`],
      ["[::1]", (p) => `http://[0:0:0:0:0:0:0:1]${p}/cb`],
      ["[::1]", (p) => `http://[0000:0000:0000:0000:0000:0000:0000:0001]${p}/cb`],
      ["[::1]", (p) => `http://[0::1]${p}/cb`],
      ["[::1]", (p) => `http://[::0:1]${p}/cb`],
      ["[::1]", (p) => `http://[::0001]${p}/cb`],
    ];
    /** Other ways of writing the path, after a host and a port that are written the plain way. */
    const otherPath: [string, (port: string) => string][] = [
      ["localhost", (p) => `http://localhost${p}/a/../cb`],
      ["localhost", (p) => `http://localhost${p}/./cb`],
      ["127.0.0.1", (p) => `http://127.0.0.1${p}/x/y/../../cb`],
      ["[::1]", (p) => `http://[::1]${p}/cb `],
      ["localhost", (p) => `http://localhost${p}/c\tb`],
      ["127.0.0.1", (p) => `http://127.0.0.1${p}/c\nb`],
    ];
    const pairs: [string, string][] = [];
    for (const [host, written] of [...otherwise, ...otherPath]) {
      const plain = (p: string) => `http://${host}${p}/cb`;
      // A parser makes the plain address of each of these: comparing what it reads would let every pair below through.
      for (const p of ["", ":5"]) readAlike(written(p), plain(p));
      pairs.push([plain(""), written(":5")], [plain(""), written("")], [written(""), plain(":5")], [written(":7"), plain(":7")], [written(":7"), plain(":5")]);
    }
    // Written that way on both sides, the host, the scheme or the slashes still make it an address that is compared whole.
    for (const [, written] of otherwise) pairs.push([written(""), written(":5")], [written(":7"), written(":5")], [written(":7"), written("")]);
    // A trailing dot makes another host of localhost even for a parser; here too it is not localhost.
    pairs.push(["http://localhost/cb", "http://localhost.:5/cb"], ["http://localhost./cb", "http://localhost.:5/cb"], ["http://localhost./cb", "http://localhost:5/cb"]);
    await noneMatches(pairs);

    const { env, both } = world();
    // Written the same way on both sides, port included, such an address is the one that was registered, as before.
    for (const uri of ["http://LOCALHOST:5/cb", "HTTP://localhost/cb", "http://127.1:5/cb", "http://[0:0:0:0:0:0:0:1]/cb", "http://localhost:5/a/../cb"]) {
      for (const clientId of await both([uri])) await started(env, clientId, uri);
    }
    // A path written another way is a path like any other: the same letters on both sides match whatever the port, and
    // what follows is what the rules say of the address that was asked with.
    for (const [, written] of otherPath) {
      const control = /[\t\n]/.test(written(""));
      // A document's address that breaks a rule is not taken from the document, so there is nothing to match.
      const [held, listed] = await both([written("")]);
      for (const asked of [written(":5"), written(":65535")]) {
        if (control) {
          await refused(env, held, asked, NOT_ALLOWED);
          await refused(env, listed, asked, NO_MATCH);
        } else {
          for (const clientId of [held, listed]) await started(env, clientId, asked);
        }
      }
    }
  });

  it("K19 oauth: a port is a number from 1 to 65535 written in digits with no zero before it — nothing after the colon, 0, a zero in front, a larger number or anything that is no number is compared as it is written", async () => {
    const notPorts = [":", ":0", ":00", ":05", ":0005", ":080", ":65536", ":65540", ":70000", ":99999", ":100000", ":123456", ":abc", ":5a", ":a5", ":-1", ":+5", ": 5", ":5 ", ":\uff15", ":\u0665", ":5:6", "::5", ":5.0", ":0x50", ":5e1", ":%35"];
    const pairs: [string, string][] = [];
    for (const host of HOSTS) {
      for (const written of notPorts) {
        pairs.push(
          // Asked with it, registered with none; registered with it, asked with a port or with none; both with it but for one letter.
          [`http://${host}/cb`, `http://${host}${written}/cb`],
          [`http://${host}${written}/cb`, `http://${host}:5/cb`],
          [`http://${host}${written}/cb`, `http://${host}/cb`],
          [`http://${host}${written}/cb`, `http://${host}${written}/cb2`],
        );
      }
    }
    // A parser reads these as the address beside them.
    for (const [a, b] of [["http://localhost:/cb", "http://localhost/cb"], ["http://localhost:05/cb", "http://localhost:5/cb"], ["http://localhost:0005/cb", "http://localhost:5/cb"], ["http://localhost:080/cb", "http://localhost/cb"], ["http://localhost:00/cb", "http://localhost:0/cb"]]) readAlike(a, b);
    await noneMatches(pairs);

    // The two ends of what is a port.
    const { env, both } = world();
    for (const host of HOSTS) {
      for (const clientId of await both([`http://${host}/cb`])) {
        await started(env, clientId, `http://${host}:1/cb`);
        await started(env, clientId, `http://${host}:65535/cb`);
      }
      // Written the same way on both sides it is the registered address as before, where such an address is allowed at all.
      for (const written of [":", ":0", ":05"]) for (const clientId of await both([`http://${host}${written}/cb`])) await started(env, clientId, `http://${host}${written}/cb`);
    }
  });

  it("K19 oauth: the rules for a redirect address hold for one with a port — a `#`, an `@` before the host, a control character, a scheme of the list and the length are refused as before, whatever the client registered", async () => {
    const { env, both, row } = world();
    const longest = "http://localhost:5/cb?p=" + "x".repeat(1024 - "http://localhost:5/cb?p=".length);
    const tooLong = longest + "x";
    expect([longest.length, tooLong.length]).toEqual([1024, 1025]);
    /**
     * Addresses with a port that break a rule, each beside the same address with no port, and whether the two are
     * written the plain way and differ in the port alone: then a client that holds the second matches a request with
     * the first, and it is the rule that refuses it.
     */
    const broken: [string, string, boolean][] = [
      // A `#`.
      ["http://localhost:5/cb#", "http://localhost/cb#", true],
      ["http://localhost:5/cb#done", "http://localhost/cb#done", true],
      ["http://localhost:5/cb?x=1#", "http://localhost/cb?x=1#", true],
      ["http://127.0.0.1:5/cb#", "http://127.0.0.1/cb#", true],
      ["http://[::1]:5/cb#", "http://[::1]/cb#", true],
      ["http://localhost:5#", "http://localhost#", false],
      // An `@` in the part that names the host.
      ["http://name@localhost:5/cb", "http://name@localhost/cb", false],
      ["http://name:word@localhost:5/cb", "http://name:word@localhost/cb", false],
      ["http://@localhost:5/cb", "http://@localhost/cb", false],
      ["http://:@127.0.0.1:5/cb", "http://:@127.0.0.1/cb", false],
      ["http:@localhost:5/cb", "http:@localhost/cb", false],
      ["http:/@localhost:5/cb", "http:/@localhost/cb", false],
      ["http:\\\\@localhost:5/cb", "http:\\\\@localhost/cb", false],
      [" http://@localhost:5/cb", " http://@localhost/cb", false],
      ["HTTP://@localhost:5/cb", "HTTP://@localhost/cb", false],
      ["http://localhost:5@[::1]:5/cb", "http://localhost@[::1]/cb", false],
      // A control character.
      ["http://localhost:5/cb\u0000", "http://localhost/cb\u0000", true],
      ["http://localhost:5/c\u0001b", "http://localhost/c\u0001b", true],
      ["http://localhost:5/cb\u001f", "http://localhost/cb\u001f", true],
      ["http://localhost:5/cb\u007f", "http://localhost/cb\u007f", true],
      ["http://localhost:5/c\tb", "http://localhost/c\tb", true],
      ["http://localhost:5/cb\n", "http://localhost/cb\n", true],
      ["http://[::1]:5/cb?x=\r1", "http://[::1]/cb?x=\r1", true],
      ["\u0000http://localhost:5/cb", "\u0000http://localhost/cb", false],
      ["http://localhost:\t5/cb", "http://localhost/cb", false],
      ["http://localhost:5\n/cb", "http://localhost\n/cb", false],
      // A scheme of the list that is not an app's own.
      ["ftp://localhost:5/cb", "ftp://localhost/cb", false],
      ["ws://localhost:5/cb", "ws://localhost/cb", false],
      ["file://localhost:5/cb", "file://localhost/cb", false],
      ["javascript://localhost:5/cb", "javascript://localhost/cb", false],
      // Longer than 1024 characters with its port, and not without it.
      [tooLong, tooLong.replace(":5", ""), true],
    ];
    for (const [uri, noPort, portAlone] of broken) {
      const shown = JSON.stringify(uri).slice(0, 80);
      // Not taken at registration, as before.
      const reg = await call(env, "POST", "/oauth/register", { body: { client_name: "Made-up client", redirect_uris: [uri] } });
      expect(reg.status, shown).toBe(400);
      if (CONTRACT_URI.test(uri)) expect(reg.json.error.message, shown).toBe(NOT_REGISTERED);
      // A client that registered the plain addresses: the request matches none of them.
      for (const clientId of await both(["http://localhost/cb", "http://127.0.0.1/cb", "http://[::1]/cb"])) await refused(env, clientId, uri, NO_MATCH, "plain");
      // A client whose row holds this very address, written before the rule was there: the rule refuses it, as before.
      await refused(env, await row([uri]), uri, NOT_ALLOWED, "held");
      // A client whose row holds the same address with no port.
      await refused(env, await row([noPort, "http://localhost/cb"]), uri, portAlone ? NOT_ALLOWED : NO_MATCH, "held with no port");
    }
    expect(await db(env, "SELECT id FROM oauth_requests")).toEqual([]);

    // What the rules take, they take with a port too: an `@` or a `%23` that is part of the path or the query, and 1024 characters.
    const taken = world();
    const clientId = await taken.client("registered", ["http://localhost/cb?to=a@b", "http://127.0.0.1/@name/cb", "http://[::1]/cb%23done", longest.replace(":5", "")]);
    for (const uri of ["http://localhost:5/cb?to=a@b", "http://127.0.0.1:5/@name/cb", "http://[::1]:5/cb%23done", longest]) await started(taken.env, clientId, uri);
  });
});
