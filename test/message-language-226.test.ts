// core#226: the language of a request, and so of what it is refused with. One rule on every path, the assistant
// endpoint included (the contract, `info.description`), in three cells, one case each:
//   1. `Accept-Language` names zh or en: that one, whoever calls and whatever the language of the account; when it
//      names both, the one with the higher `q`, and of two with the same `q` the one listed first;
//   2. it names neither, or the request has none: the language of the account the credential belongs to, whichever
//      credential it is (a device's, a key, an assistant's from the allow page, a connect credential);
//   3. it cannot be told whose the request is: English. That is a request with no credential or with one that is
//      not valid, and every request that needs no credential, whatever is sent along.
// Each case asks both paths: a plain request, and a tool call on the assistant endpoint. A fourth case holds that
// the language is one for the whole answer: what a handler words for the user that is no refusal goes by it too.
//
// Every credential here is made by the core while the test runs. None is written in this file.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";
import { BASE, analysis, call, claim, connectAssistant, connectDevice, coreTriage, db, idem, makeEnv, makeKey, saveText, signIn } from "./helpers";

const LANGS = ["zh", "en"] as const;
type Lang = (typeof LANGS)[number];
const other = (lang: Lang): Lang => (lang === "zh" ? "en" : "zh");

/** The core's sentence for a thing that is not there, and for a credential it does not take. */
const NOT_THERE = { zh: "没有这个东西。", en: "There is no such thing." };
const NO_CREDENTIAL = { zh: "没有凭据，或凭据无效、已撤销、已过期。", en: "No credential, or it is unknown, revoked or expired." };
/** The sentence of a tool that is not on the list of the key's kind: a refusal before the operation is reached. */
const NOT_THIS_KEYS_TOOL = { zh: "这把钥匙不能用这个工具。", en: "This key is not allowed to use this tool." };
/** The sentence of a device whose permission is below what the operation asks for: a refusal before the handler. */
const DEVICE_MAY_NOT = { zh: "这台设备没有做这件事的权限。在一台有「管理」权限的设备上再试。", en: "This device isn’t allowed to do that. Try again on a device with Manage permission." };

const GONE = "itm_made-up-not-there";
/** A value that is no credential of any kind. Made up; the core has never issued it. */
const NOT_A_CREDENTIAL = "made-up-not-a-credential";

/**
 * One request as it is on the wire. `named` is its `Accept-Language`; left out, the request carries none at all
 * (the helper `call` always sends one, so the request is written out here).
 */
async function send(env: Env, method: string, path: string, credential: string | null, named: string | undefined, body?: unknown, more: Record<string, string> = {}) {
  const headers: Record<string, string> = { ...more };
  if (credential) headers.authorization = `Bearer ${credential}`;
  if (named !== undefined) headers["accept-language"] = named;
  if (body !== undefined) headers["content-type"] = "application/json";
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  const json: any = await res.json().catch(() => null);
  await waitOnExecutionContext(ctx);
  return { status: res.status, json };
}

/** A plain request that is refused: its status, its code and its sentence. */
async function plain(env: Env, path: string, credential: string | null, named?: string, method = "GET", body?: unknown) {
  const { status, json } = await send(env, method, path, credential, named, body);
  return [status, json?.error?.code, json?.error?.message];
}

/**
 * A tool call on the assistant endpoint that is refused. Let in, the refusal is the tool's result (the status of the
 * operation beside it); not let in, it is the 401 of the request itself.
 */
