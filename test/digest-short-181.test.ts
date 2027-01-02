// core#181: the short version of a daily digest, the one the core writes itself and asks nobody for.
//  - When: the built-in assistant's digest did not come. Either the model has answered twice for it and no digest came
//    of it (the short version is written at once, by the run that spent the second answer), or it is 23:30 of the
//    digest's day in the owner's time zone and it is still not written, whatever the reason (from then on the model is
//    not asked). A digest that had nothing to cover before 23:30 is still asked for, in one run.
//  - What: the day's one digest, covering what a hand-in would have covered. Its summary is the contract's one sentence,
//    in the language the digest would have been written in; what is worth a deep dive is taken from the analyses
//    (judged worth it, not marked, not queued), each with its key fact for a line; no question; no assistant signed it,
//    and `short` says so.
//  - Not: a digest another assistant is to write, an account whose built-in digest is turned off, a core with no model.
// Every item, sentence, title and address here is made up, and every answer is the stand-in's.
import { afterEach, describe, expect, it, vi } from "vitest";
import { advance, MINUTE, now } from "../src/clock";
import { runMinute } from "../src/cron";
import { CONTRACT } from "../src/generated/contract";
import { releaseAllClaimsStatements } from "../src/services/accounts";
import { digestDay, digestShortAt, writeShortDigest } from "../src/services/digests";
import { localParts, localToUtc } from "../src/time";
import type { UserRow } from "../src/types";
import { ADMIN, analysis, builtinModel, call, claim, coreTriage, db, LLM, makeEnv, refresh, saveText, shortLine, SHORT_SUMMARY, submit, T0, withHelper, type Connected, type Outbound, type Session } from "./helpers";

/** A word in every answer the stand-in gives here: it must never be stored in a short version, and never reach the log. */
const SAID = "QUOKKAVIOLET";
/** A word in everything saved and analysed here: it must never reach the log. */
const SAVED = "pekoe";
const USAGE = { input_tokens: 120, output_tokens: 40 };
const DAY = "2026-11-24";
const NEXT = "2026-11-25";

/** The clock of a test starts at 12:00 on the 24th in the owner's zone (T0). This moves it on to `hour`:`minute`, `days` days later. */
function clockTo(hour: number, minute = 0, days = 0): void {
  const to = T0 + ((days * 24 + hour - 12) * 60 + minute) * MINUTE;
  expect(to).toBeGreaterThanOrEqual(now());
  advance(to - now());
}

interface Piece {
  title: string;
  summary: string;
  keyFact?: string;
  verdict?: "worth_deep_dive" | "good_to_know" | "skippable";
  /** What the owner did with it before the digest: a mark, or a place in the deep-read queue. */
  did?: "seen" | "not_interested" | "queue";
  /** Its content could not be read: no key fact, no verdict. */
  unavailable?: boolean;
}

/** A connected assistant analyses these (the digest stays the built-in assistant's unless `steps` says otherwise). Returns the item ids, in order. */
async function analyse(off: any, ann: Session, helper: Connected, pieces: Piece[]): Promise<string[]> {
  const ids: string[] = [];
  // Eight at a time: the core hands out at most ten items a claim.
  for (let from = 0; from < pieces.length; from += 8) {
    const batch = pieces.slice(from, from + 8);
    const saved: string[] = [];
    for (const p of batch) saved.push(await saveText(off, ann.token, `${p.title}. ${p.summary}`, p.title));
    await coreTriage(off);
    await refresh(off, helper);
    const claimed = await claim(off, helper.access, "analysis");
    const of = new Map(saved.map((id, k) => [id, batch[k]]));
    const results = claimed.work.map((w: any) => {
      const p = of.get(w.ref)!;
      if (p.unavailable) return { kind: "analysis", item_id: w.ref, unavailable: true, summary: p.summary };
      const { key_fact: _unused, ...rest } = analysis(w.ref, { summary: p.summary, verdict: p.verdict ?? "skippable" });
      return p.keyFact === undefined ? rest : { ...rest, key_fact: p.keyFact };
    });
    const handed = await submit(off, helper.access, claimed.claim_id, results);
    expect(handed.status).toBe(200);
    expect(handed.json.outcomes.map((o: any) => o.accepted)).toEqual(saved.map(() => true));
    ids.push(...saved);
  }
  for (const [k, p] of pieces.entries()) {
    if (p.did === "queue") expect((await call(off, "PUT", `/v1/deep-read-queue/${ids[k]}`, { token: ann.token })).status).toBeLessThan(300);
    else if (p.did) expect((await call(off, "PUT", `/v1/items/${ids[k]}/signal`, { token: ann.token, body: { signal: p.did } })).status).toBe(204);
  }
  return ids;
}

/** An account whose day has these analysed items, at 12:10 on the 24th: the evening is still ahead. */
async function dayOf(pieces: Piece[], o: { lang?: "zh" | "en"; mine?: boolean; steps?: string[] } = {}) {
  const off = makeEnv();
  const { ann, helper } = await withHelper(off, o.steps ?? ["analysis"]);
  if (o.lang === "zh") expect((await call(off, "PATCH", "/v1/settings", { token: ann.token, body: { lang: "zh" } })).status).toBe(200);
  if (o.mine) expect((await call(off, "PATCH", "/v1/settings", { token: ann.token, body: { always_my_language: true } })).status).toBe(200);
  const ids = await analyse(off, ann, helper, pieces);
  return { off, ann, helper, ids };
}

/** Three plain items in English, none of them worth a deep dive. */
const THREE: Piece[] = [1, 2, 3].map((k) => ({ title: `${SAVED} note ${k}`, summary: `Thought number ${k} about ${SAVED} and brewing.`, keyFact: `Text, ${k}0 words`, verdict: "skippable" }));

/** A key fact as long as an analysis may have (200 characters): longer than the 160 a hand-in's line may be. */
const LONG_FACT = `Essay on ${SAVED}, 4,800 words, by a grower who `.padEnd(200, "kept notes on every harvest and ").slice(0, 200);

/** Eight items, one of every kind the short version tells apart. */
const EIGHT: Piece[] = [
  { title: `${SAVED} and patience`, summary: `Why ${SAVED} is brewed slowly.`, keyFact: LONG_FACT, verdict: "worth_deep_dive" },
  { title: `A kettle for ${SAVED}`, summary: `A kettle review with no numbers in it.`, verdict: "worth_deep_dive" },
  { title: `${SAVED} at eighty degrees`, summary: `Cooler water makes ${SAVED} sweeter.`, keyFact: "Post, by a tea seller", verdict: "worth_deep_dive", did: "seen" },
  { title: `${SAVED} for two minutes`, summary: `A short steep makes ${SAVED} less bitter.`, keyFact: "Video, 4 minutes", verdict: "worth_deep_dive", did: "not_interested" },
  { title: `A clay pot for ${SAVED}`, summary: `What a clay pot does to ${SAVED}.`, keyFact: "Article, 900 words", verdict: "worth_deep_dive", did: "queue" },
  { title: `${SAVED} prices this spring`, summary: `What ${SAVED} costs this spring.`, keyFact: "Table, 12 rows", verdict: "good_to_know" },
  { title: `A list of ${SAVED} shops`, summary: `Shops that sell ${SAVED}.`, keyFact: "List, 30 shops", verdict: "skippable" },
  { title: `A ${SAVED} page that would not open`, summary: "", unavailable: true },
];

