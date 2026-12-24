// core#232: the language of the title the core gives an item that has none of its own (what kind of item it is, or
// that its content could not be fetched). The rule is who reads those words. Handed back on the spot to whoever sent
// the request: the language of that request. Stored for the user to read later, or made where there is no request
// (the built-in assistant's rounds in the minute job): the language of the account. Before, each place below took
// the account's language whatever the request named.
//
// The language of a request is the contract's one rule (`info.description`; core#226, core#229): `Accept-Language`
// names zh or en, else the language of the account. So "the request's" and "the account's" differ only when the
// request names the other one, and every matrix below asks all four: zh, en, a language that is neither, no header.
//
// Every credential here is made by the core while the test runs. None is written in this file; every text is made up.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { dispatchForUser } from "../src/builtin";
import { advance } from "../src/clock";
import { runMinute } from "../src/cron";
import type { Env } from "../src/env";
import worker from "../src/index";
import { builtinActor } from "../src/services/accounts";
import { claimWork, releaseClaim } from "../src/services/work";
import { BASE, HOUR_MS, LLM, analysis, call, connectAssistant, coreTriage, db, idem, makeEnv, makeKey, modelStub, refresh, saveText, signIn, signInMine, type Connected, type Outbound, type Session } from "./helpers";

const LANGS = ["zh", "en"] as const;
type Lang = (typeof LANGS)[number];
/** What a request may name: each of the two, a language that is neither, and no `Accept-Language` at all. */
const NAMED = ["zh", "en", "fr", undefined] as const;
type Named = (typeof NAMED)[number];
/** The language of a request: the one it names, else the account's. */
const asked = (named: Named, account: Lang): Lang => (named === "zh" || named === "en" ? named : account);
const say = (named: Named) => (named === undefined ? "no header" : `${named} named`);

/** The title the core gives an item that has none of its own: its kind, or that its content could not be fetched. */
const A_TEXT = { zh: "文字", en: "Text" };
const NOT_FETCHED = { zh: "没取到内容", en: "Content could not be fetched" };
const ITS_OWN = "Made-up title of its own";
/** The three titles in one language, in the order `three` gives its items. */
const titles = (lang: Lang) => [A_TEXT[lang], NOT_FETCHED[lang], ITS_OWN];
/** What a user sends to a chat assistant to start a deep dive: a sentence around the item's title. */
const OPENING = { zh: (title: string) => `深挖这一条：${title}`, en: (title: string) => `Deep dive into this item: ${title}` };
const openings = (lang: Lang) => titles(lang).map(OPENING[lang]);
const other = (lang: Lang): Lang => (lang === "zh" ? "en" : "zh");

/**
 * One request as it is on the wire. `named` is its `Accept-Language`; left out, the request carries none at all
 * (the helper `call` always sends one, so the request is written out here).
 */
async function send(env: Env, method: string, path: string, credential: string, named: Named, body?: unknown, idemKey?: string) {
  const headers: Record<string, string> = { authorization: `Bearer ${credential}` };
  if (named !== undefined) headers["accept-language"] = named;
  if (body !== undefined) headers["content-type"] = "application/json";
  if (idemKey) headers["idempotency-key"] = idemKey;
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
  return { status: json.result._meta?.status as number | undefined, isError: json.result.isError as boolean, data: json.result.structuredContent };
}

interface Account {
  lang: Lang;
  user: Session;
  /** An assistant connected through the allow page: the account's default for analysis, the digest and the deep read. */
  helper: Connected;
  /** An analyzer key, which is an assistant of its own with the same four steps and none of the roles. */
  reader: string;
}

async function account(env: Env, lang: Lang): Promise<Account> {
  const user = await signIn(env, `${lang}@example.com`, lang);
  expect((await db(env, "SELECT lang FROM users WHERE id = ?", user.userId))[0].lang).toBe(lang);
  const steps = ["analysis", "digest", "deep_read", "deep_dive"];
  const helper = await connectAssistant(env, user, { name: `Made-up helper ${lang}`, kind: "scheduled", steps });
  const roles = Object.fromEntries(steps.map((s) => [s, helper.assistantId]));
  expect((await call(env, "PATCH", "/v1/settings", { token: user.token, body: { roles } })).status).toBe(200);
  const reader = await makeKey(env, user, "analyzer", `Made-up reader ${lang}`);
  return { lang, user, helper, reader: reader.key };
}

