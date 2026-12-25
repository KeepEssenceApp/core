// core#237: where the content of an item could not be had and its analysis has no summary, the core gives the
// summary itself: one sentence (`shared_rules.content_unavailable`). It is handed back on the spot to whoever sent
// the request, so it is in the language of that request, and whoever asks is told it in the same language: the user
// who reads the item, and the assistant that fetches what it works from. Before, the one sentence was in the
// language of the request in the list of items and on one item, and in the language of the account in the context
// of one item and in the context of a day's digest: an assistant whose request named the other language was told
// the same thing in two languages.
//
// The language of a request is the contract's one rule (`info.description`): `Accept-Language` names zh or en, else
// the language of the account. So "the request's" and "the account's" differ only when the request names the other
// one, and every matrix below asks all four: zh, en, a language that is neither, no header.
//
// Where there is no request at all (the built-in assistant's rounds in the minute job, which call the service
// themselves) the sentence is in the language of the account, as before.
//
// Every credential here is made by the core while the test runs. None is written in this file; every text is made up.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { advance } from "../src/clock";
import type { Env } from "../src/env";
import worker from "../src/index";
import { actorOf } from "../src/services/accounts";
import { getContext, getDigestContext } from "../src/services/work";
import { BASE, HOUR_MS, analysis, call, connectAssistant, coreTriage, db, idem, makeEnv, makeKey, refresh, saveText, signIn, type Connected, type Session } from "./helpers";

const LANGS = ["zh", "en"] as const;
type Lang = (typeof LANGS)[number];
/** What a request may name: each of the two, a language that is neither, and no `Accept-Language` at all. */
const NAMED = ["zh", "en", "fr", undefined] as const;
type Named = (typeof NAMED)[number];
/** The language of a request: the one it names, else the account's. */
const asked = (named: Named, account: Lang): Lang => (named === "zh" || named === "en" ? named : account);
const say = (named: Named) => (named === undefined ? "no header" : `${named} named`);

/** The summary the core gives where the content could not be had and the analysis has none. */
const NOT_FETCHED = { zh: "没取到内容", en: "Content could not be fetched" };
/** A summary the assistant wrote itself for an item whose content could not be had: the core hands it on as written. */
const SAID_WHY = "A made-up reason the page could not be read.";
/** The summary of an ordinary analysis, as the helper below hands it back. */
const READ = "A short note on brewing tea.";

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
  expect(json.result.isError, `${name}: ${JSON.stringify(json.result.structuredContent)}`).toBe(false);
  return json.result.structuredContent;
}

/** The three items of one account, in the order every list below gives them. */
interface Stock {
  /** Its content could not be had, and its analysis has no summary: the core gives the sentence. */
  gone: string;
  /** Its content could not be had, and the assistant said why in a summary of its own. */
  saidWhy: string;
  /** An ordinary item with an ordinary analysis. */
  read: string;
}
const order = (s: Stock) => [s.gone, s.saidWhy, s.read];

interface Account {
  lang: Lang;
  user: Session;
  /** An assistant connected through the allow page: the account's default for analysis, the digest and the deep read. */
  helper: Connected;
  /** An analyzer key, which is an assistant of its own with the same four steps and none of the roles. */
  reader: string;
  stock: Stock;
}

/**
 * An account in one language with its three items analysed by the helper. Each item has a title of its own, so that
 * no title here is the sentence this file is about.
 */
async function account(env: Env, lang: Lang): Promise<Account> {
  const user = await signIn(env, `${lang}@example.com`, lang);
  expect((await db(env, "SELECT lang FROM users WHERE id = ?", user.userId))[0].lang).toBe(lang);
  const steps = ["analysis", "digest", "deep_read", "deep_dive"];
  const helper = await connectAssistant(env, user, { name: `Made-up helper ${lang}`, kind: "scheduled", steps });
  const roles = Object.fromEntries(steps.map((s) => [s, helper.assistantId]));
  expect((await call(env, "PATCH", "/v1/settings", { token: user.token, body: { roles } })).status).toBe(200);
  const reader = await makeKey(env, user, "analyzer", `Made-up reader ${lang}`);
  const stock: Stock = {
    gone: await saveText(env, user.token, `Made-up words about tea in ${lang}, one.`, "Made-up title one"),
    saidWhy: await saveText(env, user.token, `Made-up words about tea in ${lang}, two.`, "Made-up title two"),
    read: await saveText(env, user.token, `Made-up words about tea in ${lang}, three.`, "Made-up title three"),
  };
  await db(env, "UPDATE items SET content_unavailable = 1 WHERE id IN (?, ?)", stock.gone, stock.saidWhy);
  return { lang, user, helper, reader: reader.key, stock };
}

