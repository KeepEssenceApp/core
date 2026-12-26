// core#3 / internal-qa #27: a daily digest's summary does not contradict its snapshot.
// The QA fixture: sixteen distinct analysed items, no worth rows, and a model whose summary says fifteen.
// Every item and every sentence here is made up.
import { describe, expect, it } from "vitest";
import { advance } from "../src/clock";
import { runMinute } from "../src/cron";
import { analysed, builtinModel, call, claim, db, HOUR_MS, LLM, makeEnv, refresh, SHORT_SUMMARY, submit, withHelper, type Outbound } from "./helpers";

const isDigest = (c: any) => c.request.system.startsWith("You write");
const contentOf = (c: any) => JSON.parse(typeof c.request.messages[0].content === "string" ? c.request.messages[0].content : c.request.messages[0].content[0].text);
const SKIPPABLE = { verdict: "skippable" };

/** A day with `n` analysed items and no worth rows (the helper marks them skippable), and the clock at 21:20. */
async function dayOf(n: number, lang?: string, steps = ["analysis"], extra: Record<string, unknown> = SKIPPABLE) {
  const off = makeEnv();
  const { ann, helper } = await withHelper(off, steps);
  if (lang) await call(off, "PATCH", "/v1/settings", { token: ann.token, body: { lang } });
  const ids: string[] = [];
  for (let i = 0; i < n; i += 8) {
    ids.push(...(await analysed(off, ann, helper, Array.from({ length: Math.min(8, n - i) }, (_, k) => `Thought number ${i + k + 1} about tea and brewing.`), extra)));
  }
  advance(9 * HOUR_MS);
  await refresh(off, helper); // the helper's credential lasts an hour
  return { off, ann, helper, ids };
}

const digestOf = async (env: any, token: string) => (await call(env, "GET", "/v1/digests/latest", { token })).json;
const lines = (d: any) => [...d.worth.map((w: any) => w.item_id), ...d.rest.map((r: any) => r.item_id)];

describe("core#3: the built-in assistant's digest agrees with its snapshot", () => {
  it("a summary that says 15 for 16 items is asked about once more, with the number; the second answer is the one stored", async () => {
    const { ann } = await dayOf(16);
    const calls: any[] = [];
    const env = makeEnv({
      ...LLM,
      OUTBOUND: builtinModel(calls, {
        digest: (input) => ({ summary: calls.filter(isDigest).length === 1 ? "You saved 15 items today, mostly about tea." : `This digest covers ${input.total} items, mostly about tea.`, worth: [], question: "What would you brew tomorrow?" }),
      }),
    });
    await runMinute(env);
    const asked = calls.filter(isDigest);
    expect(asked).toHaveLength(2);
    expect(contentOf(asked[0])).toMatchObject({ total: 16 });
    expect(contentOf(asked[0]).correction).toBeUndefined();
    expect(contentOf(asked[1])).toMatchObject({ total: 16 });
    expect(contentOf(asked[1]).correction).toMatch(/15.*16/);
    const d = await digestOf(env, ann.token);
    expect(d.summary).toBe("This digest covers 16 items, mostly about tea.");
    // Header, lists and prose agree: sixteen distinct items.
    expect(d.counts.saved).toBe(16);
    expect(new Set(lines(d)).size).toBe(16);
    expect(lines(d)).toHaveLength(16);
  });

  it("a model that keeps saying 15 is asked twice and no more; the summary is then the snapshot's own sentence, and the model's question and nothing else of its summary is kept", async () => {
    const { ann } = await dayOf(16);
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: builtinModel(calls, { digest: () => ({ summary: "You saved 15 items today.", worth: [], question: "What would you brew tomorrow?" }) }) });
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
    const d = await digestOf(env, ann.token);
    expect(d.summary).toBe("This daily digest covers 16 analyses.");
    expect(d.question).toBe("What would you brew tomorrow?");
    expect(d.counts.saved).toBe(16);
    expect(new Set(lines(d)).size).toBe(16);
    // One digest a day: the cron does not go on asking.
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
    const usage = (await call(env, "GET", "/v1/usage", { token: ann.token })).json.assistants.find((u: any) => u.name === "Built-in assistant");
    expect(usage).toMatchObject({ calls: 2 });
  });

  // The fallback is in the language the digest was to be written in (P5): a Chinese account whose day is in English gets English
  // (see analysis-language.test.ts), so this one has the switch "always use my language" on, which makes the account's language the target.
  it("in Chinese the fallback is in Chinese (a Chinese account with the switch on)", async () => {
    const { off, ann } = await dayOf(16, "zh");
    expect((await call(off, "PATCH", "/v1/settings", { token: ann.token, body: { always_my_language: true } })).status).toBe(200);
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: builtinModel(calls, { digest: () => ({ summary: "今天存入了十五条。", worth: [], question: "明天想泡什么茶？" }) }) });
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
    expect((await digestOf(env, ann.token)).summary).toBe("这份每日摘要汇总了 16 条解读。");
  });

  for (const [name, summary] of [["is right the first time", "This digest covers 16 items."], ["states no number", "A day of tea and brewing notes."]] as const) {
    it(`a summary that ${name} is one call and is stored as written`, async () => {
      const { ann } = await dayOf(16);
      const calls: any[] = [];
      const env = makeEnv({ ...LLM, OUTBOUND: builtinModel(calls, { digest: () => ({ summary, worth: [], question: "What would you brew tomorrow?" }) }) });
      await runMinute(env);
      expect(calls.filter(isDigest)).toHaveLength(1);
      expect((await digestOf(env, ann.token)).summary).toBe(summary);
    });
  }

  it("an analysis that lands while the model is writing is counted: the model is asked again about the set as it is now", async () => {
    const { off, ann, helper } = await dayOf(16);
    const calls: any[] = [];
    const model = builtinModel(calls);
    let late = false;
    const outbound: Outbound = async (url, init) => {
      if (!late && String(init?.body).includes("You write the owner's daily digest")) {
        late = true;
        await analysed(off, ann, helper, ["A thought that came in while the digest was being written."], SKIPPABLE);
      }
      return model(url, init);
    };
    const env = makeEnv({ ...LLM, OUTBOUND: outbound });
    await runMinute(env);
    const asked = calls.filter(isDigest);
    expect(asked).toHaveLength(2);
    expect(contentOf(asked[0]).total).toBe(16);
    expect(contentOf(asked[1]).total).toBe(17);
    const d = await digestOf(env, ann.token);
    expect(d.summary).toBe("This digest covers 17 things.");
    expect(d.counts.saved).toBe(17);
  });

  // The core's own sentence is in the language of the day's LAST snapshot (the one the last ask was written for), not the first one's,
  // and not always the account's. The model states the wrong number both times, so the sentence is the core's.
  const EN_SUMMARY = "A short note on brewing tea."; // the helpers' default
  const ZH_SUMMARY = "关于泡茶的一条简短笔记。";
  for (const c of [
    { name: "English account, 2 English analyses, 3 Chinese ones land while the model writes: Chinese is the majority by the last ask", lang: "en", start: EN_SUMMARY, landing: ZH_SUMMARY, landed: 3, prompts: ["the language the item's own text is written in (most", "简体中文 (most"], sentence: "这份每日摘要汇总了 5 条解读。" },
    { name: "Chinese account, 2 Chinese analyses, 3 English ones land while the model writes: English is the majority by the last ask", lang: "zh", start: ZH_SUMMARY, landing: EN_SUMMARY, landed: 3, prompts: ["简体中文 (most", "the language the item's own text is written in (most"], sentence: "This daily digest covers 5 analyses." },
    { name: "English account, 2 Chinese analyses, 2 English ones land while the model writes: an even split by the last ask, the account's language", lang: "en", start: ZH_SUMMARY, landing: EN_SUMMARY, landed: 2, prompts: ["简体中文 (most", "English, whatever language the analyses are in"], sentence: "This daily digest covers 4 analyses." },
  ] as const) {
    it(`the sentence follows the last snapshot's language: ${c.name}`, async () => {
      const { off, ann, helper } = await dayOf(2, c.lang, ["analysis"], { ...SKIPPABLE, summary: c.start });
      const calls: any[] = [];
      const model = builtinModel(calls, { digest: (input) => ({ summary: `You saved ${input.total + 1} items today.`, worth: [], question: "What next?" }) });
      let late = false;
      const outbound: Outbound = async (url, init) => {
        if (!late && String(init?.body).includes("You write the owner's daily digest")) {
          late = true;
          await analysed(off, ann, helper, Array.from({ length: c.landed }, (_, k) => `A thought that came in while the digest was being written, number ${k + 1}.`), { ...SKIPPABLE, summary: c.landing });
        }
        return model(url, init);
      };
      const env = makeEnv({ ...LLM, OUTBOUND: outbound });
      await runMinute(env);
      const asked = calls.filter(isDigest);
      expect(asked).toHaveLength(2);
      expect(contentOf(asked[0]).total).toBe(2);
      expect(contentOf(asked[1]).total).toBe(2 + c.landed);
      // Each ask was written for the snapshot it was given: the first for the day as it began, the second for the day as it had become.
      expect(asked[0].request.system).toContain(c.prompts[0]);
      expect(asked[1].request.system).toContain(c.prompts[1]);
      expect((await digestOf(env, ann.token)).summary).toBe(c.sentence);
    });
  }

  it("a model whose second answer is unusable still leaves an honest digest: the snapshot's sentence and the first answer's question", async () => {
    const { ann } = await dayOf(16);
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: builtinModel(calls, { digest: () => (calls.filter(isDigest).length === 1 ? { summary: "You saved 15 items.", worth: [], question: "What would you brew tomorrow?" } : "not json") }) });
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
    const d = await digestOf(env, ann.token);
    expect(d).toMatchObject({ summary: "This daily digest covers 16 analyses.", question: "What would you brew tomorrow?" });
  });
});

