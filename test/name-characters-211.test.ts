// What may be in a name (core#211), for every operation that takes one: the twelve ways of renaming an entry among
// the devices (core#207, test/rename-rule-207.test.ts), the six operations that give a first name (core#209,
// test/first-name-rule-209.test.ts), the built-in assistant, and the name a client gives itself when it registers.
//   1. A name with nothing to see in it is an empty name, however long it is: nothing is left once the blanks and
//      the format characters (Unicode Cf: U+200B, U+200D, U+2060, U+00AD, U+180E, ...) are taken out of it. It is
//      400 in the words the operation has for a missing name, also when it is far over the limit.
//   2. Nothing is taken out of a name but the blanks at its ends: a format character beside something to see is
//      kept where it stands (an emoji is joined with U+200D), and counts towards the limit.
//   3. A control character (Unicode Cc: NUL, U+0085, and a tab, a newline or a carriage return inside the name) or
//      a surrogate that is not half of a pair is 400, in one sentence, and nothing is made or changed. Before, the
//      control character was kept, and U+FFFD was kept in the place of the surrogate.
//   4. A client that registers must not fail over its name: one that is empty by 1 or would be refused by 3 is left
//      out, and the client registers without a name. Its ends are trimmed before it is held to 80 characters.
//   5. The name is looked at where its ends were trimmed: after the caller is let in, before the handler. A name
//      refused by 3 is refused whether or not the thing asked for is there, and whether or not a request is allowed,
//      as a name one character over the limit already was; a name that is empty by 1 goes to the handler, and gets
//      the answer three blanks get there. A name that is refused uses up no code and no request.
//
// Every character that cannot be seen is written as an escape here, never as itself. Every key and credential is
// made by the core while the test runs. None is written in this file.
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { call, connectAssistant, connectDevice, db, invite, loginCode, makeEnv, makeKey, signIn, TZ, type Reply, type Session } from "./helpers";

/** The sentence for a name with a character that cannot be kept, to the letter. The apostrophe is U+2019. */
const UNUSABLE = {
  zh: "名字里有不能用的字，可能是看不见的。把名字重新打一遍再试。",
  en: "That name has a character that can\u2019t be used. It may be invisible. Type the name again.",
};
const NAME = "A name is required.";
const KEY = "A name for the key is required.";
const EMAIL = "ann@example.com";

type W = { env: Env; ann: Session | null; entry?: Record<string, string> };
type Way = {
  label: string;
  limit: number;
  /** The words the operation refuses a missing name in. */
  blank: string;
  /** The status of the operation when it takes the name. */
  taken: 200 | 201;
  world: () => Promise<W>;
  /** What the operation needs each time it is asked (a path, a code, a request), made before the names are read. */
  ready: (w: W) => Promise<string>;
  give: (w: W, name: string, ready: string, lang: "en" | "zh") => Promise<Reply>;
};

/** One entry of each sort `listDevices` has, on one account. */
async function devicesWorld(): Promise<W> {
  const env = makeEnv();
  const ann = await signIn(env);
  const reader = await connectDevice(env, ann, "read");
  const old = await connectDevice(env, ann, "save", "shortcut");
  const writer = await makeKey(env, ann, "writer");
  const analyzer = await makeKey(env, ann, "analyzer");
  const helper = await connectAssistant(env, ann, { name: "Helper" });
  return {
    env,
    ann,
    entry: { browser: ann.deviceId, reader: reader.deviceId, old: old.deviceId, writer: writer.id, analyzer: analyzer.view.assistant_id, analyzerKey: analyzer.id, helper: helper.assistantId },
  };
}
const nobody = async (): Promise<W> => ({ env: makeEnv(), ann: null });
const account = async (): Promise<W> => {
  const env = makeEnv();
  return { env, ann: await signIn(env) };
};

const rename = (label: string, limit: number, blank: string, path: (w: W) => string | Promise<string>): Way => ({
  label,
  limit,
  blank,
  taken: 200,
  world: devicesWorld,
  ready: async (w) => path(w),
  give: (w, name, path, lang) => call(w.env, "PATCH", path, { token: w.ann!.token, body: { name }, headers: { "accept-language": lang } }),
});