const message = (body: Record<string, unknown>) => Response.json({ id: "msg_test", type: "message", role: "assistant", model: "stand-in", stop_reason: "end_turn", usage: USAGE, ...body });
/** An answer that was paid for and cannot be used: words, no JSON. */
const words = () => message({ content: [{ type: "text", text: `${SAID} is what the day was about.` }] });
const down = () => new Response("down", { status: 503 });

/** The digest's requests are answered by `answer` (which request for a digest this is, from 1); a null, and every other request, by the usual stand-in. */
function digestModel(answer: (n: number) => Response | null | Promise<Response | null>): { out: Outbound; asked: () => number } {
  const usual = builtinModel();
  let asked = 0;
  return {
    asked: () => asked,
    out: async (url, init) => {
      if (String(init?.body).includes("You write the owner's daily digest")) {
        const response = await answer(++asked);
        if (response) return response;
      }
      return usual(url, init);
    },
  };
}

/** Everything written to the console from here on, one string a call. */
function logged(): string[] {
  const lines: string[] = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
  return lines;
}
afterEach(() => vi.restoreAllMocks());
/**
 * The lines about a digest. The line of an answer that is not JSON goes on, in brackets, to say what its text was like
 * (core#180; test/digest-not-json-180.test.ts has it to the letter): here the line is read without that.
 */
const about = (lines: string[]) => lines.filter((l) => l.startsWith("digest ")).map((l) => l.replace(/(not usable: not JSON) \(.*?\)(?=$|; it gave no usage)/, "$1"));
const shortLines = (lines: string[]) => lines.filter((l) => l.includes("short version"));

const stored = async (env: any) =>
  (await db(env, "SELECT day, status, summary, question, worth, assistant_id, claim_id, read_at FROM digests ORDER BY day")).map((r: any) => ({ ...r, worth: JSON.parse(r.worth ?? "null") }));
const digestOf = async (env: any, token: string, day = "latest") => (await call(env, "GET", `/v1/digests/${day}`, { token })).json;
const reason = async (env: any, token: string) => (await call(env, "GET", "/v1/status", { token })).json.no_digest_reason;
const claims = async (env: any) => (await db(env, "SELECT COUNT(*) AS n FROM claims WHERE kind = 'digest'"))[0].n as number;
const userRow = async (env: any, id: string) => (await db(env, "SELECT * FROM users WHERE id = ?", id))[0] as UserRow;

/**
 * The same database, except that `before` runs first each time the batch that stores a short version is about to:
 * between the two steps of `writeShortDigest`, when the day is held and nothing is written yet.
 */
function beforeShortWrite(real: any, before: () => void | Promise<void>): any {
  const sqlOf = new WeakMap<object, string>();
  const tagged = (stmt: any, sql: string): any => {
    sqlOf.set(stmt, sql);
    const bind = stmt.bind.bind(stmt);
    stmt.bind = (...values: unknown[]) => tagged(bind(...values), sql);
    return stmt;
  };
  const DB = new Proxy(real.DB as any, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => tagged(target.prepare(sql), sql);
      if (key === "batch")
        return async (stmts: any[]) => {
          if (stmts.some((x) => sqlOf.get(x)?.includes("question = ''"))) await before();
          return target.batch(stmts);
        };
      const value = target[key];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...real, DB };
}

describe("core#181: the contract's words and numbers for the short version", () => {
  it("the sentence, the label and 23:30 are the contract's, and the sentence is the one that was decided, to the letter", () => {
    const rules = (CONTRACT as any).sharedRules.digest_short;
    expect(rules.summary).toEqual(SHORT_SUMMARY);
    expect(rules.label).toEqual({ zh: "简版", en: "Short version" });
    expect([(CONTRACT as any).limits.digest_short_hour, (CONTRACT as any).limits.digest_short_minute]).toEqual([23, 30]);
  });

  it("nothing in the sentence or the label says why: none of the words the owner is not to be shown", () => {
    const zh = SHORT_SUMMARY.zh + "简版";
    const en = (SHORT_SUMMARY.en + " Short version").toLowerCase();
    for (const word of ["兜底", "模型", "失败", "出错", "重试"]) expect(zh).not.toContain(word);
    for (const word of ["fallback", "failed", "fail", "error", "model", "retry"]) expect(en).not.toContain(word);
  });

  it("23:30 is of the digest's day on the owner's own clock, in a zone with a half hour and in one that changes its clock too", () => {
    for (const [tz, day] of [["Asia/Shanghai", "2026-11-24"], ["Asia/Kolkata", "2026-11-24"], ["Australia/Sydney", "2026-10-04"], ["America/New_York", "2026-11-01"], ["UTC", "2026-11-24"]] as const) {
      const at = localToUtc(day, 23, tz, 30);
      expect([tz, localParts(at, tz)]).toEqual([tz, { day, hour: 23, minute: 30 }]);
      // Two and a half hours after the digest's 21:00, and half an hour before the day ends.
      expect(at - localToUtc(day, 21, tz)).toBe(150 * MINUTE);
      const user = { timezone: tz } as UserRow;
      expect(digestShortAt(user, day)).toBe(at);
      expect(digestDay(user, at)).toMatchObject({ day, shortAt: at });
    }
    // The hour alone still means the full hour.
    expect(localToUtc("2026-11-24", 21, "Asia/Shanghai")).toBe(localToUtc("2026-11-24", 21, "Asia/Shanghai", 0));
  });
});

