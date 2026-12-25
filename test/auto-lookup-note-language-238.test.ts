// core#238: with an item it is to analyse, an assistant is given what an automatic lookup found about the post
// (`auto_lookup`, core#142): the entries, and beside them two texts of the core's own. Neither text is stored; both
// are worded each time the context is fetched.
//   `point_prefix` is how a point that says something from an entry begins. That point is part of the analysis, so
//   it is in the language the analysis of this item is to be written in: the language of the account when the
//   switch `always_my_language` is on or the item's own language cannot be told, else the language of the item
//   itself. It is the judgement the built-in assistant writes by, so the string given here is the one that
//   assistant begins such a point with. It does not follow the request.
//   `note` says what the entries are and how an analysis may use them. It is read now, by the assistant that asked
//   for the context: it is in the language of that request. Its sentence has a place, `{point_prefix}`, and the
//   core puts in the `point_prefix` it gives beside it: the opening the note names is the string to write,
//   whatever language the note is in. `GET /v1/meta` gives the sentences as written, with the place not filled.
// Before core#238 both were in the language of the account, and each sentence of `note` had its own language's
// opening written into it.
//
// The language of a request is the contract's one rule (`info.description`): `Accept-Language` names zh or en, else
// the language of the account. So "the request's" and "the account's" differ only when the request names the other
// one, and every matrix below asks all four: zh, en, a language that is neither, no header.
//
// Where there is no request at all (the built-in assistant's rounds in the minute job, which call the service
// themselves) `note` is in the language of the account, as before.
//
// Every credential here is made by the core while the test runs. None is written in this file; every text and
// address is made up.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { analyseForUser, dispatchForUser } from "../src/builtin";
import type { Env } from "../src/env";
import worker from "../src/index";
import { actorOf, builtinActor } from "../src/services/accounts";
import { lookupColumn, type LookupItem } from "../src/services/lookup";
import { getContext } from "../src/services/work";
import { BASE, LLM, builtinModel, call, connectAssistant, db, makeEnv, makeKey, saveText, signIn, signInMine, type Connected, type Session } from "./helpers";

const LANGS = ["zh", "en"] as const;
type Lang = (typeof LANGS)[number];
/** What a request may name: each of the two, a language that is neither, and no `Accept-Language` at all. */
const NAMED = ["zh", "en", "fr", undefined] as const;
type Named = (typeof NAMED)[number];
/** The language of a request: the one it names, else the account's. */
const asked = (named: Named, account: Lang): Lang => (named === "zh" || named === "en" ? named : account);
const say = (named: Named) => (named === undefined ? "no header" : `${named} named`);
const other = (lang: Lang): Lang => (lang === "zh" ? "en" : "zh");

/** How a point that says something from an entry begins (`shared_rules.auto_lookup.point_prefix`). */
const PREFIX = { zh: "自动查找（不是视频内容）：", en: "Found automatically (not from the video): " };
/** The place the two sentences of `shared_rules.auto_lookup.assistant_note` leave for it. */
const PLACE = "{point_prefix}";
/** Any place of the contract's kind, `{name}`: none may be handed out with a context. */
const A_PLACE = /\{[a-z_]+\}/;
/** One entry, as the core keeps what the lookup found. */
const ENTRY: LookupItem = {
  kind: "repository",
  title: "A made-up repository",
  url: "https://example.org/made-up/repository",
  source: "made-up",
  reason: "A made-up reason it may be what the post is about.",
  confidence: 0.9,
  summary: "A made-up line on what the repository holds.",
};

/**
 * One request as it is on the wire. `named` is its `Accept-Language`; left out, the request carries none at all
 * (the helper `call` always sends one, so the request is written out here).
 */
async function send(env: Env, method: string, path: string, credential: string, named: Named, body?: unknown) {
  const headers: Record<string, string> = { authorization: `Bearer ${credential}` };
  if (named !== undefined) headers["accept-language"] = named;
  if (body !== undefined) headers["content-type"] = "application/json";
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  const json: any = await res.json().catch(() => null);
  await waitOnExecutionContext(ctx);
  return { status: res.status, json };
}