/** The row the device with the read tier is in now. A row is named by its name: a new name is a new id. */
async function rowOfReader(w: W): Promise<string> {
  const r = await call(w.env, "GET", "/v1/device-groups", { token: w.ann!.token });
  const rows = r.json.groups.filter((g: any) => g.type === "extension");
  expect(rows).toHaveLength(1);
  return `/v1/device-groups/${rows[0].id}`;
}

const b64 = (bytes: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(bytes as ArrayBuffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** A request waiting on the allow page of the account. */
async function waitingRequest(env: Env): Promise<string> {
  const redirectUri = "https://assistant.example/callback";
  const reg = await call(env, "POST", "/oauth/register", { body: { client_name: "Test assistant", redirect_uris: [redirectUri] } });
  const challenge = b64(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(b64(crypto.getRandomValues(new Uint8Array(32))))));
  const q = new URLSearchParams({ response_type: "code", client_id: reg.json.client_id, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: "S256", state: "s1" });
  const auth = await call(env, "GET", `/oauth/authorize?${q}`);
  return new URL(auth.headers.get("location")!).searchParams.get("request")!;
}

/** Every operation a person names something with: the limit it holds and the words it has for a missing name. */
const WAYS: Way[] = [
  rename("updateDevice, a device with the manage tier", 60, NAME, (w) => `/v1/devices/${w.entry!.browser}`),
  rename("updateDevice, a device with the read tier", 60, NAME, (w) => `/v1/devices/${w.entry!.reader}`),
  rename("updateDevice, a device with the save tier", 60, NAME, (w) => `/v1/devices/${w.entry!.old}`),
  rename("updateDevice, a writer key made with createKey", 40, KEY, (w) => `/v1/devices/${w.entry!.writer}`),
  rename("updateDevice, the assistant of an analyzer key", 40, KEY, (w) => `/v1/devices/${w.entry!.analyzer}`),
  rename("updateDevice, an assistant that is no key", 60, NAME, (w) => `/v1/devices/${w.entry!.helper}`),
  rename("updateAssistant, the assistant of an analyzer key", 40, KEY, (w) => `/v1/assistants/${w.entry!.analyzer}`),
  rename("updateAssistant, an assistant that is no key", 40, NAME, (w) => `/v1/assistants/${w.entry!.helper}`),
  rename("renameKey, a writer key made with createKey", 40, KEY, (w) => `/v1/keys/${w.entry!.writer}`),
  rename("renameKey, an analyzer key made with createKey", 40, KEY, (w) => `/v1/keys/${w.entry!.analyzerKey}`),
  rename("renameKey, a device with the save tier", 60, KEY, (w) => `/v1/keys/${w.entry!.old}`),
  rename("renameDeviceGroup, the row of a device with the read tier", 60, NAME, rowOfReader),
  {
    label: "signIn",
    limit: 60,
    blank: NAME,
    taken: 201,
    world: async () => {
      const w = await nobody();
      await invite(w.env, EMAIL);
      return w;
    },
    // A code of its own each time: the one before was used up when its name was taken.
    ready: (w) => loginCode(w.env, EMAIL),
    give: (w, name, code, lang) => call(w.env, "POST", "/v1/auth/sessions", { body: { email: EMAIL, code, device_name: name, client: "web", timezone: TZ }, headers: { "accept-language": lang } }),
  },
  {
    label: "createDeviceCode",
    limit: 60,
    blank: NAME,
    taken: 201,
    world: nobody,
    ready: async () => "",
    give: (w, name, _ready, lang) => call(w.env, "POST", "/v1/device-codes", { body: { device_name: name, client: "shortcut", requested_tier: "save" }, headers: { "accept-language": lang } }),
  },
  {
    label: "approveDeviceCode",
    limit: 60,
    blank: NAME,
    taken: 200,
    world: account,
    ready: async (w) => {
      const c = await call(w.env, "POST", "/v1/device-codes", { body: { device_name: "Shortcut", client: "shortcut", requested_tier: "save" } });
      expect(c.status).toBe(201);
      return c.json.code;
    },
    give: (w, name, code, lang) => call(w.env, "POST", `/v1/device-codes/${code}/approve`, { token: w.ann!.token, body: { device_name: name }, headers: { "accept-language": lang } }),
  },
  {
    label: "createKey",
    limit: 40,
    blank: KEY,
    taken: 201,
    world: account,
    ready: async () => "",
    give: (w, name, _ready, lang) => call(w.env, "POST", "/v1/keys", { token: w.ann!.token, body: { kind: "writer", name }, headers: { "accept-language": lang } }),
  },
  {
    label: "createConnectCredential",
    limit: 40,
    blank: "A name for the assistant is required.",
    taken: 201,
    world: account,
    ready: async () => "",
    give: (w, name, _ready, lang) =>
      call(w.env, "POST", "/v1/assistants/credentials", { token: w.ann!.token, body: { name, kind: "scheduled", steps: ["analysis"] }, headers: { "accept-language": lang } }),
  },
  {
    label: "decideAuthorizationRequest",
    limit: 40,
    blank: "A name for the assistant is required when allowing.",
    taken: 200,
    world: account,
    ready: (w) => waitingRequest(w.env),
    give: (w, name, request, lang) => call(w.env, "POST", `/v1/oauth/requests/${request}/decision`, { token: w.ann!.token, body: { allow: true, name }, headers: { "accept-language": lang } }),
  },
];

/** Every row that holds a name, by table and id, as the tables hold it. */
async function names(env: Env): Promise<Map<string, string | null>> {
  const held = new Map<string, string | null>();
  for (const [table, sql] of [
    ["devices", "SELECT id, name FROM devices"],
    ["keys", "SELECT id, name FROM keys"],
    ["assistants", "SELECT id, name FROM assistants"],
    ["device_codes", "SELECT code_hash AS id, device_name AS name FROM device_codes"],
    ["oauth_clients", "SELECT client_id AS id, client_name AS name FROM oauth_clients"],
  ] as const) {
    for (const row of await db(env, sql)) held.set(`${table}:${row.id}`, row.name);
  }
  return held;
}

/** A name with everything outside printable ASCII written as its code, for the message of an assertion. */
const shown = (s: string): string => {
  const t = [...s].map((c) => (c >= " " && c <= "~" ? c : `\\u{${c.codePointAt(0)!.toString(16)}}`)).join("");
  return t.length > 80 ? `${t.slice(0, 60)}... (${s.length} units)` : t;
};

type Got = { status: number; code?: string; message?: string; wrote: (string | null)[] };

/** The operation asked once with this name, and every name that is in the tables afterwards and was not before. */
async function asked(way: Way, w: W, name: string, lang: "en" | "zh" = "en"): Promise<Got> {
  const ready = await way.ready(w);
  const before = await names(w.env);
  const r = await way.give(w, name, ready, lang);
  const wrote: (string | null)[] = [];
  for (const [id, held] of await names(w.env)) if (!before.has(id) || before.get(id) !== held) wrote.push(held);
  return { status: r.status, code: r.json?.error?.code, message: r.json?.error?.message, wrote };
}

const refused = (message: string): Got => ({ status: 400, code: "bad_request", message, wrote: [] });

/** Names with nothing to see in them, for an operation that holds `limit`. */
const nothingToSee = (limit: number): string[] => [
  " ".repeat(limit + 1), // blanks, one over the limit
  "\u3000".repeat(limit + 1), // fullwidth blanks, one over the limit
  " ".repeat(20000),
  "\u200b", // zero width space
  "\u200d", // zero width joiner
  "\u2060", // word joiner
  "\u00ad", // soft hyphen
  "\u180e", // Mongolian vowel separator
  "\u202e", // right-to-left override
  "\ufeff", // zero width no-break space: a blank to `trim()` already
  "\u200b\u200d\u2060\u00ad",
  "  \u200b\t", // blanks around a format character
  "\u200b \u200b", // a blank between format characters
  "\u200b\u3000\u00ad",
  "\u200b\t\u200b", // a tab between them is a blank here, not a character to refuse
  "\u200b".repeat(limit + 1), // format characters, one over the limit
];

/** Names with a character that cannot be kept, for an operation that holds `limit`. */
const unusable = (limit: number): string[] => [
  "\u0000",
  "Tea\u0000pot",
  "\u0085",
  "Tea\u0085pot",
  "Teapot\u0085", // not a blank to `trim()`: it stays at the end
  "Tea\u001fpot",
  "Tea\u007fpot",
  "Tea\u009fpot",
  "Tea\tpot", // a name is one line
  "Tea\npot",
  "Tea\rpot",
  "\ud800", // a high surrogate with nothing after it
  "Tea\ud83dpot",
  "Tea\udc00pot", // a low surrogate with nothing before it
  "Teapot\ud83d",
  "Tea\u0000" + "n".repeat(limit - 3), // one over the limit as well: the character is what is said
  "Tea\ud83d" + "n".repeat(limit - 3),
];

describe("K30 name characters: what may be in a name, for every operation that takes one", () => {
  it("K30 name characters: the English sentence has U+2019 for its apostrophe and no other character outside ASCII", () => {
    expect([...UNUSABLE.en].map((c) => c.codePointAt(0)!).filter((c) => c > 0x7e)).toEqual([0x2019]);
  });

  it.each(WAYS)("K30 name characters: a name with nothing to see in it is 400 in the operation's own words, however long, and nothing is written: $label", async (way) => {
    const w = await way.world();
    for (const name of nothingToSee(way.limit)) {
      expect([shown(name), await asked(way, w, name)]).toEqual([shown(name), refused(way.blank)]);
    }
  });

  it.each(WAYS)("K30 name characters: a control character or a lone surrogate is 400 in one sentence, and nothing is written: $label", async (way) => {
    const w = await way.world();
    for (const name of unusable(way.limit)) {
      expect([shown(name), await asked(way, w, name)]).toEqual([shown(name), refused(UNUSABLE.en)]);
    }
    expect(await asked(way, w, "Tea\u0000pot", "zh")).toEqual(refused(UNUSABLE.zh));
    expect(await asked(way, w, "Tea\udc00pot", "zh")).toEqual(refused(UNUSABLE.zh));
  });

  it.each(WAYS)("K30 name characters: nothing is taken out of a name but the blanks at its ends, and a format character counts towards the limit: $label", async (way) => {
    const w = await way.world();
    const kept: [string, string][] = [
      ["Tea\u200dpot", "Tea\u200dpot"],
      ["\ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67", "\ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67"], // three people joined into one picture
      ["Teapot\u200b", "Teapot\u200b"],
      ["\u200bTeacup", "\u200bTeacup"],
      ["Tea\ud83d\ude00pot", "Tea\ud83d\ude00pot"], // a whole pair
      ["Teaspoon\t", "Teaspoon"], // a tab at the end is a blank
      ["\n Tea tray \u3000", "Tea tray"],
      ["n".repeat(way.limit - 1) + "\u200d ", "n".repeat(way.limit - 1) + "\u200d"], // exactly the limit, the joiner counted
    ];
    for (const [name, stays] of kept) {
      const got = await asked(way, w, name);
      expect([shown(name), got.status, got.wrote.includes(stays)]).toEqual([shown(name), way.taken, true]);
      expect(got.wrote.some((held) => held !== null && held !== stays && held.includes("Tea"))).toBe(false);
    }
    // One more character, and it is the length that is said.
    const over = await asked(way, w, "m".repeat(way.limit) + "\u200d");
    expect([over.status, over.code, over.wrote]).toEqual([400, "bad_request", []]);
    expect(over.message).toContain(`at most ${way.limit} characters`);
  });
});

describe("K30 name characters: the built-in assistant", () => {
  it("K30 name characters: the name is looked at before the assistant is: nothing to see is a missing name, a character that cannot be kept is that sentence, and nothing is changed", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const row = async () => (await db(env, "SELECT id, name, steps FROM assistants WHERE built_in = 'worker'"))[0];
    const was = await row();
    const ask = async (name: string, lang: "en" | "zh" = "en") => {
      const r = await call(env, "PATCH", `/v1/assistants/${was.id}`, { token: ann.token, body: { name }, headers: { "accept-language": lang } });
      expect(await row()).toEqual(was);
      return [shown(name), r.status, r.json.error?.code, r.json.error?.message];
    };
    for (const name of nothingToSee(40)) expect(await ask(name)).toEqual([shown(name), 400, "bad_request", NAME]);
    for (const name of unusable(40)) expect(await ask(name)).toEqual([shown(name), 400, "bad_request", UNUSABLE.en]);
    expect(await ask("Tea\tpot", "zh")).toEqual([shown("Tea\tpot"), 400, "bad_request", UNUSABLE.zh]);
    // Another name that could be kept is still refused as the name of the built-in assistant, and its own is taken.
    expect(await ask("Tea\u200dpot")).toEqual([shown("Tea\u200dpot"), 400, "bad_request", "This assistant comes with KeepEssence. Its name can\u2019t be changed."]);
    const same = await call(env, "PATCH", `/v1/assistants/${was.id}`, { token: ann.token, body: { name: ` ${was.name}\t` } });
    expect([same.status, same.json.name]).toEqual([200, was.name]);
  });
});

