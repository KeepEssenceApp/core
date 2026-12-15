// M3, PR 6 (migration 0101): what became of each request to the model, and how long it took. Every request a built-in
// assistant sends is on record exactly once: an answered one is a call of its row, one that got no answer is a row of
// its own with no call and no token. The sums the operator and the owner see do not move. Every text is made up and no
// test reaches a real gateway.
import { describe, expect, it } from "vitest";
import { advance, MINUTE } from "../src/clock";
import { runMinute } from "../src/cron";
import { askModel, type SentRequest } from "../src/services/model";
import { ADMIN, analysis, builtinModel, call, claim, coreTriage, db, HOUR_MS, LLM, makeEnv, saveText, signIn, submit, withHelper, type Outbound } from "./helpers";

type Job = "triage" | "analysis" | "digest";
const jobOf = (system: string): Job => (system.startsWith("You sort") ? "triage" : system.startsWith("You analyse") ? "analysis" : "digest");
const HAIKU = "claude-haiku-5-5";
const SONNET = "claude-sonnet-5-5";
/** Every request of the stand-in gateway takes at least this long, in real time: a duration on record is never 0 by accident. */
const DELAY = 12;
const pause = () => new Promise((r) => setTimeout(r, DELAY));
/** Timers may fire a moment early against the clock that is read. */
const TOOK = DELAY - 4;

/**
 * A stand-in gateway. `plan` is asked about each request (which job, and its number among that job's requests, from 1):
 * a Response is what the gateway answers; "answer" is the ordinary, usable answer of that job.
 */
function gateway(plan: (job: Job, n: number, request: any) => Response | "answer", overrides: Parameters<typeof builtinModel>[1] = {}) {
  const sent: { job: Job; effort: boolean }[] = [];
  const usual = builtinModel([], overrides);
  const out: Outbound = async (url, init) => {
    const request = JSON.parse(String(init?.body));
    const job = jobOf(request.system);
    sent.push({ job, effort: request.output_config !== undefined });
    await pause();
    const answer = plan(job, sent.filter((s) => s.job === job).length, request);
    return answer === "answer" ? usual(url, init) : answer;
  };
  return { out, sent, of: (job: Job) => sent.filter((s) => s.job === job).length };
}

const status = (code: number) => new Response("no", { status: code });
/** An answer the provider was paid for with nothing in it to use. */
const refusal = () => Response.json({ type: "message", model: "m", stop_reason: "refusal", content: [], usage: { input_tokens: 30, output_tokens: 1 } });

interface Row {
  kind: string;
  model: string | null;
  calls: number;
  i: number;
  o: number;
  items: number;
  outcome: string;
  attempt: number;
  duration_ms: number | null;
  waited_ms: number | null;
  self_reported: number;
}
const rows = async (env: any, kind?: Job): Promise<Row[]> =>
  (await db(
    env,
    `SELECT kind, model, calls, input_tokens AS i, output_tokens AS o, items, outcome, attempt, duration_ms, waited_ms, self_reported
     FROM usage_records ${kind ? "WHERE kind = ?" : ""} ORDER BY created_at, rowid`,
    ...(kind ? [kind] : []),
  )) as Row[];
/** A row as written for a request that got no answer. */
const unanswered = (kind: Job, model: string, outcome: "retry" | "failed", attempt: number) => ({ kind, model, calls: 0, i: 0, o: 0, items: 0, outcome, attempt, waited_ms: null, self_reported: 0 });
/** Each request that was sent is counted once: in the calls of a row, or as a row with no call. */
const countedOnce = (all: Row[], kind: Job) => all.filter((r) => r.kind === kind).reduce((n, r) => n + (r.calls > 0 ? r.calls : r.outcome === "ok" || r.outcome === "unreadable" ? 0 : 1), 0);
const measured = (r: Row) => expect(r.duration_ms).toBeGreaterThanOrEqual(TOOK);

const minute = async (env: any) => {
  await runMinute(env);
  advance(MINUTE);
};
/** To 21:01 in the account's time zone, when the day's digest is due. */
const evening = () => advance(8 * HOUR_MS + 61 * MINUTE);

/** What the operator and the owner are shown of the usage, in one value. */
async function reports(env: any, token: string, userId: string) {
  const admin = (path: string) => call(env, "GET", path, { token: ADMIN });
  const overview = (await admin("/admin/overview")).json.usage;
  const usage = (await admin("/admin/usage")).json;
  const detail = (await admin(`/admin/users/${userId}`)).json.usage;
  const own = (await call(env, "GET", "/v1/usage", { token })).json.assistants;
  return { overview, usage, detail, own };
}

