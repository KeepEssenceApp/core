// The built-in assistant keeps the name it is stored under (core#212). It comes with the product: the account never
// gave it a name, and no client offers to rename it. `updateAssistant` asked for it:
//   - with another name: 400 with one whole sentence, and nothing of the request is made;
//   - with the name it is stored under, blanks at its ends or not: not a rename, the rest of the request goes on as
//     it did (the only other field, `steps`, is refused for the built-in assistant as it always was);
//   - with a name that has nothing in it, or is too long, or with no name: as before.
// "Another name" is anything that is not the stored one to the letter. One that was renamed before this rule is held
// to the name it has now: the name the product gave it is another name for it too. Nothing that reads a name is
// changed, and the other assistants are renamed as before.
//
// Every key and credential here is made by the core while the test runs. None is written in this file.
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { call, connectAssistant, db, makeEnv, makeKey, signIn, type Reply, type Session } from "./helpers";

/** The two sentences, to the letter. The English one has U+2019 for its apostrophe, written as an escape to show. */
const REFUSED = {
  zh: "这是 KeepEssence 自带的助手，名字改不了。",
  en: "This assistant comes with KeepEssence. Its name can\u2019t be changed.",
};
const STEPS = { zh: "内置助手干哪几步不能改。", en: "The steps of the built-in assistant cannot be changed." };
const PRODUCT = { zh: "内置助手", en: "Built-in assistant" };
/** The name of another assistant of the account. */
const TAKEN = "Other one";

type World = { env: Env; ann: Session; id: string; stored: string };

/**
 * An account, another assistant in it, and its built-in assistant. `renamed` is one that was given a name before
 * this rule: the table is written directly, as no request does it any more.
 */
async function world(lang: "en" | "zh" = "en", renamed?: string): Promise<World> {
  const env = makeEnv();
  const ann = await signIn(env, "ann@example.com", lang);
  const other = await call(env, "POST", "/v1/assistants/credentials", { token: ann.token, body: { name: TAKEN, kind: "scheduled", steps: ["analysis"] } });
  expect(other.status).toBe(201);
  const id = (await db(env, "SELECT id FROM assistants WHERE built_in = 'worker'"))[0].id;
  if (renamed) await db(env, "UPDATE assistants SET name = ? WHERE id = ?", renamed, id);
  const stored = (await db(env, "SELECT name FROM assistants WHERE id = ?", id))[0].name;
  return { env, ann, id, stored };
}

/** The three ways the built-in assistant is stored: as an English account got it, a Chinese one, and renamed. */
const STORED: [string, () => Promise<World>, string][] = [
  ["stored under the product's English name", () => world("en"), PRODUCT.en],
  ["stored under the product's Chinese name", () => world("zh"), PRODUCT.zh],
  ["renamed before this rule", () => world("en", "Renamed"), "Renamed"],
];

/** Everything a request to `updateAssistant` could write, as the tables hold it. */
async function kept(env: Env): Promise<string> {
  return JSON.stringify([
    await db(env, "SELECT * FROM assistants ORDER BY id"),
    await db(env, "SELECT * FROM keys ORDER BY id"),
    await db(env, "SELECT role_analysis, role_digest, role_deep_read, role_deep_dive FROM users ORDER BY id"),
  ]);
}

type Got = { status: number; code?: string; message?: string; name?: string; wrote: boolean };

/** `updateAssistant` asked once for the assistant `id`, and whether anything was written by it. */
async function ask(w: World, body: unknown, lang: "en" | "zh" = "en", id = w.id): Promise<Got> {
  const before = await kept(w.env);
  const r: Reply = await call(w.env, "PATCH", `/v1/assistants/${id}`, { token: w.ann.token, body, headers: { "accept-language": lang } });
  return { status: r.status, code: r.json?.error?.code, message: r.json?.error?.message, name: r.json?.name, wrote: (await kept(w.env)) !== before };
}

const refused = (lang: "en" | "zh"): Got => ({ status: 400, code: "bad_request", message: REFUSED[lang], name: undefined, wrote: false });
const stepsRefused = (lang: "en" | "zh"): Got => ({ status: 409, code: "conflict", message: STEPS[lang], name: undefined, wrote: false });