/** Both accounts, their items sorted by the core and then analysed by each account's helper. */
async function twoAccounts(env: Env): Promise<Account[]> {
  const out: Account[] = [];
  for (const lang of LANGS) out.push(await account(env, lang));
  await coreTriage(env);
  for (const a of out) {
    const c = await send(env, "POST", "/v1/assistant/claims", a.helper.access, "en", { kind: "analysis" });
    expect(c.status).toBe(200);
    expect(c.json.work.map((w: any) => w.ref).sort()).toEqual(order(a.stock).sort());
    const results = c.json.work.map((w: any) => {
      if (w.ref === a.stock.gone) return { kind: "analysis", item_id: w.ref, unavailable: true, summary: "" };
      if (w.ref === a.stock.saidWhy) return { kind: "analysis", item_id: w.ref, unavailable: true, summary: SAID_WHY };
      return analysis(w.ref);
    });
    const r = await send(env, "POST", `/v1/assistant/claims/${c.json.claim_id}/submit`, a.helper.access, "en", { results }, idem());
    expect(r.status).toBe(200);
    expect(r.json.outcomes.every((o: any) => o.accepted)).toBe(true);
    // The sentence is not stored: the analysis of the first item is kept with no summary, whatever the request named.
    const kept = await db(env, "SELECT item_id, unavailable, summary FROM analyses WHERE user_id = ?", a.user.userId);
    expect(order(a.stock).map((id) => kept.find((k) => k.item_id === id))).toEqual([
      { item_id: a.stock.gone, unavailable: 1, summary: "" },
      { item_id: a.stock.saidWhy, unavailable: 1, summary: SAID_WHY },
      { item_id: a.stock.read, unavailable: 0, summary: READ },
    ]);
  }
  return out;
}

/** What an answer says of one analysis: whether the content could be had, and the summary. */
const said = (analysisOf: any) => (analysisOf ? { unavailable: analysisOf.unavailable, summary: analysisOf.summary } : analysisOf);
/** What every answer below must say of the three items, in one language. Only the first of the three depends on it. */
const expected = (lang: Lang) => [
  { unavailable: true, summary: NOT_FETCHED[lang] },
  { unavailable: true, summary: SAID_WHY },
  { unavailable: false, summary: READ },
];

const queue = async (env: Env, a: Account) => {
  for (const id of order(a.stock)) expect((await call(env, "PUT", `/v1/deep-read-queue/${id}`, { token: a.user.token })).status).toBe(200);
};

/** The context of one item, as one caller is given it: by a plain request or by the tool. */
async function contextOf(env: Env, credential: string, id: string, purpose: string, named: Named, how: "plain" | "tool") {
  if (how === "tool") return callTool(env, credential, "get_context", { id, for: purpose }, named);
  const r = await send(env, "GET", `/v1/assistant/items/${id}/context?for=${purpose}`, credential, named);
  expect(r.status, `${purpose}, ${say(named)}`).toBe(200);
  return r.json;
}

/** The context of the latest day's digest, as the account's helper is given it. */
async function digestContextOf(env: Env, a: Account, named: Named, how: "plain" | "tool") {
  if (how === "tool") return callTool(env, a.helper.access, "get_digest_context", { day: "latest" }, named);
  const r = await send(env, "GET", "/v1/assistant/digests/latest/context", a.helper.access, named);
  expect(r.status, say(named)).toBe(200);
  return r.json;
}