describe("core#3: another assistant's digest is refused with the reason, and stores nothing", () => {
  it("a summary that states another total is invalid_result naming the right number; the right number, or none, is accepted", async () => {
    const off = makeEnv();
    const { ann, helper } = await withHelper(off);
    const ids: string[] = [];
    for (const batch of [["One thought.", "Two thoughts.", "Three thoughts."]]) ids.push(...(await analysed(off, ann, helper, batch, SKIPPABLE)));
    advance(9 * HOUR_MS);
    await refresh(off, helper);
    const c = await claim(off, helper.access, "digest");
    expect(c.work).toHaveLength(1);
    const day = c.work[0].ref;
    const wrong = await submit(off, helper.access, c.claim_id, [{ kind: "digest", day, summary: "You saved 5 items today.", worth: [], question: "What next?" }]);
    expect(wrong.status).toBe(400);
    expect(wrong.json.error.code).toBe("invalid_result");
    expect(wrong.json.error.message).toContain("3");
    // Nothing was stored: the digest is still due, and the items are not in it.
    expect((await db(off, "SELECT status FROM digests WHERE day = ?", day))[0].status).toBe("due");
    expect((await db(off, "SELECT COUNT(*) AS n FROM items WHERE digest_day IS NOT NULL"))[0].n).toBe(0);
    const right = await submit(off, helper.access, c.claim_id, [{ kind: "digest", day, summary: "You saved 3 items today, all small ones.", worth: [], question: "What next?" }]);
    expect(right.status).toBe(200);
    expect(right.json.outcomes[0].accepted).toBe(true);
    expect((await digestOf(off, ann.token)).counts.saved).toBe(3);
  });

  it("a summary with no number is accepted as before", async () => {
    const off = makeEnv();
    const { ann, helper } = await withHelper(off);
    await analysed(off, ann, helper, ["One thought.", "Two thoughts."], SKIPPABLE);
    advance(9 * HOUR_MS);
    await refresh(off, helper);
    const c = await claim(off, helper.access, "digest");
    const r = await submit(off, helper.access, c.claim_id, [{ kind: "digest", day: c.work[0].ref, summary: "Two small notes on tea.", worth: [], question: "What next?" }]);
    expect(r.json.outcomes[0].accepted).toBe(true);
  });
});