/**
 * Three items of one made-up site: a text with no title, one with no title whose content could not be fetched, and
 * one with a title of its own. Of one site, so that each is among what goes out with the other two.
 */
async function three(env: Env, user: Session, about: string): Promise<string[]> {
  const text = await saveText(env, user.token, `Made-up words about ${about}, one.`);
  const notFetched = await saveText(env, user.token, `Made-up words about ${about}, two.`);
  const titled = await saveText(env, user.token, `Made-up words about ${about}, three.`, ITS_OWN);
  await db(env, "UPDATE items SET title = '' WHERE id IN (?, ?)", text, notFetched);
  await db(env, "UPDATE items SET content_unavailable = 1 WHERE id = ?", notFetched);
  await db(env, "UPDATE items SET site = ? WHERE id IN (?, ?, ?)", `${about}.example`, text, notFetched, titled);
  return [text, notFetched, titled];
}

/** Both accounts, each with its three items sorted by the core (so that they wait for the helper's analysis). */
async function twoAccounts(env: Env, about = "tea"): Promise<{ a: Account; ids: string[] }[]> {
  const out: { a: Account; ids: string[] }[] = [];
  for (const lang of LANGS) {
    const a = await account(env, lang);
    out.push({ a, ids: await three(env, a.user, `${about}-${lang}`) });
  }
  await coreTriage(env);
  return out;
}

const queue = async (env: Env, user: Session, ids: string[]) => {
  for (const id of ids) expect((await call(env, "PUT", `/v1/deep-read-queue/${id}`, { token: user.token })).status).toBe(200);
};

/** The helper analyses everything that waits for it. An item whose content could not be fetched is handed back as that. */
async function analyse(env: Env, a: Account) {
  const c = await send(env, "POST", "/v1/assistant/claims", a.helper.access, "en", { kind: "analysis" });
  expect(c.status).toBe(200);
  const notFetched = new Set((await db(env, "SELECT id FROM items WHERE content_unavailable = 1")).map((r) => r.id));
  const results = c.json.work.map((w: any) => (notFetched.has(w.ref) ? { kind: "analysis", item_id: w.ref, unavailable: true, summary: "" } : analysis(w.ref)));
  const r = await send(env, "POST", `/v1/assistant/claims/${c.json.claim_id}/submit`, a.helper.access, "en", { results }, idem());
  expect(r.status).toBe(200);
  expect(r.json.outcomes.every((o: any) => o.accepted)).toBe(true);
}

