// core#42 (spec acceptance K26): a daily digest whose summary agrees with the snapshot but is not in the language the digest is
// written in is asked for once more, inside the digest's two paid answers. Which answer stands is settled against the snapshot
// as it is then: the first, if it passes now; else the second, if it agrees and its summary is judged to be in the language (a
// summary too short to judge is not); else the first. A digest with both a wrong count and a wrong language is the count's (K27),
// and one that is stored is never rewritten.
// The model is a stand-in and every item and sentence here is made up.
import { describe, expect, it } from "vitest";
import { judgedIn, writtenIn } from "../src/builtin";
import { advance } from "../src/clock";
import { runMinute } from "../src/cron";
import { builtinCorrection } from "../src/services/digestcheck";
import { digestCallsSpent } from "../src/services/work";
import { analysed, builtinModel, call, db, HOUR_MS, LLM, makeEnv, refresh, withHelper, type Connected, type Outbound, type Session } from "./helpers";

const isDigest = (c: any) => c.request.system.startsWith("You write");
const contentOf = (c: any) => JSON.parse(c.request.messages[0].content);

const ZH_ANALYSIS = "关于泡茶的一条简短笔记。";
const EN_ANALYSIS = "A short note on brewing tea."; // the helpers' default

/** What the stand-in says: a summary, a question, and one line for every item the digest may call worth a deep dive. */
type Say = { summary: string; question: string; line: string };
const en = (n: number): Say => ({
  summary: `This digest covers ${n} items about brewing green tea: cooler water and a shorter steep change the taste.`,
  question: "Which brewing change would you try first?",
  line: "Worth a closer look: the brewing note.",
});
const zh = (n: number): Say => ({
  summary: `这份每日摘要汇总了 ${n} 条关于冲泡绿茶的解读，说的是较低的水温和较短的浸泡时间怎样改变茶味。`,
  question: "你想先试哪一种冲泡方法？",
  line: "值得细读：这条冲泡笔记。",
});

/**
 * One step of the stand-in, in the order the digest is asked: something to say; text that is not JSON; an answer the model was
 * paid for but that has no text; or no answer at all (an HTTP status, which costs nothing).
 */
type Step = Say | { raw: string } | { empty: true } | { status: number };

/** A stand-in whose nth digest answer is `steps[n - 1]` (the last one repeats). `before` runs when the nth digest request arrives. */
function answering(calls: any[], steps: Step[], before?: (n: number) => Promise<void>): Outbound {
  const others = builtinModel(calls);
  return async (url, init) => {
    const request = url.endsWith("/v1/messages") ? JSON.parse(String(init?.body)) : null;
    if (!request || !String(request.system).startsWith("You write")) return others(url, init);
    calls.push({ url, request });
    const n = calls.filter(isDigest).length;
    if (before) await before(n);
    const step = steps[Math.min(n, steps.length) - 1];
    if ("status" in step) return new Response("no", { status: step.status });
    const reply = (content: unknown[]) =>
      Response.json({ id: "msg_test", type: "message", role: "assistant", model: request.model, stop_reason: "end_turn", content, usage: { input_tokens: 120, output_tokens: 40 } });
    if ("empty" in step) return reply([]);
    if ("raw" in step) return reply([{ type: "text", text: step.raw }]);
    const input = JSON.parse(request.messages[0].content);
    const worth = input.analyses.filter((a: any) => a.verdict === "worth_deep_dive").map((a: any) => ({ item_id: a.item_id, line: step.line }));
    return reply([{ type: "text", text: JSON.stringify({ summary: step.summary, worth, question: step.question }) }]);
  };
}

interface Day {
  off: ReturnType<typeof makeEnv>;
  ann: Session;
  helper: Connected;
  ids: string[];
}

/**
 * A day whose analyses are `zh` Chinese ones and `en` English ones (handed in by a connected assistant, each worth a deep dive),
 * for an account in `account` with the switch "always use my language" on or off, and the clock at 21:00 or later.
 */
async function day(opts: { account?: "en" | "zh"; mine?: boolean; zh?: number; en?: number }): Promise<Day> {
  const off = makeEnv();
  const { ann, helper } = await withHelper(off, ["analysis"]);
  const settings = { ...(opts.account ? { lang: opts.account } : {}), ...(opts.mine ? { always_my_language: true } : {}) };
  if (Object.keys(settings).length > 0) expect((await call(off, "PATCH", "/v1/settings", { token: ann.token, body: settings })).status).toBe(200);
  const ids: string[] = [];
  if (opts.zh) ids.push(...(await analysed(off, ann, helper, Array.from({ length: opts.zh }, (_, k) => `第 ${k + 1} 条关于泡茶的想法。`), { summary: ZH_ANALYSIS })));
  if (opts.en) ids.push(...(await analysed(off, ann, helper, Array.from({ length: opts.en }, (_, k) => `Thought number ${k + 1} about tea and brewing.`), { summary: EN_ANALYSIS })));
  advance(9 * HOUR_MS);
  await refresh(off, helper); // the helper's credential lasts an hour
  return { off, ann, helper, ids };
}