describe("core#181: the model has answered twice and no digest came of it", () => {
  it("the run that spends the second answer writes the short version at once: the day's digest, marked, unsigned, with the one sentence and no question", async () => {
    const { ann, ids } = await dayOf(THREE);
    clockTo(21, 0);
    const model = digestModel(() => words());
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    await runMinute(env);
    // One answer spent, before 23:30: as before, nothing is written and the day waits for the next run.
    expect(await stored(env)).toMatchObject([{ day: DAY, status: "due", summary: null }]);
    expect(await reason(env, ann.token)).toBe("waiting_for_assistant");
    advance(MINUTE);
    await runMinute(env);
    expect(model.asked()).toBe(2);
    expect(await stored(env)).toEqual([{ day: DAY, status: "done", summary: SHORT_SUMMARY.en, question: "", worth: [], assistant_id: null, claim_id: null, read_at: null }]);

    const d = await digestOf(env, ann.token);
    expect(d).toMatchObject({ day: DAY, read: false, short: true, summary: SHORT_SUMMARY.en, question: "", worth: [], counts: { saved: 3, worth: 0 }, assistant: { id: "", name: "" }, previous_day: null, next_day: null });
    // Every item is there, by its title, with the verdict its analysis gave it.
    expect(d.rest.map((r: any) => [r.item_id, r.title, r.verdict])).toEqual(ids.map((id, k) => [id, THREE[k].title, "skippable"]));
    expect(await digestOf(env, ann.token, DAY)).toEqual(d);
    // Nothing of what the model answered is in it.
    expect(JSON.stringify(d)).not.toContain(SAID);

    // It is that day's digest for everything else: listed like any other, the items are in it, the page stops waiting,
    // and it is counted once.
    expect((await call(env, "GET", "/v1/digests", { token: ann.token })).json.digests).toEqual([{ day: DAY, read: false }]);
    expect((await call(env, "GET", "/v1/items?state=today", { token: ann.token })).json.items).toEqual([]);
    expect(await db(env, "SELECT DISTINCT digest_day FROM items")).toEqual([{ digest_day: DAY }]);
    expect(await reason(env, ann.token)).toBeNull();
    expect(await db(env, "SELECT SUM(digests) AS n FROM daily_counts")).toEqual([{ n: 1 }]);
    // Writing it asked nobody: the usage on record is the two answers, and no row was added for it.
    expect(await db(env, "SELECT calls, items, outcome FROM usage_records WHERE kind = 'digest' ORDER BY created_at, rowid")).toEqual([{ calls: 1, items: 0, outcome: "retry" }, { calls: 1, items: 0, outcome: "retry" }]);
  });

  it("what is worth a deep dive comes from the analyses: judged worth it and neither marked nor queued, each with its key fact, whole; everything else is in the rest, and not one item is missing", async () => {
    const { ann, ids } = await dayOf(EIGHT);
    clockTo(21, 0);
    const env = makeEnv({ ...LLM, OUTBOUND: digestModel(() => words()).out });
    await runMinute(env);
    advance(MINUTE);
    await runMinute(env);
    const d = await digestOf(env, ann.token);
    expect(d.short).toBe(true);
    // The first two: worth a deep dive and untouched. The line is the key fact as the analysis has it, all 200 characters
    // of it (a hand-in's line stops at 160); an analysis with no key fact gives an empty line, so that the title stands alone.
    expect(LONG_FACT).toHaveLength(200);
    expect(d.worth.map((w: any) => ({ item_id: w.item_id, title: w.title, line: w.line, verdict: w.verdict, available: w.available, in_queue: w.in_queue }))).toEqual([
      { item_id: ids[0], title: EIGHT[0].title, line: LONG_FACT, verdict: "worth_deep_dive", available: true, in_queue: false },
      { item_id: ids[1], title: EIGHT[1].title, line: "", verdict: "worth_deep_dive", available: true, in_queue: false },
    ]);
    // The other six, in the order they were analysed: the three the owner had dealt with, the two with another verdict,
    // and the one whose content could not be read.
    expect(d.rest.map((r: any) => ({ item_id: r.item_id, signal: r.signal, in_queue: r.in_queue, verdict: r.verdict ?? null, can_restore: r.can_restore }))).toEqual([
      { item_id: ids[2], signal: "seen", in_queue: false, verdict: "worth_deep_dive", can_restore: false },
      { item_id: ids[3], signal: "not_interested", in_queue: false, verdict: "worth_deep_dive", can_restore: false },
      { item_id: ids[4], signal: null, in_queue: true, verdict: "worth_deep_dive", can_restore: false },
      { item_id: ids[5], signal: null, in_queue: false, verdict: "good_to_know", can_restore: false },
      { item_id: ids[6], signal: null, in_queue: false, verdict: "skippable", can_restore: false },
      { item_id: ids[7], signal: null, in_queue: false, verdict: null, can_restore: false },
    ]);
    // Not one item missing, none twice, and the two lists add up to the number the page's header shows.
    expect([...d.worth, ...d.rest].map((x: any) => x.item_id).sort()).toEqual([...ids].sort());
    expect(d.counts).toEqual({ saved: 8, worth: 2 });
    expect(d.worth.length + d.rest.length).toBe(d.counts.saved);
    // What is stored for the worth lines is the two, and nothing else.
    expect((await stored(env))[0].worth).toEqual([{ item_id: ids[0], line: LONG_FACT }, { item_id: ids[1], line: "" }]);
  });

  it("an analysis that says its item could not be read is not listed as worth a deep dive, whatever else its row holds; a day with nothing to cover gets no row at all", async () => {
    const { ann, ids } = await dayOf([{ title: `A ${SAVED} page that would not open`, summary: "", unavailable: true }, EIGHT[0]]);
    const env = makeEnv({ ...LLM, OUTBOUND: builtinModel() });
    const user = await userRow(env, ann.userId);
    // Nothing waits for the 23rd: nothing is written for it, and no row is left behind.
    expect(await writeShortDigest(env, user, "2026-11-23", () => "en")).toBeNull();
    expect(await db(env, "SELECT COUNT(*) AS n FROM digests")).toEqual([{ n: 0 }]);
    // A row no hand-in makes: unreadable, and a verdict and a key fact all the same.
    await db(env, "UPDATE analyses SET verdict = 'worth_deep_dive', key_fact = 'Page, unread' WHERE item_id = ?", ids[0]);
    clockTo(23, 30);
    expect(await writeShortDigest(env, user, DAY, () => "en")).toEqual({ items: 2, worth: 1 });
    const d = await digestOf(env, ann.token);
    expect(d.worth.map((w: any) => w.item_id)).toEqual([ids[1]]);
    expect(d.rest.map((r: any) => r.item_id)).toEqual([ids[0]]);
  });

  it("the rest is as in any digest afterwards: a worth line the owner marks moves to the rest and can be taken back, and the digest can be marked read", async () => {
    const { ann, ids } = await dayOf(EIGHT);
    clockTo(21, 0);
    const env = makeEnv({ ...LLM, OUTBOUND: digestModel(() => words()).out });
    await runMinute(env);
    advance(MINUTE);
    await runMinute(env);
    expect((await call(env, "PUT", `/v1/items/${ids[0]}/signal`, { token: ann.token, body: { signal: "not_interested" } })).status).toBe(204);
    let d = await digestOf(env, ann.token);
    expect(d.worth.map((w: any) => w.item_id)).toEqual([ids[1]]);
    expect(d.rest.find((r: any) => r.item_id === ids[0])).toMatchObject({ signal: "not_interested", can_restore: true });
    expect(d.counts).toEqual({ saved: 8, worth: 1 });
    expect((await call(env, "DELETE", `/v1/items/${ids[0]}/signal`, { token: ann.token })).status).toBe(204);
    d = await digestOf(env, ann.token);
    expect(d.worth.map((w: any) => [w.item_id, w.line])).toEqual([[ids[0], LONG_FACT], [ids[1], ""]]);
    expect((await call(env, "POST", `/v1/digests/${DAY}/read`, { token: ann.token })).status).toBe(204);
    expect(await digestOf(env, ann.token)).toMatchObject({ read: true, short: true, question: "" });
  });

  for (const [what, o, pieces, lang] of [
    ["an English account whose day is in Chinese gets the Chinese sentence: the language the digest would have been written in", {}, "zh", "zh"],
    ["a Chinese account whose day is in English gets the English sentence", { lang: "zh" }, "en", "en"],
    ["a Chinese account with \"always my language\" on gets the Chinese sentence for a day in English", { lang: "zh", mine: true }, "en", "zh"],
    ["an English account with \"always my language\" on gets the English sentence for a day in Chinese", { mine: true }, "zh", "en"],
  ] as const) {
    it(`the sentence's language: ${what}`, async () => {
      const day: Piece[] =
        pieces === "zh"
          ? [1, 2, 3].map((k) => ({ title: `乌龙笔记第 ${k} 篇`, summary: `第 ${k} 篇讲乌龙为什么要慢慢喝，也讲水温怎样改变味道。`, keyFact: `文章，约 ${k}000 字`, verdict: "worth_deep_dive" }))
          : THREE;
      const { ann } = await dayOf(day, o);
      clockTo(21, 0);
      const env = makeEnv({ ...LLM, OUTBOUND: digestModel(() => words()).out });
      await runMinute(env);
      advance(MINUTE);
      await runMinute(env);
      const d = await digestOf(env, ann.token);
      expect([d.short, d.summary, d.question]).toEqual([true, SHORT_SUMMARY[lang], ""]);
      // The key facts are the analyses' own, in whatever language those are in: the core translates nothing.
      if (pieces === "zh") expect(d.worth.map((w: any) => w.line)).toEqual(["文章，约 1000 字", "文章，约 2000 字", "文章，约 3000 字"]);
    });
  }

  it("the log gets one line more: that the core wrote it, why, and two counts; not a word of what was saved, analysed or answered", async () => {
    const { ann } = await dayOf(EIGHT);
    clockTo(21, 0);
    const lines = logged();
    const env = makeEnv({ ...LLM, OUTBOUND: digestModel(() => words()).out });
    await runMinute(env);
    advance(MINUTE);
    await runMinute(env);
    expect(about(lines).slice(-2)).toEqual([
      `digest of ${DAY} (${ann.userId}) not written: the model has already answered 2 times for it; said once, it is not asked again for this day`,
      shortLine(DAY, ann.userId, "spent", 8, 2),
    ]);
    expect(shortLines(lines)).toHaveLength(1);
    for (const line of lines) {
      expect(line).not.toContain(SAID);
      expect(line.toLowerCase()).not.toContain(SAVED);
      expect(line).not.toContain("words");
      expect(line).not.toContain(ann.email);
      expect(line).not.toContain("@");
    }
  });

  it("after it the model is not asked again for that day, nothing is claimed and not a line is written; the next day's digest is the model's own, signed and not short", async () => {
    const { off, ann, helper } = await dayOf(THREE);
    clockTo(21, 0);
    const lines = logged();
    let bad = true;
    const model = digestModel(() => (bad ? words() : null));
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    await runMinute(env);
    advance(MINUTE);
    await runMinute(env);
    const [said, claimed] = [about(lines).length, await claims(env)];
    expect(claimed).toBe(2);
    for (let n = 0; n < 30; n++) {
      advance(MINUTE);
      await runMinute(env);
    }
    expect([model.asked(), await claims(env), about(lines).length]).toEqual([2, claimed, said]);

    // The next day: one more item, and a model that answers.
    bad = false;
    clockTo(12, 0, 1);
    const [one] = await analyse(off, ann, helper, [{ title: `${SAVED} note 4`, summary: `One more thought about ${SAVED}.`, verdict: "worth_deep_dive" }]);
    clockTo(21, 0, 1);
    await runMinute(env);
    expect(model.asked()).toBe(3);
    const d = await digestOf(env, ann.token);
    expect(d).toMatchObject({ day: NEXT, short: false, question: "What would you brew tomorrow?", assistant: { name: "Built-in assistant" }, previous_day: DAY });
    expect(d.assistant.id).not.toBe("");
    // The new day covers the new item only: the first three went into the short version and are not carried over.
    expect(d.worth.map((w: any) => w.item_id)).toEqual([one]);
    expect(d.counts.saved).toBe(1);
    expect(await digestOf(env, ann.token, DAY)).toMatchObject({ short: true, next_day: NEXT });
  });
});