describe("K30 name characters: the name a client gives itself when it registers", () => {
  const URI = "https://assistant.example/callback";

  /** Registers once, and gives the status, the name in the answer, and the name the row of the client holds. */
  async function register(env: Env, body: Record<string, unknown>): Promise<{ status: number; answered: unknown; held: unknown; message?: string }> {
    const before = new Set((await db(env, "SELECT client_id FROM oauth_clients")).map((row) => row.client_id));
    const r = await call(env, "POST", "/oauth/register", { body: { redirect_uris: [URI], ...body } });
    const made = (await db(env, "SELECT client_id, client_name FROM oauth_clients")).filter((row) => !before.has(row.client_id));
    if (r.status !== 201) return { status: r.status, answered: undefined, held: made.length, message: r.json?.error?.message };
    expect(made.map((row) => row.client_id)).toEqual([r.json.client_id]);
    return { status: r.status, answered: "client_name" in r.json ? r.json.client_name : undefined, held: made[0].client_name };
  }
  const unnamed = { status: 201, answered: undefined, held: null };

  it("K30 name characters: a client is never refused over its name: one with nothing to see in it, or with a character that cannot be kept, registers without a name", async () => {
    // More registrations from one address than the public limit of ten minutes allows (30): the limit is not what
    // is looked at here.
    const env = makeEnv({ PUBLIC_RATE_PER_10_MIN: "200" });
    expect(await register(env, {})).toEqual(unnamed);
    for (const name of ["", "   ", ...nothingToSee(80), ...unusable(80)]) {
      expect([shown(name), await register(env, { client_name: name })]).toEqual([shown(name), unnamed]);
    }
  });

  it("K30 name characters: the ends of a client's name are trimmed before it is held to 80 characters, and nothing else is taken out of it", async () => {
    const env = makeEnv();
    const eighty = "n".repeat(80);
    const kept: [string, string][] = [
      ["  Teapot  ", "Teapot"],
      ["Teacup\t", "Teacup"],
      [" ".repeat(85) + "Tea tray" + "\u3000".repeat(85), "Tea tray"],
      [eighty + " ", eighty],
      ["Tea\u200dpot", "Tea\u200dpot"],
      ["\u200bTeaspoon\u200b", "\u200bTeaspoon\u200b"],
      ["Tea\ud83d\ude00pot", "Tea\ud83d\ude00pot"],
    ];
    for (const [name, stays] of kept) {
      expect([shown(name), await register(env, { client_name: name })]).toEqual([shown(name), { status: 201, answered: stays, held: stays }]);
    }
    for (const name of [eighty + "n", ` ${eighty}n `]) {
      const over = await register(env, { client_name: name });
      expect([over.status, over.held]).toEqual([400, 0]);
      expect(over.message).toBe("Field client_name: must be at most 80 characters, got 81.");
    }
  });
});