/** What is stored of the digest, straight from the database. */
async function stored(env: any, userId: string) {
  const rows = await db(env, "SELECT day, status, summary, question, worth, created_at FROM digests WHERE user_id = ?", userId);
  expect(rows).toHaveLength(1);
  const row = rows[0];
  return { ...row, lines: (JSON.parse(row.worth ?? "[]") as { line: string }[]).map((w) => w.line) } as { day: string; status: string; summary: string; question: string; created_at: number; lines: string[] };
}
const latest = async (env: any, token: string) => (await call(env, "GET", "/v1/digests/latest", { token })).json;
/** What the model's answers for digests are on record as costing. */
async function paid(env: any) {
  const rows = (await db(env, "SELECT calls, input_tokens, output_tokens FROM usage_records WHERE kind = 'digest'")) as { calls: number; input_tokens: number; output_tokens: number }[];
  return { calls: rows.reduce((n, r) => n + r.calls, 0), input: rows.reduce((n, r) => n + r.input_tokens, 0), output: rows.reduce((n, r) => n + r.output_tokens, 0) };
}
/** Three more Cron runs, a minute apart: whatever was going to be asked has been asked by then. */
async function ticks(env: any) {
  for (let n = 0; n < 3; n++) {
    advance(60_000);
    await runMinute(env);
  }
}

/** The stand-in's sentences are what the cases take them for: the count check passes both, the language check tells them apart. */
describe("core#42: the fixtures", () => {
  it("both summaries agree with a digest of 3, and each is in its own language only", () => {
    for (const say of [en(3), zh(3)]) expect(builtinCorrection(say.summary, 3)).toBeNull();
    expect(writtenIn("en", en(3).summary) && !writtenIn("zh", en(3).summary)).toBe(true);
    expect(writtenIn("zh", zh(3).summary) && !writtenIn("en", zh(3).summary)).toBe(true);
  });

  // The two questions the check answers. `writtenIn`: is there a fault to ask about (a text too short to judge has none).
  // `judgedIn`: has the text been shown to be in the language (a text too short to judge has shown nothing).
  it("a text too short to judge passes `writtenIn` in either language and `judgedIn` in neither; a full summary is judged the same by both", () => {
    for (const short of ["OK.", "3 / 3", "都在讲茶"]) {
      for (const lang of ["zh", "en"] as const) expect([writtenIn(lang, short), judgedIn(lang, short)]).toEqual([true, false]);
    }
    for (const lang of ["zh", "en"] as const) {
      for (const say of [en(3), zh(3)]) expect(judgedIn(lang, say.summary)).toBe(writtenIn(lang, say.summary));
    }
    // The floor is the one `writtenIn` has: five letters are judged, four are not.
    expect([judgedIn("zh", "都在讲泡茶"), judgedIn("en", "都在讲泡茶")]).toEqual([true, false]);
    expect([judgedIn("en", "Notes"), judgedIn("zh", "Notes")]).toEqual([true, false]);
  });
});

describe("core#42: most of the day's analyses decide the language, and a summary in another one is asked for once more", () => {
  it("most in Chinese, an English account: an English summary is asked about again, and the Chinese answer is the one stored (summary, question and worth)", async () => {
    const { ann, ids } = await day({ zh: 2, en: 1 });
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [en(3), zh(3)]) });
    await runMinute(env);
    const asked = calls.filter(isDigest);
    expect(asked).toHaveLength(2);
    // Both asks are for the same language and the same snapshot; only the second carries the correction.
    for (const a of asked) expect(a.request.system).toContain("Write in 简体中文 (most of the analyses are in it)");
    expect(contentOf(asked[0])).toMatchObject({ total: 3 });
    expect(contentOf(asked[0]).correction).toBeUndefined();
    expect(contentOf(asked[1])).toMatchObject({ total: 3 });
    const correction: string = contentOf(asked[1]).correction;
    expect(correction).toContain("Your summary was not written in 简体中文 (most of the analyses are in it)");
    expect(correction).toContain('the summary, every line in "worth" and the question');
    expect(correction).toContain("Do not translate it into another language");
    // The language's correction says nothing about a number: the count was right.
    expect(correction).not.toMatch(/\d/);
    const row = await stored(env, ann.userId);
    expect(row).toMatchObject({ status: "done", summary: zh(3).summary, question: zh(3).question });
    expect(row.lines).toEqual(ids.map(() => zh(3).line));
    const d = await latest(env, ann.token);
    expect(d).toMatchObject({ summary: zh(3).summary, question: zh(3).question });
    expect(d.counts.saved).toBe(3);
    // Two answers were paid for and both are on record; the digest's own counter says the same.
    expect(await paid(env)).toEqual({ calls: 2, input: 240, output: 80 });
    expect(await digestCallsSpent(env, ann.userId, row.day)).toBe(2);
    await ticks(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
  });

  it("the control: a Chinese summary on that day is one call, stored as written", async () => {
    const { ann } = await day({ zh: 2, en: 1 });
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [zh(3), en(3)]) });
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(1);
    expect(await stored(env, ann.userId)).toMatchObject({ summary: zh(3).summary, question: zh(3).question });
    expect(await paid(env)).toEqual({ calls: 1, input: 120, output: 40 });
  });

  it("most in English, a Chinese account: a Chinese summary is asked about again, and the English answer is the one stored", async () => {
    const { ann } = await day({ account: "zh", en: 2, zh: 1 });
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [zh(3), en(3)]) });
    await runMinute(env);
    const asked = calls.filter(isDigest);
    expect(asked).toHaveLength(2);
    for (const a of asked) expect(a.request.system).toContain("Write in the language the item's own text is written in (most of the analyses are in it)");
    const correction: string = contentOf(asked[1]).correction;
    expect(correction).toContain("Your summary was not written in the language the item's own text is written in (most of the analyses are in it)");
    expect(correction).toContain("Do not translate it into another language");
    expect(await stored(env, ann.userId)).toMatchObject({ summary: en(3).summary, question: en(3).question });
    expect(await paid(env)).toEqual({ calls: 2, input: 240, output: 80 });
  });

  it("the control: an English summary on that day is one call, stored as written", async () => {
    const { ann } = await day({ account: "zh", en: 2, zh: 1 });
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [en(3), zh(3)]) });
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(1);
    expect(await stored(env, ann.userId)).toMatchObject({ summary: en(3).summary });
  });
});