describe("internal-qa #27: a summary that agrees with the digest is not refused for the other quantities in it", () => {
  // The digest's own count, said as what the digest covers (core#24: the saved wording of the first version of these cases is asked about again).
  const FINE = [
    ["en", "This digest covers 16 items. Steep the tea for a total of 5 minutes."],
    ["zh", "这份每日摘要汇总了16条。其中共3条讲茶。"],
    ["zh", "这份每日摘要汇总了16条。茶叶合计50克。"],
  ] as const;

  for (const [lang, summary] of FINE) {
    it(`the built-in assistant, ${lang}: one call, and "${summary}" is stored as the model wrote it (no second ask, no fallback sentence)`, async () => {
      const { off, ann } = await dayOf(16, lang);
      // The day's analyses are English, so a Chinese summary is this digest's language only with the switch on (core#42: one in another language is asked for again).
      if (lang === "zh") expect((await call(off, "PATCH", "/v1/settings", { token: ann.token, body: { always_my_language: true } })).status).toBe(200);
      const calls: any[] = [];
      const env = makeEnv({ ...LLM, OUTBOUND: builtinModel(calls, { digest: () => ({ summary, worth: [], question: "What would you brew tomorrow?" }) }) });
      await runMinute(env);
      expect(calls.filter(isDigest)).toHaveLength(1);
      const d = await digestOf(env, ann.token);
      expect(d.summary).toBe(summary);
      expect(d.counts.saved).toBe(16);
      expect(new Set(lines(d)).size).toBe(16);
      const usage = (await call(env, "GET", "/v1/usage", { token: ann.token })).json.assistants.find((u: any) => u.name === "Built-in assistant");
      expect(usage).toMatchObject({ calls: 1 });
    });
  }

  it("another assistant: the same summaries are accepted for the right number of items, and a wrong total next to such a quantity is still refused", async () => {
    const off = makeEnv();
    const { ann, helper } = await withHelper(off);
    await analysed(off, ann, helper, ["One thought.", "Two thoughts.", "Three thoughts."], SKIPPABLE);
    advance(9 * HOUR_MS);
    await refresh(off, helper);
    const c = await claim(off, helper.access, "digest");
    const day = c.work[0].ref;
    const wrong = await submit(off, helper.access, c.claim_id, [{ kind: "digest", day, summary: "You saved 5 items today. Steep the tea for a total of 3 minutes.", worth: [], question: "What next?" }]);
    expect(wrong.status).toBe(400);
    expect(wrong.json.error.code).toBe("invalid_result");
    expect(wrong.json.error.message).toContain("5");
    expect((await db(off, "SELECT status FROM digests WHERE day = ?", day))[0].status).toBe("due");
    const right = await submit(off, helper.access, c.claim_id, [{ kind: "digest", day, summary: "You saved 3 items today. Steep the tea for a total of 5 minutes.", worth: [], question: "What next?" }]);
    expect(right.status).toBe(200);
    expect(right.json.outcomes[0].accepted).toBe(true);
    expect((await digestOf(off, ann.token)).summary).toBe("You saved 3 items today. Steep the tea for a total of 5 minutes.");
  });
});