describe("K30 name characters: the name is looked at before the handler is", () => {
  const BAD = ["Tea\u0000pot", "Tea\ud83dpot", "Tea\tpot"];

  it("K30 name characters: a character that cannot be kept is the same 400 whether or not the thing to rename is there or is the caller's, and a name with nothing to see in it gets the answer three blanks get", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const bob = await signIn(env, "bob@example.com");
    const theirs = (await db(env, "SELECT id FROM assistants WHERE built_in = 'worker' AND user_id = ?", bob.userId))[0].id;
    const mine = (await db(env, "SELECT id FROM assistants WHERE built_in = 'worker' AND user_id = ?", ann.userId))[0].id;
    // Nothing the caller may rename is at these paths: no such id, another account's, an id of another sort.
    const nowhere: [string, number][] = [
      ["/v1/devices/dev_doesnotexist", 60],
      [`/v1/devices/${bob.deviceId}`, 60],
      [`/v1/devices/${mine}`, 60],
      ["/v1/assistants/ast_doesnotexist", 40],
      [`/v1/assistants/${theirs}`, 40],
      ["/v1/keys/key_doesnotexist", 60],
      [`/v1/keys/${bob.deviceId}`, 60],
      ["/v1/device-groups/grp_doesnotexist", 60],
    ];
    const reader = await connectDevice(env, ann, "read");
    const before = await names(env);
    const ask = async (path: string, name: string) => {
      const r = await call(env, "PATCH", path, { token: ann.token, body: { name } });
      return [path, shown(name), r.status, r.json.error?.code, r.status === 400 ? r.json.error?.message : undefined];
    };
    for (const [path, limit] of nowhere) {
      // A name that could be kept, and a name that is empty (three blanks; nothing to see, also over the limit): the
      // handler says that the thing is not there.
      for (const name of ["Teapot", "   ", "\u200b", " ".repeat(limit + 1), "\u200b".repeat(limit + 1)]) {
        expect(await ask(path, name)).toEqual([path, shown(name), 404, "not_found", undefined]);
      }
      for (const name of BAD) expect(await ask(path, name)).toEqual([path, shown(name), 400, "bad_request", UNUSABLE.en]);
      // One character over the limit was refused before the handler already: the order is the one it had.
      const over = "n".repeat(limit + 1);
      expect(await ask(path, over)).toEqual([path, shown(over), 400, "bad_request", `Field name: must be at most ${limit} characters, got ${limit + 1}.`]);
    }
    // Where the thing is there, the same names get the same sentence.
    for (const name of BAD) expect(await ask(`/v1/devices/${ann.deviceId}`, name)).toEqual([`/v1/devices/${ann.deviceId}`, shown(name), 400, "bad_request", UNUSABLE.en]);
    // A caller that is not let in, or may not rename, is told that, whatever the name.
    for (const name of ["Teapot", ...BAD, "\u200b"]) {
      const none = await call(env, "PATCH", `/v1/devices/${ann.deviceId}`, { body: { name } });
      const low = await call(env, "PATCH", `/v1/devices/${ann.deviceId}`, { token: reader.token, body: { name } });
      expect([shown(name), none.status, low.status]).toEqual([shown(name), 401, 403]);
    }
    expect(await names(env)).toEqual(before);
  });

  it("K30 name characters: a name is refused before a code or a request is looked at, and uses none of them up", async () => {
    const env = makeEnv();
    await invite(env, EMAIL);
    const code = await loginCode(env, EMAIL);
    const wrong = code === "000000" ? "111111" : "000000";
    const sign = (c: string, name: string) => call(env, "POST", "/v1/auth/sessions", { body: { email: EMAIL, code: c, device_name: name, client: "web", timezone: TZ } });
    // A login code: wrong or right, the name is what is said first.
    for (const c of [wrong, code]) {
      for (const name of BAD) {
        const r = await sign(c, name);
        expect([shown(name), r.status, r.json.error?.message]).toEqual([shown(name), 400, UNUSABLE.en]);
      }
      const unseen = await sign(c, "\u200b");
      expect([unseen.status, unseen.json.error?.message]).toEqual([400, NAME]);
    }
    expect(await db(env, "SELECT id FROM devices")).toEqual([]);
    // The code was not used up: with a name that can be kept it signs in.
    const signed = await sign(code, "Teapot");
    expect(signed.status).toBe(201);
    expect((await sign(wrong, "Teapot")).status).toBe(401);
    const token = signed.json.credential;

    // A device code: one that is not there, and one that waits.
    const approve = (c: string, name: string) => call(env, "POST", `/v1/device-codes/${c}/approve`, { token, body: { device_name: name } });
    const made = await call(env, "POST", "/v1/device-codes", { body: { device_name: "Shortcut", client: "shortcut", requested_tier: "save" } });
    expect(made.status).toBe(201);
    expect((await approve("ZZZZ-ZZZZ", "Teacup")).status).toBe(410);
    for (const c of ["ZZZZ-ZZZZ", made.json.code]) {
      for (const name of BAD) {
        const r = await approve(c, name);
        expect([shown(name), r.status, r.json.error?.message]).toEqual([shown(name), 400, UNUSABLE.en]);
      }
    }
    const unseen = await approve(made.json.code, "\u200b");
    expect([unseen.status, unseen.json.error?.message]).toEqual([400, NAME]);
    expect((await approve(made.json.code, "Teacup")).status).toBe(200);
    expect((await db(env, "SELECT name FROM devices ORDER BY name")).map((row) => row.name)).toEqual(["Teacup", "Teapot"]);

    // A request on the allow page: one that is not there, and one that waits.
    const allow = (request: string, name: string) => call(env, "POST", `/v1/oauth/requests/${request}/decision`, { token, body: { allow: true, name } });
    const request = await waitingRequest(env);
    expect((await allow("req_doesnotexist", "Tea tray")).status).toBe(410);
    for (const id of ["req_doesnotexist", request]) {
      for (const name of BAD) {
        const r = await allow(id, name);
        expect([shown(name), r.status, r.json.error?.message]).toEqual([shown(name), 400, UNUSABLE.en]);
      }
    }
    expect((await db(env, "SELECT status FROM oauth_requests WHERE id = ?", request))[0].status).toBe("pending");
    expect((await allow(request, "Tea tray")).status).toBe(200);
    expect((await db(env, "SELECT name FROM assistants WHERE built_in IS NULL")).map((row) => row.name)).toEqual(["Tea tray"]);
  });

  it("K30 name characters: a request that is not allowed is held to the name as well: with a character that cannot be kept it is 400 and the request goes on waiting, and without the name it is turned down", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    const state = async (request: string) => (await db(env, "SELECT status FROM oauth_requests WHERE id = ?", request))[0].status;
    const decide = (request: string, body: Record<string, unknown>) => call(env, "POST", `/v1/oauth/requests/${request}/decision`, { token: ann.token, body });
    for (const name of BAD) {
      const request = await waitingRequest(env);
      const r = await decide(request, { allow: false, name });
      expect([shown(name), r.status, r.json.error?.code, r.json.error?.message, await state(request)]).toEqual([shown(name), 400, "bad_request", UNUSABLE.en, "pending"]);
      // Nothing was decided: the same request is turned down when it is asked without the name.
      const again = await decide(request, { allow: false });
      expect([shown(name), again.status, typeof again.json.redirect_to, await state(request)]).toEqual([shown(name), 200, "string", "denied"]);
    }
    // A name with nothing to see in it does not keep a request waiting, however long it is: it is no name, as three
    // blanks are, and the request is turned down.
    for (const name of ["   ", "\u200b", "\u200b \u200b", " ".repeat(41), "\u200b".repeat(41)]) {
      const request = await waitingRequest(env);
      const r = await decide(request, { allow: false, name });
      expect([shown(name), r.status, typeof r.json.redirect_to, await state(request)]).toEqual([shown(name), 200, "string", "denied"]);
    }
    // One character over the limit kept it waiting before this rule, and does now.
    const request = await waitingRequest(env);
    const over = await decide(request, { allow: false, name: "n".repeat(41) });
    expect([over.status, over.json.error?.message, await state(request)]).toEqual([400, "Field name: must be at most 40 characters, got 41.", "pending"]);
    expect(await db(env, "SELECT id FROM assistants WHERE built_in IS NULL")).toEqual([]);
  });
});