describe("core#42: an even split goes to the account's language", () => {
  for (const c of [
    { account: "zh", wrong: en(2), right: zh(2), prompt: "Write in 简体中文, whatever language the analyses are in: translate what you report", named: "简体中文" },
    { account: "en", wrong: zh(2), right: en(2), prompt: "Write in English, whatever language the analyses are in: translate what you report", named: "English" },
  ] as const) {
    it(`one Chinese analysis and one English, a ${c.account} account: a summary in the other language is asked about again, with translation`, async () => {
      const { ann } = await day({ account: c.account, zh: 1, en: 1 });
      const calls: any[] = [];
      const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [c.wrong, c.right]) });
      await runMinute(env);
      const asked = calls.filter(isDigest);
      expect(asked).toHaveLength(2);
      for (const a of asked) expect(a.request.system).toContain(c.prompt);
      const correction: string = contentOf(asked[1]).correction;
      expect(correction).toContain(`Your summary was not written in ${c.named}. Write the digest again in ${c.named}, whatever language the analyses are in`);
      expect(correction).toContain("translating what you report");
      expect(await stored(env, ann.userId)).toMatchObject({ summary: c.right.summary, question: c.right.question });
      expect(await paid(env)).toEqual({ calls: 2, input: 240, output: 80 });
    });

    it(`the control, a ${c.account} account: a summary in the account's language is one call, stored as written`, async () => {
      const { ann } = await day({ account: c.account, zh: 1, en: 1 });
      const calls: any[] = [];
      const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [c.right, c.wrong]) });
      await runMinute(env);
      expect(calls.filter(isDigest)).toHaveLength(1);
      expect(await stored(env, ann.userId)).toMatchObject({ summary: c.right.summary });
    });
  }
});

describe('core#42: with "always use my language" on it is the account\'s language, whatever the day\'s analyses are in', () => {
  // The pre-fix baseline of this issue (comment 7342249029): a Chinese account with the switch on, three English analyses.
  it("group A, a Chinese account and an English day: the English summary is asked about again; the database and the latest digest are Chinese", async () => {
    const { ann, ids } = await day({ account: "zh", mine: true, en: 3 });
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [en(3), zh(3)]) });
    await runMinute(env);
    const asked = calls.filter(isDigest);
    expect(asked).toHaveLength(2);
    for (const a of asked) expect(a.request.system).toContain("Write in 简体中文, whatever language the analyses are in");
    expect(contentOf(asked[0]).correction).toBeUndefined();
    expect(contentOf(asked[1]).correction).toContain("Your summary was not written in 简体中文");
    // The same snapshot both times: the same members, the same total.
    for (const a of asked) {
      expect(contentOf(a).total).toBe(3);
      expect(contentOf(a).analyses.map((x: any) => x.item_id).sort()).toEqual([...ids].sort());
    }
    const row = await stored(env, ann.userId);
    expect(row).toMatchObject({ status: "done", summary: zh(3).summary, question: zh(3).question });
    expect(row.lines).toEqual(ids.map(() => zh(3).line));
    expect(await latest(env, ann.token)).toMatchObject({ summary: zh(3).summary, question: zh(3).question });
    expect(await paid(env)).toEqual({ calls: 2, input: 240, output: 80 });
  });

  it("group B, the control: a Chinese first answer is one request and no second ask", async () => {
    const { ann } = await day({ account: "zh", mine: true, en: 3 });
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [zh(3), en(3)]) });
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(1);
    expect(await stored(env, ann.userId)).toMatchObject({ status: "done", summary: zh(3).summary, question: zh(3).question });
    expect(await latest(env, ann.token)).toMatchObject({ summary: zh(3).summary });
    expect(await paid(env)).toEqual({ calls: 1, input: 120, output: 40 });
  });

  it("an English account and a Chinese day: the Chinese summary is asked about again, and the English answer is stored", async () => {
    const { ann } = await day({ account: "en", mine: true, zh: 3 });
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [zh(3), en(3)]) });
    await runMinute(env);
    const asked = calls.filter(isDigest);
    expect(asked).toHaveLength(2);
    expect(contentOf(asked[1]).correction).toContain("Your summary was not written in English");
    expect(await stored(env, ann.userId)).toMatchObject({ summary: en(3).summary, question: en(3).question });
  });

  it("the switch decides, not the day: with it off the same English day keeps its English summary under a Chinese account, in one call", async () => {
    const { ann } = await day({ account: "zh", en: 3 });
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [en(3), zh(3)]) });
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(1);
    expect(await stored(env, ann.userId)).toMatchObject({ summary: en(3).summary });
  });
});