describe("core#3 (QA's review of 6f28c34): the model is paid for two answers per digest in all, and every answer is on record", () => {
  const spent = async (env: any) => (await db(env, "SELECT calls, input_tokens, output_tokens, items FROM usage_records WHERE kind = 'digest' ORDER BY created_at, id")) as { calls: number; input_tokens: number; output_tokens: number; items: number }[];
  const total = (rows: { calls: number }[]) => rows.reduce((n, r) => n + r.calls, 0);
  const written = async (env: any) => (await db(env, "SELECT status, summary, question FROM digests WHERE status = 'done'")) as { summary: string; question: string }[];

  it("an answer that is not JSON on every Cron run: two answers in all, both on record, and the digest that is written is the core's own short version, with nothing made up", async () => {
    const { ann } = await dayOf(16);
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: builtinModel(calls, { digest: () => "not json" }) });
    for (let n = 0; n < 4; n++) {
      await runMinute(env);
      advance(60_000);
    }
    expect(calls.filter(isDigest)).toHaveLength(2);
    const rows = await spent(env);
    expect(total(rows)).toBe(2);
    expect(rows.reduce((n, r) => n + r.input_tokens, 0)).toBe(240);
    expect(rows.reduce((n, r) => n + r.output_tokens, 0)).toBe(80);
    expect(rows.every((r) => r.items === 0)).toBe(true);
    // Honest: no summary, no question and no list of worth items from nowhere. Since core#181 the day is not left without
    // a digest: the core writes the short version, whose summary is its own one sentence and whose question is empty.
    expect(await written(env)).toEqual([{ status: "done", summary: SHORT_SUMMARY.en, question: "" }]);
    const latest = await call(env, "GET", "/v1/digests/latest", { token: ann.token });
    expect(latest.json).toMatchObject({ short: true, summary: SHORT_SUMMARY.en, question: "", worth: [], counts: { saved: 16, worth: 0 }, assistant: { id: "", name: "" } });
    expect(latest.json.rest).toHaveLength(16);
    // The usage the user is shown agrees with what was asked.
    const usage = (await call(env, "GET", "/v1/usage", { token: ann.token })).json.assistants.find((u: any) => u.name === "Built-in assistant");
    expect(usage).toMatchObject({ calls: 2 });
  });

  it("an unusable first answer and a good one on the next run: written once, and the two answers are the two on record", async () => {
    const { ann } = await dayOf(16);
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: builtinModel(calls, { digest: () => (calls.filter(isDigest).length === 1 ? "not json" : { summary: "This digest covers 16 items.", worth: [], question: "What would you brew tomorrow?" }) }) });
    await runMinute(env);
    expect(await written(env)).toEqual([]);
    advance(60_000);
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
    expect(await digestOf(env, ann.token)).toMatchObject({ summary: "This digest covers 16 items.", question: "What would you brew tomorrow?" });
    expect(total(await spent(env))).toBe(2);
    // One digest a day: nothing more is asked.
    advance(60_000);
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
  });

  it("an unusable first answer, then a summary with the wrong number: there is no third answer to correct it, so the summary is the snapshot's own sentence", async () => {
    const { ann } = await dayOf(16);
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: builtinModel(calls, { digest: () => (calls.filter(isDigest).length === 1 ? "not json" : { summary: "You saved 15 items today.", worth: [], question: "What would you brew tomorrow?" }) }) });
    await runMinute(env);
    advance(60_000);
    await runMinute(env);
    advance(60_000);
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
    expect(await digestOf(env, ann.token)).toMatchObject({ summary: "This daily digest covers 16 analyses.", question: "What would you brew tomorrow?" });
    expect(total(await spent(env))).toBe(2);
  });

  it("a model that is down answers nothing, costs nothing, and does not use up the digest's two answers", async () => {
    const { ann } = await dayOf(16);
    const calls: any[] = [];
    const good = builtinModel(calls, { digest: () => ({ summary: "This digest covers 16 items.", worth: [], question: "What would you brew tomorrow?" }) });
    let down = 3;
    const env = makeEnv({
      ...LLM,
      OUTBOUND: async (url, init) => {
        if (String(init?.body).includes("You write the owner's daily digest") && down-- > 0) return new Response("down", { status: 503 });
        return good(url, init);
      },
    });
    for (let n = 0; n < 4; n++) {
      await runMinute(env);
      advance(60_000);
    }
    expect(await digestOf(env, ann.token)).toMatchObject({ summary: "This digest covers 16 items." });
    expect(calls.filter(isDigest)).toHaveLength(1);
    expect(total(await spent(env))).toBe(1);
  });

  // QA's review of 3e751d1 / 316e20d: an answer that carries its usage but has no usable text was paid for too.
  const ANOMALIES: [string, () => Response][] = [
    ["an empty answer", () => Response.json({ type: "message", content: [], stop_reason: "end_turn", usage: { input_tokens: 120, output_tokens: 40 } })],
    ["a refusal", () => Response.json({ type: "message", stop_reason: "refusal", content: [{ type: "text", text: "declined" }], usage: { input_tokens: 120, output_tokens: 40 } })],
  ];
  /** The digest request answered by `odd` for the asks in `which` (1-based), and by the usual stand-in otherwise. */
  const odd = (calls: any[], which: number[], answer: (n: number) => Response, good: Parameters<typeof builtinModel>[1]): { out: Outbound; asked: () => number } => {
    const usual = builtinModel(calls, good);
    let asked = 0;
    return {
      asked: () => asked,
      out: async (url, init) => {
        if (String(init?.body).includes("You write the owner's daily digest")) {
          asked++;
          if (which.includes(asked)) return answer(asked);
        }
        return usual(url, init);
      },
    };
  };

  for (const [what, answer] of ANOMALIES) {
    it(`${what} that carries its usage on every Cron run: two answers in all, both on record at 240/80, and the digest that is written is the core's own short version, with nothing made up`, async () => {
      const { ann } = await dayOf(16);
      const model = odd([], [1, 2, 3, 4, 5, 6], answer, {});
      const env = makeEnv({ ...LLM, OUTBOUND: model.out });
      for (let n = 0; n < 5; n++) {
        await runMinute(env);
        advance(60_000);
      }
      expect(model.asked()).toBe(2);
      const rows = await spent(env);
      expect(total(rows)).toBe(2);
      expect(rows.reduce((n, r) => n + r.input_tokens, 0)).toBe(240);
      expect(rows.reduce((n, r) => n + r.output_tokens, 0)).toBe(80);
      expect(rows.every((r) => r.items === 0)).toBe(true);
      // core#181: the short version, which asked nobody (no row was added for it) and has nothing of the two answers.
      expect(await written(env)).toEqual([{ status: "done", summary: SHORT_SUMMARY.en, question: "" }]);
      expect((await call(env, "GET", "/v1/digests/latest", { token: ann.token })).json).toMatchObject({ short: true, summary: SHORT_SUMMARY.en, question: "", worth: [] });
      expect((await call(env, "GET", "/v1/usage", { token: ann.token })).json.assistants.find((u: any) => u.name === "Built-in assistant")).toMatchObject({ calls: 2 });
    });

    it(`${what} first and a good answer on the next run: written once, and the two answers are the two on record`, async () => {
      const { ann } = await dayOf(16);
      const model = odd([], [1], answer, { digest: () => ({ summary: "This digest covers 16 items.", worth: [], question: "What would you brew tomorrow?" }) });
      const env = makeEnv({ ...LLM, OUTBOUND: model.out });
      await runMinute(env);
      expect(await written(env)).toEqual([]);
      expect(total(await spent(env))).toBe(1);
      advance(60_000);
      await runMinute(env);
      expect(await digestOf(env, ann.token)).toMatchObject({ summary: "This digest covers 16 items.", question: "What would you brew tomorrow?" });
      expect(model.asked()).toBe(2);
      const rows = await spent(env);
      expect(total(rows)).toBe(2);
      expect(rows.reduce((n, r) => n + r.input_tokens, 0)).toBe(240);
    });

    it(`a summary with the wrong number and then ${what} that carries its usage as the correction: the snapshot's own sentence, the first answer's question, and both answers on record`, async () => {
      const { ann } = await dayOf(16);
      const model = odd([], [2], answer, { digest: () => ({ summary: "You saved 15 items today. This digest covers 15 items.", worth: [], question: "What would you brew tomorrow?" }) });
      const env = makeEnv({ ...LLM, OUTBOUND: model.out });
      await runMinute(env);
      advance(60_000);
      await runMinute(env);
      expect(model.asked()).toBe(2);
      expect(await digestOf(env, ann.token)).toMatchObject({ summary: "This daily digest covers 16 analyses.", question: "What would you brew tomorrow?" });
      const rows = await spent(env);
      expect(total(rows)).toBe(2);
      expect(rows.reduce((n, r) => n + r.input_tokens, 0)).toBe(240);
      expect(rows.reduce((n, r) => n + r.output_tokens, 0)).toBe(80);
      // The usage the user is shown is what was spent.
      expect((await call(env, "GET", "/v1/usage", { token: ann.token })).json.assistants.find((u: any) => u.name === "Built-in assistant")).toMatchObject({ calls: 2 });
    });
  }

  it("an empty answer that says nothing about its usage costs nothing on record: no cost is made up for it", async () => {
    const { ann } = await dayOf(16);
    const model = odd([], [1, 2, 3], () => Response.json({ type: "message", content: [] }), {});
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    for (let n = 0; n < 3; n++) {
      await runMinute(env);
      advance(60_000);
    }
    // Since M3 PR 6 each of the three requests leaves a row saying that it got no answer: no call, no token, no item.
    // So still no cost on record, the digest's two answers are not spent, and the owner is shown no entry for it.
    const nothing = { calls: 0, input_tokens: 0, output_tokens: 0, items: 0 };
    expect(await spent(env)).toEqual([nothing, nothing, nothing]);
    expect(await db(env, "SELECT DISTINCT outcome, attempt FROM usage_records WHERE kind = 'digest'")).toEqual([{ outcome: "retry", attempt: 1 }]);
    expect(await written(env)).toEqual([]);
    expect((await call(env, "GET", "/v1/usage", { token: ann.token })).json.assistants.find((u: any) => u.name === "Built-in assistant")).toBeUndefined();
  });

  it("the next day's digest has a budget of its own", async () => {
    const { off, ann, helper } = await dayOf(16);
    const calls: any[] = [];
    const bad = builtinModel(calls, { digest: () => "not json" });
    const env = makeEnv({ ...LLM, OUTBOUND: bad });
    for (let n = 0; n < 3; n++) {
      await runMinute(env);
      advance(60_000);
    }
    expect(calls.filter(isDigest)).toHaveLength(2);
    // The sixteen items went into the first evening's short version (core#181) and do not wait any more: the next
    // evening has an item of its own, and the model is asked again, for the new day.
    advance(24 * HOUR_MS);
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
    await refresh(off, helper);
    await analysed(off, ann, helper, ["One more thought about tea and brewing."], SKIPPABLE);
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(3);
    expect(await db(env, "SELECT day FROM digests ORDER BY day")).toEqual([{ day: "2026-11-24" }, { day: "2026-11-25" }]);
  });
});