describe("core#232: an assistant's request is answered with titles in the language of that request", () => {
  it("claiming work, for analysis and for a deep read: by a plain request and by the tool", async () => {
    const env = makeEnv();
    const both = await twoAccounts(env);
    /** One claim, read and given back, so that the same pieces can be claimed again under another language. */
    const claimed = async (a: Account, ids: string[], kind: string, named: Named, how: "plain" | "tool") => {
      const data =
        how === "plain"
          ? (await send(env, "POST", "/v1/assistant/claims", a.helper.access, named, { kind })).json
          : (await callTool(env, a.helper.access, "claim_work", { kind }, named)).data;
      expect(data.claim_id, `${kind} ${how}`).toBeTruthy();
      expect((await send(env, "DELETE", `/v1/assistant/claims/${data.claim_id}`, a.helper.access, named)).status).toBe(204);
      return ids.map((id) => data.work.find((w: any) => w.ref === id)?.title);
    };
    for (const { a, ids } of both) {
      for (const named of NAMED) {
        for (const how of ["plain", "tool"] as const) {
          expect(await claimed(a, ids, "analysis", named, how), `${a.lang} account, ${say(named)}, analysis, ${how}`).toEqual(titles(asked(named, a.lang)));
        }
      }
      await queue(env, a.user, ids);
      for (const named of NAMED) {
        for (const how of ["plain", "tool"] as const) {
          expect(await claimed(a, ids, "deep_read", named, how), `${a.lang} account, ${say(named)}, deep read, ${how}`).toEqual(titles(asked(named, a.lang)));
        }
      }
    }
  });

  it("the context of one item, its own title and the titles of what goes out with it: for analysis, a deep read and a deep dive", async () => {
    const env = makeEnv();
    const both = await twoAccounts(env);
    /** What one caller is told of each of the three items: its title, and the titles of the other two beside it. */
    const told = async (credential: string, ids: string[], purpose: string, named: Named, how: "plain" | "tool") => {
      const own: unknown[] = [];
      const beside: unknown[] = [];
      for (const id of ids) {
        const data =
          how === "plain"
            ? (await send(env, "GET", `/v1/assistant/items/${id}/context?for=${purpose}`, credential, named)).json
            : (await callTool(env, credential, "get_context", { id, for: purpose }, named)).data;
        own.push(data?.item?.title);
        const others = (data?.related ?? []).filter((r: any) => r.kind === "item");
        beside.push(ids.filter((other) => other !== id).map((other) => others.find((r: any) => r.ref === other)?.title));
      }
      return { own, beside };
    };
    const expected = (lang: Lang) => ({ own: titles(lang), beside: [0, 1, 2].map((i) => titles(lang).filter((_, j) => j !== i)) });
    for (const { a, ids } of both) {
      await queue(env, a.user, ids);
      for (const named of NAMED) {
        for (const purpose of ["analysis", "deep_read", "deep_dive"]) {
          for (const how of ["plain", "tool"] as const) {
            expect(await told(a.helper.access, ids, purpose, named, how), `${a.lang} account, ${say(named)}, ${purpose}, ${how}`).toEqual(expected(asked(named, a.lang)));
          }
        }
        // A key is an assistant of its own: it holds none of the roles, and may fetch what a deep dive needs.
        for (const how of ["plain", "tool"] as const) {
          expect(await told(a.reader, ids, "deep_dive", named, how), `${a.lang} account, ${say(named)}, a key, ${how}`).toEqual(expected(asked(named, a.lang)));
        }
      }
    }
  });

  it("the context of a day's digest: the title of each item it covers", async () => {
    const env = makeEnv();
    const both = await twoAccounts(env);
    for (const { a } of both) await analyse(env, a);
    advance(9 * HOUR_MS); // past 21:00: the day's digest is due
    for (const { a, ids } of both) {
      await refresh(env, a.helper);
      for (const named of NAMED) {
        const plain = await send(env, "GET", "/v1/assistant/digests/latest/context", a.helper.access, named);
        expect(plain.status).toBe(200);
        const byTool = await callTool(env, a.helper.access, "get_digest_context", { day: "latest" }, named);
        expect(byTool.isError).toBe(false);
        for (const [how, data] of [["plain", plain.json], ["tool", byTool.data]] as const) {
          expect(ids.map((id) => data.analyses.find((x: any) => x.item_id === id)?.title), `${a.lang} account, ${say(named)}, ${how}`).toEqual(titles(asked(named, a.lang)));
        }
      }
    }
  });

  it("what could be dug into: the titles of the candidates from the queue, from the latest digest and from today's analyses", async () => {
    const env = makeEnv();
    const both = await twoAccounts(env, "digest");
    // The first three are analysed and the day's digest names them all as worth a look.
    for (const { a } of both) await analyse(env, a);
    advance(9 * HOUR_MS);
    for (const { a, ids } of both) {
      await refresh(env, a.helper);
      const c = await send(env, "POST", "/v1/assistant/claims", a.helper.access, "en", { kind: "digest" });
      expect(c.json.work).toHaveLength(1);
      const digest = { kind: "digest", day: c.json.work[0].ref, summary: "A made-up day.", question: "Why?", worth: ids.map((id) => ({ item_id: id, line: "A made-up line." })) };
      const r = await send(env, "POST", `/v1/assistant/claims/${c.json.claim_id}/submit`, a.helper.access, "en", { results: [digest] }, idem());
      expect(r.json.outcomes).toEqual([{ ref: digest.day, accepted: true }]);
    }
    // Three more are analysed after it (today's), and three more wait in the queue.
    const all: { a: Account; fromDigest: string[]; today: string[]; queued: string[] }[] = [];
    for (const { a, ids } of both) {
      const today = await three(env, a.user, `today-${a.lang}`);
      const queued = await three(env, a.user, `queue-${a.lang}`);
      all.push({ a, fromDigest: ids, today, queued });
    }
    await coreTriage(env);
    for (const { a, queued } of all) {
      await analyse(env, a);
      await queue(env, a.user, queued);
    }

    for (const { a, fromDigest, today, queued } of all) {
      // Of today's three, the one whose content could not be fetched has no analysis to go on and is no candidate.
      const [todayText, todayNotFetched, todayTitled] = today;
      const ids = [...queued, ...fromDigest, todayText, todayTitled];
      const from = [...queued.map(() => "queue"), ...fromDigest.map(() => "digest"), "today", "today"];
      for (const named of NAMED) {
        const lang = asked(named, a.lang);
        const answers = [
          ["the helper, plain", (await send(env, "GET", "/v1/assistant/deep-dive-candidates", a.helper.access, named)).json],
          ["the helper's tool", (await callTool(env, a.helper.access, "list_deep_dive_candidates", {}, named)).data],
          ["a key, plain", (await send(env, "GET", "/v1/assistant/deep-dive-candidates", a.reader, named)).json],
          ["a key's tool", (await callTool(env, a.reader, "list_deep_dive_candidates", {}, named)).data],
        ] as const;
        for (const [who, data] of answers) {
          const found = ids.map((id) => data.candidates.find((c: any) => c.item_id === id));
          expect(found.map((c: any) => c?.from), `${a.lang} account, ${say(named)}, ${who}`).toEqual(from);
          expect(found.map((c: any) => c?.title), `${a.lang} account, ${say(named)}, ${who}`).toEqual([...titles(lang), ...titles(lang), A_TEXT[lang], ITS_OWN]);
          expect(data.candidates.some((c: any) => c.item_id === todayNotFetched)).toBe(false);
        }
        // `q` is matched against the title the answer carries, so it finds an untitled text by the word of that language only.
        for (const word of LANGS) {
          const hit = await send(env, "GET", `/v1/assistant/deep-dive-candidates?q=${encodeURIComponent(A_TEXT[word])}`, a.helper.access, named);
          const want = word === lang ? [queued[0], fromDigest[0], todayText] : [];
          expect(hit.json.candidates.map((c: any) => c.item_id).sort(), `${a.lang} account, ${say(named)}, q=${A_TEXT[word]}`).toEqual([...want].sort());
        }
      }
    }
  });
});

