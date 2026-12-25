// core#236: an answer of a conversation about an item, kept as a note. A note is stored for the user to read later,
// so what the core itself words in it is in the language of the account, whatever language the request that keeps
// it names: the note's own title where the item has no title of its own (what kind of item it is, or that its
// content could not be fetched), and the word before the question at the start of its body. Before, both were in
// the language of the request while the title the note remembers of its item was in the account's, so one note
// could be in two languages.
//
// The language of a request is the contract's one rule: `Accept-Language` names zh or en, else the language of the
// account. So the request's and the account's differ only when the request names the other one. Every matrix below
// asks all four (zh, en, a language that is neither, no header), and the two cells where they differ are written
// out by hand as well.
//
// Every credential here is made by the core while the test runs. None is written in this file; every text is made up.
import { createExecutionContext, env as testEnv, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { runMinute } from "../src/cron";
import type { Env } from "../src/env";
import worker from "../src/index";
import { BASE, LLM, call, db, makeEnv, makeKey, modelStub, saveText, signInMine, type Outbound, type Session } from "./helpers";

const LANGS = ["zh", "en"] as const;
type Lang = (typeof LANGS)[number];
/** What a request may name: each of the two, a language that is neither, and no `Accept-Language` at all. */
const NAMED = ["zh", "en", "fr", undefined] as const;
type Named = (typeof NAMED)[number];
/** The language of a request: the one it names, else the account's. */
const asked = (named: Named, account: Lang): Lang => (named === "zh" || named === "en" ? named : account);
const say = (named: Named) => (named === undefined ? "no header" : `${named} named`);
const other = (lang: Lang): Lang => (lang === "zh" ? "en" : "zh");

/** The title the core gives an item that has none of its own: its kind, or that its content could not be fetched. */
const A_TEXT = { zh: "文字", en: "Text" };
const NOT_FETCHED = { zh: "没取到内容", en: "Content could not be fetched" };
const ITS_OWN = "Made-up title of its own";
/** The three titles in one language, in the order `keeper` gives its items. */
const titles = (lang: Lang) => [A_TEXT[lang], NOT_FETCHED[lang], ITS_OWN];
/** The word the core puts before the question at the start of a kept note's body. */
const LABEL = { zh: "问：", en: "Question: " };
const QUESTION = "A made-up question?";
const ANSWER = "A made-up answer.";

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

/** A tool call on the assistant endpoint: what the tool answered. */
async function callTool(env: Env, credential: string, name: string, args: Record<string, unknown>, named: Named) {
  const { status, json } = await send(env, "POST", "/mcp", credential, named, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  expect(json?.result, `${name}: ${status}`).toBeDefined();
  return json.result.structuredContent;
}

/** The answerer of a conversation says this in its first sentence; the three built-in jobs do not. */
const ASK_MARK = "in a reading app.";
const IN_CHINESE = "简体中文";
/**
 * A stand-in for the model, never a real one. The built-in jobs are answered in the language their request names,
 * with made-up words; a question about an item is answered with the same made-up sentence every time.
 */
function model(): Outbound {
  const calls: any[] = [];
  const jobs = modelStub((req) => {
    const zh = JSON.stringify(req).includes(IN_CHINESE);
    const content = req.messages[0].content;
    const input = JSON.parse(typeof content === "string" ? content : content.find((b: any) => b.type === "text").text);
    if (req.system.startsWith("You sort")) return input.items.map((i: any) => ({ item_id: i.item_id }));
    if (req.system.startsWith("You analyse")) {
      return zh
        ? { summary: "一段编造的关于茶的话。", key_fact: "文字，很短", points: ["编造的第一点。", "编造的第二点。"], verdict: "worth_deep_dive" }
        : { summary: "A made-up note about tea.", key_fact: "Text, short", points: ["A made-up first point.", "A made-up second point."], verdict: "worth_deep_dive" };
    }
    return zh ? { summary: "编造的一天，看的都和茶有关。", worth: [], question: "编造的一问：为什么是茶？" } : { summary: "A made-up day about tea.", worth: [], question: "A made-up question: why tea?" };
  }, calls);
  const answers = modelStub(() => ANSWER, calls);
  return (url, init) => (String(init?.body).includes(ASK_MARK) ? answers(url, init) : jobs(url, init));
}
const envWithModel = () => makeEnv({ ...LLM, ASK_RATE_PER_MINUTE: "1000", ASK_PER_USER_PER_DAY: "1000", OUTBOUND: model() });

interface Keeper {
  lang: Lang;
  user: Session;
  /** An analyzer key of the account: it may ask and keep as the user does, through the tools as well. */
  reader: string;
  /** A text with no title, one with no title whose content could not be fetched, and one with a title of its own. */
  ids: string[];
}

/**
 * An account whose built-in assistant has analysed its three items. The one whose content could not be fetched
 * became so after its analysis: there is nothing of it to read, and a question goes on from the analysis alone.
 */
async function keeper(env: Env, lang: Lang, email = `${lang}@example.com`): Promise<Keeper> {
  const user = await signInMine(env, email, lang);
  expect((await db(env, "SELECT lang FROM users WHERE id = ?", user.userId))[0].lang).toBe(lang);
  const text = await saveText(env, user.token, "Made-up words about tea, one.");
  const notFetched = await saveText(env, user.token, "Made-up words about tea, two.");
  const titled = await saveText(env, user.token, "Made-up words about tea, three.", ITS_OWN);
  await db(env, "UPDATE items SET title = '' WHERE id IN (?, ?)", text, notFetched);
  await runMinute(env);
  await db(env, "UPDATE items SET content_unavailable = 1 WHERE id = ?", notFetched);
  expect(await db(env, "SELECT title, content_unavailable FROM items WHERE id IN (?, ?) ORDER BY content_unavailable", text, notFetched)).toEqual([
    { title: "", content_unavailable: 0 },
    { title: "", content_unavailable: 1 },
  ]);
  const reader = await makeKey(env, user, "analyzer", `Made-up reader ${lang}`);
  return { lang, user, reader: reader.key, ids: [text, notFetched, titled] };
}

let turns = 0;
/** One more answered question of the conversation about an item, asked in the account's own language. Answers with its turn. */
async function answered(env: Env, a: Keeper, id: string, question = QUESTION): Promise<string> {
  const turn = `turn-made-up0-${String(++turns).padStart(6, "0")}`;
  const last = (await call(env, "GET", `/v1/items/${id}/thread`, { token: a.user.token })).json.turns.at(-1)?.id ?? null;
  const r = await send(env, "POST", `/v1/items/${id}/thread`, a.user.token, a.lang, { turn_id: turn, after: last, question });
  expect(r.json.turns.at(-1), `asking about ${id}`).toMatchObject({ id: turn, status: "answered" });
  return turn;
}

/** Keeps the answer of one turn as a note, by a device's plain request or by the key's tool. Answers with the conversation as that request got it. */
async function keep(env: Env, a: Keeper, id: string, turn: string, named: Named, how: "device" | "tool") {
  const conversation =
    how === "device"
      ? (await send(env, "POST", `/v1/items/${id}/thread/${turn}`, a.user.token, named, { action: "keep", attempt: 1 })).json
      : await callTool(env, a.reader, "update_item_thread_turn", { id, turn_id: turn, action: "keep", attempt: 1 }, named);
  const noteId = conversation.turns.find((t: any) => t.id === turn)?.note_id as string;
  expect(noteId, `kept by ${how}, ${say(named)}`).toMatch(/^note_/);
  return { conversation, noteId };
}

/** What a note says in the three places the core words: its title, the first line of its body, and the title it remembers of its item. */
const worded = (note: any) => ({ title: note.title, opens: String(note.body).split("\n")[0], item_title: note.origin.item_title });
const read = async (env: Env, a: Keeper, noteId: string, named: Named) => (await send(env, "GET", `/v1/notes/${noteId}`, a.user.token, named)).json;

describe("core#236: a note kept from an answer is in the language of the account, whatever language the request that keeps it names", () => {
  it("the note's own title, where the item has no title of its own: the account's language, kept from a device and by a key's tool, read later in either language", async () => {
    const env = envWithModel();
    for (const lang of LANGS) {
      const a = await keeper(env, lang);
      for (const named of NAMED) {
        for (const [i, id] of a.ids.entries()) {
          const how = i === 0 ? "tool" : "device";
          const turn = await answered(env, a, id);
          const { conversation, noteId } = await keep(env, a, id, turn, named, how);
          const where = `${lang} account, kept with ${say(named)} (${how}), item ${i}`;
          // The answer to the request that keeps is the conversation, read now: its title is in that request's language.
          expect(conversation.title, `${where}, the conversation's title`).toBe(titles(asked(named, lang))[i]);
          // The note is stored: its title is in the account's language, whichever language reads it later.
          for (const later of NAMED) {
            expect((await read(env, a, noteId, later)).title, `${where}, read with ${say(later)}`).toBe(titles(lang)[i]);
          }
          // In the list of the item's notes too, asked for in the other language; and in the row itself.
          const list = (await send(env, "GET", `/v1/notes?item_id=${id}&limit=100`, a.user.token, other(lang))).json.notes;
          expect(list.find((n: any) => n.id === noteId)?.title, `${where}, in the list`).toBe(titles(lang)[i]);
          expect(await db(env, "SELECT title, item_title FROM notes WHERE id = ?", noteId), `${where}, the row`).toEqual([{ title: titles(lang)[i], item_title: titles(lang)[i] }]);
        }
      }
    }
  });

  it("the word before the question at the start of the note's body: the account's language; `question` is the question without it", async () => {
    const env = envWithModel();
    for (const lang of LANGS) {
      const a = await keeper(env, lang);
      for (const named of NAMED) {
        for (const [i, id] of a.ids.entries()) {
          const how = i === 0 ? "tool" : "device";
          const turn = await answered(env, a, id);
          const { noteId } = await keep(env, a, id, turn, named, how);
          const where = `${lang} account, kept with ${say(named)} (${how}), item ${i}`;
          for (const later of NAMED) {
            const note = await read(env, a, noteId, later);
            expect(note.body, `${where}, read with ${say(later)}`).toBe(`> ${LABEL[lang]}${QUESTION}\n\n${ANSWER}`);
            // The question on its own is the first line without the word, in whichever language the word is.
            expect(note.question, `${where}, read with ${say(later)}`).toBe(QUESTION);
            expect(String(note.body).split("\n")[0]).toBe(`> ${LABEL[lang]}${note.question}`);
          }
          // The list gives the start of the body in one line: it opens with the same word.
          const list = (await send(env, "GET", `/v1/notes?item_id=${id}&limit=100`, a.user.token, other(lang))).json.notes;
          const line = list.find((n: any) => n.id === noteId);
          expect(line?.question, `${where}, in the list`).toBe(QUESTION);
          expect(line?.excerpt, `${where}, the excerpt`).toBe(`> ${LABEL[lang]}${QUESTION} ${ANSWER}`);
        }
      }
    }
  });

  it("the two cells where the request and the account differ, written out: one note is in one language", async () => {
    const env = envWithModel();
    // A Chinese account, and the request that keeps names English.
    const zh = await keeper(env, "zh");
    const expectedZh = [
      { title: "文字", opens: "> 问：A made-up question?", item_title: "文字" },
      { title: "没取到内容", opens: "> 问：A made-up question?", item_title: "没取到内容" },
      { title: ITS_OWN, opens: "> 问：A made-up question?", item_title: ITS_OWN },
    ];
    // An English account, and the request that keeps names Chinese.
    const en = await keeper(env, "en");
    const expectedEn = [
      { title: "Text", opens: "> Question: A made-up question?", item_title: "Text" },
      { title: "Content could not be fetched", opens: "> Question: A made-up question?", item_title: "Content could not be fetched" },
      { title: ITS_OWN, opens: "> Question: A made-up question?", item_title: ITS_OWN },
    ];
    for (const [a, named, expected] of [[zh, "en", expectedZh], [en, "zh", expectedEn]] as const) {
      for (const how of ["device", "tool"] as const) {
        const got: unknown[] = [];
        const titlesAnswered: unknown[] = [];
        for (const id of a.ids) {
          const { conversation, noteId } = await keep(env, a, id, await answered(env, a, id), named, how);
          titlesAnswered.push(conversation.title);
          // Read back with the language the request that kept it named: still the account's.
          got.push(worded(await read(env, a, noteId, named)));
        }
        expect(got, `${a.lang} account, kept with ${named} named, ${how}`).toEqual(expected);
        // The same request was answered with the conversation, whose title is in the language it named.
        expect(titlesAnswered, `${a.lang} account, kept with ${named} named, ${how}, the conversation's title`).toEqual(titles(named));
      }
    }
  });

  it("a note stays as it was stored when the account's language changes afterwards; one kept after the change is in the new language", async () => {
    const env = envWithModel();
    for (const lang of LANGS) {
      const a = await keeper(env, lang, `${lang}-then-${other(lang)}@example.com`);
      const [text] = a.ids;
      // Kept while the account is in `lang`, by a request that names the other language.
      const before = await keep(env, a, text, await answered(env, a, text), other(lang), "device");
      const asStored = { title: A_TEXT[lang], opens: `> ${LABEL[lang]}${QUESTION}`, item_title: A_TEXT[lang] };
      expect(worded(await read(env, a, before.noteId, other(lang))), `${lang} account, before the change`).toEqual(asStored);

      expect((await send(env, "PATCH", "/v1/settings", a.user.token, lang, { lang: other(lang) })).status).toBe(200);
      expect((await db(env, "SELECT lang FROM users WHERE id = ?", a.user.userId))[0].lang).toBe(other(lang));

      // The stored note is not rewritten: read with either language named, or none, it is as it was stored.
      for (const later of NAMED) {
        expect(worded(await read(env, a, before.noteId, later)), `${lang} account changed to ${other(lang)}, the earlier note read with ${say(later)}`).toEqual(asStored);
      }
      // One kept now, by a request that names the earlier language, is in the account's language as it is now.
      const turn = await answered(env, { ...a, lang: other(lang) }, text);
      const after = await keep(env, a, text, turn, lang, "device");
      expect(after.noteId).not.toBe(before.noteId);
      expect(worded(await read(env, a, after.noteId, lang)), `${lang} account changed to ${other(lang)}, a note kept after`).toEqual({
        title: A_TEXT[other(lang)],
        opens: `> ${LABEL[other(lang)]}${QUESTION}`,
        item_title: A_TEXT[other(lang)],
      });
    }
  });

  it("keeping the same answer again by a request in the other language is the same note, with the words it was stored with", async () => {
    const env = envWithModel();
    for (const lang of LANGS) {
      const a = await keeper(env, lang);
      const [text] = a.ids;
      const turn = await answered(env, a, text);
      const first = await keep(env, a, text, turn, lang, "device");
      const stored = await db(env, "SELECT * FROM notes WHERE user_id = ?", a.user.userId);
      expect(stored).toHaveLength(1);
      for (const [named, how] of [[other(lang), "device"], [other(lang), "tool"], [undefined, "device"]] as const) {
        const again = (
          how === "device"
            ? (await send(env, "POST", `/v1/items/${text}/thread/${turn}`, a.user.token, named, { action: "keep", attempt: 1 })).json
            : await callTool(env, a.reader, "update_item_thread_turn", { id: text, turn_id: turn, action: "keep", attempt: 1 }, named)
        ).turns.find((t: any) => t.id === turn).note_id;
        expect(again, `${lang} account, kept again with ${say(named)} (${how})`).toBe(first.noteId);
        expect(await db(env, "SELECT * FROM notes WHERE user_id = ?", a.user.userId), `${lang} account, kept again with ${say(named)} (${how})`).toEqual(stored);
      }
    }
  });

  it("what migration 0106 fills in for a note kept on a Chinese account, whose body opens with the Chinese word, is what keep stores now", async () => {
    const env = envWithModel();
    const a = await keeper(env, "zh");
    const [text] = a.ids;
    // Kept by a request that names English: the word is the account's all the same, and that is the one the migration reads here.
    const { noteId } = await keep(env, a, text, await answered(env, a, text, "两分钟的说法\n凭的是哪一段？"), "en", "device");
    const rows = () => db(env, "SELECT * FROM notes ORDER BY id");
    const stored = await rows();
    expect(stored.map((n) => [n.id, n.body.split("\n")[0], n.question])).toEqual([[noteId, "> 问：两分钟的说法 凭的是哪一段？", "两分钟的说法 凭的是哪一段？"]]);
    expect(/^note_[0-9a-f]{64}$/.test(noteId)).toBe(true);
    // As before the migration: no note has a question. Then the statements of the file that fill it in.
    const file = ((testEnv as any).TEST_MIGRATIONS as { name: string; queries: string[] }[]).find((m) => m.name === "0106_note_question.sql")!.queries.join(";\n");
    const filling = file.slice(file.search(/^UPDATE notes$/m)).split(";").map((q) => q.trim()).filter((q) => q.startsWith("UPDATE notes"));
    expect(filling).toHaveLength(2);
    await db(env, "UPDATE notes SET question = NULL");
    for (const q of filling) await db(env, q);
    expect(await rows()).toEqual(stored);
  });
});