describe("a request the model answered", () => {
  it("each hand-in says ok, first attempt, how long the model took, and nothing about waiting", async () => {
    const g = gateway(() => "answer");
    const env = makeEnv({ ...LLM, OUTBOUND: g.out });
    const ann = await signIn(env);
    await saveText(env, ann.token, "Green tea likes cooler water. Steep it for two minutes.", "Brewing green tea");
    await runMinute(env);
    evening();
    await runMinute(env);
    const all = await rows(env);
    expect(all.map((r) => [r.kind, r.model, r.calls, r.items, r.outcome, r.attempt, r.waited_ms])).toEqual([
      ["triage", HAIKU, 1, 1, "ok", 1, null],
      ["analysis", SONNET, 1, 1, "ok", 1, null],
      ["digest", SONNET, 1, 1, "ok", 1, null],
    ]);
    all.forEach(measured);
    expect(g.sent).toHaveLength(3);
  });

  it("two answers for one analysis (the second was asked for a missing key point): one row, two calls, the time of both", async () => {
    const g = gateway(() => "answer", { analysis: () => ({ summary: "About tea.", key_fact: "Text, short", points: [], verdict: "good_to_know" }) });
    const env = makeEnv({ ...LLM, OUTBOUND: g.out });
    const ann = await signIn(env);
    await saveText(env, ann.token, "Green tea likes cooler water.", "Tea");
    await runMinute(env);
    const [row] = await rows(env, "analysis");
    expect(g.of("analysis")).toBe(2);
    expect(row).toMatchObject({ calls: 2, items: 1, outcome: "ok", attempt: 1 });
    expect(row.duration_ms).toBeGreaterThanOrEqual(2 * TOOK);
    expect(await rows(env, "analysis")).toHaveLength(1);
  });

  it("the model says it cannot read the item: the hand-in is marked unreadable", async () => {
    const g = gateway(() => "answer", { analysis: () => ({ unavailable: true }) });
    const env = makeEnv({ ...LLM, OUTBOUND: g.out });
    const ann = await signIn(env);
    await saveText(env, ann.token, "Green tea likes cooler water.", "Tea");
    await runMinute(env);
    const [row, ...more] = await rows(env, "analysis");
    expect(more).toEqual([]);
    expect(row).toMatchObject({ calls: 1, items: 1, outcome: "unreadable", attempt: 1 });
    measured(row);
    expect(await db(env, "SELECT unavailable FROM analyses")).toEqual([{ unavailable: 1 }]);
  });
});

describe("the model answered and was paid, with nothing to hand in", () => {
  it("analysis: the row that was already written for it now says retry and how long the answer took", async () => {
    const g = gateway(() => "answer", { analysis: () => "this is not JSON" });
    const env = makeEnv({ ...LLM, OUTBOUND: g.out });
    const ann = await signIn(env);
    await saveText(env, ann.token, "Green tea likes cooler water.", "Tea");
    await runMinute(env);
    const all = await rows(env, "analysis");
    expect(all).toEqual([expect.objectContaining({ calls: 1, i: 120, o: 40, items: 0, outcome: "retry", attempt: 1, waited_ms: null })]);
    measured(all[0]);
    expect(countedOnce(all, "analysis")).toBe(g.of("analysis"));
  });

  it("digest: likewise, and the two answers a digest may be paid for are still counted from the calls alone", async () => {
    const g = gateway(() => "answer", { digest: () => "this is not JSON" });
    const env = makeEnv({ ...LLM, OUTBOUND: g.out });
    const ann = await signIn(env);
    await saveText(env, ann.token, "Green tea likes cooler water.", "Tea");
    await runMinute(env);
    evening();
    for (let n = 0; n < 4; n++) await minute(env);
    const all = await rows(env, "digest");
    expect(g.of("digest")).toBe(2);
    expect(all.map((r) => [r.calls, r.items, r.outcome, r.attempt])).toEqual([
      [1, 0, "retry", 1],
      [1, 0, "retry", 1],
    ]);
    all.forEach(measured);
  });
});