/** The answerer of a conversation says this in its first sentence; the three built-in jobs do not. */
const ASK_MARK = "in a reading app.";
const IN_CHINESE = "简体中文";
/**
 * A stand-in for the model, never a real one. The three built-in jobs are answered in the language their request
 * names, with made-up words; a question about an item is answered with `answer`. Every request is kept in `calls`.
 */
function model(calls: any[], answer: () => string | Response = () => "A made-up answer."): Outbound {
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
  return async (url, init) => {
    if (!String(init?.body).includes(ASK_MARK)) return jobs(url, init);
    const said = answer();
    if (typeof said === "string") return modelStub(() => said, calls)(url, init);
    calls.push({ url, request: JSON.parse(String(init?.body)) });
    return said;
  };
}
const asks = (calls: any[]) => calls.filter((c) => c.request.system.includes(ASK_MARK));
const jobsOf = (calls: any[], start: string) => calls.filter((c) => c.request.system.startsWith(start));
const inputOf = (c: any) => {
  const content = c.request.messages[0].content;
  return JSON.parse(typeof content === "string" ? content : content.find((b: any) => b.type === "text").text);
};
/** The title of the item as the model was given it with a question. */
const askedAbout = (calls: any[]) => inputOf(asks(calls).at(-1)).context.item.title;
let turns = 0;
const turnId = () => `turn-made-up0-${String(++turns).padStart(6, "0")}`;

