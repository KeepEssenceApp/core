// core#220: the sentences a key that is not made is refused with. The page shows the core's sentence as it is, so
// each one says, in the words of the person making the key, what happened and what to do next. The words are given
// (core#220); the tests hold the core to them in both languages, and hold every other 429 to the one sentence it had.
//
// Every key here is made by the core while the test runs. No key is written in this file.
import { describe, expect, it } from "vitest";
import { advance, DAY } from "../src/clock";
import { runMinute } from "../src/cron";
import { LIMITS, type Env } from "../src/env";
import { b64url } from "../src/util";
import { builtinModel, call, db, idem, LLM, makeEnv, makeKey, modelStub, saveText, signIn, TZ, type Outbound } from "./helpers";

const LANGS = ["zh", "en"] as const;
type Lang = (typeof LANGS)[number];

const SENTENCES = {
  /** Too many keys made in one day: 429. */
  day: { zh: "今天建的钥匙太多了，过一天再建。", en: "You’ve made too many keys today. Try again in a day." },
  /** As many keys as an account may have: 409. The Chinese sentence is the one there was. */
  full: { zh: "钥匙已经到上限了，先撤掉不用的。", en: "You’ve reached the limit for keys. Revoke one you don’t use first." },
  /** Every other 429 of the core. */
  other: { zh: "请求太多，请稍后再试。", en: "Too many requests. Try again later." },
};

const refusal = (code: string, sentence: string) => ({ error: { code, message: sentence } });
const said = (lang: Lang) => ({ "accept-language": lang });
const make = (env: Env, token: string, lang: Lang, n: number) => call(env, "POST", "/v1/keys", { token, body: { kind: "writer", name: `Made-up key ${n}` }, headers: said(lang) });

