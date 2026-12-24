// core#229: two things about the language of a request (the contract's one rule, `info.description`; core#226).
//   1. The deep-dive queue. An item with no title of its own is given one by the core (what kind of item it is, or
//      that its content could not be fetched). That title is in the language of the request, as it is in the list of
//      items; it was in the language of the account. The list, one entry and the answer on adding, each as a plain
//      request and as a tool on the assistant endpoint.
//   2. What stands after a tag of `Accept-Language`. A `q` is read only as the standard writes a weight (RFC 9110):
//      `;q=` followed immediately by a number from 0 to 1 with at most three decimals. A tag followed by anything
//      else counts as not written; it counted as a tag without `q`, and so outweighed every tag written well.
//
// Every credential here is made by the core while the test runs. None is written in this file.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { pickLang } from "../src/errors";
import worker from "../src/index";
import { BASE, TZ, call, connectAssistant, db, invite, loginCode, makeEnv, makeKey, saveText, signIn } from "./helpers";

const LANGS = ["zh", "en"] as const;
type Lang = (typeof LANGS)[number];
const other = (lang: Lang): Lang => (lang === "zh" ? "en" : "zh");

/**
 * What may stand after a tag and is no weight as the standard writes it, each asked on every path below.
 * The six kinds of the ticket; the two the ticket's first definition left as they were (spaces around the `=`, and a
 * number not written in decimal); then others that were read as a number until now, and what is no `q` at all.
 */
const NOT_A_WEIGHT = [
  "q=much", "q=", "q=2", "q=-1", "q=1.5", "q=NaN",
  "q = 0.1", "q=0x1",
  "q=1e-1", "q=.95", "q= 0.95", "q=0.9999999", "q=+0.5", "q=0.5;q=1", "foo=bar",
];

const NOT_THERE = { zh: "没有这个东西。", en: "There is no such thing." };
const NO_CREDENTIAL = { zh: "没有凭据，或凭据无效、已撤销、已过期。", en: "No credential, or it is unknown, revoked or expired." };
/** The title the core gives an item that has none of its own: its kind, or that its content could not be fetched. */
const A_TEXT = { zh: "文字", en: "Text" };
const NOT_FETCHED = { zh: "没取到内容", en: "Content could not be fetched" };
const ITS_OWN = "Made-up title of its own";

const GONE = "itm_made-up-not-there";
/** A value that is no credential of any kind. Made up; the core has never issued it. */
const NOT_A_CREDENTIAL = "made-up-not-a-credential";

/**
 * One request as it is on the wire. `named` is its `Accept-Language`; left out, the request carries none at all
 * (the helper `call` always sends one, so the request is written out here).
 */
async function send(env: Env, method: string, path: string, credential: string | null, named: string | undefined, body?: unknown) {
  const headers: Record<string, string> = {};
  if (credential) headers.authorization = `Bearer ${credential}`;
  if (named !== undefined) headers["accept-language"] = named;
  if (body !== undefined) headers["content-type"] = "application/json";
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  const json: any = await res.json().catch(() => null);
  await waitOnExecutionContext(ctx);
  return { status: res.status, json };
}