describe("core#42: a second ask that is no better leaves the first answer standing, and there is no further round", () => {
  // The first answer every time: English on a Chinese day, with the right count. What stands is all of it: summary, question and worth.
  const firstStands = async (env: any, d: Day, calls: any[], spent: { calls: number; input: number; output: number }) => {
    expect(calls.filter(isDigest)).toHaveLength(2);
    const row = await stored(env, d.ann.userId);
    expect(row).toMatchObject({ status: "done", summary: en(3).summary, question: en(3).question });
    expect(row.lines).toEqual(d.ids.map(() => en(3).line));
    expect(await latest(env, d.ann.token)).toMatchObject({ summary: en(3).summary, question: en(3).question });
    expect(await paid(env)).toEqual(spent);
    // No third ask on later Cron runs: the digest is written.
    await ticks(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
    expect(await paid(env)).toEqual(spent);
    expect(await stored(env, d.ann.userId)).toEqual(row);
  };
  const TWO = { calls: 2, input: 240, output: 80 };

  it("the second answer is still not in the language: the first stands, two answers on record", async () => {
    const d = await day({ zh: 3 });
    const calls: any[] = [];
    const again: Say = { summary: "This digest covers 3 items. All of them are short notes about tea.", question: "What will you brew tomorrow?", line: "Read this one again." };
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [en(3), again]) });
    await runMinute(env);
    await firstStands(env, d, calls, TWO);
  });

  // QA's group C (PR #49, comment 7382240716; Project's send-back, core#42 comment 7382292226). The first answer is a full English
  // summary of three tea notes with its question and three worth lines; the second says nothing. A summary too short to be judged
  // has not been shown to be in the language, so it does not take the first one's place.
  it('group C, the second answer cannot be judged ("OK.", "Continue?", no worth lines): the first stands with its question and worth, two answers on record', async () => {
    const d = await day({ zh: 3 });
    const calls: any[] = [];
    const again = { raw: JSON.stringify({ summary: "OK.", question: "Continue?", worth: [] }) };
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [en(3), again]) });
    await runMinute(env);
    // Two requests, one of them the correction.
    const asked = calls.filter(isDigest);
    expect(asked).toHaveLength(2);
    expect(contentOf(asked[0]).correction).toBeUndefined();
    expect(contentOf(asked[1]).correction).toContain("Your summary was not written in 简体中文");
    // The latest digest reads the first answer's three fields.
    const got = await latest(env, d.ann.token);
    expect(got).toMatchObject({ summary: en(3).summary, question: en(3).question });
    expect(got.worth.map((w: any) => w.line)).toEqual(d.ids.map(() => en(3).line));
    // The database has the same three, status done, two paid answers on record, and no later ask.
    await firstStands(env, d, calls, TWO);
  });

  // The same rule from its other sides. The second answer here is otherwise a good Chinese one (question and worth lines in Chinese):
  // what decides is its summary alone, and a summary that cannot be judged decides for the first.
  for (const [why, summary] of [
    ["has no letters at all", "3 / 3"],
    ["has four Chinese characters, one short of what is judged", "都在讲茶"],
    ["is nothing but a quotation, which the count leaves out", "“这份每日摘要说的是冲泡绿茶的几条解读。”"],
  ] as const) {
    it(`the second answer's summary ${why}: it cannot be judged, so the first stands (${summary})`, async () => {
      expect([writtenIn("zh", summary), judgedIn("zh", summary)]).toEqual([true, false]);
      expect(builtinCorrection(summary, 3)).toBeNull();
      const d = await day({ zh: 3 });
      const calls: any[] = [];
      const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [en(3), { ...zh(3), summary }]) });
      await runMinute(env);
      await firstStands(env, d, calls, TWO);
    });
  }

  it("the control at the floor: a second summary of five Chinese characters is judged, is in the language, and takes the first one's place whole", async () => {
    const summary = "都在讲泡茶";
    expect(judgedIn("zh", summary)).toBe(true);
    expect(builtinCorrection(summary, 3)).toBeNull();
    const d = await day({ zh: 3 });
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [en(3), { ...zh(3), summary }]) });
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
    const row = await stored(env, d.ann.userId);
    expect(row).toMatchObject({ status: "done", summary, question: zh(3).question });
    expect(row.lines).toEqual(d.ids.map(() => zh(3).line));
    expect(await latest(env, d.ann.token)).toMatchObject({ summary, question: zh(3).question });
    expect(await paid(env)).toEqual(TWO);
  });

  // Not K26's to judge (Project, 7382292226): what a judged second answer is like beyond the language of its summary. Replacement is whole.
  it("a second answer whose summary is judged to be in the language takes the first one's place whole, even with no worth lines of its own", async () => {
    const d = await day({ zh: 3 });
    const calls: any[] = [];
    const again = { raw: JSON.stringify({ summary: zh(3).summary, question: zh(3).question, worth: [] }) };
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [en(3), again]) });
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
    const row = await stored(env, d.ann.userId);
    expect(row).toMatchObject({ status: "done", summary: zh(3).summary, question: zh(3).question });
    expect(row.lines).toEqual([]);
    expect(await paid(env)).toEqual(TWO);
  });

  it("the second answer is not JSON (paid for): the first stands, two answers on record", async () => {
    const d = await day({ zh: 3 });
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [en(3), { raw: "not json" }]) });
    await runMinute(env);
    await firstStands(env, d, calls, TWO);
  });

  it("the second answer has no text (paid for): the first stands, two answers on record", async () => {
    const d = await day({ zh: 3 });
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [en(3), { empty: true }]) });
    await runMinute(env);
    await firstStands(env, d, calls, TWO);
  });

  it("the second ask gets no answer at all (a 500, which costs nothing): the first stands, one answer on record, and it is not tried again", async () => {
    const d = await day({ zh: 3 });
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [en(3), { status: 500 }]) });
    await runMinute(env);
    await firstStands(env, d, calls, { calls: 1, input: 120, output: 40 });
  });

  it("the second answer is in the language but has no question: it cannot be used, so the first stands", async () => {
    const d = await day({ zh: 3 });
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [en(3), { raw: JSON.stringify({ summary: zh(3).summary, worth: [] }) }]) });
    await runMinute(env);
    await firstStands(env, d, calls, TWO);
  });

  for (const [what, summary] of [
    ["states another number", "这份每日摘要汇总了 4 条关于冲泡绿茶的解读。"],
    ["gives the digest's number as how many were saved", "今天存入了3条。这些解读都在讲绿茶的冲泡。"],
  ] as const) {
    it(`the second answer is in the language but ${what}: it is not better, so the first stands (not the core's own sentence: the first agreed)`, async () => {
      const d = await day({ zh: 3 });
      const calls: any[] = [];
      expect(builtinCorrection(summary, 3)).not.toBeNull();
      const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [en(3), { ...zh(3), summary }]) });
      await runMinute(env);
      await firstStands(env, d, calls, TWO);
    });
  }
});