describe("core#181: it is 23:30 of the digest's day and it is still not written", () => {
  it("the model's side is down all evening: asked every minute until 23:29, and at 23:30 the core writes the short version without asking", async () => {
    const { ann } = await dayOf(EIGHT);
    const lines = logged();
    const model = digestModel(() => down());
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    clockTo(21, 0);
    await runMinute(env);
    clockTo(23, 28);
    await runMinute(env);
    clockTo(23, 29);
    await runMinute(env);
    // Three runs, three requests, no answer: nothing spent, nothing written, and nothing said (core#169).
    expect(model.asked()).toBe(3);
    expect(await stored(env)).toMatchObject([{ day: DAY, status: "due" }]);
    expect(about(lines)).toEqual([]);
    expect(await reason(env, ann.token)).toBe("waiting_for_assistant");

    clockTo(23, 30);
    await runMinute(env);
    expect(model.asked()).toBe(3);
    expect(await digestOf(env, ann.token)).toMatchObject({ day: DAY, short: true, summary: SHORT_SUMMARY.en, question: "", counts: { saved: 8, worth: 2 }, assistant: { id: "", name: "" } });
    expect(about(lines)).toEqual([shortLine(DAY, ann.userId, "late", 8, 2)]);
    expect(await reason(env, ann.token)).toBeNull();
    // That run claimed nothing: three claims, of the three runs that asked.
    expect(await claims(env)).toBe(3);
    // Nothing was paid at any point.
    expect(await db(env, "SELECT COALESCE(SUM(calls), 0) AS n FROM usage_records WHERE kind = 'digest'")).toEqual([{ n: 0 }]);
  });

  it("one answer spent and the model down after it: at 23:30 the second answer is not asked for, the core writes the short version", async () => {
    const { ann } = await dayOf(THREE);
    const lines = logged();
    const model = digestModel((n) => (n === 1 ? words() : down()));
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    clockTo(21, 0);
    await runMinute(env);
    clockTo(23, 29);
    await runMinute(env);
    expect(model.asked()).toBe(2);
    clockTo(23, 30);
    await runMinute(env);
    expect(model.asked()).toBe(2);
    expect(await digestOf(env, ann.token)).toMatchObject({ short: true, question: "" });
    expect(about(lines)).toEqual([`digest of ${DAY} (${ann.userId}): answer 1 of 2 not usable: not JSON`, shortLine(DAY, ann.userId, "late", 3, 0)]);
  });

  it("the core was not running over the evening and the model is well: the first run after 23:30 writes the short version and does not ask", async () => {
    const { ann } = await dayOf(THREE);
    const model = digestModel(() => null);
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    clockTo(0, 10, 1); // ten past midnight: the day's 23:30 is behind
    await runMinute(env);
    expect(model.asked()).toBe(0);
    expect(await digestOf(env, ann.token)).toMatchObject({ day: DAY, short: true, summary: SHORT_SUMMARY.en, question: "" });
    expect(await claims(env)).toBe(0);
  });

  it("an answer that comes after 23:30 to a request sent before it: one that can be used is the digest, as on any evening", async () => {
    const { ann } = await dayOf(THREE);
    const lines = logged();
    // The request goes out at 23:29 and its answer comes two minutes later.
    const model = digestModel(() => (advance(2 * MINUTE), null));
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    clockTo(23, 29);
    await runMinute(env);
    expect(now()).toBeGreaterThan(digestShortAt(await userRow(env, ann.userId), DAY));
    expect(await digestOf(env, ann.token)).toMatchObject({ short: false, question: "What would you brew tomorrow?", assistant: { name: "Built-in assistant" } });
    expect(shortLines(lines)).toEqual([]);
  });

  it("an answer that comes after 23:30 and cannot be used: the short version is written by that run, though an answer is left", async () => {
    const { ann } = await dayOf(THREE);
    const lines = logged();
    const model = digestModel(() => (advance(2 * MINUTE), words()));
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    clockTo(23, 29);
    await runMinute(env);
    expect(model.asked()).toBe(1);
    expect(await digestOf(env, ann.token)).toMatchObject({ short: true, question: "" });
    expect(about(lines)).toEqual([`digest of ${DAY} (${ann.userId}): answer 1 of 2 not usable: not JSON`, shortLine(DAY, ann.userId, "late", 3, 0)]);
    expect(JSON.stringify(await digestOf(env, ann.token))).not.toContain(SAID);
  });

  describe("a day with nothing to cover before 23:30 (its first analysis comes later) had nothing to write until then", () => {
    /** An account that saves nothing all day; its first item is analysed at 23:40. The clock is left at 23:41. */
    async function late() {
      const a = await dayOf([]);
      clockTo(23, 29);
      const ids = await analyse(a.off, a.ann, a.helper, [{ title: `${SAVED} at night`, summary: `A late thought about ${SAVED}.`, keyFact: "Text, 6 words", verdict: "worth_deep_dive" }]);
      expect(localParts(now(), "Asia/Shanghai")).toMatchObject({ day: DAY, hour: 23 });
      expect(now()).toBeGreaterThan(digestShortAt(await userRow(a.off, a.ann.userId), DAY));
      return { ...a, ids };
    }

    it("it is asked for as on any evening, and the model's digest is the digest", async () => {
      const { ann, ids } = await late();
      const lines = logged();
      const model = digestModel(() => null);
      const env = makeEnv({ ...LLM, OUTBOUND: model.out });
      await runMinute(env);
      expect(model.asked()).toBe(1);
      const d = await digestOf(env, ann.token);
      expect(d).toMatchObject({ day: DAY, short: false, question: "What would you brew tomorrow?", assistant: { name: "Built-in assistant" } });
      expect(d.worth.map((w: any) => [w.item_id, w.line])).toEqual([[ids[0], `Worth it: ${SAVED} at night`]]);
      expect(shortLines(lines)).toEqual([]);
    });

    it("in one run only: when the model's side is down, that run writes the short version at once", async () => {
      const { ann, ids } = await late();
      const lines = logged();
      const model = digestModel(() => down());
      const env = makeEnv({ ...LLM, OUTBOUND: model.out });
      await runMinute(env);
      expect(model.asked()).toBe(1);
      const d = await digestOf(env, ann.token);
      expect(d).toMatchObject({ day: DAY, short: true, summary: SHORT_SUMMARY.en, question: "" });
      expect(d.worth.map((w: any) => [w.item_id, w.line])).toEqual([[ids[0], "Text, 6 words"]]);
      expect(about(lines)).toEqual([shortLine(DAY, ann.userId, "late", 1, 1)]);
      advance(MINUTE);
      await runMinute(env);
      expect(model.asked()).toBe(1);
    });

    it("in one run only: when its answer cannot be used, that run writes the short version and the second answer is not asked for", async () => {
      const { ann } = await late();
      const lines = logged();
      const model = digestModel(() => words());
      const env = makeEnv({ ...LLM, OUTBOUND: model.out });
      await runMinute(env);
      expect(model.asked()).toBe(1);
      expect(await digestOf(env, ann.token)).toMatchObject({ short: true, question: "" });
      expect(about(lines)).toEqual([`digest of ${DAY} (${ann.userId}): answer 1 of 2 not usable: not JSON`, shortLine(DAY, ann.userId, "late", 1, 1)]);
    });

    it("the same the morning after: a core that was away from 23:40 on asks once, and the model's digest is the digest", async () => {
      const { ann } = await late();
      const model = digestModel(() => null);
      const env = makeEnv({ ...LLM, OUTBOUND: model.out });
      clockTo(8, 0, 1);
      await runMinute(env);
      expect(model.asked()).toBe(1);
      expect(await digestOf(env, ann.token)).toMatchObject({ day: DAY, short: false });
    });
  });

  it("analyses before 23:30 and one more after it: the earliest one decides, so past 23:30 the model is not asked, though it is well, and the short version has them all", async () => {
    const a = await dayOf(THREE);
    clockTo(23, 29);
    const more = await analyse(a.off, a.ann, a.helper, [{ title: `${SAVED} at night`, summary: `A late thought about ${SAVED}.`, keyFact: "Text, 6 words", verdict: "worth_deep_dive" }]);
    // Three analysed at noon, one after 23:30, all of the same day; it is still that day.
    const shortAt = digestShortAt(await userRow(a.off, a.ann.userId), DAY);
    expect((await db(a.off, "SELECT analysed_at FROM items ORDER BY analysed_at")).map((r: any) => r.analysed_at < shortAt)).toEqual([true, true, true, false]);
    expect(localParts(now(), "Asia/Shanghai")).toMatchObject({ day: DAY, hour: 23 });
    expect(now()).toBeGreaterThan(shortAt);
    const lines = logged();
    const model = digestModel(() => null);
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    await runMinute(env);
    expect(model.asked()).toBe(0);
    expect(await claims(env)).toBe(0);
    const d = await digestOf(env, a.ann.token);
    expect(d).toMatchObject({ day: DAY, short: true, summary: SHORT_SUMMARY.en, question: "", counts: { saved: 4, worth: 1 } });
    expect(d.worth.map((w: any) => [w.item_id, w.line])).toEqual([[more[0], "Text, 6 words"]]);
    expect(about(lines)).toEqual([shortLine(DAY, a.ann.userId, "late", 4, 1)]);
  });
});