describe("a request that got no answer leaves a row of its own", () => {
  it("triage, an error status: no call, no token, retry, first attempt, and the time it took; the next round's answer is the hand-in", async () => {
    const g = gateway((job, n) => (job === "triage" && n === 1 ? status(500) : "answer"));
    const env = makeEnv({ ...LLM, OUTBOUND: g.out });
    const ann = await signIn(env);
    await saveText(env, ann.token, "Green tea likes cooler water.", "Tea");
    await minute(env);
    const first = await rows(env);
    expect(first).toEqual([expect.objectContaining(unanswered("triage", HAIKU, "retry", 1))]);
    measured(first[0]);
    await minute(env);
    const all = await rows(env, "triage");
    expect(all.map((r) => [r.calls, r.items, r.outcome])).toEqual([
      [0, 0, "retry"],
      [1, 1, "ok"],
    ]);
    expect(countedOnce(all, "triage")).toBe(g.of("triage"));
  });

  it("triage, an answer that was paid for and cannot be used (a refusal): a row with no call, as nothing was on record for it before either", async () => {
    const g = gateway((job, n) => (job === "triage" && n === 1 ? refusal() : "answer"));
    const env = makeEnv({ ...LLM, OUTBOUND: g.out });
    const ann = await signIn(env);
    await saveText(env, ann.token, "Green tea likes cooler water.", "Tea");
    await minute(env);
    const all = await rows(env);
    expect(all).toEqual([expect.objectContaining(unanswered("triage", HAIKU, "retry", 1))]);
    expect(countedOnce(all, "triage")).toBe(1);
  });

  // The digest's request has a second such field since core#180, the form of its answer, and a 400 does not say which of
  // the two it was for: it is sent with both, with the effort alone, with the form alone, and then with neither. A gateway
  // that refuses the whole of `output_config` so refuses three of the digest's requests, and each is a row.
  it("a gateway that refuses the effort field: each refused request is a row, the one sent again is the call, for each of the three jobs", async () => {
    const g = gateway((_job, _n, request) => (request.output_config ? status(400) : "answer"));
    const env = makeEnv({ ...LLM, OUTBOUND: g.out });
    const ann = await signIn(env);
    await saveText(env, ann.token, "Green tea likes cooler water.", "Tea");
    await runMinute(env);
    evening();
    await runMinute(env);
    const all = await rows(env);
    for (const [kind, model, refused] of [["triage", HAIKU, 1], ["analysis", SONNET, 1], ["digest", SONNET, 3]] as [Job, string, number][]) {
      const of = all.filter((r) => r.kind === kind);
      expect(of.map((r) => [r.kind, r.calls, r.items, r.outcome, r.attempt]).sort()).toEqual([
        ...Array.from({ length: refused }, () => [kind, 0, 0, "retry", 1]),
        [kind, 1, 1, "ok", 1],
      ]);
      for (const r of of.filter((r) => r.calls === 0)) expect(r).toMatchObject(unanswered(kind, model, "retry", 1));
      of.forEach(measured);
      expect(g.of(kind)).toBe(refused + 1);
      expect(countedOnce(all, kind)).toBe(refused + 1);
    }
  });

  it("analysis, three failures in a row: retry at the first and second attempt, failed at the third, and the hand-in that gives the item up is unreadable", async () => {
    const g = gateway((job) => (job === "analysis" ? status(404) : "answer"));
    const env = makeEnv({ ...LLM, OUTBOUND: g.out });
    const ann = await signIn(env);
    await saveText(env, ann.token, "Green tea likes cooler water.", "Tea");
    for (let n = 0; n < 4; n++) await minute(env);
    const all = await rows(env, "analysis");
    expect(all.map((r) => [r.calls, r.items, r.outcome, r.attempt]).sort()).toEqual([
      [0, 0, "failed", 3],
      [0, 0, "retry", 1],
      [0, 0, "retry", 2],
      [0, 1, "unreadable", 1],
    ]);
    const given = all.find((r) => r.outcome === "unreadable")!;
    // The model was not answered once for this hand-in: nothing was measured, and nothing is made up.
    expect(given).toMatchObject({ i: 0, o: 0, duration_ms: null });
    all.filter((r) => r.outcome !== "unreadable").forEach((r) => {
      expect(r).toMatchObject(unanswered("analysis", SONNET, r.outcome as "retry" | "failed", r.attempt));
      measured(r);
    });
    expect(g.of("analysis")).toBe(3);
    expect(countedOnce(all, "analysis")).toBe(3);
    expect(await db(env, "SELECT unavailable FROM analyses")).toEqual([{ unavailable: 1 }]);
  });

  it("analysis, a correction that does not come back: the first answer is handed in as one call, the lost request is a row at this attempt", async () => {
    const g = gateway((job, n) => (job === "analysis" && n === 2 ? status(500) : "answer"), { analysis: () => ({ summary: "About tea.", key_fact: "Text, short", points: [], verdict: "good_to_know" }) });
    const env = makeEnv({ ...LLM, OUTBOUND: g.out });
    const ann = await signIn(env);
    await saveText(env, ann.token, "Green tea likes cooler water.", "Tea");
    await runMinute(env);
    const all = await rows(env, "analysis");
    expect(all.map((r) => [r.calls, r.items, r.outcome, r.attempt]).sort()).toEqual([
      [0, 0, "retry", 1],
      [1, 1, "ok", 1],
    ]);
    expect(countedOnce(all, "analysis")).toBe(g.of("analysis"));
  });

  it("analysis of two items in one claim, one answered and one not: the hand-in carries the answered one, the other is a row, and its retry is the second attempt", async () => {
    const g = gateway((job, _n, request) => (job === "analysis" && String(request.messages[0].content).includes("Coffee") && g.of("analysis") <= 2 ? status(500) : "answer"));
    const env = makeEnv({ ...LLM, OUTBOUND: g.out });
    const ann = await signIn(env);
    await saveText(env, ann.token, "Green tea likes cooler water.", "Tea");
    await saveText(env, ann.token, "Coffee wants water just off the boil.", "Coffee");
    await minute(env);
    const first = await rows(env, "analysis");
    expect(first.map((r) => [r.calls, r.items, r.outcome, r.attempt]).sort()).toEqual([
      [0, 0, "retry", 1],
      [1, 1, "ok", 1],
    ]);
    await minute(env);
    const all = await rows(env, "analysis");
    expect(all.reduce((n, r) => n + r.items, 0)).toBe(2);
    expect(countedOnce(all, "analysis")).toBe(g.of("analysis"));
  });

  it("digest: a run with no answer is a row at the ask it was, an answer in between moves the next one to the second ask, and the digest is still written within its two answers", async () => {
    // Digest requests: 1 and 2 get no answer, 3 is paid for and unusable, 4 gets no answer, 5 is a good answer.
    const g = gateway((job, n) => (job !== "digest" ? "answer" : n === 3 ? refusal() : n === 5 ? "answer" : status(503)));
    const env = makeEnv({ ...LLM, OUTBOUND: g.out });
    const ann = await signIn(env);
    await saveText(env, ann.token, "Green tea likes cooler water.", "Tea");
    await runMinute(env);
    evening();
    for (let n = 0; n < 6; n++) await minute(env);
    const all = await rows(env, "digest");
    expect(all.map((r) => [r.calls, r.items, r.outcome, r.attempt])).toEqual([
      [0, 0, "retry", 1],
      [0, 0, "retry", 1],
      [1, 0, "retry", 1],
      [0, 0, "retry", 2],
      [1, 1, "ok", 1],
    ]);
    all.forEach(measured);
    expect(all.filter((r) => r.calls === 0).every((r) => r.i === 0 && r.o === 0 && r.model === SONNET)).toBe(true);
    expect(g.of("digest")).toBe(5);
    expect(countedOnce(all, "digest")).toBe(5);
    expect(await db(env, "SELECT status FROM digests")).toEqual([{ status: "done" }]);
  });

  it("nothing is written for a request that was never sent (no credential)", async () => {
    const g = gateway(() => "answer");
    const env = makeEnv({ OUTBOUND: g.out });
    const ann = await signIn(env);
    await saveText(env, ann.token, "Green tea likes cooler water.", "Tea");
    await minute(env);
    expect(g.sent).toEqual([]);
    expect(await rows(env)).toEqual([]);
  });
});