describe("core#42: the limits are the digest's own: two paid answers in all, counted across Cron runs", () => {
  it("one answer was already spent by an earlier run (unusable, paid for): no ask is left for the language, so the summary stands as written", async () => {
    const { ann } = await day({ zh: 3 });
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [{ raw: "not json" }, en(3), zh(3)]) });
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(1);
    expect(await db(env, "SELECT status FROM digests WHERE user_id = ?", ann.userId)).toEqual([{ status: "due" }]);
    advance(60_000);
    await runMinute(env);
    // The second answer of the two: English on a Chinese day, right count. It is stored; the third answer of the stand-in is never asked for.
    expect(calls.filter(isDigest)).toHaveLength(2);
    expect(contentOf(calls.filter(isDigest)[1]).correction).toBeUndefined();
    const row = await stored(env, ann.userId);
    expect(row).toMatchObject({ status: "done", summary: en(3).summary, question: en(3).question });
    expect(await paid(env)).toEqual({ calls: 2, input: 240, output: 80 });
    expect(await digestCallsSpent(env, ann.userId, row.day)).toBe(2);
    await ticks(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
  });

  it("an earlier run's ask that got no answer at all cost nothing, so the language still has its one ask", async () => {
    const { ann } = await day({ zh: 3 });
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [{ status: 503 }, en(3), zh(3)]) });
    await runMinute(env);
    expect(await paid(env)).toEqual({ calls: 0, input: 0, output: 0 });
    advance(60_000);
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(3); // three requests, two answers
    expect(await stored(env, ann.userId)).toMatchObject({ summary: zh(3).summary });
    expect(await paid(env)).toEqual({ calls: 2, input: 240, output: 80 });
  });

  it("a model that never writes in the language is asked twice and no more, on however many Cron runs", async () => {
    const { ann } = await day({ zh: 3 });
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [en(3)]) });
    for (let n = 0; n < 5; n++) {
      await runMinute(env);
      advance(60_000);
    }
    expect(calls.filter(isDigest)).toHaveLength(2);
    const row = await stored(env, ann.userId);
    expect(row).toMatchObject({ status: "done", summary: en(3).summary });
    expect(await paid(env)).toEqual({ calls: 2, input: 240, output: 80 });
    expect(await digestCallsSpent(env, ann.userId, row.day)).toBe(2);
    const usage = (await call(env, "GET", "/v1/usage", { token: ann.token })).json.assistants.find((u: any) => u.name === "Built-in assistant");
    expect(usage).toMatchObject({ calls: 2 });
  });
});