/** The context of one item for its analysis, as one caller is given it: by a plain request or by the tool. */
async function contextOf(env: Env, credential: string, id: string, named: Named, how: "plain" | "tool") {
  if (how === "tool") {
    const { status, json } = await send(env, "POST", "/mcp", credential, named, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_context", arguments: { id, for: "analysis" } } });
    expect(json?.result, `get_context: ${status}`).toBeDefined();
    expect(json.result.isError, `get_context: ${JSON.stringify(json.result.structuredContent)}`).toBe(false);
    return json.result.structuredContent;
  }
  const r = await send(env, "GET", `/v1/assistant/items/${id}/context?for=analysis`, credential, named);
  expect(r.status, say(named)).toBe(200);
  return r.json;
}

/**
 * The sentences of `note` as the contract has them (`shared_rules.auto_lookup`, read where a client reads them:
 * with the place not filled), and each with an opening put in.
 */
async function words(env: Env) {
  const rules = (await call(env, "GET", "/v1/meta")).json.shared_rules.auto_lookup;
  const note: Record<Lang, string> = rules.assistant_note;
  // The two languages of each are two different texts: otherwise nothing below could tell them apart.
  expect(rules.point_prefix).toEqual(PREFIX);
  expect(note.zh).toContain("自动查找，不是视频内容，也不是帖子正文");
  expect(note.en.startsWith("Found automatically. Not from the video and not the post's own text")).toBe(true);
  expect(note.zh).not.toBe(note.en);
  // Each sentence has the place once, and no other place; neither has an opening written into it.
  for (const lang of LANGS) {
    expect(note[lang].split(PLACE), `${lang} sentence`).toHaveLength(2);
    expect(note[lang].replace(PLACE, ""), `${lang} sentence`).not.toMatch(A_PLACE);
    for (const prefix of Object.values(PREFIX)) expect(note[lang], `${lang} sentence`).not.toContain(prefix);
  }
  /** The sentence in `lang` with the opening of `opening` where the place is. */
  const filled = (lang: Lang, opening: Lang) => note[lang].replace(PLACE, PREFIX[opening]);
  // Filled with its own language's opening a sentence quotes it as it always did.
  expect(filled("zh", "zh")).toContain(`那条要点以「${PREFIX.zh}」开头，并带上那一项的链接`);
  expect(filled("en", "en")).toContain(`that point begins with "${PREFIX.en}" and holds the link of the entry it comes from`);
  return { note, filled };
}

interface Caller {
  who: string;
  credential: string;
  /** The item addressed to this caller for analysis: an assistant is given the context of its own items only. */
  item: string;
}
interface Account {
  lang: Lang;
  user: Session;
  helper: Connected;
  callers: Caller[];
}

/**
 * Every item of the accounts of `account` is written in English and their switch is off: the analysis of each is
 * to be written in English, on the Chinese account as on the English one.
 */
const WRITTEN: Lang = "en";

/** An account in one language, with one item for each of its two assistants; each item has what a lookup found. */
async function account(env: Env, lang: Lang): Promise<Account> {
  const user = await signIn(env, `${lang}@example.com`, lang);
  expect(await db(env, "SELECT lang, always_my_language FROM users WHERE id = ?", user.userId)).toEqual([{ lang, always_my_language: 0 }]);
  // An assistant connected through the allow page, and an analyzer key, which is an assistant of its own.
  const helper = await connectAssistant(env, user, { name: `Made-up helper ${lang}`, kind: "scheduled", steps: ["analysis"] });
  const reader = await makeKey(env, user, "analyzer", `Made-up reader ${lang}`);
  const callers: Caller[] = [];
  for (const [who, credential, assistantId] of [
    ["the helper", helper.access, helper.assistantId],
    ["a key", reader.key, reader.view.assistant_id],
  ] as const) {
    const item = await saveText(env, user.token, `Made-up words about a tool, in ${lang}, for ${who}.`, `Made-up title for ${who}`);
    // What the lookup found, as the core writes it into the item: the entries and nothing else.
    await db(env, "UPDATE items SET auto_lookup = ? WHERE id = ?", lookupColumn({ items: [ENTRY] }), item);
    expect((await call(env, "PATCH", `/v1/items/${item}`, { token: user.token, body: { dispatch_to: assistantId } })).status, who).toBe(200);
    callers.push({ who, credential, item });
  }
  return { lang, user, helper, callers };
}

async function twoAccounts(env: Env): Promise<Account[]> {
  const out: Account[] = [];
  for (const lang of LANGS) out.push(await account(env, lang));
  return out;
}

/** What is kept of the lookup with each item of an account: the column, as it is. */
const kept = async (env: Env, a: Account) => (await db(env, "SELECT auto_lookup FROM items WHERE user_id = ? ORDER BY id", a.user.userId)).map((r: any) => r.auto_lookup);

describe("core#238: beside what an automatic lookup found, `note` is in the language of the request and `point_prefix` in the language the analysis is to be written in", () => {
  it("`note` is in the language of the request: by a plain request and by the tool, for the helper and for a key", async () => {
    const env = makeEnv();
    const { filled } = await words(env);
    for (const a of await twoAccounts(env)) {
      for (const named of NAMED) {
        for (const how of ["plain", "tool"] as const) {
          for (const c of a.callers) {
            const block = (await contextOf(env, c.credential, c.item, named, how)).item.auto_lookup;
            // The sentence of the request's language, with the opening given beside it where the place was.
            expect(block.note, `${a.lang} account, ${say(named)}, ${c.who}, ${how}`).toBe(filled(asked(named, a.lang), WRITTEN));
            // The entries are the same whatever the request names.
            expect(block.items, `${a.lang} account, ${say(named)}, ${c.who}, ${how}`).toEqual([ENTRY]);
          }
        }
      }
    }
  });

  it("`point_prefix` is in the language the analysis is to be written in, whatever the request names: it is not moved along with `note`", async () => {
    const env = makeEnv();
    await words(env);
    for (const a of await twoAccounts(env)) {
      for (const named of NAMED) {
        for (const how of ["plain", "tool"] as const) {
          for (const c of a.callers) {
            const block = (await contextOf(env, c.credential, c.item, named, how)).item.auto_lookup;
            // These items are in English and the switch is off: the English opening, on the Chinese account too.
            expect(block.point_prefix, `${a.lang} account, ${say(named)}, ${c.who}, ${how}`).toBe(PREFIX[WRITTEN]);
          }
        }
      }
    }
  });

  it("the two fields in every cell, as read: `note` by the request, `point_prefix` by the language of the analysis; neither is stored", async () => {
    const env = makeEnv();
    const { filled } = await words(env);
    /** Which language a text is in, or the text itself where it is neither of the two. */
    const langOf = (text: string, texts: Record<Lang, string>) => LANGS.find((l) => texts[l] === text) ?? text;
    const readings: Record<string, Record<string, unknown>> = {};
    const wanted: Record<string, Record<string, unknown>> = {};
    for (const a of await twoAccounts(env)) {
      const before = await kept(env, a);
      expect(before).toEqual(a.callers.map(() => JSON.stringify({ items: [ENTRY] })));
      for (const named of NAMED) {
        const row = `${a.lang} account, ${say(named)}`;
        readings[row] = {};
        wanted[row] = {};
        for (const c of a.callers) {
          for (const how of ["plain", "tool"] as const) {
            const block = (await contextOf(env, c.credential, c.item, named, how)).item.auto_lookup;
            const where = `${c.who}${how === "tool" ? "'s tool" : ""}`;
            // The language of `note` is told by the sentence around the opening it quotes, whichever opening that is.
            readings[row][`note, ${where}`] = langOf(block.note, { zh: filled("zh", WRITTEN), en: filled("en", WRITTEN) });
            readings[row][`point_prefix, ${where}`] = langOf(block.point_prefix, PREFIX);
            wanted[row][`note, ${where}`] = asked(named, a.lang);
            wanted[row][`point_prefix, ${where}`] = WRITTEN;
          }
        }
      }
      // Both texts were worded for each request and none was written down: the items hold the entries alone, as before.
      expect(await kept(env, a)).toEqual(before);
    }
    expect(Object.keys(readings)).toHaveLength(LANGS.length * NAMED.length);
    expect(readings).toEqual(wanted);
  });

  it("with no request at all `note` is in the language of the account, and a caller that passes a language gets `note` in that one; `point_prefix` is the same either way", async () => {
    const env = makeEnv();
    const { filled } = await words(env);
    for (const a of await twoAccounts(env)) {
      const row = (await env.DB.prepare("SELECT * FROM assistants WHERE id = ?").bind(a.helper.assistantId).first<any>())!;
      const actor = actorOf(row);
      const item = a.callers[0].item;
      // As the built-in assistant's rounds call it (builtin.ts): no request, so no language is given.
      expect((await getContext(env, actor, item, "analysis", BASE)).item, `${a.lang} account, no request`).toMatchObject({ auto_lookup: { note: filled(a.lang, WRITTEN), point_prefix: PREFIX[WRITTEN], items: [ENTRY] } });
      // As a request's handler calls it: with the language of that request.
      for (const lang of LANGS) {
        expect((await getContext(env, actor, item, "analysis", BASE, lang)).item, `${a.lang} account, ${lang} passed`).toMatchObject({ auto_lookup: { note: filled(lang, WRITTEN), point_prefix: PREFIX[WRITTEN], items: [ENTRY] } });
      }
    }
  });
});

// ---------------------------------------------------------------- the language the analysis is to be written in

/** What an item is written in: Chinese, English, or too little to tell (fewer than five letters in its title and text together). */
const CONTENTS = ["zh", "en", "untold"] as const;
type Content = (typeof CONTENTS)[number];
const TEXT: Record<Content, { title: string; text: string }> = {
  zh: { title: "编造的标题", text: "这是一段编造的中文内容，讲的是一个排版工具，没有写它叫什么名字。" },
  en: { title: "A made-up title", text: "These are made-up English words about a typesetting tool, which the post does not name." },
  untold: { title: "A1", text: "3.14 × 2 = 6.28" },
};
const SWITCHES = ["off", "on"] as const;
type Switch = (typeof SWITCHES)[number];
/** The contract's rule (`Rules.lang`, `Rules.always_my_language`): the account's when the switch is on or the item's own language cannot be told, else the item's own. */
const written = (sw: Switch, accountLang: Lang, content: Content): Lang => (sw === "on" || content === "untold" ? accountLang : content);

/** An account with the switch as said. */
async function owner(env: Env, lang: Lang, sw: Switch, email: string): Promise<Session> {
  const user = sw === "on" ? await signInMine(env, email, lang) : await signIn(env, email, lang);
  expect(await db(env, "SELECT lang, always_my_language FROM users WHERE id = ?", user.userId)).toEqual([{ lang, always_my_language: sw === "on" ? 1 : 0 }]);
  return user;
}

/** An item written in `content`, with what a lookup found. */
async function post(env: Env, user: Session, content: Content): Promise<string> {
  const id = await saveText(env, user.token, TEXT[content].text, TEXT[content].title);
  await db(env, "UPDATE items SET auto_lookup = ? WHERE id = ?", lookupColumn({ items: [ENTRY] }), id);
  expect(await db(env, "SELECT title, body FROM items WHERE id = ?", id)).toEqual([{ title: TEXT[content].title, body: TEXT[content].text }]);
  return id;
}

describe("core#238: the opening an assistant is given follows the language its analysis is to be written in, and `note` quotes that very string", () => {
  it("every cell of switch x account x what the item is written in x what the request names: `point_prefix`, and `note` with it put in; no place is handed out unfilled", async () => {
    const env = makeEnv();
    const { filled } = await words(env);
    const readings: Record<string, string> = {};
    const wanted: Record<string, string> = {};
    for (const sw of SWITCHES) {
      for (const lang of LANGS) {
        const user = await owner(env, lang, sw, `${sw}-${lang}@example.com`);
        const helper = await connectAssistant(env, user, { name: `Made-up helper ${sw} ${lang}`, kind: "scheduled", steps: ["analysis"] });
        for (const content of CONTENTS) {
          const id = await post(env, user, content);
          expect((await call(env, "PATCH", `/v1/items/${id}`, { token: user.token, body: { dispatch_to: helper.assistantId } })).status).toBe(200);
          const opening = written(sw, lang, content);
          for (const named of NAMED) {
            const where = `switch ${sw}, ${lang} account, item ${content}, ${say(named)}`;
            for (const how of ["plain", "tool"] as const) {
              const block = (await contextOf(env, helper.access, id, named, how)).item.auto_lookup;
              expect(block.point_prefix, `${where}, ${how}`).toBe(PREFIX[opening]);
              expect(block.note, `${where}, ${how}`).toBe(filled(asked(named, lang), opening));
              // The opening `note` names is the string given beside it, character for character, and it names no other.
              expect(block.note.split(block.point_prefix), `${where}, ${how}`).toHaveLength(2);
              expect(block.note, `${where}, ${how}`).not.toContain(PREFIX[other(opening)]);
              expect(block.note, `${where}, ${how}`).not.toMatch(A_PLACE);
              expect(block.note, `${where}, ${how}`).not.toContain(PLACE);
            }
            const block = (await contextOf(env, helper.access, id, named, "plain")).item.auto_lookup;
            readings[where] = `note ${LANGS.find((l) => block.note === filled(l, opening)) ?? "?"}, quotes ${LANGS.find((l) => block.note.includes(PREFIX[l])) ?? "?"}, point_prefix ${LANGS.find((l) => block.point_prefix === PREFIX[l]) ?? "?"}`;
            wanted[where] = `note ${asked(named, lang)}, quotes ${opening}, point_prefix ${opening}`;
          }
        }
      }
    }
    expect(Object.keys(readings)).toHaveLength(SWITCHES.length * LANGS.length * CONTENTS.length * NAMED.length);
    expect(readings).toEqual(wanted);
  });

  it("the cells written out: the request names one language, the analysis is to be in the other, and `note` in the first quotes the opening of the second", async () => {
    const env = makeEnv();
    await words(env);
    const ZH_AROUND = "解读里凡是出自这里的话，只写在要点里，那条要点以「";
    const EN_AROUND = "In an analysis, whatever is taken from here goes only into a point, and that point begins with \"";
    const cells: { sw: Switch; lang: Lang; content: Content; named: Named; note: string; prefix: string }[] = [
      // The account and the request differ; the item is in the request's language, so with the switch off all is in that one.
      { sw: "off", lang: "zh", content: "en", named: "en", note: `${EN_AROUND}${PREFIX.en}" and holds the link`, prefix: PREFIX.en },
      { sw: "off", lang: "en", content: "zh", named: "zh", note: `${ZH_AROUND}${PREFIX.zh}」开头，并带上那一项的链接`, prefix: PREFIX.zh },
      // The same two with the switch on: the analysis is in the account's language, and `note` quotes that opening in the request's sentence.
      { sw: "on", lang: "zh", content: "en", named: "en", note: `${EN_AROUND}${PREFIX.zh}" and holds the link`, prefix: PREFIX.zh },
      { sw: "on", lang: "en", content: "zh", named: "zh", note: `${ZH_AROUND}${PREFIX.en}」开头，并带上那一项的链接`, prefix: PREFIX.en },
      // The request names neither the account's language nor the item's: the account and the item agree, the request is the other.
      { sw: "off", lang: "zh", content: "zh", named: "en", note: `${EN_AROUND}${PREFIX.zh}" and holds the link`, prefix: PREFIX.zh },
      { sw: "off", lang: "en", content: "en", named: "zh", note: `${ZH_AROUND}${PREFIX.en}」开头，并带上那一项的链接`, prefix: PREFIX.en },
      // The account and the request agree, the item is in the other language: the opening is the item's.
      { sw: "off", lang: "zh", content: "en", named: "zh", note: `${ZH_AROUND}${PREFIX.en}」开头，并带上那一项的链接`, prefix: PREFIX.en },
      { sw: "off", lang: "en", content: "zh", named: "en", note: `${EN_AROUND}${PREFIX.zh}" and holds the link`, prefix: PREFIX.zh },
      // An item whose own language cannot be told: the account's opening, whatever the request names.
      { sw: "off", lang: "zh", content: "untold", named: "en", note: `${EN_AROUND}${PREFIX.zh}" and holds the link`, prefix: PREFIX.zh },
      { sw: "off", lang: "en", content: "untold", named: "zh", note: `${ZH_AROUND}${PREFIX.en}」开头，并带上那一项的链接`, prefix: PREFIX.en },
    ];
    for (const [n, cell] of cells.entries()) {
      const user = await owner(env, cell.lang, cell.sw, `cell-${n}@example.com`);
      const helper = await connectAssistant(env, user, { name: `Made-up helper ${n}`, kind: "scheduled", steps: ["analysis"] });
      const id = await post(env, user, cell.content);
      expect((await call(env, "PATCH", `/v1/items/${id}`, { token: user.token, body: { dispatch_to: helper.assistantId } })).status).toBe(200);
      const block = (await contextOf(env, helper.access, id, cell.named, "plain")).item.auto_lookup;
      const where = `cell ${n}: switch ${cell.sw}, ${cell.lang} account, item ${cell.content}, ${say(cell.named)}`;
      expect(block.point_prefix, where).toBe(cell.prefix);
      expect(block.note, where).toContain(cell.note);
    }
  });
});

// ---------------------------------------------------------------- the built-in assistant writes by the same judgement

/** What the stand-in for the model says a lookup's entry is about, in the language it was told to write in. */
const SAID = { zh: "这条帖子讲的可能是一个编造的排版工具。", en: "The post may be about a made-up typesetting tool." };
const OWN = {
  zh: { summary: "一段编造的话，讲一个没有写名字的排版工具。", key_fact: "文字，很短", points: ["编造的第一点，没有写工具的名字。"], verdict: "good_to_know" },
  en: { summary: "Made-up words about a typesetting tool that is not named.", key_fact: "Text, short", points: ["A made-up first point, with no name of the tool."], verdict: "good_to_know" },
};
/** Chinese is named to the model as 简体中文; anything else it is told to write in is written in Latin letters here. */
const toldLang = (input: any): Lang => (input.write_in === "简体中文" ? "zh" : "en");

/** The model's stand-in for the built-in assistants: an analysis in the language it was told, with a sentence on the lookup's entry when one is given. */
const lookupModel = (calls: any[]) =>
  builtinModel(calls, {
    analysis: (input) => {
      const lang = toldLang(input);
      return input.auto_lookup ? { ...OWN[lang], from_lookup: [{ url: ENTRY.url, text: SAID[lang] }] } : OWN[lang];
    },
  });

/**
 * One item, sorted to the built-in assistant and analysed by it. Answers with the block of the context as that
 * assistant's round reads it (no request), the opening of the point it wrote from the lookup, and the language its
 * stand-in model was told to write in.
 */
async function analysedByTheBuiltIn(env: Env, calls: any[], user: Session, id: string, where: string) {
  await dispatchForUser(env, user.userId);
  const builtIn = (await builtinActor(env, user.userId, "worker"))!;
  expect((await db(env, "SELECT dispatch_to FROM items WHERE id = ?", id))[0].dispatch_to, where).toBe(builtIn.assistantId);
  const given = (await getContext(env, builtIn, id, "analysis", BASE)).item.auto_lookup!;
  expect(given.items, where).toEqual([ENTRY]);
  // The built-in assistant analyses the item: one request to the model, told the language to write in.
  const before = calls.length;
  expect(await analyseForUser(env, user.userId, BASE), where).toBe(1);
  const asked = calls.slice(before).filter((c) => c.request.system.startsWith("You analyse"));
  expect(asked, where).toHaveLength(1);
  const content = asked[0].request.messages[0].content;
  const input = JSON.parse(typeof content === "string" ? content : content.find((b: any) => b.type === "text").text);
  expect(input.auto_lookup, where).toEqual([ENTRY]);
  const lang = toldLang(input);
  const points: string[] = (await call(env, "GET", `/v1/items/${id}`, { token: user.token })).json.analysis.points;
  // The point that draws on the lookup is the last: an opening, what the model said of the entry, the entry's address.
  const wrote = LANGS.map((l) => PREFIX[l]).find((prefix) => points.at(-1)!.startsWith(prefix)) ?? "neither";
  expect(points, where).toEqual([OWN[lang].points[0], `${wrote}${SAID[lang]} ${ENTRY.url}`]);
  return { given, wrote, lang };
}

describe("core#238: the opening the context gives and the opening the built-in assistant writes are one string", () => {
  it("switch off and on, a Chinese account with an English item and an English account with a Chinese one; an item whose language cannot be told; and the cells where all agree", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: lookupModel(calls) });
    const { filled } = await words(env);
    const cells: { sw: Switch; lang: Lang; content: Content }[] = [
      // The four cells of the ruling.
      { sw: "off", lang: "zh", content: "en" },
      { sw: "off", lang: "en", content: "zh" },
      { sw: "on", lang: "zh", content: "en" },
      { sw: "on", lang: "en", content: "zh" },
      // The item's own language cannot be told: the account's.
      { sw: "off", lang: "zh", content: "untold" },
      { sw: "off", lang: "en", content: "untold" },
      // The account and the item agree: as it always was.
      { sw: "off", lang: "zh", content: "zh" },
      { sw: "off", lang: "en", content: "en" },
    ];
    const readings: Record<string, Record<string, string>> = {};
    const wanted: Record<string, Record<string, string>> = {};
    const which = (prefix: string) => LANGS.find((l) => PREFIX[l] === prefix) ?? prefix;
    for (const [n, cell] of cells.entries()) {
      const where = `switch ${cell.sw}, ${cell.lang} account, item ${cell.content}`;
      const user = await owner(env, cell.lang, cell.sw, `built-in-${n}@example.com`);
      const id = await post(env, user, cell.content);
      const { given, wrote, lang } = await analysedByTheBuiltIn(env, calls, user, id, where);
      // One string: the opening the context gave, and the opening of the point the built-in assistant wrote.
      expect(wrote, where).toBe(given.point_prefix);
      // The context as a request in each language would get it: the same opening, and `note` in that language naming it.
      const builtIn = (await builtinActor(env, user.userId, "worker"))!;
      for (const passed of LANGS) {
        const asRequest = (await getContext(env, builtIn, id, "analysis", BASE, passed)).item.auto_lookup!;
        expect(asRequest.point_prefix, `${where}, ${passed} passed`).toBe(given.point_prefix);
        expect(asRequest.note, `${where}, ${passed} passed`).toBe(filled(passed, written(cell.sw, cell.lang, cell.content)));
      }
      expect(given.note, where).toBe(filled(cell.lang, written(cell.sw, cell.lang, cell.content)));
      readings[where] = { "the analysis is written in": lang, "point_prefix in the context": which(given.point_prefix), "the opening the built-in assistant wrote": which(wrote) };
      const want = written(cell.sw, cell.lang, cell.content);
      wanted[where] = { "the analysis is written in": want, "point_prefix in the context": want, "the opening the built-in assistant wrote": want };
    }
    expect(readings).toEqual(wanted);
  });

  it("an item with no title of its own and too few letters of its own to tell: the context judges from the very words the built-in assistant does, whatever the request names", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: lookupModel(calls) });
    await words(env);
    // The title such an item is given (in the language of the account, where there is no request) is among the words
    // the built-in assistant judges from. A request that names the other language is given the other title, and the
    // judgement must not move with it: it is made from what the built-in assistant sees.
    const cells: { lang: Lang; text: string }[] = [
      { lang: "zh", text: "Hi yo" },
      { lang: "en", text: "你好吗" },
    ];
    for (const [n, cell] of cells.entries()) {
      const where = `${cell.lang} account, an untitled item that says ${JSON.stringify(cell.text)}`;
      const user = await owner(env, cell.lang, "off", `untitled-${n}@example.com`);
      const id = await saveText(env, user.token, cell.text);
      await db(env, "UPDATE items SET title = '', auto_lookup = ? WHERE id = ?", lookupColumn({ items: [ENTRY] }), id);
      const { given, wrote } = await analysedByTheBuiltIn(env, calls, user, id, where);
      expect(wrote, where).toBe(given.point_prefix);
      const builtIn = (await builtinActor(env, user.userId, "worker"))!;
      for (const passed of LANGS) {
        const asRequest = (await getContext(env, builtIn, id, "analysis", BASE, passed)).item;
        // The title is worded for the request; the opening is not.
        expect(asRequest.title, `${where}, ${passed} passed`).toBe({ zh: "文字", en: "Text" }[passed]);
        expect(asRequest.auto_lookup!.point_prefix, `${where}, ${passed} passed`).toBe(wrote);
        expect(asRequest.auto_lookup!.note.split(wrote), `${where}, ${passed} passed`).toHaveLength(2);
      }
    }
  });
});