describe("what the operator and the owner are shown does not move", () => {
  // One saved text through all three jobs. What is shown must be this, with or without requests that got no answer.
  const SHOWN = {
    overview: { today: { calls: 3, input_tokens: 360, output_tokens: 120 }, last_7d: { calls: 3, input_tokens: 360, output_tokens: 120 } },
    today: { calls: 3, input_tokens: 360, output_tokens: 120, items: 3 },
    top_users: [{ email: "ann@example.com", calls: 3, input_tokens: 360, output_tokens: 120 }],
    detail: [
      { name: "Built-in assistant", calls: 2, input_tokens: 240, output_tokens: 80, items: 2 },
      { name: "Dispatch assistant", calls: 1, input_tokens: 120, output_tokens: 40, items: 1 },
    ],
    own: [
      { name: "Built-in assistant", calls: 2, input_tokens: 240, output_tokens: 80, items: 2 },
      { name: "Dispatch assistant", calls: 1, input_tokens: 120, output_tokens: 40, items: 1 },
    ],
  };
  const pick = (list: any[], keys: string[]) => list.map((x) => Object.fromEntries(keys.map((k) => [k, x[k]]))).sort((x, y) => String(x.name).localeCompare(String(y.name)));
  const shownAfter = async (plan: Parameters<typeof gateway>[0]) => {
    const g = gateway(plan);
    const env = makeEnv({ ...LLM, OUTBOUND: g.out });
    const ann = await signIn(env);
    await saveText(env, ann.token, "Green tea likes cooler water. Steep it for two minutes.", "Brewing green tea");
    await runMinute(env);
    evening();
    await runMinute(env);
    const shown = await reports(env, ann.token, ann.userId);
    const days = shown.usage.days.filter((d: any) => d.calls || d.input_tokens || d.output_tokens || d.items);
    return {
      rows: await rows(env),
      shown: {
        overview: shown.overview,
        today: days.length === 1 ? { calls: days[0].calls, input_tokens: days[0].input_tokens, output_tokens: days[0].output_tokens, items: days[0].items } : days,
        top_users: pick(shown.usage.top_users, ["email", "calls", "input_tokens", "output_tokens"]),
        detail: pick(shown.detail, ["name", "calls", "input_tokens", "output_tokens", "items"]),
        own: pick(shown.own, ["name", "calls", "input_tokens", "output_tokens", "items"]),
      },
    };
  };

  it("every request answered: three rows, and the overview, the usage page, the account's detail and /v1/usage show them", async () => {
    const { rows: all, shown } = await shownAfter(() => "answer");
    expect(all).toHaveLength(3);
    expect(shown).toEqual(SHOWN);
  });

  it("the same answered requests and five more that got no answer (one for the sort, one for the analysis, three for the digest: core#180): eight rows, and all four show the same, value for value", async () => {
    const { rows: all, shown } = await shownAfter((_job, _n, request) => (request.output_config ? status(400) : "answer"));
    expect(all).toHaveLength(8);
    expect(shown).toEqual(SHOWN);
  });

  it("an account whose only rows are requests without an answer: no entry of zeros for its assistant, nor for the account", async () => {
    const g = gateway(() => status(500));
    const env = makeEnv({ ...LLM, OUTBOUND: g.out });
    const ann = await signIn(env);
    await saveText(env, ann.token, "Green tea likes cooler water.", "Tea");
    await minute(env);
    expect((await rows(env)).map((r) => [r.kind, r.calls, r.outcome])).toEqual([["triage", 0, "retry"]]);
    const shown = await reports(env, ann.token, ann.userId);
    expect(shown.own).toEqual([]);
    expect(shown.detail).toEqual([]);
    expect(shown.usage.top_users).toEqual([]);
    expect(shown.overview).toMatchObject({ today: { calls: 0, input_tokens: 0, output_tokens: 0 }, last_7d: { calls: 0, input_tokens: 0, output_tokens: 0 } });
    expect(shown.usage.days.every((d: any) => d.calls === 0 && d.input_tokens === 0 && d.output_tokens === 0 && d.items === 0)).toBe(true);
  });

  it("an assistant that reports for itself: its rows take the defaults of the new columns, an unreadable hand-in included, and a hand-in of nothing is still shown", async () => {
    const env = makeEnv();
    const { ann, helper } = await withHelper(env);
    const id = await saveText(env, ann.token, "Green tea likes cooler water.", "Tea");
    await coreTriage(env);
    const c = await claim(env, helper.access, "analysis");
    expect((await submit(env, helper.access, c.claim_id, [{ kind: "analysis", item_id: id, unavailable: true }], { model: "their-model", input_tokens: 9, output_tokens: 3, calls: 1 })).status).toBe(200);
    const again = await saveText(env, ann.token, "Coffee wants water just off the boil.", "Coffee");
    await coreTriage(env);
    const d = await claim(env, helper.access, "analysis");
    expect((await submit(env, helper.access, d.claim_id, [analysis(again)])).status).toBe(200);
    expect((await rows(env, "analysis")).map((r) => [r.calls, r.items, r.outcome, r.attempt, r.duration_ms, r.waited_ms, r.self_reported])).toEqual([
      [1, 1, "ok", 1, null, null, 1],
      [0, 1, "ok", 1, null, null, 1],
    ]);
    const own = (await call(env, "GET", "/v1/usage", { token: ann.token })).json.assistants;
    expect(own.map((a: any) => [a.name, a.calls, a.items])).toEqual([["Helper", 1, 2]]);
  });
});

