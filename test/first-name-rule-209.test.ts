// One rule for every operation that gives an entry among the devices its first name (core#209), the three steps a
// rename takes (core#207, test/rename-rule-207.test.ts):
//   1. the blanks at the two ends of the name are taken off;
//   2. a name with nothing left is 400, and nothing is made;
//   3. what is left is held to the limit of that operation, counted in characters (Unicode code points), so a name
//      of exactly the limit with a blank after it is taken, and one character more is 400 with or without the blank.
// The operations: signing in (`signIn`), asking for a short code (`createDeviceCode`), approving one with a name
// (`approveDeviceCode`), making a key (`createKey`), making a connect credential (`createConnectCredential`) and
// allowing an assistant on the allow page (`decideAuthorizationRequest`). No limit is another number than it was.
// Before, signing in and asking for a short code took a name of nothing but blanks (201, and the device had an empty
// name), approving with such a name fell back to the name the code was asked with, and every one of the six held its
// limit against the name as it came, blanks and all.
//
// Every key and credential here is made by the core while the test runs. None is written in this file.
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { CONTRACT } from "../src/generated/contract";
import { call, db, invite, loginCode, makeEnv, signIn, TZ, type Reply, type Session } from "./helpers";

type Op = "signIn" | "createDeviceCode" | "approveDeviceCode" | "createKey" | "createConnectCredential" | "decideAuthorizationRequest";

/** What the operation answered, and the names of what there is afterwards that there was not before it. */
type Got = { status: number; code?: string; message?: string; made: string[] };

/** One database for one case: the account that asks, when the operation is asked by an account. */
type World = { env: Env; ann: Session | null };

type Way = {
  op: Op;
  field: "device_name" | "name";
  limit: number;
  /** The words a name of nothing but blanks is refused in: each operation that had words for it keeps them. */
  blank: string;
  /** The status of the operation when it takes the name. */
  taken: 200 | 201;
  world: () => Promise<World>;
  /** The operation asked once with this name. */
  give: (w: World, name: string) => Promise<Got>;
};

const EMAIL = "ann@example.com";
const NAME = "A name is required.";

type Row = { id: string; name: string };

/** Asks, and reads what was made by it: the rows that are there afterwards and were not there before. */
async function asked(rows: () => Promise<Row[]>, ask: () => Promise<Reply>): Promise<Got> {
  const before = new Set((await rows()).map((row) => row.id));
  const r = await ask();
  const made = (await rows()).filter((row) => !before.has(row.id)).map((row) => row.name);
  return { status: r.status, code: r.json?.error?.code, message: r.json?.error?.message, made };
}