describe("core#232: a question about an item names the item to the model in the language of the request that asks", () => {
  /**
   * An account whose built-in assistant has analysed its three items. The one whose content could not be fetched
   * became so after its analysis: there is nothing of it to read, and a question goes on from the analysis alone.
   */
  async function asker(env: Env, lang: Lang) {
    const user = await signInMine(env, `${lang}@example.com`, lang);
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
    return { user, reader: reader.key, ids: [text, notFetched, titled] };
  }
  const last = async (env: Env, token: string, id: string) => (await call(env, "GET", `/v1/items/${id}/thread`, { token })).json.turns.at(-1)?.id ?? null;

  it("a question, from a device, with a key, and by the key's tool: the title the model is given", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, ASK_RATE_PER_MINUTE: "1000", OUTBOUND: model(calls) });
    for (const lang of LANGS) {
      const a = await asker(env, lang);
      for (const named of NAMED) {
        const want = titles(asked(named, lang));
        for (const [i, id] of a.ids.entries()) {
          const before = asks(calls).length;
          const r = await send(env, "POST", `/v1/items/${id}/thread`, a.user.token, named, { turn_id: turnId(), after: await last(env, a.user.token, id), question: "A made-up question?" });
          expect(r.status).toBe(200);
          expect(r.json.turns.at(-1).status).toBe("answered");
          expect(asks(calls)).toHaveLength(before + 1);
          expect(askedAbout(calls), `${lang} account, ${say(named)}, a device, item ${i}`).toBe(want[i]);
          // The answer's own title was in the language of the request before, and still is.
          expect(r.json.title, `${lang} account, ${say(named)}, the answer's title, item ${i}`).toBe(want[i]);
        }
        const id = a.ids[0];
        const plain = await send(env, "POST", `/v1/items/${id}/thread`, a.reader, named, { turn_id: turnId(), after: await last(env, a.user.token, id), question: "A made-up question?" });
        expect(plain.json.turns.at(-1).status).toBe("answered");
        expect(askedAbout(calls), `${lang} account, ${say(named)}, a key`).toBe(want[0]);
        const byTool = await callTool(env, a.reader, "send_item_thread_question", { id, turn_id: turnId(), after: await last(env, a.user.token, id), question: "A made-up question?" }, named);
        expect(byTool.data.turns.at(-1).status).toBe("answered");
        expect(askedAbout(calls), `${lang} account, ${say(named)}, a key's tool`).toBe(want[0]);
      }
    }
  });

  it("a question asked again after it got no answer: the title the model is given is in the language of the request that asks again", async () => {
    const calls: any[] = [];
    let down = false;
    const env = makeEnv({ ...LLM, ASK_RATE_PER_MINUTE: "1000", OUTBOUND: model(calls, () => (down ? new Response("upstream", { status: 502 }) : "A made-up answer.")) });
    for (const lang of LANGS) {
      const a = await asker(env, lang);
      for (const named of NAMED) {
        const want = titles(asked(named, lang));
        for (const [i, id] of a.ids.entries()) {
          const turn = turnId();
          down = true;
          // Asked in the account's language, so that only the request that asks again names another one.
          const failed = await send(env, "POST", `/v1/items/${id}/thread`, a.user.token, lang, { turn_id: turn, after: await last(env, a.user.token, id), question: "A made-up question?" });
          expect(failed.json.turns.at(-1)).toMatchObject({ id: turn, status: "failed", attempt: 1 });
          down = false;
          const again = await send(env, "POST", `/v1/items/${id}/thread/${turn}`, a.user.token, named, { action: "retry", attempt: 1 });
          expect(again.json.turns.at(-1)).toMatchObject({ id: turn, status: "answered", attempt: 2 });
          expect(askedAbout(calls), `${lang} account, ${say(named)}, item ${i}`).toBe(want[i]);
        }
      }
    }
  });

  // The note's own title is left as it was: the contract names it (`info.description`: the title an item is given
  // "on a note kept from one" is in the language of the request), so core#232 does not move it.
  it("an answer kept as a note: the title it remembers of its item is stored, in the language of the account; its own title is as it was, in the language of the request that keeps it", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, ASK_RATE_PER_MINUTE: "1000", OUTBOUND: model(calls) });
    for (const lang of LANGS) {
      const a = await asker(env, lang);
      for (const named of NAMED) {
        const want = titles(asked(named, lang));
        for (const [i, id] of a.ids.entries()) {
          const turn = turnId();
          const answered = await send(env, "POST", `/v1/items/${id}/thread`, a.user.token, lang, { turn_id: turn, after: await last(env, a.user.token, id), question: "A made-up question?" });
          expect(answered.json.turns.at(-1).status).toBe("answered");
          const how = i === 0 ? "tool" : "plain";
          const kept =
            how === "plain"
              ? (await send(env, "POST", `/v1/items/${id}/thread/${turn}`, a.user.token, named, { action: "keep", attempt: 1 })).json
              : (await callTool(env, a.reader, "update_item_thread_turn", { id, turn_id: turn, action: "keep", attempt: 1 }, named)).data;
          const noteId = kept.turns.at(-1).note_id;
          expect(noteId, `${lang} account, ${say(named)}, item ${i}, ${how}`).toBeTruthy();
          // The answer to this request is the conversation, read now: its title is in the language of the request.
          expect(kept.title, `${lang} account, ${say(named)}, item ${i}, ${how}, the conversation's title`).toBe(want[i]);
          // The note, whichever language it is read with later: its own title as the request that kept it named,
          // the title it remembers of its item as the account has it.
          for (const later of LANGS) {
            const note = (await send(env, "GET", `/v1/notes/${noteId}`, a.user.token, later)).json;
            expect([note.title, note.origin.item_title], `${lang} account, kept under ${say(named)} (${how}), read in ${later}, item ${i}`).toEqual([want[i], titles(lang)[i]]);
          }
        }
      }
    }
  });
});