describe("core#42: a digest with a wrong count and a wrong language is the count's (K27): one second ask, for the count", () => {
  const WRONG_NUMBER = { ...en(3), summary: "You saved 4 items today, all of them about brewing green tea." };
  const WRONG_SCOPE = { ...en(3), summary: "You saved 3 items today, all of them about brewing green tea." };

  for (const [what, first] of [
    ["another number", WRONG_NUMBER],
    ["the digest's number as how many were saved", WRONG_SCOPE],
  ] as const) {
    it(`an English summary with ${what} on a Chinese day: the correction is the count's and nothing else, and a Chinese answer that agrees is stored`, async () => {
      const { ann } = await day({ zh: 3 });
      const calls: any[] = [];
      const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [first, zh(3)]) });
      await runMinute(env);
      const asked = calls.filter(isDigest);
      expect(asked).toHaveLength(2);
      // Word for word what the count rule sends when the language is right: nothing about the language is added to it.
      expect(contentOf(asked[1]).correction).toBe(builtinCorrection(first.summary, 3));
      expect(await stored(env, ann.userId)).toMatchObject({ summary: zh(3).summary, question: zh(3).question });
      expect(await paid(env)).toEqual({ calls: 2, input: 240, output: 80 });
      await ticks(env);
      expect(calls.filter(isDigest)).toHaveLength(2);
    });
  }

  it("the count's second answer agrees but is still in English: it is stored as the count rule stores it, and the language gets no ask of its own", async () => {
    const { ann, ids } = await day({ zh: 3 });
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [WRONG_NUMBER, en(3), zh(3)]) });
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
    const row = await stored(env, ann.userId);
    expect(row).toMatchObject({ summary: en(3).summary, question: en(3).question });
    expect(row.lines).toEqual(ids.map(() => en(3).line));
    await ticks(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
    expect(await paid(env)).toEqual({ calls: 2, input: 240, output: 80 });
  });

  it("the count is wrong both times: the core's own sentence, in the digest's language (Chinese), with the first answer's question and worth", async () => {
    const { ann, ids } = await day({ zh: 3 });
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [WRONG_NUMBER, { ...zh(3), summary: "今天存入了4条。" }]) });
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
    const row = await stored(env, ann.userId);
    expect(row).toMatchObject({ summary: "这份每日摘要汇总了 3 条解读。", question: WRONG_NUMBER.question });
    expect(row.lines).toEqual(ids.map(() => WRONG_NUMBER.line));
    expect(await paid(env)).toEqual({ calls: 2, input: 240, output: 80 });
  });

  it("the count's second ask fails: the core's own sentence in Chinese, as before", async () => {
    const { ann } = await day({ zh: 3 });
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [WRONG_NUMBER, { raw: "not json" }]) });
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
    expect(await stored(env, ann.userId)).toMatchObject({ summary: "这份每日摘要汇总了 3 条解读。", question: WRONG_NUMBER.question });
  });
});

describe("core#42: a digest that is stored is not written again", () => {
  it("one stored in the wrong language (the second ask was no better) stays as it is: later runs ask nothing, even from a model that would now answer in the language", async () => {
    const { ann } = await day({ zh: 3 });
    const calls: any[] = [];
    await runMinute(makeEnv({ ...LLM, OUTBOUND: answering(calls, [en(3)]) }));
    expect(calls.filter(isDigest)).toHaveLength(2);
    const before = await stored(makeEnv(), ann.userId);
    expect(before).toMatchObject({ status: "done", summary: en(3).summary });
    const later: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(later, [zh(3)]) });
    await ticks(env);
    advance(2 * HOUR_MS); // still the same evening for the account
    await runMinute(env);
    expect(later.filter(isDigest)).toHaveLength(0);
    expect(await stored(env, ann.userId)).toEqual(before);
    expect(await paid(env)).toEqual({ calls: 2, input: 240, output: 80 });
  });

  it("one stored before this check existed (written straight into the database, English on a Chinese day) is not asked about either", async () => {
    const { ann } = await day({ zh: 3 });
    // The first run stores the digest in one call, in Chinese; the row is then made the kind an older core stored.
    await runMinute(makeEnv({ ...LLM, OUTBOUND: answering([], [zh(3)]) }));
    await db(makeEnv(), "UPDATE digests SET summary = ?, question = ? WHERE user_id = ?", en(3).summary, en(3).question, ann.userId);
    const before = await stored(makeEnv(), ann.userId);
    const later: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(later, [zh(3)]) });
    await ticks(env);
    expect(later.filter(isDigest)).toHaveLength(0);
    expect(await stored(env, ann.userId)).toEqual(before);
    expect(await latest(env, ann.token)).toMatchObject({ summary: en(3).summary, question: en(3).question });
  });
});