describe("the model client tells of every request that was sent, once", () => {
  const REQ = { role: "worker" as const, system: "s", content: "c", maxTokens: 100, timeoutMs: 1000 };
  const good = () => Response.json({ model: SONNET, stop_reason: "end_turn", content: [{ type: "text", text: "x" }], usage: { input_tokens: 5, output_tokens: 2 } });
  const ask = async (out: Outbound, extra: Record<string, unknown> = {}, env: Record<string, unknown> = LLM) => {
    const sent: SentRequest[] = [];
    const answer = await askModel(makeEnv({ ...env, OUTBOUND: out }), { ...REQ, ...extra, onSent: (s) => sent.push(s) });
    return { answer, sent };
  };
  const slow = (answer: () => Response): Outbound => async () => {
    await pause();
    return answer();
  };

  it("an answer that can be used: one request, answered, with the model asked for and the time it took", async () => {
    const { answer, sent } = await ask(slow(good));
    expect(answer.reply?.text).toBe("x");
    expect(sent).toEqual([{ model: SONNET, answered: true, durationMs: expect.any(Number) }]);
    expect(sent[0].durationMs).toBeGreaterThanOrEqual(TOOK);
  });

  it("an answer with nothing to use: answered when it says what it used, not answered when it says nothing", async () => {
    expect((await ask(slow(refusal))).sent.map((s) => s.answered)).toEqual([true]);
    expect((await ask(slow(() => Response.json({ type: "message", content: [] })))).sent.map((s) => s.answered)).toEqual([false]);
    // A usable text with no usage is a call for the callers (its cost is recorded as zero): answered.
    expect((await ask(slow(() => Response.json({ content: [{ type: "text", text: "x" }] })))).sent.map((s) => s.answered)).toEqual([true]);
  });

  it("an error status, a body that is not an answer, a network error: one request, not answered", async () => {
    for (const out of [slow(() => status(500)), slow(() => status(401)), slow(() => new Response("<html>", { status: 200 }))]) {
      const { answer, sent } = await ask(out);
      expect(answer.reply).toBeNull();
      expect(sent.map((s) => s.answered)).toEqual([false]);
      expect(sent[0].durationMs).toBeGreaterThanOrEqual(TOOK);
    }
    const { sent } = await ask(async () => {
      await pause();
      throw new TypeError("connection reset");
    });
    expect(sent.map((s) => s.answered)).toEqual([false]);
  });

  it("no answer within the time limit: not answered, and its time is about the limit", async () => {
    const hang: Outbound = (_url, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    const { answer, sent } = await ask(hang, { timeoutMs: 40 });
    expect(answer.failure).toBe("no reply within 40 ms");
    expect(sent.map((s) => s.answered)).toEqual([false]);
    expect(sent[0].durationMs).toBeGreaterThanOrEqual(30);
  });

  it("the effort field refused: two requests, the refused one not answered, the one sent again answered", async () => {
    let n = 0;
    const { answer, sent } = await ask(slow(() => (++n === 1 ? status(400) : good())));
    expect(answer.reply?.effortRefused).toBe(true);
    expect(sent.map((s) => s.answered)).toEqual([false, true]);
  });

  it("not sent, not told: no credential, a time budget that is spent, a request budget that is spent", async () => {
    expect((await ask(slow(good), {}, {})).sent).toEqual([]);
    expect((await ask(slow(good), { budget: { until: Date.now() - 1, requests: 3 } })).sent).toEqual([]);
    expect((await ask(slow(good), { budget: { until: Date.now() + 10_000, requests: 0 } })).sent).toEqual([]);
    // One request left, and the gateway refuses the effort field: the refused one was sent, the second never was.
    const { answer, sent } = await ask(slow(() => status(400)), { budget: { until: Date.now() + 10_000, requests: 1 } });
    expect(answer.failure).toBe("request budget spent");
    expect(sent.map((s) => s.answered)).toEqual([false]);
  });
});