describe("internal-qa #27 (QA's review of a3c855e): another assistant's summary that says what this digest covers", () => {
  it("a wrong number beside a clause about the set is invalid_result and stores nothing; the right number, in the same words, is accepted", async () => {
    const { off, helper } = await dayOf(16, undefined, ["analysis", "digest"]);
    const c = await claim(off, helper.access, "digest");
    const day = c.work[0].ref;
    for (const summary of ["This digest covers 15 items, which span tea and coffee.", "这份每日摘要汇总了15条关于茶的解读。"]) {
      const wrong = await submit(off, helper.access, c.claim_id, [{ kind: "digest", day, summary, worth: [], question: "What next?" }]);
      expect(`${summary} ${wrong.status} ${wrong.json?.error?.code}`).toBe(`${summary} 400 invalid_result`);
    }
    expect(await db(off, "SELECT COUNT(*) AS n FROM digests WHERE status = 'done'")).toEqual([{ n: 0 }]);
    const right = await submit(off, helper.access, c.claim_id, [{ kind: "digest", day, summary: "This digest covers 16 items, which span tea and coffee.", worth: [], question: "What next?" }]);
    expect(right.status).toBe(200);
  });

  for (const summary of ["You saved 16 items today. Steep the tea for a total of 5 minutes.", "今天存入了16条。其中共3条讲茶。", "今天存入了16条。茶叶合计50克。"]) {
    it(`a summary QA found refused although it agrees is accepted: ${summary}`, async () => {
      const { off, helper } = await dayOf(16, undefined, ["analysis", "digest"]);
      const c = await claim(off, helper.access, "digest");
      const r = await submit(off, helper.access, c.claim_id, [{ kind: "digest", day: c.work[0].ref, summary, worth: [], question: "What next?" }]);
      expect(r.status).toBe(200);
    });
  }
});