describe("core#42: the set can grow while the model writes the second time", () => {
  /** A stand-in that lets one more Chinese analysis land when the second digest request arrives. */
  const landing = (d: Day, calls: any[], steps: Step[]) =>
    answering(calls, steps, async (n) => {
      if (n === 2) await analysed(d.off, d.ann, d.helper, ["一条在写摘要的时候才存进来的想法。"], { summary: ZH_ANALYSIS });
    });

  it("a second answer in the language that says the number as it is now is the one stored", async () => {
    const d = await day({ zh: 3 });
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: landing(d, calls, [en(3), zh(4)]) });
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
    expect(await stored(env, d.ann.userId)).toMatchObject({ summary: zh(4).summary, question: zh(4).question });
    expect((await latest(env, d.ann.token)).counts.saved).toBe(4);
  });

  it("the second answer is no better and the first one's number is no longer the digest's: neither is stored, the summary is the core's own sentence with the first answer's question", async () => {
    const d = await day({ zh: 3 });
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: landing(d, calls, [en(3), { raw: "not json" }]) });
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
    expect(await stored(env, d.ann.userId)).toMatchObject({ status: "done", summary: "这份每日摘要汇总了 4 条解读。", question: en(3).question });
    expect((await latest(env, d.ann.token)).counts.saved).toBe(4);
  });

  it("the second answer is no better and the first states no number: the first stands, for the set as it is now", async () => {
    const d = await day({ zh: 3 });
    const calls: any[] = [];
    const first: Say = { ...en(3), summary: "A day of notes about brewing green tea with cooler water." };
    const env = makeEnv({ ...LLM, OUTBOUND: landing(d, calls, [first, { raw: "not json" }]) });
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
    expect(await stored(env, d.ann.userId)).toMatchObject({ summary: first.summary, question: first.question });
    expect((await latest(env, d.ann.token)).counts.saved).toBe(4);
  });
});