async function tool(env: Env, credential: string | null, name: string, args: Record<string, unknown>, named?: string) {
  const { status, json } = await send(env, "POST", "/mcp", credential, named, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  if (json?.jsonrpc === undefined) return [status, json?.error?.code, json?.error?.message];
  return [json.result?._meta?.status, json.result?.structuredContent?.error?.code, json.result?.structuredContent?.error?.message];
}

/**
 * An account of the given language with one credential of each kind: its device's, two keys, the credential of an
 * assistant connected through the allow page, and a connect credential.
 */
async function account(env: Env, lang: Lang) {
  const user = await signIn(env, `${lang}@example.com`, lang);
  expect((await db(env, "SELECT lang FROM users WHERE id = ?", user.userId))[0].lang).toBe(lang);
  const reader = await makeKey(env, user, "analyzer", `Made-up reader ${lang}`);
  const clipper = await makeKey(env, user, "writer", `Made-up clipper ${lang}`);
  const helper = await connectAssistant(env, user, { name: `Made-up helper ${lang}`, kind: "scheduled", steps: ["analysis"] });
  const fixed = await call(env, "POST", "/v1/assistants/credentials", { token: user.token, body: { name: `Made-up fixed ${lang}`, kind: "scheduled", steps: ["analysis"] } });
  expect(fixed.status).toBe(201);
  return { user, device: user.token, reader: reader.key, clipper: clipper.key, assistant: helper.access, helper, fixed: fixed.json.credential as string };
}

/** Every refusal of the cases below that a credential the core knows gets, on both paths, each with what it is. */
async function refusals(env: Env, a: Awaited<ReturnType<typeof account>>, named?: string) {
  return {
    "plain, device": await plain(env, `/v1/items/${GONE}`, a.device, named),
    "plain, key": await plain(env, `/v1/items/${GONE}`, a.reader, named),
    "plain, assistant": await plain(env, `/v1/assistant/items/${GONE}/context?for=analysis`, a.assistant, named),
    "plain, connect credential": await plain(env, `/v1/assistant/items/${GONE}/context?for=analysis`, a.fixed, named),
    "tool, key": await tool(env, a.reader, "get_item", { id: GONE }, named),
    "tool, key, before the operation": await tool(env, a.clipper, "get_item", { id: GONE }, named),
    "tool, assistant": await tool(env, a.assistant, "get_context", { id: GONE, for: "analysis" }, named),
    "tool, connect credential": await tool(env, a.fixed, "get_context", { id: GONE, for: "analysis" }, named),
  };
}
const inLang = (lang: Lang) => ({
  "plain, device": [404, "not_found", NOT_THERE[lang]],
  "plain, key": [404, "not_found", NOT_THERE[lang]],
  "plain, assistant": [404, "not_found", NOT_THERE[lang]],
  "plain, connect credential": [404, "not_found", NOT_THERE[lang]],
  "tool, key": [404, "not_found", NOT_THERE[lang]],
  "tool, key, before the operation": [403, "forbidden", NOT_THIS_KEYS_TOOL[lang]],
  "tool, assistant": [404, "not_found", NOT_THERE[lang]],
  "tool, connect credential": [404, "not_found", NOT_THERE[lang]],
});

describe("core#226: the language of a request, by one rule on every path", () => {
  it("cell 1: Accept-Language names zh or en, and the refusal is in that one, whatever the language of the account", async () => {
    const env = makeEnv();
    for (const lang of LANGS) {
      const a = await account(env, lang);
      for (const named of LANGS) expect(await refusals(env, a, named), `${lang} account, ${named} named`).toEqual(inLang(named));
      // Named among others that the core does not write in: still the one it names.
      expect(await refusals(env, a, `fr, ${other(lang)};q=0.5`), `${lang} account, ${other(lang)} named after fr`).toEqual(inLang(other(lang)));
      // Both named: the one with the higher `q`, wherever it stands; a tag without `q` has 1.
      expect(await refusals(env, a, `${lang};q=0.1, ${other(lang)};q=0.9`), `${lang} account, the other with the higher q, listed second`).toEqual(inLang(other(lang)));
      expect(await refusals(env, a, `${lang};q=0.8, ${other(lang)}`), `${lang} account, the other without q, listed second`).toEqual(inLang(other(lang)));
      expect(await refusals(env, a, `${other(lang)}-XX;q=0.9, ${lang};q=0.2`), `${lang} account, the other with the higher q, listed first`).toEqual(inLang(other(lang)));
      // The same `q`: the one listed first.
      expect(await refusals(env, a, `${other(lang)}, ${lang}`), `${lang} account, both without q`).toEqual(inLang(other(lang)));
      expect(await refusals(env, a, `${other(lang)};q=0.5, ${lang};q=0.5`), `${lang} account, both with the same q`).toEqual(inLang(other(lang)));
      // `q=0` does not want the language: only the other one is named.
      expect(await refusals(env, a, `${lang};q=0, ${other(lang)};q=0.1`), `${lang} account, its own language with q=0`).toEqual(inLang(other(lang)));
      // A `q` that cannot be read: the tag it stands on counts as not written, so the one written well is the one
      // named (core#229; it counted as a tag without `q`, and the other language was the answer).
      expect(await refusals(env, a, `${lang};q=0.9, ${other(lang)};q=much`), `${lang} account, the other with a q that cannot be read`).toEqual(inLang(lang));
      // And for a request nobody is behind.
      for (const named of LANGS) {
        expect(await plain(env, `/v1/items/${GONE}`, null, named), `nobody, ${named} named`).toEqual([401, "unauthorized", NO_CREDENTIAL[named]]);
        expect(await tool(env, NOT_A_CREDENTIAL, "get_item", { id: GONE }, named), `nobody, ${named} named`).toEqual([401, "unauthorized", NO_CREDENTIAL[named]]);
      }
    }
  });

  it("cell 2: Accept-Language names neither, or there is none, and the refusal is in the language of the credential's account", async () => {
    const env = makeEnv();
    for (const lang of LANGS) {
      const a = await account(env, lang);
      expect(await refusals(env, a), `${lang} account, no Accept-Language`).toEqual(inLang(lang));
      expect(await refusals(env, a, "fr"), `${lang} account, fr named`).toEqual(inLang(lang));
      expect(await refusals(env, a, "fr-CA, de;q=0.8"), `${lang} account, fr-CA and de named`).toEqual(inLang(lang));
      // The other language is named with `q=0`, which names nothing: the account's again.
      expect(await refusals(env, a, `fr, ${other(lang)};q=0`), `${lang} account, the other language with q=0`).toEqual(inLang(lang));
    }
  });

  it("cell 3: it cannot be told whose the request is, and the refusal is in English", async () => {
    const env = makeEnv();
    // An account in Chinese is there, with a device: none of what follows is its request.
    await account(env, "zh");
    for (const named of [undefined, "fr"]) {
      for (const credential of [null, NOT_A_CREDENTIAL]) {
        const who = `${credential ? "a value that is no credential" : "no credential"}, ${named ?? "no Accept-Language"}`;
        expect(await plain(env, `/v1/items/${GONE}`, credential, named), `plain, ${who}`).toEqual([401, "unauthorized", NO_CREDENTIAL.en]);
        expect(await plain(env, `/v1/assistant/items/${GONE}/context?for=analysis`, credential, named), `plain, an assistant's operation, ${who}`).toEqual([401, "unauthorized", NO_CREDENTIAL.en]);
        expect(await tool(env, credential, "get_item", { id: GONE }, named), `tool, ${who}`).toEqual([401, "unauthorized", NO_CREDENTIAL.en]);
      }
    }
  });

  it("cell 3: a request that needs no credential goes by Accept-Language alone, whatever credential is sent along", async () => {
    const env = makeEnv();
    const zh = await account(env, "zh");
    // The assistant endpoint takes no device's credential: with one, it is a request nobody is behind.
    expect(await tool(env, zh.device, "get_item", { id: GONE }), "tool, a device's credential").toEqual([401, "unauthorized", NO_CREDENTIAL.en]);
    for (const named of [undefined, "fr"]) {
      for (const credential of [null, zh.device]) {
        const who = `${credential ? "with the device's credential of an account in Chinese" : "no credential"}, ${named ?? "no Accept-Language"}`;
        // An operation open to everyone, refused for its body.
        expect(await plain(env, "/v1/auth/email-codes", credential, named, "POST", {}), `asking for a sign-in code, ${who}`).toEqual([400, "bad_request", "Field email: is required."]);
        // An address that is none, and a method an address does not take.
        expect(await plain(env, "/v1/nope", credential, named), `an address that is none, ${who}`).toEqual([404, "not_found", NOT_THERE.en]);
        expect(await plain(env, "/mcp", credential, named), `GET on the assistant endpoint, ${who}`).toEqual([405, "bad_request", "This address does not support this method."]);
        // A signed address, with no signature.
        expect(await plain(env, "/v1/downloads/ast_made-up-not-there", credential, named), `a signed address, ${who}`).toEqual([401, "unauthorized", NO_CREDENTIAL.en]);
      }
    }
    // Named, it is the one named there too.
    expect(await plain(env, "/v1/nope", zh.device, "zh"), "an address that is none, zh named").toEqual([404, "not_found", NOT_THERE.zh]);
  });

  it("one language for the whole answer: what is worded for the user and is no refusal goes by the same rule", async () => {
    const env = makeEnv();
    /** Whether a sentence is the Chinese one or the English one of two the core has. */
    const which = (s: unknown) => (typeof s === "string" && /[\u4e00-\u9fff]/.test(s) ? "zh" : "en");
    for (const lang of LANGS) {
      const a = await account(env, lang);
      expect((await call(env, "PATCH", "/v1/settings", { token: a.device, body: { roles: { analysis: a.helper.assistantId } } })).status).toBe(200);
      await saveText(env, a.device, `Made-up words about tea, ${lang}.`);
      await coreTriage(env);
      const claimed = await claim(env, a.assistant, "analysis");
      const outside = [analysis("itm_made-up-not-in-the-claim")];
      /** What the same requests say under one `Accept-Language`: each a 2xx with a sentence of the core's own in it. */
      const said = async (named?: string) => {
        const byDevice = await send(env, "POST", "/v1/items", a.device, named, { kind: "text", text: `Made-up words, ${lang}, ${named}, device.` }, { "idempotency-key": idem() });
        const byKey = await send(env, "POST", "/v1/items", a.clipper, named, { kind: "text", text: `Made-up words, ${lang}, ${named}, key.` }, { "idempotency-key": idem() });
        const byTool = await send(env, "POST", "/mcp", a.clipper, named, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "save_item", arguments: { kind: "text", text: `Made-up words, ${lang}, ${named}, tool.`, idempotency_key: idem() } } });
        const handedIn = await send(env, "POST", `/v1/assistant/claims/${claimed.claim_id}/submit`, a.assistant, named, { results: outside }, { "idempotency-key": idem() });
        const handedInByTool = await send(env, "POST", "/mcp", a.assistant, named, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "submit_result", arguments: { id: claimed.claim_id, idempotency_key: idem(), results: outside } } });
        expect([byDevice.status, byKey.status, byTool.json?.result?.isError, handedIn.status, handedInByTool.json?.result?.isError], `${lang} account, ${named}: none is refused`).toEqual([201, 201, false, 200, false]);
        return {
          "a save's message, device": which(byDevice.json.message),
          "a save's message, key": which(byKey.json.message),
          "a save's message, key's tool": which(byTool.json.result.structuredContent.message),
          "why a result was not taken, assistant": which(handedIn.json.outcomes[0].reason),
          "why a result was not taken, assistant's tool": which(handedInByTool.json.result.structuredContent.outcomes[0].reason),
        };
      };
      const all = (l: Lang) => ({
        "a save's message, device": l,
        "a save's message, key": l,
        "a save's message, key's tool": l,
        "why a result was not taken, assistant": l,
        "why a result was not taken, assistant's tool": l,
      });
      expect(await said(), `${lang} account, no Accept-Language`).toEqual(all(lang));
      expect(await said("fr"), `${lang} account, fr named`).toEqual(all(lang));
      expect(await said(other(lang)), `${lang} account, the other language named`).toEqual(all(other(lang)));
    }
  });

  // core#228: two cells of the rule that no case above held.
  it("cell 2, a device whose permission is not enough: refused in the language of its account when Accept-Language names neither, or there is none", async () => {
    const env = makeEnv();
    for (const lang of LANGS) {
      const a = await account(env, lang);
      // The router refuses such a device itself, before the handler: it has to know the language by then.
      const saves = await connectDevice(env, a.user, "save");
      const reads = await connectDevice(env, a.user, "read");
      /** A device that only saves asks for the list of items; one that reads asks for the list of devices. */
      const refused = async (named?: string) => ({
        "a device that saves, asking to read": await plain(env, "/v1/items", saves.token, named),
        "a device that reads, asking to manage": await plain(env, "/v1/devices", reads.token, named),
      });
      const inLang = (l: Lang) => ({
        "a device that saves, asking to read": [403, "forbidden", DEVICE_MAY_NOT[l]],
        "a device that reads, asking to manage": [403, "forbidden", DEVICE_MAY_NOT[l]],
      });
      expect(await refused(), `${lang} account, no Accept-Language`).toEqual(inLang(lang));
      expect(await refused("fr"), `${lang} account, fr named`).toEqual(inLang(lang));
      // Named, it is the one named, as for every other refusal.
      for (const named of LANGS) expect(await refused(named), `${lang} account, ${named} named`).toEqual(inLang(named));
    }
  });

  it("cell 1, the case of a tag: EN and ZH name the language as en and zh do", async () => {
    const env = makeEnv();
    for (const lang of LANGS) {
      const a = await account(env, lang);
      // The other language than the account's each time, so that it is the header that is followed.
      const upper = other(lang).toUpperCase();
      expect(await refusals(env, a, upper), `${lang} account, ${upper} named`).toEqual(inLang(other(lang)));
      const withRegion = other(lang) === "zh" ? "Zh-CN" : "eN-us";
      expect(await refusals(env, a, withRegion), `${lang} account, ${withRegion} named`).toEqual(inLang(other(lang)));
      expect(await refusals(env, a, `FR, ${upper};q=0.5`), `${lang} account, ${upper} named after FR`).toEqual(inLang(other(lang)));
      // Both named in capitals: the weights decide as they do in small letters.
      expect(await refusals(env, a, `${lang.toUpperCase()};q=0.1, ${upper};q=0.9`), `${lang} account, both in capitals, ${upper} with the higher q`).toEqual(inLang(other(lang)));
      // And for a request nobody is behind.
      expect(await plain(env, `/v1/items/${GONE}`, null, upper), `nobody, ${upper} named`).toEqual([401, "unauthorized", NO_CREDENTIAL[other(lang)]]);
      expect(await tool(env, NOT_A_CREDENTIAL, "get_item", { id: GONE }, upper), `nobody, ${upper} named`).toEqual([401, "unauthorized", NO_CREDENTIAL[other(lang)]]);
    }
  });
});