describe("core#232: the built-in assistant's rounds have no request, and its titles are in the language of the account", () => {
  it("sorting, analysis and the daily digest: what the model is given, what the digest stores, and what a claim made without a request carries", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const accounts: { lang: Lang; user: Session; ids: string[] }[] = [];
    for (const lang of LANGS) {
      const user = await signInMine(env, `${lang}@example.com`, lang);
      accounts.push({ lang, user, ids: await three(env, user, `tea-${lang}`) });
    }
    // A claim as the built-in sorter makes it (builtin.ts): no request, so no language is given.
    for (const { lang, user, ids } of accounts) {
      const sorter = (await builtinActor(env, user.userId, "dispatch"))!;
      const c = await claimWork(env, sorter, "triage", 10);
      expect(ids.map((id) => c.work.find((w) => w.ref === id)?.title), `${lang} account, the sorter's claim`).toEqual(titles(lang));
      await releaseClaim(env, sorter, c.claim_id!);
    }

    // Sorted and analysed by the built-in assistants. One run of the minute job analyses for one account (wrangler.test.toml).
    for (const _ of accounts) await runMinute(env);
    for (const { lang, ids } of accounts) {
      const [text, notFetched, titled] = ids;
      const sorted = jobsOf(calls, "You sort").map(inputOf).flatMap((input) => input.items);
      expect(ids.map((id) => sorted.find((i: any) => i.item_id === id)?.title), `${lang} account, sorting`).toEqual(titles(lang));
      // The analysis of the untitled text: its own title, and the titles of the two that go out with it.
      const analysed = jobsOf(calls, "You analyse").map(inputOf).find((input) => input.related.some((r: any) => r.ref === titled) && input.title !== ITS_OWN);
      expect(analysed, `${lang} account, the analysis of the untitled text`).toBeDefined();
      expect(analysed.title, `${lang} account, analysis`).toBe(A_TEXT[lang]);
      const beside = analysed.related.filter((r: any) => r.kind === "item");
      expect([notFetched, titled].map((id) => beside.find((r: any) => r.ref === id)?.title), `${lang} account, beside the analysis`).toEqual([NOT_FETCHED[lang], ITS_OWN]);
      expect(text).toBeTruthy();
    }

    // A claim as the built-in worker makes it, for one more untitled text that the sorter has just sorted.
    for (const { lang, user } of accounts) {
      const more = await saveText(env, user.token, "Made-up words about tea, four.");
      await db(env, "UPDATE items SET title = '' WHERE id = ?", more);
      await dispatchForUser(env, user.userId);
      const workerActor = (await builtinActor(env, user.userId, "worker"))!;
      const c = await claimWork(env, workerActor, "analysis", 10);
      expect(c.work.find((w) => w.ref === more)?.title, `${lang} account, the worker's claim`).toBe(A_TEXT[lang]);
      await releaseClaim(env, workerActor, c.claim_id!);
    }
    for (const _ of accounts) await runMinute(env);

    advance(9 * HOUR_MS + 10 * 60 * 1000); // past 21:00: the day's digest is written
    await runMinute(env);
    for (const { lang, user, ids } of accounts) {
      const given = jobsOf(calls, "You write").map(inputOf).find((input) => input.analyses?.some((x: any) => x.item_id === ids[0]));
      expect(given, `${lang} account, the digest`).toBeDefined();
      expect(ids.map((id) => given.analyses.find((x: any) => x.item_id === id)?.title), `${lang} account, the digest's context`).toEqual(titles(lang));
      // What the digest stored is what the user reads later, in either language.
      for (const later of NAMED) {
        const digest = await send(env, "GET", "/v1/digests/latest", user.token, later);
        expect(digest.status).toBe(200);
        const lines = [...digest.json.worth, ...digest.json.rest];
        expect(ids.map((id) => lines.find((l: any) => l.item_id === id)?.title), `${lang} account, the digest read with ${say(later)}`).toEqual(titles(lang));
      }
    }
  });

  it("sorting is the built-in assistant's alone: a request that asks for it is refused before any title is given", async () => {
    const env = makeEnv();
    const [{ a, ids }] = await twoAccounts(env);
    for (const credential of [a.helper.access, a.reader]) {
      const claim = await send(env, "POST", "/v1/assistant/claims", credential, "en", { kind: "triage" });
      expect([claim.status, claim.json.error.code]).toEqual([403, "forbidden"]);
      const context = await send(env, "GET", `/v1/assistant/items/${ids[0]}/context?for=triage`, credential, "en");
      expect([context.status, context.json.error.code]).toEqual([403, "forbidden"]);
    }
  });
});