/** A tool call on the assistant endpoint: what the tool answered, or the refusal of the request itself. */
async function callTool(env: Env, credential: string | null, name: string, args: Record<string, unknown>, named: string | undefined) {
  const { status, json } = await send(env, "POST", "/mcp", credential, named, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  if (json?.jsonrpc === undefined) return { status, isError: true, data: json };
  return { status: json.result?._meta?.status as number | undefined, isError: json.result?.isError as boolean, data: json.result?.structuredContent };
}

/** The sentence a plain request is refused with, after its status and code. */
async function refused(env: Env, path: string, credential: string | null, named: string | undefined) {
  const { status, json } = await send(env, "GET", path, credential, named);
  return [status, json?.error?.code, json?.error?.message];
}

/** The same for a tool call: the tool's refusal when the request is let in, the request's own 401 when it is not. */
async function refusedTool(env: Env, credential: string | null, name: string, args: Record<string, unknown>, named: string | undefined) {
  const r = await callTool(env, credential, name, args, named);
  return [r.status, r.data?.error?.code, r.data?.error?.message];
}

describe("core#229: the deep-dive queue gives an item with no title of its own its title in the language of the request", () => {
  /**
   * An account of the given language with three items: a text with no title, one whose content could not be
   * fetched and has no title, and one with a title of its own. A device's credential and an analyzer key.
   */
  async function account(env: Env, lang: Lang) {
    const user = await signIn(env, `${lang}@example.com`, lang);
    expect((await db(env, "SELECT lang FROM users WHERE id = ?", user.userId))[0].lang).toBe(lang);
    const reader = await makeKey(env, user, "analyzer", `Made-up reader ${lang}`);
    const text = await saveText(env, user.token, `Made-up words about tea, ${lang}.`);
    const notFetched = await saveText(env, user.token, `Made-up words about rain, ${lang}.`);
    const titled = await saveText(env, user.token, `Made-up words about salt, ${lang}.`, ITS_OWN);
    await db(env, "UPDATE items SET title = '' WHERE id IN (?, ?)", text, notFetched);
    await db(env, "UPDATE items SET content_unavailable = 1 WHERE id = ?", notFetched);
    return { device: user.token, reader: reader.key, ids: [text, notFetched, titled] };
  }
  /** The three titles in one language, in the order of `ids`. */
  const titles = (lang: Lang) => [A_TEXT[lang], NOT_FETCHED[lang], ITS_OWN];

  /** What one caller is told under one `Accept-Language`: the titles on adding, in the list, and of each entry alone. */
  async function plainTitles(env: Env, credential: string, ids: string[], named: string | undefined) {
    const adding: unknown[] = [];
    for (const id of ids) {
      const r = await send(env, "PUT", `/v1/deep-read-queue/${id}`, credential, named);
      expect(r.status).toBe(200);
      adding.push(r.json.title);
    }
    const list = await send(env, "GET", "/v1/deep-read-queue", credential, named);
    expect(list.status).toBe(200);
    const single: unknown[] = [];
    for (const id of ids) {
      const r = await send(env, "GET", `/v1/deep-read-queue/${id}`, credential, named);
      expect(r.status).toBe(200);
      single.push(r.json.title);
    }
    return { adding, list: ids.map((id) => list.json.entries.find((e: any) => e.item_id === id)?.title), single };
  }
  async function toolTitles(env: Env, credential: string, ids: string[], named: string | undefined) {
    const adding: unknown[] = [];
    for (const id of ids) {
      const r = await callTool(env, credential, "add_to_queue", { item_id: id }, named);
      expect(r.isError).toBe(false);
      adding.push(r.data.title);
    }
    const list = await callTool(env, credential, "list_queue", {}, named);
    expect(list.isError).toBe(false);
    const single: unknown[] = [];
    for (const id of ids) {
      const r = await callTool(env, credential, "get_queue_entry", { item_id: id }, named);
      expect(r.isError).toBe(false);
      single.push(r.data.title);
    }
    return { adding, list: ids.map((id) => list.data.entries.find((e: any) => e.item_id === id)?.title), single };
  }
  const everywhere = (lang: Lang) => ({ adding: titles(lang), list: titles(lang), single: titles(lang) });

  it("Accept-Language names zh or en: the title is in that one, whatever the language of the account", async () => {
    const env = makeEnv();
    for (const lang of LANGS) {
      const a = await account(env, lang);
      for (const named of LANGS) {
        expect(await plainTitles(env, a.device, a.ids, named), `${lang} account, ${named} named, device`).toEqual(everywhere(named));
        expect(await plainTitles(env, a.reader, a.ids, named), `${lang} account, ${named} named, key`).toEqual(everywhere(named));
        expect(await toolTitles(env, a.reader, a.ids, named), `${lang} account, ${named} named, key's tools`).toEqual(everywhere(named));
      }
    }
  });

  it("Accept-Language names neither, or there is none: the title is in the language of the account", async () => {
    const env = makeEnv();
    for (const lang of LANGS) {
      const a = await account(env, lang);
      for (const named of [undefined, "fr"]) {
        const how = named ?? "no Accept-Language";
        expect(await plainTitles(env, a.device, a.ids, named), `${lang} account, ${how}, device`).toEqual(everywhere(lang));
        expect(await plainTitles(env, a.reader, a.ids, named), `${lang} account, ${how}, key`).toEqual(everywhere(lang));
        expect(await toolTitles(env, a.reader, a.ids, named), `${lang} account, ${how}, key's tools`).toEqual(everywhere(lang));
      }
    }
  });
});

describe("core#229: a tag of Accept-Language followed by what is no weight as the standard writes it counts as not written", () => {
  /** An account of the given language with a credential of each kind that is asked below. */
  async function account(env: Env, lang: Lang) {
    const user = await signIn(env, `${lang}@example.com`, lang);
    expect((await db(env, "SELECT lang FROM users WHERE id = ?", user.userId))[0].lang).toBe(lang);
    const reader = await makeKey(env, user, "analyzer", `Made-up reader ${lang}`);
    const helper = await connectAssistant(env, user, { name: `Made-up helper ${lang}`, kind: "scheduled", steps: ["analysis"] });
    return { device: user.token, reader: reader.key, assistant: helper.access };
  }
  /** One refusal on each path where the language is decided with an account behind the request. */
  async function refusals(env: Env, a: Awaited<ReturnType<typeof account>>, named: string | undefined) {
    return {
      "plain, device": await refused(env, `/v1/items/${GONE}`, a.device, named),
      "plain, key": await refused(env, `/v1/items/${GONE}`, a.reader, named),
      "plain, assistant": await refused(env, `/v1/assistant/items/${GONE}/context?for=analysis`, a.assistant, named),
      "tool, key": await refusedTool(env, a.reader, "get_item", { id: GONE }, named),
      "tool, assistant": await refusedTool(env, a.assistant, "get_context", { id: GONE, for: "analysis" }, named),
    };
  }
  const inLang = (lang: Lang) => ({
    "plain, device": [404, "not_found", NOT_THERE[lang]],
    "plain, key": [404, "not_found", NOT_THERE[lang]],
    "plain, assistant": [404, "not_found", NOT_THERE[lang]],
    "tool, key": [404, "not_found", NOT_THERE[lang]],
    "tool, assistant": [404, "not_found", NOT_THERE[lang]],
  });

  for (const bad of NOT_A_WEIGHT) {
    it(`${bad}, with a credential: the other tag is the one named; alone, the language of the account`, async () => {
      const env = makeEnv();
      for (const lang of LANGS) {
        const a = await account(env, lang);
        for (const good of LANGS) {
          // The well-written tag is the one named, with the lower weight and wherever it stands. With the account in
          // the other language this is not the account's language, so the header is not dropped as a whole either.
          expect(await refusals(env, a, `${good};q=0.9, ${other(good)};${bad}`), `${lang} account, ${good} written well and listed first`).toEqual(inLang(good));
          expect(await refusals(env, a, `${other(good)};${bad}, ${good};q=0.1`), `${lang} account, ${good} written well and listed second`).toEqual(inLang(good));
          // Alone it names nothing: the language of the account, as with no header.
          expect(await refusals(env, a, `${good};${bad}`), `${lang} account, ${good} alone`).toEqual(inLang(lang));
          expect(await refusals(env, a, `fr, ${good};${bad}`), `${lang} account, ${good} after fr`).toEqual(inLang(lang));
        }
        // Both written so: nothing is named.
        expect(await refusals(env, a, `zh;${bad}, en;${bad}`), `${lang} account, both`).toEqual(inLang(lang));
      }
    });

    it(`${bad}, with no credential: the other tag is the one named; alone, English`, async () => {
      const env = makeEnv();
      // An account in Chinese is there: none of what follows is its request.
      await account(env, "zh");
      /** Every refusal of a request nobody is behind, on each path where the language is decided without an account. */
      const nobody = async (named: string) => ({
        "plain, no credential": await refused(env, `/v1/items/${GONE}`, null, named),
        "plain, a value that is no credential": await refused(env, `/v1/items/${GONE}`, NOT_A_CREDENTIAL, named),
        "tool, a value that is no credential": await refusedTool(env, NOT_A_CREDENTIAL, "get_item", { id: GONE }, named),
        "an address that is none": await refused(env, "/v1/nope", null, named),
        "a signed address, with no signature": await refused(env, "/v1/downloads/ast_made-up-not-there", null, named),
      });
      const saidIn = (lang: Lang) => ({
        "plain, no credential": [401, "unauthorized", NO_CREDENTIAL[lang]],
        "plain, a value that is no credential": [401, "unauthorized", NO_CREDENTIAL[lang]],
        "tool, a value that is no credential": [401, "unauthorized", NO_CREDENTIAL[lang]],
        "an address that is none": [404, "not_found", NOT_THERE[lang]],
        "a signed address, with no signature": [401, "unauthorized", NO_CREDENTIAL[lang]],
      });
      for (const good of LANGS) {
        expect(await nobody(`${good};q=0.9, ${other(good)};${bad}`), `${good} written well and listed first`).toEqual(saidIn(good));
        expect(await nobody(`${other(good)};${bad}, ${good};q=0.1`), `${good} written well and listed second`).toEqual(saidIn(good));
        expect(await nobody(`${good};${bad}`), `${good} alone`).toEqual(saidIn("en"));
      }
      expect(await nobody(`zh;${bad}, en;${bad}`), "both").toEqual(saidIn("en"));
    });

    it(`${bad}, at a first sign-in: the new account's language is the other tag's; alone, English`, async () => {
      const env = makeEnv();
      /** A first sign-in with a code the operator passed on, which carries no language: the account's is the request's. */
      const newAccount = async (email: string, named: string) => {
        await invite(env, email);
        const code = await loginCode(env, email);
        const r = await call(env, "POST", "/v1/auth/sessions", { body: { email, code, device_name: "Made-up browser", client: "web", timezone: TZ }, headers: { "accept-language": named } });
        expect(r.status).toBe(201);
        return (await db(env, "SELECT lang FROM users WHERE id = ?", r.json.user.id))[0].lang;
      };
      expect(await newAccount("one@example.com", `en;q=0.9, zh;${bad}`)).toBe("en");
      expect(await newAccount("two@example.com", `zh;q=0.9, en;${bad}`)).toBe("zh");
      expect(await newAccount("three@example.com", `en;${bad}, zh;q=0.1`)).toBe("zh");
      expect(await newAccount("four@example.com", `zh;${bad}`)).toBe("en");
      expect(await newAccount("five@example.com", `zh;${bad}, en;${bad}`)).toBe("en");
    });
  }

  it("how what stands after a tag is read: one weight as the standard writes it, and nothing else", () => {
    /** The language picked for `en;q=0.9, zh;<after>` and for `zh;<after>` alone, the account's being English. */
    const picked = (after: string) => [pickLang(`en;q=0.9, zh;${after}`, "en"), pickLang(`zh;${after}`, "en")];
    // A weight above 0.9: zh is the one named, before en and alone. `1` may be followed by a dot and up to three
    // zeros, and the `q` is of either case.
    for (const after of ["q=1", "q=1.", "q=1.0", "q=1.00", "q=1.000", "q=0.95", "q=0.999", "Q=1", "Q=0.95"]) expect(picked(after), after).toEqual(["zh", "zh"]);
    // A weight below 0.9 and above 0: en outweighs it, and alone it is zh. Up to three decimals.
    for (const after of ["q=0.1", "q=0.5", "q=0.12", "q=0.123", "q=0.001", "Q=0.5"]) expect(picked(after), after).toEqual(["en", "zh"]);
    // The weight 0: the tag is not named. `0` may be followed by a dot and nothing.
    for (const after of ["q=0", "q=0.", "q=0.0", "q=0.00", "q=0.000"]) expect(picked(after), after).toEqual(["en", "en"]);
    // Whitespace on either side of the `;`, spaces or tabs, is the standard's, and before the `,` too.
    for (const header of ["en;q=0.9, zh ;q=1", "en;q=0.9, zh; q=1", "en;q=0.9, zh ; q=1", "en;q=0.9, zh\t;\tq=1", "en;q=0.9 , zh;q=1 ", "en ; q=0.9,zh;q=1"]) {
      expect(pickLang(header, "en"), header).toBe("zh");
    }
    // The weights are compared as numbers.
    expect(pickLang("zh;q=0.123, en;q=0.12", "en")).toBe("zh");
    expect(pickLang("zh;q=0.12, en;q=0.123", "zh")).toBe("en");
    expect(pickLang("en;q=1, zh;q=1.000", "zh"), "the same weight: the one listed first").toBe("en");
    expect(pickLang("zh;q=1.000, en", "en"), "the same weight: the one listed first").toBe("zh");

    // Anything else: the tag counts as not written, so en is the one named, and zh alone names nothing.
    const notAWeight = [
      ...NOT_A_WEIGHT,
      // Not a number, or more than a number.
      "q=Infinity", "q=-Infinity", 'q="0.1"', "q=0.5x", "q=0.95abc", "q=one", "q=\u0661",
      // A number not written as the standard writes a weight: its sign, its first digit, how many decimals.
      "q=-0", "q=+1", "q=.5", "q=00.5", "q=01", "q=0.1234", "q=1.0000", "q=1.001", "q=1.01", "q=0.5.1", "q=1e0", "q=0x0",
      // Whitespace where the standard has none: around the `=`, and what is no space or tab.
      " q = 0.1", "q =0.1", "q= 0.1", "q=0. 5", "\u00a0q=0.5",
      // A `q` with no `=`, more than one parameter, a parameter that is no `q`, and nothing after the `;`.
      "q", "q0.5", "q:0.5", "q=0.1;q=1", "q=1;q=0.1", "q=0.5;", "level=1;q=0.1", "q=0.1;level=1", "level=1", "",
    ];
    for (const after of notAWeight) {
      expect(picked(after), `zh;${after}`).toEqual(["en", "en"]);
      // And with the account in the other language: the header names nothing, so it is the account's.
      expect(pickLang(`en;${after}`, "zh"), `en;${after} alone, account in Chinese`).toBe("zh");
    }
    // `q=0,1` is two items, `zh;q=0` and `1`: zh is not named, and `1` is no tag.
    expect(picked("q=0,1")).toEqual(["en", "en"]);
  });
});