describe("core#181: where the core does not write one", () => {
  it("a digest another assistant is to write waits for that assistant, past 23:30 and the morning after; its hand-in is the digest, signed and not short", async () => {
    const { off, ann, helper } = await dayOf(THREE, { steps: ["analysis", "digest"] });
    const model = digestModel(() => null);
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    for (const [hour, minute, days] of [[21, 0, 0], [23, 31, 0], [8, 0, 1]] as const) {
      clockTo(hour, minute, days);
      await runMinute(env);
      expect(await db(env, "SELECT COUNT(*) AS n FROM digests WHERE status = 'done'")).toEqual([{ n: 0 }]);
      expect(await reason(env, ann.token)).toBe(days === 0 ? "waiting_for_assistant" : "not_yet_time");
    }
    expect(model.asked()).toBe(0);
    await refresh(off, helper);
    const work = (await call(off, "GET", "/v1/assistant/work", { token: helper.access })).json.work;
    expect(work.map((w: any) => w.kind)).toEqual(["digest"]);
    const c = await claim(off, helper.access, "digest");
    expect(c.work.map((w: any) => w.ref)).toEqual([DAY]);
    const handed = await submit(off, helper.access, c.claim_id, [{ kind: "digest", day: DAY, summary: "Three notes on tea.", worth: [], question: "What next?" }]);
    expect(handed.status).toBe(200);
    expect(await digestOf(env, ann.token)).toMatchObject({ day: DAY, short: false, summary: "Three notes on tea.", question: "What next?", assistant: { id: helper.assistantId, name: "Helper" } });
  });

  it("an assistant still cannot hand in a digest with no question: an empty one is the core's own alone", async () => {
    const { off, helper } = await dayOf(THREE, { steps: ["analysis", "digest"] });
    clockTo(21, 0);
    await refresh(off, helper);
    const c = await claim(off, helper.access, "digest");
    const handed = await submit(off, helper.access, c.claim_id, [{ kind: "digest", day: DAY, summary: "Three notes on tea.", worth: [], question: " " }]);
    expect([handed.status, handed.json?.error?.code]).toEqual([400, "invalid_result"]);
    expect(await db(off, "SELECT COUNT(*) AS n FROM digests WHERE status = 'done'")).toEqual([{ n: 0 }]);
  });

  it("the built-in assistant's digest is turned off (`digest_per_user_per_day` is 0): nobody writes one, the core neither", async () => {
    const { ann } = await dayOf(THREE);
    const model = digestModel(() => words());
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    expect((await call(env, "PUT", "/admin/assistants/settings", { token: ADMIN, body: { digest_per_user_per_day: 0 } })).status).toBe(200);
    for (const [hour, minute, days] of [[21, 0, 0], [23, 31, 0], [8, 0, 1]] as const) {
      clockTo(hour, minute, days);
      await runMinute(env);
    }
    expect(model.asked()).toBe(0);
    expect(await db(env, "SELECT COUNT(*) AS n FROM digests")).toEqual([{ n: 0 }]);
    expect((await call(env, "GET", "/v1/digests/latest", { token: ann.token })).status).toBe(404);
  });

  it("a core with no model configured has no built-in assistant at work, and writes no short version either", async () => {
    const { ann } = await dayOf(THREE);
    const env = makeEnv();
    for (const [hour, minute, days] of [[21, 0, 0], [23, 31, 0], [8, 0, 1]] as const) {
      clockTo(hour, minute, days);
      await runMinute(env);
    }
    expect(await db(env, "SELECT COUNT(*) AS n FROM digests")).toEqual([{ n: 0 }]);
    expect((await call(env, "GET", "/v1/digests/latest", { token: ann.token })).status).toBe(404);
  });

  it("before 21:00, and on a day with no analysis, there is no digest to write and so no short version", async () => {
    const { ann } = await dayOf(THREE);
    const model = digestModel(() => words());
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    clockTo(20, 59);
    await runMinute(env);
    expect(await db(env, "SELECT COUNT(*) AS n FROM digests")).toEqual([{ n: 0 }]);
    // The day gets its short version (two answers that cannot be used), and the next day has nothing analysed.
    clockTo(21, 0);
    await runMinute(env);
    advance(MINUTE);
    await runMinute(env);
    expect(await digestOf(env, ann.token)).toMatchObject({ day: DAY, short: true });
    clockTo(23, 45, 1);
    await runMinute(env);
    expect((await stored(env)).map((d: any) => d.day)).toEqual([DAY]);
    expect(model.asked()).toBe(2);
    expect(await reason(env, ann.token)).toBe("nothing_analysed");
  });
});