describe("core#220: the sentences a key that is not made is refused with", () => {
  it("the twenty-first key of a day: 429 that says it is the day's keys, in both languages, and a day later one is made", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    expect(LIMITS.keys_created_per_user_per_day).toBe(20);
    for (let n = 1; n <= 20; n++) expect((await make(env, ann.token, "en", n)).status).toBe(201);
    for (const lang of LANGS) {
      const over = await make(env, ann.token, lang, 21);
      expect(over.status, lang).toBe(429);
      expect(over.json, lang).toEqual(refusal("rate_limited", SENTENCES.day[lang]));
      // The header still says when: at most a day from now.
      expect(Number(over.headers.get("retry-after")), lang).toBeGreaterThan(0);
      expect(Number(over.headers.get("retry-after")), lang).toBeLessThanOrEqual(24 * 3600);
    }
    // Nothing was made by the refused ones.
    expect(await db(env, "SELECT COUNT(*) AS n FROM keys WHERE user_id = ?", ann.userId)).toEqual([{ n: 20 }]);
    // "Try again in a day."
    advance(DAY);
    expect((await make(env, ann.token, "en", 21)).status).toBe(201);
  });

  it("the hundred and first key: 409; the English sentence is the new one and the Chinese one is as it was", async () => {
    const env = makeEnv();
    const ann = await signIn(env);
    expect(LIMITS.keys_per_user_max).toBe(100);
    let n = 0;
    for (let day = 0; day < 5; day++) {
      if (day > 0) {
        advance(DAY);
        await call(env, "GET", "/v1/devices/me", { token: ann.token });
      }
      for (let i = 0; i < 20; i++) expect((await make(env, ann.token, "en", ++n)).status).toBe(201);
    }
    expect(n).toBe(100);
    // A new day, so that it is the hundred that refuses and not the day's twenty.
    advance(DAY);
    for (const lang of LANGS) {
      const full = await make(env, ann.token, lang, 101);
      expect(full.status, lang).toBe(409);
      expect(full.json, lang).toEqual(refusal("conflict", SENTENCES.full[lang]));
      expect(full.headers.get("retry-after"), lang).toBeNull();
    }
    expect(await db(env, "SELECT COUNT(*) AS n FROM keys WHERE user_id = ?", ann.userId)).toEqual([{ n: 100 }]);
  });

  it("every other 429 says what it said before: one sentence for all of them, in both languages", async () => {
    /** The answerer of a question about an item says this in its first sentence; the built-in jobs do not. */
    const ASK_MARK = "in a reading app.";
    const jobs = builtinModel();
    const answers = modelStub(() => "A made-up answer.");
    const model: Outbound = (url, init) => (String(init?.body).includes(ASK_MARK) ? answers(url, init) : jobs(url, init));
    const masterKey = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const env = makeEnv({ ...LLM, KEY_COPY: "1", KEY_MASTER_KEYS: `1:${masterKey}`, OUTBOUND: model } as Partial<Env>);
    const ann = await signIn(env);
    const key = await makeKey(env, ann, "writer");
    const item = await saveText(env, ann.token, "Green tea likes cooler water. Steep it for two minutes.", "Brewing green tea");
    await runMinute(env);
    const code: string = (await call(env, "POST", "/v1/device-codes", { body: { device_name: "A made-up phone", client: "extension", requested_tier: "read" } })).json.code;

    // Every operation that counts its calls, as a request that gets as far as its count. `key-create` is the one this
    // ticket gave a sentence of its own; the daily questions about an item had theirs before (test/thread.test.ts).
    let n = 0;
    const turn = () => `turn-0000-0000-${String(++n).padStart(4, "0")}`;
    const counted: Record<string, (lang: Lang) => ReturnType<typeof call>> = {
      saveItem: (lang) => call(env, "POST", "/v1/items", { token: ann.token, body: { kind: "text", text: `Made-up words ${++n}.` }, idem: idem(), headers: said(lang) }),
      addItemAttachment: (lang) => call(env, "POST", `/v1/items/${item}/attachments`, { token: ann.token, body: { clip_text: "Made-up words." }, idem: idem(), headers: said(lang) }),
      createDeviceCode: (lang) => call(env, "POST", "/v1/device-codes", { body: { device_name: "A made-up phone", client: "extension", requested_tier: "read" }, headers: said(lang) }),
      getDeviceCodeRequest: (lang) => call(env, "GET", `/v1/device-codes/${code}/request`, { token: ann.token, headers: said(lang) }),
      createConnectCredential: (lang) => call(env, "POST", "/v1/assistants/credentials", { token: ann.token, body: { name: `Made-up bot ${++n}`, kind: "chat", steps: ["deep_dive"] }, headers: said(lang) }),
      sendFeedback: (lang) => call(env, "POST", "/v1/feedback", { token: ann.token, body: { wrong: "A made-up fault." }, headers: said(lang) }),
      copyKey: (lang) => call(env, "POST", `/v1/keys/${key.id}/copy`, { token: ann.token, headers: said(lang) }),
      sendItemThreadQuestion: async (lang) => {
        const seen = (await call(env, "GET", `/v1/items/${item}/thread`, { token: ann.token })).json.turns.at(-1)?.id ?? null;
        return call(env, "POST", `/v1/items/${item}/thread`, { token: ann.token, body: { turn_id: turn(), after: seen, question: "A made-up question?" }, headers: said(lang) });
      },
      requestLoginCode: (lang) => call(env, "POST", "/v1/auth/email-codes", { body: { email: ann.email }, headers: said(lang) }),
      signIn: (lang) => call(env, "POST", "/v1/auth/sessions", { body: { email: ann.email, code: "000000", device_name: "A made-up browser", client: "web", timezone: TZ }, headers: said(lang) }),
      authorize: (lang) => call(env, "GET", "/oauth/authorize", { headers: said(lang) }),
      token: (lang) => call(env, "POST", "/oauth/token", { form: { grant_type: "made_up" }, headers: said(lang) }),
      revoke: (lang) => call(env, "POST", "/oauth/revoke", { form: { token: "made-up" }, headers: said(lang) }),
    };
    // Once each, inside its limit: none is a 429, and each has left its count.
    for (const [name, ask] of Object.entries(counted)) expect((await ask("en")).status, name).not.toBe(429);
    const counts = async () => [...new Set((await db(env, "SELECT key FROM rate_limits")).map((r) => String(r.key).split(":")[0]))].sort();
    expect(await counts()).toEqual(
      ["ask", "connect-credential", "device-code", "device-code-approver", "feedback", "key-copy", "key-create", "login-code", "login-code-email", "oauth-authorize", "oauth-revoke", "oauth-token", "save", "sign-in"],
    );

    // Every count is put past its limit in the one place they are kept, then each is asked again in both languages.
    await db(env, "UPDATE rate_limits SET count = 1000000");
    for (const [name, ask] of Object.entries(counted)) {
      for (const lang of LANGS) {
        const over = await ask(lang);
        expect(over.status, `${name} ${lang}`).toBe(429);
        expect(over.json, `${name} ${lang}`).toEqual(refusal("rate_limited", SENTENCES.other[lang]));
        expect(Number(over.headers.get("retry-after")), `${name} ${lang}`).toBeGreaterThan(0);
      }
    }
    // In the same state, the one with a sentence of its own says it.
    for (const lang of LANGS) expect((await make(env, ann.token, lang, 2)).json, lang).toEqual(refusal("rate_limited", SENTENCES.day[lang]));
  });
});
