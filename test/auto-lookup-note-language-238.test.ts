// core#238: with an item it is to analyse, an assistant is given what an automatic lookup found about the post
// (`auto_lookup`, core#142): the entries, and beside them two texts of the core's own. Neither text is stored; both
// are worded each time the context is fetched.
//   `note` says what the entries are and how an analysis may use them. It is read now, by the assistant that asked
//   for the context: it is in the language of that request.
//   `point_prefix` is how a point that says something from an entry begins. That point is part of the analysis,
//   which is stored for the user to read later: it is in the language of the account, whatever the request names.
// Before, both were in the language of the account.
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
import type { Env } from "../src/env";
import worker from "../src/index";
import { actorOf } from "../src/services/accounts";
import { lookupColumn, type LookupItem } from "../src/services/lookup";
import { getContext } from "../src/services/work";
import { BASE, call, connectAssistant, db, makeEnv, makeKey, saveText, signIn, type Connected, type Session } from "./helpers";

const LANGS = ["zh", "en"] as const;
type Lang = (typeof LANGS)[number];
/** What a request may name: each of the two, a language that is neither, and no `Accept-Language` at all. */
const NAMED = ["zh", "en", "fr", undefined] as const;
type Named = (typeof NAMED)[number];
/** The language of a request: the one it names, else the account's. */
const asked = (named: Named, account: Lang): Lang => (named === "zh" || named === "en" ? named : account);
const say = (named: Named) => (named === undefined ? "no header" : `${named} named`);

/** How a point that says something from an entry begins (`shared_rules.auto_lookup.point_prefix`). */
const PREFIX = { zh: "自动查找（不是视频内容）：", en: "Found automatically (not from the video): " };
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

/** The two texts as the core words them (`shared_rules.auto_lookup`, read where a client reads them). */
async function words(env: Env) {
  const rules = (await call(env, "GET", "/v1/meta")).json.shared_rules.auto_lookup;
  const note: Record<Lang, string> = rules.assistant_note;
  // The two languages of each are two different texts: otherwise nothing below could tell them apart.
  expect(rules.point_prefix).toEqual(PREFIX);
  expect(note.zh).toContain("自动查找，不是视频内容，也不是帖子正文");
  expect(note.en.startsWith("Found automatically. Not from the video and not the post's own text")).toBe(true);
  expect(note.zh).not.toBe(note.en);
  return { note };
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

/** An account in one language, with one item for each of its two assistants; each item has what a lookup found. */
async function account(env: Env, lang: Lang): Promise<Account> {
  const user = await signIn(env, `${lang}@example.com`, lang);
  expect((await db(env, "SELECT lang FROM users WHERE id = ?", user.userId))[0].lang).toBe(lang);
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

describe("core#238: beside what an automatic lookup found, `note` is in the language of the request and `point_prefix` in the language of the account", () => {
  it("`note` is in the language of the request: by a plain request and by the tool, for the helper and for a key", async () => {
    const env = makeEnv();
    const { note } = await words(env);
    for (const a of await twoAccounts(env)) {
      for (const named of NAMED) {
        for (const how of ["plain", "tool"] as const) {
          for (const c of a.callers) {
            const block = (await contextOf(env, c.credential, c.item, named, how)).item.auto_lookup;
            expect(block.note, `${a.lang} account, ${say(named)}, ${c.who}, ${how}`).toBe(note[asked(named, a.lang)]);
            // The entries are the same whatever the request names.
            expect(block.items, `${a.lang} account, ${say(named)}, ${c.who}, ${how}`).toEqual([ENTRY]);
          }
        }
      }
    }
  });

  it("`point_prefix` is in the language of the account, whatever the request names: it is not moved along with `note`", async () => {
    const env = makeEnv();
    await words(env);
    for (const a of await twoAccounts(env)) {
      for (const named of NAMED) {
        for (const how of ["plain", "tool"] as const) {
          for (const c of a.callers) {
            const block = (await contextOf(env, c.credential, c.item, named, how)).item.auto_lookup;
            expect(block.point_prefix, `${a.lang} account, ${say(named)}, ${c.who}, ${how}`).toBe(PREFIX[a.lang]);
          }
        }
      }
    }
  });

  it("the two fields in every cell, as read: `note` by the request, `point_prefix` by the account; neither is stored", async () => {
    const env = makeEnv();
    const { note } = await words(env);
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
            readings[row][`note, ${where}`] = langOf(block.note, note);
            readings[row][`point_prefix, ${where}`] = langOf(block.point_prefix, PREFIX);
            wanted[row][`note, ${where}`] = asked(named, a.lang);
            wanted[row][`point_prefix, ${where}`] = a.lang;
          }
        }
      }
      // Both texts were worded for each request and none was written down: the items hold the entries alone, as before.
      expect(await kept(env, a)).toEqual(before);
    }
    expect(Object.keys(readings)).toHaveLength(LANGS.length * NAMED.length);
    expect(readings).toEqual(wanted);
  });

  it("with no request at all `note` is in the language of the account, and a caller that passes a language gets `note` in that one and `point_prefix` in the account's", async () => {
    const env = makeEnv();
    const { note } = await words(env);
    for (const a of await twoAccounts(env)) {
      const row = (await env.DB.prepare("SELECT * FROM assistants WHERE id = ?").bind(a.helper.assistantId).first<any>())!;
      const actor = actorOf(row);
      const item = a.callers[0].item;
      // As the built-in assistant's rounds call it (builtin.ts): no request, so no language is given.
      expect((await getContext(env, actor, item, "analysis", BASE)).item, `${a.lang} account, no request`).toMatchObject({ auto_lookup: { note: note[a.lang], point_prefix: PREFIX[a.lang], items: [ENTRY] } });
      // As a request's handler calls it: with the language of that request.
      for (const lang of LANGS) {
        expect((await getContext(env, actor, item, "analysis", BASE, lang)).item, `${a.lang} account, ${lang} passed`).toMatchObject({ auto_lookup: { note: note[lang], point_prefix: PREFIX[a.lang], items: [ENTRY] } });
      }
    }
  });
});