describe("core#181: the short version and whatever else has the day", () => {
  it("a day held by a run that is asking the model is left to that run; a day that has its digest is left as it is", async () => {
    const { ann } = await dayOf(THREE);
    clockTo(21, 0);
    const env = makeEnv({ ...LLM, OUTBOUND: builtinModel() });
    const user = await userRow(env, ann.userId);
    const langOf = () => "en" as const;
    // No row yet and nothing holds the day: it could be written. Instead, a run takes the day first.
    await db(env, "INSERT INTO digests (user_id, day, status, due_at, claim_id, claim_expires_at) VALUES (?, ?, 'due', ?, 'clm_running', ?)", ann.userId, DAY, now(), now() + 10 * MINUTE);
    expect(await writeShortDigest(env, user, DAY, langOf)).toBeNull();
    expect(await stored(env)).toMatchObject([{ day: DAY, status: "due", summary: null, claim_id: "clm_running" }]);
    expect(await db(env, "SELECT COUNT(*) AS n FROM items WHERE digest_day IS NOT NULL")).toEqual([{ n: 0 }]);
    // The run's hold has run out (it died): now it is written, once.
    advance(11 * MINUTE);
    expect(await writeShortDigest(env, user, DAY, langOf)).toEqual({ items: 3, worth: 0 });
    expect(await writeShortDigest(env, user, DAY, langOf)).toBeNull();
    expect(await stored(env)).toMatchObject([{ day: DAY, status: "done", summary: SHORT_SUMMARY.en, question: "", assistant_id: null, claim_id: null }]);
    expect(await db(env, "SELECT SUM(digests) AS n FROM daily_counts")).toEqual([{ n: 1 }]);
  });

  it("a digest an assistant wrote is never written over", async () => {
    const { ann } = await dayOf(THREE);
    clockTo(21, 0);
    const env = makeEnv({ ...LLM, OUTBOUND: builtinModel() });
    await runMinute(env);
    const before = await digestOf(env, ann.token);
    expect(before).toMatchObject({ short: false, question: "What would you brew tomorrow?" });
    expect(await writeShortDigest(env, await userRow(env, ann.userId), DAY, () => "en")).toBeNull();
    clockTo(23, 31);
    await runMinute(env);
    expect(await digestOf(env, ann.token)).toEqual(before);
  });

  it("two at the same moment: one writes it, the other writes nothing, and the day is counted once", async () => {
    const { ann, ids } = await dayOf(EIGHT);
    clockTo(23, 30);
    const env = makeEnv({ ...LLM, OUTBOUND: builtinModel() });
    const user = await userRow(env, ann.userId);
    const both = await Promise.all([writeShortDigest(env, user, DAY, () => "en"), writeShortDigest(env, user, DAY, () => "en")]);
    expect(both.filter((b) => b !== null)).toEqual([{ items: 8, worth: 2 }]);
    expect(await db(env, "SELECT SUM(digests) AS n FROM daily_counts")).toEqual([{ n: 1 }]);
    expect(await db(env, "SELECT COUNT(*) AS n FROM digests")).toEqual([{ n: 1 }]);
    expect((await digestOf(env, ann.token)).worth.map((w: any) => w.item_id)).toEqual(ids.slice(0, 2));
  });

  it("the answers are spent and the short version did not get written (something else held the day): each minute nothing is claimed and nothing said, and it is written as soon as the day is free", async () => {
    const { ann } = await dayOf(THREE);
    clockTo(21, 0);
    const lines = logged();
    let env: any;
    // While the second answer is on its way something else takes the day and keeps it for ten minutes.
    const model = digestModel(async (n) => {
      if (n === 2) await db(env, "UPDATE digests SET claim_id = 'clm_other', claim_expires_at = ? WHERE user_id = ?", now() + 10 * MINUTE, ann.userId);
      return words();
    });
    env = makeEnv({ ...LLM, OUTBOUND: model.out });
    await runMinute(env);
    advance(MINUTE);
    await runMinute(env);
    // Both answers spent and said so; no short version, because the day was not this run's to write.
    expect(about(lines).slice(-1)).toEqual([`digest of ${DAY} (${ann.userId}) not written: the model has already answered 2 times for it; said once, it is not asked again for this day`]);
    expect(await stored(env)).toMatchObject([{ day: DAY, status: "due", claim_id: "clm_other" }]);
    const seen = async () => (await db(env, "SELECT last_seen_at FROM assistants WHERE user_id = ? AND built_in = 'worker'", ann.userId))[0].last_seen_at;
    const [said, claimed, last] = [about(lines).length, await claims(env), await seen()];
    for (let n = 0; n < 5; n++) {
      advance(MINUTE);
      await runMinute(env);
    }
    // As core#169 has it: the budget is looked at before anything is claimed.
    expect([model.asked(), await claims(env), await seen(), about(lines).length]).toEqual([2, claimed, last, said]);
    expect(await stored(env)).toMatchObject([{ day: DAY, status: "due" }]);
    // The hold runs out. The next run finds the answers spent and no digest, and writes it.
    advance(5 * MINUTE);
    await runMinute(env);
    advance(MINUTE);
    await runMinute(env);
    expect(model.asked()).toBe(2);
    expect(await digestOf(env, ann.token)).toMatchObject({ day: DAY, short: true, question: "" });
    expect(about(lines).slice(said)).toEqual([shortLine(DAY, ann.userId, "spent", 3, 0)]);
    expect(await claims(env)).toBe(claimed);
  });

  it("the write itself fails (the database refuses it): the run ends with one line and no error, the day is not left held, and the next run writes it", async () => {
    const { ann } = await dayOf(THREE);
    const lines = logged();
    const model = digestModel(() => down());
    const real = makeEnv({ ...LLM, OUTBOUND: model.out });
    // The same database, except that the batch that stores a short version is refused while `refuse` is on.
    let refuse = true;
    const env = beforeShortWrite(real, () => {
      if (refuse) throw new Error("the disk is full");
    });
    clockTo(23, 30);
    await runMinute(env);
    expect(model.asked()).toBe(0);
    expect(about(lines)).toEqual([`digest of ${DAY} (${ann.userId}): short version not written Error: the disk is full`]);
    // Nothing of it is stored, nothing holds the day, and no item was put into a digest.
    expect(await stored(real)).toEqual([{ day: DAY, status: "due", summary: null, question: null, worth: null, assistant_id: null, claim_id: null, read_at: null }]);
    expect(await db(real, "SELECT COUNT(*) AS n FROM items WHERE digest_day IS NOT NULL")).toEqual([{ n: 0 }]);
    expect(await db(real, "SELECT COALESCE(SUM(digests), 0) AS n FROM daily_counts")).toEqual([{ n: 0 }]);
    // A minute later the database takes it: written, by the very next run.
    refuse = false;
    advance(MINUTE);
    await runMinute(env);
    expect(await digestOf(real, ann.token)).toMatchObject({ day: DAY, short: true, question: "" });
    expect(about(lines).slice(1)).toEqual([shortLine(DAY, ann.userId, "late", 3, 0)]);
  });

  // Review F1 of core#183. The day is held in one step and written in the next; between the two the hold can go.
  const LOST: [string, (env: any, userId: string) => Promise<unknown>, string | null][] = [
    // What suspending an account does to everything its assistants hold (handlers/admin.ts).
    ["every claim of the account is put back", (env, userId) => env.DB.batch(releaseAllClaimsStatements(env, userId)), null],
    // A hold that ran out is anyone's: here a run that asks the model has the day now, for five minutes.
    ["the hold ran out and something else has taken the day", (env, userId) => db(env, "UPDATE digests SET claim_id = 'clm_other', claim_expires_at = ? WHERE user_id = ?", now() + 5 * MINUTE, userId), "clm_other"],
  ];
  for (const [what, lose, holder] of LOST) {
    it(`the hold is gone between taking the day and writing it (${what}): no digest is written, the day is not counted, no item is put into a digest and nothing is said; the day gets its digest later, with every item`, async () => {
      const { ann, ids } = await dayOf(THREE);
      const lines = logged();
      const model = digestModel(() => down());
      const real = makeEnv({ ...LLM, OUTBOUND: model.out });
      let writes = 0;
      const env = beforeShortWrite(real, async () => {
        if (++writes === 1) await lose(real, ann.userId);
      });
      clockTo(23, 30);
      await runMinute(env);
      expect(writes).toBe(1);
      // The day is as it was before the run, but for whoever holds it now: no digest, and nothing that goes with one.
      expect(await stored(real)).toEqual([{ day: DAY, status: "due", summary: null, question: null, worth: null, assistant_id: null, claim_id: holder, read_at: null }]);
      expect(await db(real, "SELECT COUNT(*) AS n FROM items WHERE digest_day IS NOT NULL")).toEqual([{ n: 0 }]);
      expect(await db(real, "SELECT COALESCE(SUM(digests), 0) AS n FROM daily_counts")).toEqual([{ n: 0 }]);
      expect((await call(real, "GET", "/v1/digests/latest", { token: ann.token })).status).toBe(404);
      // The run does not say it wrote one, and the call itself says it wrote nothing.
      expect(about(lines)).toEqual([]);
      if (holder) expect(await writeShortDigest(real, await userRow(real, ann.userId), DAY, () => "en")).toBeNull();
      // Once the day is free it is written, by the next run, and the three items are all in it.
      advance(6 * MINUTE);
      await runMinute(env);
      expect(writes).toBe(2);
      expect(model.asked()).toBe(0);
      const d = await digestOf(real, ann.token);
      expect(d).toMatchObject({ day: DAY, short: true, summary: SHORT_SUMMARY.en, question: "", counts: { saved: 3, worth: 0 } });
      expect(d.rest.map((r: any) => r.item_id).sort()).toEqual([...ids].sort());
      expect(about(lines)).toEqual([shortLine(DAY, ann.userId, "late", 3, 0)]);
      expect(await stored(real)).toMatchObject([{ day: DAY, status: "done", assistant_id: null, claim_id: null }]);
      expect(await db(real, "SELECT COUNT(*) AS n FROM items WHERE digest_day = ?", DAY)).toEqual([{ n: 3 }]);
      expect(await db(real, "SELECT SUM(digests) AS n FROM daily_counts")).toEqual([{ n: 1 }]);
    });
  }

  it("the hold ran out and another process wrote the day's short version meanwhile: this one writes nothing over it and says nothing, and the day is counted once", async () => {
    const { ann } = await dayOf(THREE);
    const lines = logged();
    const model = digestModel(() => down());
    const real = makeEnv({ ...LLM, OUTBOUND: model.out });
    let writes = 0;
    let other: unknown;
    const env = beforeShortWrite(real, async () => {
      if (++writes !== 1) return;
      await db(real, "UPDATE digests SET claim_expires_at = ? WHERE user_id = ?", now() - 1, ann.userId);
      other = await writeShortDigest(real, await userRow(real, ann.userId), DAY, () => "en");
    });
    clockTo(23, 30);
    await runMinute(env);
    expect([writes, other]).toEqual([1, { items: 3, worth: 0 }]);
    // The digest is the other one's, whole; this run added nothing to it: not a second count, and not a line.
    expect(about(lines)).toEqual([]);
    expect(await stored(real)).toMatchObject([{ day: DAY, status: "done", summary: SHORT_SUMMARY.en, question: "", assistant_id: null, claim_id: null }]);
    expect(await db(real, "SELECT SUM(digests) AS n FROM daily_counts")).toEqual([{ n: 1 }]);
    expect(await db(real, "SELECT COUNT(*) AS n FROM items WHERE digest_day = ?", DAY)).toEqual([{ n: 3 }]);
  });

  it("days that were missed before go into it like into any digest: it covers them, and says which days", async () => {
    // The 24th has three items and no digest (nothing ran that evening or the day after until now); the 25th has one more.
    const { off, ann, helper, ids } = await dayOf(THREE, { steps: ["analysis", "digest"] });
    clockTo(12, 0, 1);
    const more = await analyse(off, ann, helper, [{ title: `${SAVED} note 4`, summary: `One more thought about ${SAVED}.`, keyFact: "Text, 5 words", verdict: "worth_deep_dive" }]);
    // The digest becomes the built-in assistant's on the 25th, and its model cannot be used.
    const builtIn = (await db(off, "SELECT id FROM assistants WHERE user_id = ? AND built_in = 'worker'", ann.userId))[0].id;
    expect((await call(off, "PATCH", "/v1/settings", { token: ann.token, body: { roles: { digest: builtIn } } })).status).toBe(200);
    clockTo(21, 0, 1);
    const env = makeEnv({ ...LLM, OUTBOUND: digestModel(() => words()).out });
    await runMinute(env);
    advance(MINUTE);
    await runMinute(env);
    const d = await digestOf(env, ann.token);
    expect(d).toMatchObject({ day: NEXT, short: true, counts: { saved: 4, worth: 1 } });
    expect([...d.worth, ...d.rest].map((x: any) => x.item_id).sort()).toEqual([...ids, ...more].sort());
    expect(await db(env, "SELECT covers FROM digests WHERE day = ?", NEXT)).toEqual([{ covers: JSON.stringify([DAY, NEXT]) }]);
  });
});