describe("core#232: the opening line of a deep dive started on a device is read on that device, in the language of its request", () => {
  it("the sentence and the title in it are in the language of the request, for an item with a title of its own too; what is kept with the record is not", async () => {
    const env = makeEnv();
    for (const lang of LANGS) {
      const a = await account(env, lang);
      const ids = await three(env, a.user, `dive-${lang}`);
      const kept = () => db(env, "SELECT opening_line FROM deep_dive_requests WHERE user_id = ? ORDER BY item_id", a.user.userId);
      const inOrder = async (lines: string[]) => {
        const order = (await db(env, "SELECT id FROM items WHERE user_id = ? ORDER BY id", a.user.userId)).map((r) => r.id as string);
        return order.map((id) => ({ opening_line: lines[ids.indexOf(id)] }));
      };
      for (const named of NAMED) {
        const got: unknown[] = [];
        for (const id of ids) {
          const r = await send(env, "POST", "/v1/deep-dive-requests", a.user.token, named, { item_id: id });
          expect(r.status).toBe(201);
          got.push(r.json.opening_line);
        }
        expect(got, `${lang} account, ${say(named)}`).toEqual(openings(asked(named, lang)));
        // Stored with the record, for later: in the language of the account, whatever this first request named.
        expect(await kept(), `${lang} account, ${say(named)}, kept`).toEqual(await inOrder(openings(lang)));
        await db(env, "DELETE FROM deep_dive_requests WHERE user_id = ?", a.user.userId);
      }
    }
  });
});