const b64 = (bytes: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(bytes as ArrayBuffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const devices = (env: Env) => () => db(env, "SELECT id, name FROM devices") as Promise<Row[]>;
const codes = (env: Env) => () => db(env, "SELECT code_hash AS id, device_name AS name FROM device_codes") as Promise<Row[]>;
const keys = (env: Env) => () => db(env, "SELECT id, name FROM keys") as Promise<Row[]>;
const assistants = (env: Env, ann: Session) => async (): Promise<Row[]> =>
  (await call(env, "GET", "/v1/assistants", { token: ann.token })).json.assistants.map((a: any) => ({ id: a.id, name: a.name }));

/** A short code asked as "Shortcut", for the account to approve. */
async function askedCode(env: Env): Promise<string> {
  const c = await call(env, "POST", "/v1/device-codes", { body: { device_name: "Shortcut", client: "shortcut", requested_tier: "save" } });
  expect(c.status).toBe(201);
  return c.json.code;
}

/** A request waiting on the allow page of the account. */
async function waitingRequest(env: Env): Promise<string> {
  const redirectUri = "https://assistant.example/callback";
  const reg = await call(env, "POST", "/oauth/register", { body: { client_name: "Test assistant", redirect_uris: [redirectUri] } });
  const challenge = b64(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(b64(crypto.getRandomValues(new Uint8Array(32))))));
  const q = new URLSearchParams({ response_type: "code", client_id: reg.json.client_id, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: "S256", state: "s1" });
  const auth = await call(env, "GET", `/oauth/authorize?${q}`);
  return new URL(auth.headers.get("location")!).searchParams.get("request")!;
}

const signingIn = (env: Env, code: string, name: string) => call(env, "POST", "/v1/auth/sessions", { body: { email: EMAIL, code, device_name: name, client: "web", timezone: TZ } });

/** Nobody is signed in: the operation is asked by a client that has no account yet. */
const nobody = async (): Promise<World> => ({ env: makeEnv(), ann: null });
/** The account that asks. */
const account = async (): Promise<World> => {
  const env = makeEnv();
  return { env, ann: await signIn(env) };
};

/** Every operation that gives a first name, with the limit it holds and the words it refuses a blank name in. */
const WAYS: Way[] = [
  {
    op: "signIn",
    field: "device_name",
    limit: 60,
    blank: NAME,
    taken: 201,
    world: async () => {
      const w = await nobody();
      await invite(w.env, EMAIL);
      return w;
    },
    // A code of its own each time: the one before was used up when its name was taken.
    give: async ({ env }, name) => asked(devices(env), async () => signingIn(env, await loginCode(env, EMAIL), name)),
  },
  {
    op: "createDeviceCode",
    field: "device_name",
    limit: 60,
    blank: NAME,
    taken: 201,
    world: nobody,
    give: ({ env }, name) => asked(codes(env), () => call(env, "POST", "/v1/device-codes", { body: { device_name: name, client: "shortcut", requested_tier: "save" } })),
  },
  {
    op: "approveDeviceCode",
    field: "device_name",
    limit: 60,
    blank: NAME,
    taken: 200,
    world: account,
    give: async ({ env, ann }, name) => {
      const code = await askedCode(env);
      return asked(devices(env), () => call(env, "POST", `/v1/device-codes/${code}/approve`, { token: ann!.token, body: { device_name: name } }));
    },
  },
  {
    op: "createKey",
    field: "name",
    limit: 40,
    blank: "A name for the key is required.",
    taken: 201,
    world: account,
    give: ({ env, ann }, name) => asked(keys(env), () => call(env, "POST", "/v1/keys", { token: ann!.token, body: { kind: "writer", name } })),
  },
  {
    op: "createConnectCredential",
    field: "name",
    limit: 40,
    blank: "A name for the assistant is required.",
    taken: 201,
    world: account,
    give: ({ env, ann }, name) =>
      asked(assistants(env, ann!), () => call(env, "POST", "/v1/assistants/credentials", { token: ann!.token, body: { name, kind: "scheduled", steps: ["analysis"] } })),
  },
  {
    op: "decideAuthorizationRequest",
    field: "name",
    limit: 40,
    blank: "A name for the assistant is required when allowing.",
    taken: 200,
    world: account,
    give: async ({ env, ann }, name) => {
      const request = await waitingRequest(env);
      return asked(assistants(env, ann!), () => call(env, "POST", `/v1/oauth/requests/${request}/decision`, { token: ann!.token, body: { allow: true, name } }));
    },
  },
];

const chars = (s: string) => [...s].length;

describe("K30 first name: one rule for every operation that gives an entry among the devices its first name", () => {
  it("K30 first name: the limit each operation holds is the one the body of the operation has in the contract", () => {
    const body = (way: Way): { minLength?: number; maxLength?: number } => (CONTRACT.operations.find((o) => o.operationId === way.op)!.body!.properties as any)[way.field];
    expect(WAYS.map((way) => [way.op, way.field, body(way).maxLength, way.limit])).toEqual([
      ["signIn", "device_name", 60, 60],
      ["createDeviceCode", "device_name", 60, 60],
      ["approveDeviceCode", "device_name", 60, 60],
      ["createKey", "name", 40, 40],
      ["createConnectCredential", "name", 40, 40],
      ["decideAuthorizationRequest", "name", 40, 40],
    ]);
  });

  it.each(WAYS)("K30 first name: a name of nothing but blanks is 400 and nothing is made: $op", async (way) => {
    // Spaces, fullwidth spaces, a tab and a newline, a no-break space, and all of them together.
    const w = await way.world();
    for (const blanks of ["   ", "\u3000\u3000", "\t\n", "\u00a0", " \u3000\t\n\u00a0 "]) {
      const r = await way.give(w, blanks);
      expect([JSON.stringify(blanks), r.status, r.code, r.message, r.made]).toEqual([JSON.stringify(blanks), 400, "bad_request", way.blank, []]);
    }
  });

  it.each(WAYS)("K30 first name: the blanks at the ends of an ordinary name are taken off: $op", async (way) => {
    const r = await way.give(await way.world(), "  Phone \u3000");
    expect([r.status, r.made]).toEqual([way.taken, ["Phone"]]);
  });

  it.each(WAYS)("K30 first name: blanks at the ends are not counted: a name of exactly the limit with blanks before or after it is taken, without the blanks: $op", async (way) => {
    const padded: [string, (s: string) => string][] = [
      ["甲", (s) => s],
      ["乙", (s) => s + " "],
      ["丙", (s) => " " + s],
      ["丁", (s) => s + "\u3000"],
      ["戊", (s) => " \u3000" + s + "\t\n"],
      // As it comes it is far over the limit: more blanks than the limit, on each side.
      ["己", (s) => " ".repeat(way.limit + 5) + s + "\u3000".repeat(way.limit + 5)],
      // Counted in code points: this one is two UTF-16 units a character.
      ["😀", (s) => s + " "],
    ];
    const w = await way.world();
    for (const [ch, pad] of padded) {
      const kept = ch.repeat(way.limit);
      const r = await way.give(w, pad(kept));
      expect([ch, r.status, r.made, chars(r.made[0] ?? "")]).toEqual([ch, way.taken, [kept], way.limit]);
    }
  });

  it.each(WAYS)("K30 first name: one character over the limit is 400, with or without a blank beside it, and nothing is made: $op", async (way) => {
    const w = await way.world();
    const over = (ch: string) => ch.repeat(way.limit + 1);
    for (const name of [over("庚"), over("庚") + " ", " " + over("庚"), over("庚") + "\u3000", over("😀"), " " + over("😀") + " "]) {
      const r = await way.give(w, name);
      // The number in the sentence is the length of the name without the blanks at its ends.
      expect([JSON.stringify(name).slice(0, 12), r.status, r.code, r.message, r.made]).toEqual([
        JSON.stringify(name).slice(0, 12),
        400,
        "bad_request",
        `Field ${way.field}: must be at most ${way.limit} characters, got ${way.limit + 1}.`,
        [],
      ]);
    }
  });

  it("K30 first name: signing in with a blank name is refused before the login code is used up, and makes no account: the same code signs in with a name", async () => {
    const env = makeEnv();
    await invite(env, EMAIL);
    const code = await loginCode(env, EMAIL);
    const refused = await signingIn(env, code, " \u3000 ");
    expect([refused.status, refused.json.error?.code, refused.json.error?.message]).toEqual([400, "bad_request", NAME]);
    expect(await db(env, "SELECT email FROM users")).toEqual([]);
    expect(await db(env, "SELECT name FROM devices")).toEqual([]);
    expect(await db(env, "SELECT email, attempts FROM login_codes")).toEqual([{ email: EMAIL, attempts: 0 }]);
    const r = await signingIn(env, code, " Ann's browser ");
    expect([r.status, r.json.device?.name]).toEqual([201, "Ann's browser"]);
    expect(await db(env, "SELECT name FROM devices")).toEqual([{ name: "Ann's browser" }]);
    // And the code is used up by the sign-in that was taken, as before.
    expect((await signingIn(env, code, "Another browser")).status).toBe(401);
  });

  it("K30 first name: a short code asked with a blank name is not made", async () => {
    const env = makeEnv();
    const r = await call(env, "POST", "/v1/device-codes", { body: { device_name: "\t \n", client: "extension", requested_tier: "read" } });
    expect([r.status, r.json.error?.code, r.json.error?.message, r.json.code]).toEqual([400, "bad_request", NAME, undefined]);
    expect(await db(env, "SELECT status FROM device_codes")).toEqual([]);
  });

  it.each([
    ["blanks", "  \u3000"],
    ["an empty string", ""],
  ])("K30 first name: approving a short code with a name of %s is 400 and the code stays pending: it is then approved with a name", async (_what, name) => {
    const env = makeEnv();
    const ann = await signIn(env);
    const code = await askedCode(env);
    const refused = await call(env, "POST", `/v1/device-codes/${code}/approve`, { token: ann.token, body: { device_name: name } });
    expect([refused.status, refused.json.error?.code, refused.json.error?.message]).toEqual([400, "bad_request", NAME]);
    expect(await db(env, "SELECT status, device_id FROM device_codes")).toEqual([{ status: "pending", device_id: null }]);
    expect(await db(env, "SELECT name FROM devices WHERE id != ?", ann.deviceId)).toEqual([]);
    // The page that asks still reads the request, and the code is approved as any pending code is.
    const asked = await call(env, "GET", `/v1/device-codes/${code}/request`, { token: ann.token });
    expect([asked.status, asked.json.device_name]).toEqual([200, "Shortcut"]);
    const r = await call(env, "POST", `/v1/device-codes/${code}/approve`, { token: ann.token, body: { device_name: " Ann's phone " } });
    expect([r.status, r.json.name]).toEqual([200, "Ann's phone"]);
    expect(await db(env, "SELECT status FROM device_codes")).toEqual([{ status: "approved" }]);
  });

  it("K30 first name: approving a short code with no name at all gives the device the name the code was asked with, also after a blank name was refused", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    // No name was ever given.
    const first = await call(env, "POST", `/v1/device-codes/${await askedCode(env)}/approve`, { token: ann.token, body: {} });
    expect([first.status, first.json.name]).toEqual([200, "Shortcut"]);
    // A blank one was refused, then none is given.
    const code = await askedCode(env);
    expect((await call(env, "POST", `/v1/device-codes/${code}/approve`, { token: ann.token, body: { device_name: "   " } })).status).toBe(400);
    const second = await call(env, "POST", `/v1/device-codes/${code}/approve`, { token: ann.token, body: {} });
    expect([second.status, second.json.name]).toEqual([200, "Shortcut"]);
    expect((await db(env, "SELECT name FROM devices WHERE id != ? ORDER BY name", ann.deviceId)).map((d) => d.name)).toEqual(["Shortcut", "Shortcut"]);
  });

  it("K30 first name: denying on the allow page asks for no name, and allowing with none is 400 in the words of that page", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const before = await assistants(env, ann)();
    const none = await call(env, "POST", `/v1/oauth/requests/${await waitingRequest(env)}/decision`, { token: ann.token, body: { allow: true } });
    expect([none.status, none.json.error?.message]).toEqual([400, "A name for the assistant is required when allowing."]);
    const denied = await call(env, "POST", `/v1/oauth/requests/${await waitingRequest(env)}/decision`, { token: ann.token, body: { allow: false, name: "   " } });
    expect(denied.status).toBe(200);
    expect(await assistants(env, ann)()).toEqual(before);
  });
});