describe("core#181: what else reads a digest", () => {
  /** The 24th gets a short version; the 25th gets the model's own digest. */
  async function twoDays() {
    const a = await dayOf(THREE);
    clockTo(21, 0);
    let bad = true;
    const env = makeEnv({ ...LLM, OUTBOUND: digestModel(() => (bad ? words() : null)).out });
    await runMinute(env);
    advance(MINUTE);
    await runMinute(env);
    bad = false;
    return { ...a, env, write: () => (bad = false) };
  }

  it("the account's download says which digest is a short version, and has it as it is: the sentence, no question, nobody's signature", async () => {
    const { off, ann, helper, env } = await twoDays();
    clockTo(12, 0, 1);
    await analyse(off, ann, helper, [{ title: `${SAVED} note 4`, summary: `One more thought about ${SAVED}.`, verdict: "skippable" }]);
    clockTo(21, 0, 1);
    await runMinute(env);
    const exported = (await call(env, "GET", "/v1/export", { token: ann.token })).json;
    expect(exported.digests.map((d: any) => ({ day: d.day, short: d.short, summary: d.summary, question: d.question, assistant: d.assistant.name, entries: d.entries.length }))).toEqual([
      { day: DAY, short: true, summary: SHORT_SUMMARY.en, question: "", assistant: "", entries: 3 },
      { day: NEXT, short: false, summary: "This digest covers 1 things.", question: "What would you brew tomorrow?", assistant: "Built-in assistant", entries: 1 },
    ]);
  });

  it("an assistant analysing a later item is not handed the short version's sentence as an earlier digest to compare with; a digest an assistant wrote still is", async () => {
    const { off, ann, helper, env } = await twoDays();
    clockTo(12, 0, 1);
    const related = async (text: string) => {
      const id = await saveText(off, ann.token, text);
      await coreTriage(off);
      await refresh(off, helper);
      const c = await claim(off, helper.access, "analysis");
      const r = await call(off, "GET", `/v1/assistant/items/${id}/context?for=analysis`, { token: helper.access });
      expect(r.status).toBe(200);
      expect((await submit(off, helper.access, c.claim_id, [analysis(id, { verdict: "skippable" })])).status).toBe(200);
      return { digests: r.json.related.filter((x: any) => x.kind === "digest").map((x: any) => x.ref), all: JSON.stringify(r.json) };
    };
    const first = await related(`A fourth thought about ${SAVED}.`);
    expect(first.digests).toEqual([]);
    expect(first.all).not.toContain(SHORT_SUMMARY.en);
    // The 25th gets the model's digest: from then on that one goes out, and the short version of the 24th still does not.
    clockTo(21, 0, 1);
    await runMinute(env);
    expect(await digestOf(env, ann.token)).toMatchObject({ day: NEXT, short: false });
    clockTo(12, 0, 2);
    const second = await related(`A fifth thought about ${SAVED}.`);
    expect(second.digests).toEqual([NEXT]);
    expect(second.all).not.toContain(SHORT_SUMMARY.en);
  });

  it("a digest the model wrote is what it was before: not short, signed, with its question, and the same stored row", async () => {
    const { ann, ids } = await dayOf(THREE);
    clockTo(21, 0);
    const env = makeEnv({ ...LLM, OUTBOUND: builtinModel() });
    await runMinute(env);
    const d = await digestOf(env, ann.token);
    expect(d).toMatchObject({ day: DAY, short: false, summary: "This digest covers 3 things.", question: "What would you brew tomorrow?", worth: [], counts: { saved: 3, worth: 0 }, assistant: { name: "Built-in assistant" } });
    expect(d.rest.map((r: any) => r.item_id)).toEqual(ids);
    const [row] = await stored(env);
    expect(row).toMatchObject({ day: DAY, status: "done", summary: "This digest covers 3 things.", question: "What would you brew tomorrow?", worth: [] });
    expect(row.assistant_id).toBe(d.assistant.id);
    expect(row.assistant_id).not.toBeNull();
  });
});