/** The name the list of assistants gives the built-in one. */
async function listed(w: World): Promise<string> {
  const list = await call(w.env, "GET", "/v1/assistants", { token: w.ann.token });
  return list.json.assistants.find((a: any) => a.id === w.id).name;
}

describe("K30 built-in name: the built-in assistant keeps the name it is stored under", () => {
  it("the English sentence has U+2019 for its apostrophe and no other character outside ASCII", () => {
    expect([...REFUSED.en].map((c) => c.codePointAt(0)!).filter((c) => c > 0x7e)).toEqual([0x2019]);
    expect(REFUSED.en.replace("\u2019", "'")).toBe("This assistant comes with KeepEssence. Its name can't be changed.");
  });

  for (const [how, make, stored] of STORED) {
    it(`${how}: another name is 400 with the whole sentence in the language asked in, and the name stays`, async () => {
      const w = await make();
      expect(w.stored).toBe(stored);
      const others = ["Mine", `${stored}!`, stored.replace(/(\S)(\S)/, "$1 $2"), "n".repeat(40)];
      // The same letters in another case are another name (a name with no case has none).
      if (stored.toUpperCase() !== stored) others.push(stored.toUpperCase());
      for (const name of others) {
        expect(name).not.toBe(stored);
        expect(await ask(w, { name }), name).toEqual(refused("en"));
        expect(await ask(w, { name }, "zh"), name).toEqual(refused("zh"));
      }
      expect(await listed(w)).toBe(stored);
    });

    it(`${how}: the name another assistant has is refused with the sentence about the built-in assistant, not as a name that is taken`, async () => {
      const w = await make();
      expect(await ask(w, { name: TAKEN })).toEqual(refused("en"));
      expect(await ask(w, { name: ` ${TAKEN} ` }, "zh")).toEqual(refused("zh"));
      expect(await listed(w)).toBe(stored);
    });

    it(`${how}: steps and another name in one request: the name is looked at first, and nothing is changed`, async () => {
      const w = await make();
      expect(await ask(w, { steps: ["analysis"], name: "Mine" })).toEqual(refused("en"));
      expect(await ask(w, { steps: ["analysis"], name: "Mine" }, "zh")).toEqual(refused("zh"));
      // Without the name, or with the name it has, the steps are what is refused, as before.
      expect(await ask(w, { steps: ["analysis"] })).toEqual(stepsRefused("en"));
      expect(await ask(w, { steps: ["analysis"], name: stored }, "zh")).toEqual(stepsRefused("zh"));
      expect(await ask(w, { steps: ["analysis"], name: ` ${stored} ` })).toEqual(stepsRefused("en"));
      expect((await db(w.env, "SELECT steps FROM assistants WHERE id = ?", w.id))[0].steps).toBe(JSON.stringify(["analysis", "digest"]));
    });

    it(`${how}: the name it is stored under, given again, is not a rename`, async () => {
      const w = await make();
      for (const name of [stored, `  ${stored}\t`, `\n${stored}`]) {
        expect(await ask(w, { name }), JSON.stringify(name)).toEqual({ status: 200, code: undefined, message: undefined, name: stored, wrote: false });
      }
      expect(await listed(w)).toBe(stored);
    });

    it(`${how}: a name with nothing in it, one too long, and no name are answered as before`, async () => {
      const w = await make();
      expect(await ask(w, { name: " \t " })).toEqual({ status: 400, code: "bad_request", message: "A name is required.", name: undefined, wrote: false });
      expect(await ask(w, { name: " \t " }, "zh")).toEqual({ status: 400, code: "bad_request", message: "要有一个名字。", name: undefined, wrote: false });
      const empty = await ask(w, { name: "" });
      expect([empty.status, empty.wrote]).toEqual([400, false]);
      expect(empty.message).toContain("at least 1");
      for (const body of [{ name: "n".repeat(41) }, { steps: ["analysis"], name: "n".repeat(41) }]) {
        const long = await ask(w, body);
        expect([long.status, long.wrote]).toEqual([400, false]);
        expect(long.message).toContain("at most 40 characters, got 41");
      }
      // A blank name beside steps: the steps are what is refused.
      expect(await ask(w, { steps: ["analysis"], name: "  " })).toEqual(stepsRefused("en"));
      expect(await ask(w, {})).toEqual({ status: 200, code: undefined, message: undefined, name: stored, wrote: false });
      expect(await listed(w)).toBe(stored);
    });
  }

  it("one renamed before this rule: the name the product gave it is another name too, in either language", async () => {
    const w = await world("en", "Renamed");
    for (const name of [PRODUCT.en, PRODUCT.zh, ` ${PRODUCT.en} `]) {
      expect(await ask(w, { name }), name).toEqual(refused("en"));
      expect(await ask(w, { name }, "zh"), name).toEqual(refused("zh"));
    }
    // What reads the name gives the stored one, as it did.
    expect(await listed(w)).toBe("Renamed");
    expect((await call(w.env, "GET", "/v1/assistants", { token: w.ann.token })).json.assistants.find((a: any) => a.id === w.id)).toMatchObject({ name: "Renamed", built_in: true });
  });

  it("the product's name in the other language is another name: the stored one is what counts, not the language asked in", async () => {
    const zh = await world("zh");
    expect(await ask(zh, { name: PRODUCT.en })).toEqual(refused("en"));
    expect(await ask(zh, { name: PRODUCT.en }, "zh")).toEqual(refused("zh"));
    expect(await ask(zh, { name: PRODUCT.zh })).toMatchObject({ status: 200, name: PRODUCT.zh, wrote: false });
    expect(await listed(zh)).toBe(PRODUCT.zh);
  });

  it("an English account: the product's Chinese name is another name", async () => {
    const en = await world("en");
    expect(await ask(en, { name: PRODUCT.zh })).toEqual(refused("en"));
    expect(await ask(en, { name: PRODUCT.en }, "zh")).toMatchObject({ status: 200, name: PRODUCT.en, wrote: false });
    expect(await listed(en)).toBe(PRODUCT.en);
  });

  it("the other assistants are renamed as before, with steps in the same request too", async () => {
    const w = await world();
    const helper = await connectAssistant(w.env, w.ann, { name: "Helper", kind: "scheduled", steps: ["analysis", "digest"] });
    const bot = await call(w.env, "POST", "/v1/assistants/credentials", { token: w.ann.token, body: { name: "Desk bot", kind: "scheduled", steps: ["analysis", "digest"] } });
    expect(bot.status).toBe(201);
    const key = await makeKey(w.env, w.ann, "analyzer");
    const row = async (id: string) => (await db(w.env, "SELECT name, steps FROM assistants WHERE id = ?", id))[0];

    expect(await ask(w, { name: "Helper two" }, "en", helper.assistantId)).toMatchObject({ status: 200, name: "Helper two", wrote: true });
    expect(await ask(w, { name: "Helper three", steps: ["analysis"] }, "zh", helper.assistantId)).toMatchObject({ status: 200, name: "Helper three", wrote: true });
    expect(await row(helper.assistantId)).toEqual({ name: "Helper three", steps: JSON.stringify(["analysis"]) });

    expect(await ask(w, { name: "Desk bot two", steps: ["digest"] }, "en", bot.json.assistant.id)).toMatchObject({ status: 200, name: "Desk bot two", wrote: true });
    expect(await row(bot.json.assistant.id)).toEqual({ name: "Desk bot two", steps: JSON.stringify(["digest"]) });

    expect(await ask(w, { name: "Reader two" }, "en", key.view.assistant_id)).toMatchObject({ status: 200, name: "Reader two", wrote: true });
    expect((await db(w.env, "SELECT name FROM keys WHERE id = ?", key.id))[0].name).toBe("Reader two");

    // The built-in assistant beside them is where it was.
    expect(await listed(w)).toBe(PRODUCT.en);
  });

  it("the dispatch assistant is not reached by a rename, as before", async () => {
    const w = await world();
    const dispatch = (await db(w.env, "SELECT id, name FROM assistants WHERE built_in = 'dispatch'"))[0];
    expect(await ask(w, { name: "Mine" }, "en", dispatch.id)).toMatchObject({ status: 404, code: "not_found", wrote: false });
    expect(await ask(w, { name: dispatch.name }, "en", dispatch.id)).toMatchObject({ status: 404, code: "not_found", wrote: false });
  });
});