describe("core#232: what is stored for the user to read later is in the language of the account, whatever the request that stores it names", () => {
  it("a deep dive an assistant registers: the opening line is kept, not answered, and is in the language of the account", async () => {
    const env = makeEnv();
    for (const lang of LANGS) {
      const a = await account(env, lang);
      const ids = await three(env, a.user, `register-${lang}`);
      for (const named of NAMED) {
        for (const how of ["the helper, plain", "the helper's tool", "a key, plain", "a key's tool"] as const) {
          const credential = how.startsWith("a key") ? a.reader : a.helper.access;
          for (const id of ids) {
            const answer = how.endsWith("plain")
              ? (await send(env, "POST", "/v1/assistant/deep-dive-requests", credential, named, { item_id: id })).json
              : (await callTool(env, credential, "register_deep_dive", { item_id: id }, named)).data;
            expect(answer, `${lang} account, ${say(named)}, ${how}`).toEqual({ item_id: id });
          }
          const kept = await db(env, "SELECT item_id, opening_line FROM deep_dive_requests WHERE user_id = ?", a.user.userId);
          expect(ids.map((id) => kept.find((k) => k.item_id === id)?.opening_line), `${lang} account, ${say(named)}, ${how}`).toEqual(openings(lang));
          await db(env, "DELETE FROM deep_dive_requests WHERE user_id = ?", a.user.userId);
        }
      }
    }
  });

  // The title is in the answer on the spot and is stored too. A note is stored for the user to read later, so it is
  // the account's (the ruling on core#232): this row is as it was before, and is pinned as it is.
  it("a note the user pastes back: the title it remembers of its item is in the answer and is what is stored, in the language of the account", async () => {
    const env = makeEnv();
    for (const lang of LANGS) {
      const a = await account(env, lang);
      const ids = await three(env, a.user, `note-${lang}`);
      for (const named of NAMED) {
        for (const [i, id] of ids.entries()) {
          const made = await send(env, "POST", "/v1/notes", a.user.token, named, { title: "A made-up note", body: "Made-up words.", item_id: id }, idem());
          expect(made.status, `${lang} account, ${say(named)}`).toBe(201);
          expect(made.json.origin.item_title, `${lang} account, ${say(named)}, item ${i}`).toBe(titles(lang)[i]);
          // What was stored is what a later request reads, in either language.
          for (const later of LANGS) {
            const read = await send(env, "GET", `/v1/notes/${made.json.id}`, a.user.token, later);
            expect(read.json.origin.item_title, `${lang} account, stored under ${say(named)}, read in ${later}`).toBe(titles(lang)[i]);
          }
        }
      }
    }
  });

  it("a note an assistant stores for the user: it remembers its item's title in the language of the account", async () => {
    const env = makeEnv();
    for (const lang of LANGS) {
      const a = await account(env, lang);
      const ids = await three(env, a.user, `saved-${lang}`);
      for (const named of NAMED) {
        for (const how of ["the helper, plain", "the helper's tool", "a key, plain", "a key's tool"] as const) {
          const credential = how.startsWith("a key") ? a.reader : a.helper.access;
          const got: unknown[] = [];
          for (const id of ids) {
            const note = { title: "A made-up note", body: "Made-up words.", item_id: id };
            const made = how.endsWith("plain")
              ? (await send(env, "POST", "/v1/assistant/notes", credential, named, note, idem())).json
              : (await callTool(env, credential, "save_note", { ...note, idempotency_key: idem() }, named)).data;
            got.push(made.origin.item_title);
            const read = await send(env, "GET", `/v1/notes/${made.id}`, a.user.token, other(lang));
            expect(read.json.origin.item_title).toBe(made.origin.item_title);
          }
          expect(got, `${lang} account, ${say(named)}, ${how}`).toEqual(titles(lang));
        }
      }
    }
  });

  it("the day's digest an assistant hands in: the titles it stores are in the language of the account", async () => {
    const env = makeEnv();
    const both = await twoAccounts(env, "handed-in");
    for (const { a } of both) await analyse(env, a);
    advance(9 * HOUR_MS); // past 21:00: the day's digest is due
    for (const { a, ids } of both) {
      await refresh(env, a.helper);
      // Handed in under the other language than the account's: by a plain request for one account, by the tool for the other.
      const named = other(a.lang);
      const c = await send(env, "POST", "/v1/assistant/claims", a.helper.access, named, { kind: "digest" });
      const digest = { kind: "digest", day: c.json.work[0].ref, summary: "A made-up day.", question: "Why?", worth: [{ item_id: ids[0], line: "A made-up line." }] };
      const outcomes =
        a.lang === "zh"
          ? (await send(env, "POST", `/v1/assistant/claims/${c.json.claim_id}/submit`, a.helper.access, named, { results: [digest] }, idem())).json.outcomes
          : (await callTool(env, a.helper.access, "submit_result", { id: c.json.claim_id, idempotency_key: idem(), results: [digest] }, named)).data.outcomes;
      expect(outcomes).toEqual([{ ref: digest.day, accepted: true }]);
      for (const later of NAMED) {
        const read = await send(env, "GET", "/v1/digests/latest", a.user.token, later);
        const lines = [...read.json.worth, ...read.json.rest];
        expect(ids.map((id) => lines.find((l: any) => l.item_id === id)?.title), `${a.lang} account, handed in under ${named}, read with ${say(later)}`).toEqual(titles(a.lang));
      }
    }
  });
});