// ---------------------------------------------------------------- the language is told by what was recognized from the video (core#244)

/**
 * An item whose own title and text cannot tell a language: two letters between them, fewer than five. The title is
 * the item's own, so the core gives it none of its wording: a title the core gives is among the words that are
 * judged from, and its letters would count here (core#243).
 */
const BARE = { title: "A1", text: "B2 = 6.28" };
/** What was recognized from the sound of such an item's video, in each language. Made up. */
const SPOKEN: Record<Lang, string> = {
  zh: "这是一段编造的话，是从视频的声音里识别出来的，讲的是一个排版工具，没有说它叫什么名字。",
  en: "These are made-up words recognized from the sound of a video, about a typesetting tool that the video does not name.",
};
/** What the model's stand-in was last given to analyse. */
const lastGiven = (calls: any[]) => {
  const content = calls.filter((c) => c.request.system.startsWith("You analyse")).at(-1)!.request.messages[0].content;
  return JSON.parse(typeof content === "string" ? content : content.find((b: any) => b.type === "text").text);
};

describe("core#244: where the language of an item is told only by what was recognized from its video, the opening the context gives and the opening the built-in assistant writes are one string, the one of that language", () => {
  // In each cell the recognized words are in the language the account is not. Judged without them the item cannot be
  // told and the opening is the account's: the other string. So a side that leaves them out gives another string
  // than the side that does not.
  const cells: { lang: Lang; spoken: Lang }[] = [
    { lang: "zh", spoken: "en" },
    { lang: "en", spoken: "zh" },
  ];
  for (const cell of cells) {
    it(`a ${cell.lang} account, an item of two letters of its own, recognized words in ${cell.spoken}: \`point_prefix\`, the opening \`note\` names and the opening the built-in assistant wrote are the ${cell.spoken} one; with the recognized words taken away the item is given the account's`, async () => {
      const calls: any[] = [];
      const env = makeEnv({ ...LLM, OUTBOUND: lookupModel(calls) });
      const { filled } = await words(env);
      const where = `${cell.lang} account, recognized words in ${cell.spoken}`;
      const user = await owner(env, cell.lang, "off", `spoken-${cell.lang}@example.com`);
      const id = await saveText(env, user.token, BARE.text, BARE.title);
      await db(env, "UPDATE items SET recognized_text = ?, auto_lookup = ? WHERE id = ?", SPOKEN[cell.spoken], lookupColumn({ items: [ENTRY] }), id);
      expect(await db(env, "SELECT title, body, recognized_text FROM items WHERE id = ?", id), where).toEqual([{ title: BARE.title, body: BARE.text, recognized_text: SPOKEN[cell.spoken] }]);

      const { given, wrote, lang } = await analysedByTheBuiltIn(env, calls, user, id, where);
      // The built-in assistant had the item's own title and text and, apart from them, the recognized words.
      expect(lastGiven(calls), where).toMatchObject({ title: BARE.title, content: BARE.text, recognized_text: SPOKEN[cell.spoken] });
      // It was told to write in the language of the recognized words, and began its point from the lookup with that language's opening.
      expect(lang, where).toBe(cell.spoken);
      expect(wrote, where).toBe(PREFIX[cell.spoken]);
      // One string: the opening the context gave is the one the built-in assistant wrote, and it is not the account's.
      expect(given.point_prefix, where).toBe(wrote);
      expect(given.point_prefix, where).not.toBe(PREFIX[cell.lang]);
      // `note` (no request here: the account's sentence) names that very string, once, and not the other.
      expect(given.note, where).toBe(filled(cell.lang, cell.spoken));
      expect(given.note.split(wrote), where).toHaveLength(2);
      expect(given.note, where).not.toContain(PREFIX[cell.lang]);

      // The context as a request in each language would get it: the title is the item's own in both, the opening
      // is the same string, and `note` in the request's language names it.
      const builtIn = (await builtinActor(env, user.userId, "worker"))!;
      for (const passed of LANGS) {
        const asRequest = (await getContext(env, builtIn, id, "analysis", BASE, passed)).item;
        expect(asRequest, `${where}, ${passed} passed`).toMatchObject({ title: BARE.title, body: BARE.text, recognized_text: SPOKEN[cell.spoken] });
        expect(asRequest.auto_lookup!.point_prefix, `${where}, ${passed} passed`).toBe(wrote);
        expect(asRequest.auto_lookup!.note, `${where}, ${passed} passed`).toBe(filled(passed, cell.spoken));
        expect(asRequest.auto_lookup!.note.split(wrote), `${where}, ${passed} passed`).toHaveLength(2);
        expect(asRequest.auto_lookup!.note, `${where}, ${passed} passed`).not.toContain(PREFIX[cell.lang]);
      }

      // It is the recognized words that tell the language: the same item without them cannot be told, and the
      // context gives it the account's opening.
      await db(env, "UPDATE items SET recognized_text = NULL WHERE id = ?", id);
      const without = (await getContext(env, builtIn, id, "analysis", BASE)).item;
      expect(without, where).toMatchObject({ title: BARE.title, body: BARE.text, recognized_text: null });
      expect(without.auto_lookup, where).toMatchObject({ point_prefix: PREFIX[cell.lang], note: filled(cell.lang, cell.lang), items: [ENTRY] });
    });
  }
});