describe("core#42: the language can change while the model writes the second time: a first answer that passes for the set as it is now stands", () => {
  // QA's case D (core#42 comment 7382321306; Project's ruling 7382416143). Two Chinese analyses and one English one, an English
  // account, the switch off: the digest is to be in Chinese, and an English first summary is asked about again. While the model
  // writes the second time one more English analysis lands: two and two, so the language is the account's, English, and the
  // first summary now has no fault. The first answer is judged first, for the set as it is now; a tie goes to the first.
  const SECOND = { question: "Second question?", line: "Second line." };
  const flipping = async (steps: Step[]) => {
    const d = await day({ account: "en", zh: 2, en: 1 });
    const calls: any[] = [];
    const env = makeEnv({
      ...LLM,
      OUTBOUND: answering(calls, steps, async (n) => {
        if (n === 2) await analysed(d.off, d.ann, d.helper, ["One more thought about tea, saved while the digest was being written."], { summary: EN_ANALYSIS });
      }),
    });
    await runMinute(env);
    // Two requests, one of them the correction, which asked for Chinese: that was the language when it was sent.
    const asked = calls.filter(isDigest);
    expect(asked).toHaveLength(2);
    expect(contentOf(asked[0]).correction).toBeUndefined();
    expect(contentOf(asked[1]).correction).toContain("Your summary was not written in 简体中文");
    expect(contentOf(asked[1]).total).toBe(3);
    // Both answers were paid for and are on record, whichever stands.
    expect(await paid(env)).toEqual({ calls: 2, input: 240, output: 80 });
    const row = await stored(env, d.ann.userId);
    expect(row.status).toBe("done");
    const got = await latest(env, d.ann.token);
    expect(got.counts.saved).toBe(4);
    expect({ summary: got.summary, question: got.question, lines: got.worth.map((w: any) => w.line) }).toEqual({ summary: row.summary, question: row.question, lines: row.lines });
    // No third ask on later Cron runs.
    await ticks(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
    expect(await stored(env, d.ann.userId)).toEqual(row);
    return row;
  };

  it("case D, both answers say the same sentence: the first stands with its own question and its three worth lines", async () => {
    const same = "Cooler water changes how green tea tastes.";
    expect(builtinCorrection(same, 4)).toBeNull();
    expect([writtenIn("zh", same), writtenIn("en", same)]).toEqual([false, true]);
    const row = await flipping([{ ...en(3), summary: same }, { ...SECOND, summary: same }]);
    expect(row).toMatchObject({ summary: same, question: en(3).question });
    expect(row.lines).toEqual([en(3).line, en(3).line, en(3).line]);
  });

  it("case D′, two different summaries that both pass: the first one's summary, question and worth stand (it is not the sameness that decides)", async () => {
    const one = "Cooler water changes how green tea tastes.";
    const two = "A shorter steep keeps green tea from turning bitter.";
    for (const text of [one, two]) {
      expect(builtinCorrection(text, 4)).toBeNull();
      expect(judgedIn("en", text)).toBe(true);
    }
    const row = await flipping([{ ...en(3), summary: one }, { ...SECOND, summary: two }]);
    expect(row).toMatchObject({ summary: one, question: en(3).question });
    expect(row.lines).toEqual([en(3).line, en(3).line, en(3).line]);
  });

  // The other two steps of the order, on the same day. Here the first still has a fault for the set as it is now: its number.
  it("the first is now in the language but states the number as it was: a second answer in the language with the number as it is now takes its place whole", async () => {
    const row = await flipping([en(3), { ...SECOND, summary: en(4).summary }]);
    expect(row).toMatchObject({ summary: en(4).summary, question: SECOND.question });
    expect(row.lines).toEqual([SECOND.line, SECOND.line, SECOND.line]);
  });

  it("the first states the number as it was and the second is in Chinese, as it was asked: neither is stored, the summary is the core's own sentence in English with the first answer's question and worth", async () => {
    const row = await flipping([en(3), zh(4)]);
    expect(row).toMatchObject({ summary: "This daily digest covers 4 analyses.", question: en(3).question });
    expect(row.lines).toEqual([en(3).line, en(3).line, en(3).line]);
  });
});

describe("core#42: text the script check cannot place is left alone, and mixed text is judged by the same thresholds as an analysis", () => {
  // The check is `writtenIn`: by script, a heuristic. Fewer than five letters are not judged; addresses and quoted words are left out;
  // for 简体中文 at least 30% of the letters are Chinese characters; for a Latin-script target fewer than 30% are in another script.
  const oneCall = async (target: { account?: "en" | "zh"; mine?: boolean; zh?: number; en?: number }, summary: string) => {
    const { ann } = await day(target);
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [{ ...en(3), summary }, zh(3)]) });
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(1);
    expect(await stored(env, ann.userId)).toMatchObject({ summary });
    expect(await paid(env)).toEqual({ calls: 1, input: 120, output: 40 });
  };

  for (const [why, summary] of [
    ["fewer than five letters", "OK."],
    ["no letters at all", "3 / 3"],
    ["Chinese with Latin names in it, Chinese characters well above 30% of the letters", "这份每日摘要汇总了 3 条解读：Cloudflare Workers 的定时任务、D1 的迁移办法，还有 TypeScript 泛型的写法。"],
    ["Chinese that quotes a long English title: quoted words are left out", "今天的三条解读都在讲“How to brew green tea with cooler water and a shorter steep”这一篇。"],
  ] as const) {
    it(`a Chinese day, ${why}: not asked again (${summary})`, async () => {
      expect(writtenIn("zh", summary)).toBe(true);
      await oneCall({ zh: 3 }, summary);
    });
  }

  for (const [why, summary] of [
    ["English that names a person in Chinese characters", "Three notes about tea today, the longest one written by 张伟 after the tasting."],
    ["English that quotes a Chinese title: quoted words are left out", "All three notes are about 《绿茶的冲泡水温与浸泡时间》 and what it says about cooler water."],
  ] as const) {
    it(`an English day, ${why}: not asked again (${summary})`, async () => {
      expect(writtenIn("en", summary)).toBe(true);
      await oneCall({ en: 3 }, summary);
    });
  }

  for (const [why, target, summary, right] of [
    ["mostly English with a few Chinese words (Chinese characters under 30% of the letters) on a Chinese day", { zh: 3 }, "Three notes about Cloudflare Workers, TypeScript generics and D1 migrations, 都很值得一读。", zh(3)],
    ["Japanese kana on a Chinese day (neither language)", { zh: 3 }, "これはにほんごのめもですきょうはおちゃのいれかたについてかきました", zh(3)],
    ["half Chinese on an English day (other scripts at 30% of the letters or more)", { en: 3 }, "今天的三条解读都在讲绿茶的冲泡水温。Read them again.", en(3)],
  ] as const) {
    it(`${why}: asked again, and the answer in the language is stored`, async () => {
      const { ann } = await day(target);
      const calls: any[] = [];
      const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [{ ...en(3), summary }, right]) });
      await runMinute(env);
      expect(calls.filter(isDigest)).toHaveLength(2);
      expect(await stored(env, ann.userId)).toMatchObject({ summary: right.summary });
    });
  }

  it("the cost of a heuristic: a Chinese summary that is mostly Latin names is asked about again; when the second answer is the same, the first stands as written", async () => {
    const summary = "摘要：Cloudflare Workers、TypeScript generics、Playwright fixtures、Tailwind utilities 四篇。";
    expect(writtenIn("zh", summary)).toBe(false);
    const { ann } = await day({ zh: 3 });
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [{ ...zh(3), summary }]) });
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
    expect(await stored(env, ann.userId)).toMatchObject({ summary, question: zh(3).question });
    expect(await paid(env)).toEqual({ calls: 2, input: 240, output: 80 });
  });

  it("only the summary is judged: a Chinese summary with an English question and English worth lines is one call, stored as written", async () => {
    const { ann, ids } = await day({ zh: 3 });
    const calls: any[] = [];
    const mixed: Say = { summary: zh(3).summary, question: en(3).question, line: en(3).line };
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [mixed, zh(3)]) });
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(1);
    const row = await stored(env, ann.userId);
    expect(row).toMatchObject({ summary: zh(3).summary, question: en(3).question });
    expect(row.lines).toEqual(ids.map(() => en(3).line));
  });
});