// core#24 / internal-qa #27 (Project's ruling 7243783544). The snapshot is how many items THIS digest covers; the summary may say
// that, or no number, but not that it is how many were saved. The QA sentence from the deployed digest of 2026-11-28 is the first case.
// The day, the items and every sentence are made up; the model is a stand-in.
describe("core#24: the built-in assistant's summary does not give the digest's count as how many were saved", () => {
  const QUESTION = "What would you brew tomorrow?";
  const usageOf = async (env: any, token: string) => (await call(env, "GET", "/v1/usage", { token })).json.assistants.find((u: any) => u.name === "Built-in assistant");
  const recorded = async (env: any) => (await db(env, "SELECT calls, input_tokens, output_tokens FROM usage_records WHERE kind = 'digest'")) as { calls: number; input_tokens: number; output_tokens: number }[];
  /** A stand-in whose nth digest answer (1-based) is `answers[n - 1]`; the last one repeats. */
  const answering = (calls: any[], answers: string[]) =>
    builtinModel(calls, { digest: () => ({ summary: answers[Math.min(calls.filter(isDigest).length, answers.length) - 1], worth: [], question: QUESTION }) });

  it("QA's observed sentence (snapshot 3), then the correction's answer: the second answer is written, and the two calls are on record", async () => {
    const { ann } = await dayOf(3);
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, ["Three items were saved on 2026-11-28.", "This digest covers 3 items."]) });
    await runMinute(env);
    const asked = calls.filter(isDigest);
    expect(asked).toHaveLength(2);
    expect(contentOf(asked[0])).toMatchObject({ total: 3 });
    expect(contentOf(asked[0]).correction).toBeUndefined();
    // The correction says what the number is and what to write: the digest's coverage, or no number.
    const correction: string = contentOf(asked[1]).correction;
    expect(correction).toContain("3 items were saved");
    expect(correction).toMatch(/3 is how many this digest covers, not how many were saved that day/);
    expect(correction).toMatch(/say that this digest covers 3 items, or give no number/);
    expect(contentOf(asked[1])).toMatchObject({ total: 3 });
    const d = await digestOf(env, ann.token);
    expect(d.summary).toBe("This digest covers 3 items.");
    expect(d.question).toBe(QUESTION);
    expect(d.counts.saved).toBe(3);
    expect(new Set(lines(d)).size).toBe(3);
    // Two answers were paid for, and both are on record (core#18): the usage the user is shown, and the records.
    expect(await usageOf(env, ann.token)).toMatchObject({ calls: 2 });
    const rows = await recorded(env);
    expect(rows.reduce((n, r) => n + r.calls, 0)).toBe(2);
    expect(rows.reduce((n, r) => n + r.input_tokens, 0)).toBe(240);
    expect(rows.reduce((n, r) => n + r.output_tokens, 0)).toBe(80);
  });

  it("a correction answer that gives no number is as good as one that says the digest covers it", async () => {
    const { ann } = await dayOf(3);
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, ["Three items were saved on 2026-11-28.", "A day of tea and brewing notes."]) });
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
    expect((await digestOf(env, ann.token)).summary).toBe("A day of tea and brewing notes.");
  });

  it("saved wording in both answers: the summary is the snapshot's own sentence, the first answer's question is kept, there is no third call, and two are on record", async () => {
    const { ann } = await dayOf(3);
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, ["Three items were saved on 2026-11-28.", "You saved 3 items today."]) });
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
    const d = await digestOf(env, ann.token);
    expect(d.summary).toBe("This daily digest covers 3 analyses.");
    expect(d.question).toBe(QUESTION);
    expect(d.counts.saved).toBe(3);
    // One digest a day, and the model is not asked a third time on the next Cron runs.
    for (let n = 0; n < 3; n++) {
      advance(60_000);
      await runMinute(env);
    }
    expect(calls.filter(isDigest)).toHaveLength(2);
    expect(await usageOf(env, ann.token)).toMatchObject({ calls: 2 });
    const rows = await recorded(env);
    expect(rows.reduce((n, r) => n + r.calls, 0)).toBe(2);
    expect(rows.reduce((n, r) => n + r.input_tokens, 0)).toBe(240);
  });

  for (const [first, second, lang] of [
    ["You saved a grand total of three items today.", "Three items in total were saved today.", "en"],
    ["今天存入的内容共3条。", "今天共3条内容已存入。", "zh"],
  ] as const) {
    it(`QA's sentence on 174faf3 in both answers (${lang}): two calls, never a third, the snapshot's sentence, two on record: ${first}`, async () => {
      const { off, ann } = await dayOf(3, lang);
      if (lang === "zh") expect((await call(off, "PATCH", "/v1/settings", { token: ann.token, body: { always_my_language: true } })).status).toBe(200);
      const calls: any[] = [];
      const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [first, second]) });
      await runMinute(env);
      expect(calls.filter(isDigest)).toHaveLength(2);
      expect((await digestOf(env, ann.token)).summary).toBe(lang === "zh" ? "这份每日摘要汇总了 3 条解读。" : "This daily digest covers 3 analyses.");
      expect(await usageOf(env, ann.token)).toMatchObject({ calls: 2 });
      const rows = await recorded(env);
      expect(rows.reduce((n, r) => n + r.calls, 0)).toBe(2);
    });
  }

  // QA on d8fbd1e (PR comment 7244244593): the topic clause in the second answer too stored it, one call after the first. Both answers carry it:
  // two calls, never a third, the snapshot's own sentence, the first answer's question, two on record. Asserted in each language, not assumed.
  for (const [first, second, lang] of [
    ["You saved a grand total of three items today.", "This digest covers tea, and you saved a grand total of three items today.", "en"],
    ["今天存入的内容共3条。", "这份摘要涵盖了茶，今天存入的内容共3条。", "zh"],
    ["This digest covers tea, and you saved a grand total of three items today.", "This digest covers tea, and you saved a grand total of three items today.", "en"],
    ["本期摘要涵盖茶艺，你今天存入的内容共3条。", "本期摘要涵盖茶艺，你今天存入的内容共3条。", "zh"],
  ] as const) {
    it(`a topic clause in the answers (${lang}): two calls, never a third, the snapshot's sentence, two on record: ${first} / ${second}`, async () => {
      const { off, ann } = await dayOf(3, lang);
      if (lang === "zh") expect((await call(off, "PATCH", "/v1/settings", { token: ann.token, body: { always_my_language: true } })).status).toBe(200);
      const calls: any[] = [];
      const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [first, second]) });
      await runMinute(env);
      expect(calls.filter(isDigest)).toHaveLength(2);
      expect(await digestOf(env, ann.token)).toMatchObject({ summary: lang === "zh" ? "这份每日摘要汇总了 3 条解读。" : "This daily digest covers 3 analyses.", question: QUESTION });
      for (let n = 0; n < 3; n++) {
        advance(60_000);
        await runMinute(env);
      }
      expect(calls.filter(isDigest)).toHaveLength(2);
      expect(await usageOf(env, ann.token)).toMatchObject({ calls: 2 });
      const rows = await recorded(env);
      expect(rows.reduce((n, r) => n + r.calls, 0)).toBe(2);
    });
  }

  it("in Chinese: the day's saves in both answers, and the fallback is the Chinese sentence (a Chinese account with the switch on)", async () => {
    const { off, ann } = await dayOf(3, "zh");
    expect((await call(off, "PATCH", "/v1/settings", { token: ann.token, body: { always_my_language: true } })).status).toBe(200);
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, ["今天存入了3条。", "今天共存了3条内容。"]) });
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
    expect((await digestOf(env, ann.token)).summary).toBe("这份每日摘要汇总了 3 条解读。");
    expect(await usageOf(env, ann.token)).toMatchObject({ calls: 2 });
  });

  // The ruling's examples, each as the first answer (the number is the snapshot's every time), then the digest's own sentence.
  for (const [first, n] of [
    ["Three items were saved on 2026-11-28.", 3],
    ["You saved 16 items today.", 16],
    ["今天存入了3条。", 3],
    ["今天共存了3条内容。", 3],
    ["You saved 16 items today. Steep the tea for a total of 5 minutes.", 16],
    // QA's review of 174faf3 (PR comment 7243998497): the count is a total word, the saving is said elsewhere in the sentence. 174faf3 stored both as written.
    ["You saved a grand total of three items today.", 3],
    ["今天存入的内容共3条。", 3],
    ["Three items in total were saved on 2026-11-28.", 3],
    ["今天共3条内容已存入。", 3],
    // The ruling's named siblings, and one more of each language that changes the verb, the order or the number form: not the two strings only.
    ["Today you saved three items in total.", 3],
    ["今天存入的内容合计3条。", 3],
    ["Your saves today came to a total of 3 items.", 3],
    ["你今天收藏的内容总共三条。", 3],
    // QA's review of f5c92ac (PR comment 7244123066): a topic in the first clause, the day's saves counted in the second. f5c92ac and d8fbd1e stored both as written.
    ["This digest covers tea, and you saved a grand total of three items today.", 3],
    ["本期摘要涵盖茶艺，你今天存入的内容共3条。", 3],
    // Project's ruling 7244142418: one sibling of each (no comma; two topics), and QA's supplement: the digest's own count first, the day's saves after it.
    ["This digest covers tea and you saved a grand total of three items today.", 3],
    ["本期摘要涵盖茶艺和咖啡，你今天存入的内容共3条。", 3],
    ["This digest covers 3 items, and you saved a grand total of three items today.", 3],
    ["这份摘要汇总了3条解读，今天存入的内容共3条。", 3],
  ] as const) {
    it(`asked again although its number is the snapshot's (${n}): ${first}`, async () => {
      const { ann } = await dayOf(n);
      const calls: any[] = [];
      const right = `This digest covers ${n} items.`;
      const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [first, right]) });
      await runMinute(env);
      expect(calls.filter(isDigest)).toHaveLength(2);
      expect(contentOf(calls.filter(isDigest)[1]).correction).toMatch(new RegExp(`${n} items were saved`));
      expect((await digestOf(env, ann.token)).summary).toBe(right);
    });
  }

  // What stays as it was: one call, stored as the model wrote it. Each carries the digest's number, so these also show that "covers" is not mistaken for "saved".
  for (const [summary, n] of [
    ["This digest covers 3 items.", 3],
    ["这份每日摘要汇总了3条解读。", 3],
    ["A day of tea and brewing notes.", 3],
    ["This digest covers 3 items saved on 2026-11-28.", 3],
    ["This daily digest covers 3 analyses.", 3],
    ["这份每日摘要汇总了 3 条解读。", 3],
    ["这份每日摘要汇总了16条。其中共3条讲茶。", 16],
    ["This digest covers 16 items, 3 about tea and 13 about coffee.", 16],
    ["This digest covers 3 items about tea and 13 about coffee.", 16],
    ["This digest covers 16 items. Of these, 3 items were saved from videos.", 16],
    ["This digest covers 16 items. Steep the tea for a total of 5 minutes.", 16],
    ["这份每日摘要汇总了16条。茶叶合计50克。", 16],
    // A total with no saving in its sentence, or the digest taking in what was saved: still one call, as the controls of QA's review of 174faf3.
    ["A total of 3 items, none urgent.", 3],
    ["今天的内容共3条。", 3],
    ["这份每日摘要共3条。", 3],
    ["This digest covers the items you saved today, a total of 3 items.", 3],
    ["这份每日摘要汇总了今天存入的内容，共3条。", 3],
    // Project's ruling 7244142418: the saving is part of the verb's object (no break between them), so it stays the digest's count, in each language.
    ["本期摘要涵盖你今天存入的内容，共3条。", 3],
    ["This digest covers everything you saved today, a grand total of three items.", 3],
    ["Of these, you saved a total of 3 items from videos.", 16],
    // A saved word that is not the total's: in the next sentence, or the date of the items the digest has (or of one of them).
    ["You saved tea links today. A total of 3 items are covered.", 3],
    ["这份摘要共3条。这些是你今天存入的。", 3],
    ["A total of 3 items, all saved on 2026-11-28, are in this digest.", 3],
    ["这份摘要共3条，都是11月28日存入的。", 3],
    ["This digest has a total of 3 items, including a tea guide you saved on 2026-11-27.", 3],
    ["这份摘要共3条，其中有一条是11月27日存入的。", 3],
    ["今天共3条记录。", 3],
  ] as const) {
    it(`one call, stored as written: ${summary} (snapshot ${n})`, async () => {
      // Each summary is in the language its digest is written in: the Chinese ones run on a Chinese account with the switch on
      // (the day's analyses are English; core#42 asks again for a summary in another language, which is not what these cases are about).
      const zh = /\p{Script=Han}/u.test(summary);
      const { off, ann } = await dayOf(n, zh ? "zh" : undefined);
      if (zh) expect((await call(off, "PATCH", "/v1/settings", { token: ann.token, body: { always_my_language: true } })).status).toBe(200);
      const calls: any[] = [];
      const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [summary]) });
      await runMinute(env);
      expect(calls.filter(isDigest)).toHaveLength(1);
      expect((await digestOf(env, ann.token)).summary).toBe(summary);
      expect(await usageOf(env, ann.token)).toMatchObject({ calls: 1 });
    });
  }

  // Project's ruling 7244142418 (QA's request on f5c92ac): a topic clause in front does not turn a later count of the day's saves into the digest's
  // count. One named case per sentence of the ruling, each language asserted and not assumed, so none rests on a row in a shared table.
  // The four negatives: asked once more (two calls, never a third on later ticks), the correction names the scope, the second answer is what is stored,
  // and both calls are on record (the usage shown, and usage_records: 2 x 120/40). The two controls, whose saving is part of the verb's object:
  // one call, stored as the model wrote it, one call on record. The Chinese cases run on a Chinese account and get a Chinese second answer.
  const accountOf = async (lang: "en" | "zh") => {
    const day = await dayOf(3, lang);
    if (lang === "zh") expect((await call(day.off, "PATCH", "/v1/settings", { token: day.ann.token, body: { always_my_language: true } })).status).toBe(200);
    return day;
  };
  const ticks = async (env: any) => {
    for (let n = 0; n < 3; n++) {
      advance(60_000);
      await runMinute(env);
    }
  };

  for (const [lang, first, second] of [
    ["en", "This digest covers tea, and you saved a grand total of three items today.", "This digest covers 3 items."],
    ["zh", "本期摘要涵盖茶艺，你今天存入的内容共3条。", "这份每日摘要汇总了3条解读。"],
    ["en", "This digest covers tea and you saved a grand total of three items today.", "This digest covers 3 items."],
    ["zh", "本期摘要涵盖茶艺和咖啡，你今天存入的内容共3条。", "这份每日摘要汇总了3条解读。"],
  ] as const) {
    it(`ruling 7244142418, negative (${lang}): two calls, two on record, the second answer is stored: ${first}`, async () => {
      const { ann } = await accountOf(lang);
      const calls: any[] = [];
      const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [first, second]) });
      await runMinute(env);
      const asked = calls.filter(isDigest);
      expect(asked).toHaveLength(2);
      expect(contentOf(asked[0]).correction).toBeUndefined();
      expect(contentOf(asked[1]).correction).toMatch(/3 is how many this digest covers, not how many were saved that day/);
      const d = await digestOf(env, ann.token);
      expect(d.summary).toBe(second);
      expect(d.summary).not.toBe(first);
      expect(d.question).toBe(QUESTION);
      await ticks(env);
      expect(calls.filter(isDigest)).toHaveLength(2);
      expect(await usageOf(env, ann.token)).toMatchObject({ calls: 2 });
      const rows = await recorded(env);
      expect(rows.reduce((n, r) => n + r.calls, 0)).toBe(2);
      expect(rows.reduce((n, r) => n + r.input_tokens, 0)).toBe(240);
      expect(rows.reduce((n, r) => n + r.output_tokens, 0)).toBe(80);
    });
  }

  for (const [lang, summary] of [
    ["en", "This digest covers the items you saved today, a total of 3 items."],
    ["zh", "本期摘要涵盖你今天存入的内容，共3条。"],
  ] as const) {
    it(`ruling 7244142418, control (${lang}): the saving is the verb's object, so one call, stored as written, one on record: ${summary}`, async () => {
      const { ann } = await accountOf(lang);
      const calls: any[] = [];
      // A second answer is available and would be stored if the check asked again; it must never be asked for.
      const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, [summary, "A second answer that must not be asked for."]) });
      await runMinute(env);
      const asked = calls.filter(isDigest);
      expect(asked).toHaveLength(1);
      expect(contentOf(asked[0]).correction).toBeUndefined();
      const d = await digestOf(env, ann.token);
      expect(d.summary).toBe(summary);
      expect(d.question).toBe(QUESTION);
      await ticks(env);
      expect(calls.filter(isDigest)).toHaveLength(1);
      expect(await usageOf(env, ann.token)).toMatchObject({ calls: 1 });
      const rows = await recorded(env);
      expect(rows.reduce((n, r) => n + r.calls, 0)).toBe(1);
      expect(rows.reduce((n, r) => n + r.input_tokens, 0)).toBe(120);
      expect(rows.reduce((n, r) => n + r.output_tokens, 0)).toBe(40);
    });
  }

  it("a wrong number is still refused as before, in the digest's own words too: asked once more, with both numbers", async () => {
    const { ann } = await dayOf(16);
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, ["This digest covers 15 items, which span tea and coffee.", "This digest covers 16 items, which span tea and coffee."]) });
    await runMinute(env);
    const asked = calls.filter(isDigest);
    expect(asked).toHaveLength(2);
    expect(contentOf(asked[1]).correction).toMatch(/15.*16/);
    expect(contentOf(asked[1]).correction).toMatch(/not that 16 were saved/);
    expect((await digestOf(env, ann.token)).summary).toBe("This digest covers 16 items, which span tea and coffee.");
  });

  it("the right number in the wrong scope after a wrong number: no third answer, the snapshot's sentence", async () => {
    const { ann } = await dayOf(16);
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, ["You saved 15 items today.", "You saved 16 items today."]) });
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
    expect(await digestOf(env, ann.token)).toMatchObject({ summary: "This daily digest covers 16 analyses.", question: QUESTION });
    expect(await usageOf(env, ann.token)).toMatchObject({ calls: 2 });
  });

  it("a first answer in the wrong scope and an unusable second one: the snapshot's sentence, the first answer's question, both answers on record", async () => {
    const { ann } = await dayOf(3);
    const calls: any[] = [];
    const env = makeEnv({
      ...LLM,
      OUTBOUND: builtinModel(calls, { digest: () => (calls.filter(isDigest).length === 1 ? { summary: "Three items were saved on 2026-11-28.", worth: [], question: QUESTION } : "not json") }),
    });
    await runMinute(env);
    expect(calls.filter(isDigest)).toHaveLength(2);
    expect(await digestOf(env, ann.token)).toMatchObject({ summary: "This daily digest covers 3 analyses.", question: QUESTION });
    expect(await usageOf(env, ann.token)).toMatchObject({ calls: 2 });
  });

  it("the prompt gives the count as what the digest covers and no longer asks for how many were saved", async () => {
    const { ann } = await dayOf(3);
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: answering(calls, ["This digest covers 3 items."]) });
    await runMinute(env);
    expect(ann.token).toBeTruthy();
    const system: string = calls.filter(isDigest)[0].request.system;
    expect(system).toContain(`The input's "total" is how many items this digest covers.`);
    expect(system).toContain("It is not how many items were saved that day");
    expect(system).toContain(`"This digest covers 3 items"`);
    expect(system).toContain("never calls it how many were saved, today, on a date or that day");
    expect(system).toContain("otherwise it gives no number");
    expect(system).not.toContain("how many items were saved or covered");
    expect(system).not.toContain("says exactly that number; when unsure");
  });
});

describe("core#24: another assistant's digest is not refused for its wording: the contract only refuses a different number", () => {
  it("the saved wording with the right number is accepted, and with a different number is refused, as before", async () => {
    const { off, helper } = await dayOf(3, undefined, ["analysis", "digest"]);
    const c = await claim(off, helper.access, "digest");
    const day = c.work[0].ref;
    const wrong = await submit(off, helper.access, c.claim_id, [{ kind: "digest", day, summary: "Four items were saved on 2026-11-28.", worth: [], question: "What next?" }]);
    expect(`${wrong.status} ${wrong.json?.error?.code}`).toBe("400 invalid_result");
    expect(await db(off, "SELECT COUNT(*) AS n FROM digests WHERE status = 'done'")).toEqual([{ n: 0 }]);
    const right = await submit(off, helper.access, c.claim_id, [{ kind: "digest", day, summary: "Three items were saved on 2026-11-28.", worth: [], question: "What next?" }]);
    expect(right.status).toBe(200);
    expect(right.json.outcomes[0].accepted).toBe(true);
    expect((await db(off, "SELECT summary FROM digests WHERE status = 'done'"))[0].summary).toBe("Three items were saved on 2026-11-28.");
  });
});