describe("core#237: the summary the core gives for an item whose content could not be had is in the language of the request, for an assistant too", () => {
  it("the context of one item: for analysis, a deep read and a deep dive, by a plain request and by the tool, for the helper and for a key", async () => {
    const env = makeEnv();
    for (const a of await twoAccounts(env)) {
      await queue(env, a);
      const told = async (credential: string, purpose: string, named: Named, how: "plain" | "tool") => {
        const out: unknown[] = [];
        for (const id of order(a.stock)) out.push(said((await contextOf(env, credential, id, purpose, named, how)).analysis));
        return out;
      };
      for (const named of NAMED) {
        for (const how of ["plain", "tool"] as const) {
          for (const purpose of ["analysis", "deep_read", "deep_dive"]) {
            expect(await told(a.helper.access, purpose, named, how), `${a.lang} account, ${say(named)}, ${purpose}, ${how}`).toEqual(expected(asked(named, a.lang)));
          }
          // A key is an assistant of its own: it holds none of the roles, and may fetch what a deep dive needs.
          expect(await told(a.reader, "deep_dive", named, how), `${a.lang} account, ${say(named)}, a key, ${how}`).toEqual(expected(asked(named, a.lang)));
        }
      }
    }
  });

  it("the context of a day's digest: the summary of each item it covers, by a plain request and by the tool", async () => {
    const env = makeEnv();
    const both = await twoAccounts(env);
    advance(9 * HOUR_MS); // past 21:00: the day's digest is due
    for (const a of both) {
      await refresh(env, a.helper);
      for (const named of NAMED) {
        for (const how of ["plain", "tool"] as const) {
          const data = await digestContextOf(env, a, named, how);
          const covered = order(a.stock).map((id) => data.analyses.find((x: any) => x.item_id === id));
          expect(covered.map(said), `${a.lang} account, ${say(named)}, ${how}`).toEqual(expected(asked(named, a.lang)));
          // Beside the summary: an item whose content could not be had carries no points, key fact or verdict here.
          expect(covered.map((x: any) => "points" in x), `${a.lang} account, ${say(named)}, ${how}`).toEqual([false, false, true]);
        }
      }
    }
  });

  it("one request is told the sentence in one language wherever it asks: the list of items, one item, the context of the item and the context of the digest", async () => {
    const env = makeEnv();
    const both = await twoAccounts(env);
    advance(9 * HOUR_MS);
    const readings: Record<string, Record<string, unknown>> = {};
    const wanted: Record<string, Record<string, unknown>> = {};
    for (const a of both) {
      await refresh(env, a.helper);
      const { gone } = a.stock;
      for (const named of NAMED) {
        const row = `${a.lang} account, ${say(named)}`;
        const listed = await send(env, "GET", "/v1/items?state=today", a.user.token, named);
        expect(listed.status).toBe(200);
        const byKey = await send(env, "GET", `/v1/items/${gone}`, a.reader, named);
        expect(byKey.status).toBe(200);
        const digest = await digestContextOf(env, a, named, "plain");
        readings[row] = {
          "the list of items, a device": listed.json.items.find((i: any) => i.id === gone)?.analysis?.summary,
          "one item, a device": (await send(env, "GET", `/v1/items/${gone}`, a.user.token, named)).json?.analysis?.summary,
          "one item, a key": byKey.json.analysis?.summary,
          "one item, the key's tool": (await callTool(env, a.reader, "get_item", { id: gone }, named)).analysis?.summary,
          "the context of the item, the helper": (await contextOf(env, a.helper.access, gone, "deep_dive", named, "plain")).analysis?.summary,
          "the context of the item, a key": (await contextOf(env, a.reader, gone, "deep_dive", named, "plain")).analysis?.summary,
          "the context of the item, the key's tool": (await contextOf(env, a.reader, gone, "deep_dive", named, "tool")).analysis?.summary,
          "the context of the digest, the helper": digest.analyses.find((x: any) => x.item_id === gone)?.summary,
        };
        wanted[row] = Object.fromEntries(Object.keys(readings[row]).map((where) => [where, NOT_FETCHED[asked(named, a.lang)]]));
      }
    }
    expect(Object.keys(readings)).toHaveLength(LANGS.length * NAMED.length);
    expect(readings).toEqual(wanted);
  });

  it("with no request at all the sentence is in the language of the account, and a caller that passes a language gets that one", async () => {
    const env = makeEnv();
    const both = await twoAccounts(env);
    advance(9 * HOUR_MS);
    for (const a of both) {
      const { gone } = a.stock;
      const row = (await env.DB.prepare("SELECT * FROM assistants WHERE id = ?").bind(a.helper.assistantId).first<any>())!;
      const actor = actorOf(row);
      // As the built-in assistant's rounds call it (builtin.ts): no request, so no language is given.
      expect(said((await getContext(env, actor, gone, "deep_dive", BASE)).analysis), `${a.lang} account, the context of the item`).toEqual(expected(a.lang)[0]);
      const day = await getDigestContext(env, actor, "latest");
      expect(said(day.analyses.find((x) => x.item_id === gone)), `${a.lang} account, the context of the digest`).toEqual(expected(a.lang)[0]);
      // As a request's handler calls it: with the language of that request.
      for (const lang of LANGS) {
        expect(said((await getContext(env, actor, gone, "deep_dive", BASE, lang)).analysis), `${a.lang} account, ${lang} passed, the context of the item`).toEqual(expected(lang)[0]);
        const named = await getDigestContext(env, actor, "latest", lang);
        expect(said(named.analyses.find((x) => x.item_id === gone)), `${a.lang} account, ${lang} passed, the context of the digest`).toEqual(expected(lang)[0]);
      }
    }
  });
});
