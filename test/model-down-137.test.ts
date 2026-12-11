// core#137: the model's side being down (5xx, 429, no answer in time, no connection) is not "the content could not
// be read". An item whose analysis failed for that reason stays waiting for its analysis however often it happened:
// tried once a minute for the first 60 such failures, once every 15 minutes after them, with no limit, and analysed
// when the model is back. An item the model answered about and could not read is given up as before.
// Every text is made up and no test reaches a real gateway.
import { describe, expect, it } from "vitest";
import { modelDown } from "../src/builtin";
import { advance, MINUTE, now } from "../src/clock";
import { runMinute } from "../src/cron";
import { askModel } from "../src/services/model";
import { ANALYSIS_OUTAGE_QUICK_ATTEMPTS, ANALYSIS_OUTAGE_WAIT_MS } from "../src/services/work";
import { builtinModel, call, claim, db, LLM, makeEnv, saveText, signIn, withHelper, type Outbound } from "./helpers";

type Down = (init?: RequestInit) => Promise<Response>;
const answers = (code: number): Down => async () => new Response("no", { status: code });
const unreachable: Down = async () => Promise.reject(new TypeError("fetch failed"));
/** Never answers: the request ends when the client gives up waiting. */
const silent: Down = (init) => new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));

/**
 * A stand-in gateway whose analysis job is down in the way `how` says while `g.down` is true; the sort is always
 * answered. `analysis` is what an analysis gets when the gateway is up (the ordinary, usable answer unless given).
 */
function gateway(how: Down, analysis?: (input: any) => unknown) {
  const usual = builtinModel([], analysis ? { analysis } : {});
  const g: { down: boolean; asked: number; out: Outbound } = {
    down: true,
    /** Requests of the analysis job that were sent. */
    asked: 0,
    out: (async (url, init) => {
      if (!JSON.parse(String(init?.body)).system.startsWith("You analyse")) return usual(url, init);
      g.asked++;
      return g.down ? how(init) : usual(url, init);
    }) as Outbound,
  };
  return g;
}

/** One run of the minute's work, then the clock a minute on. */
const minute = async (env: any) => {
  await runMinute(env);
  advance(MINUTE);
};
const minutes = async (env: any, n: number) => {
  for (let i = 0; i < n; i++) await minute(env);
};

const itemRow = async (env: any, id: string) =>
  (await db(env, "SELECT analysed_at, analysis_attempts AS ordinary, analysis_outage_attempts AS outage, analysis_retry_at AS retry_at, claim_id FROM items WHERE id = ?", id))[0];
const usage = async (env: any) => (await db(env, "SELECT calls, items, outcome, attempt FROM usage_records WHERE kind = 'analysis' ORDER BY created_at, rowid")) as { calls: number; items: number; outcome: string; attempt: number }[];
const shown = async (env: any, token: string, id: string) => (await call(env, "GET", `/v1/items/${id}`, { token })).json;
const waiting = async (env: any, token: string) => (await call(env, "GET", "/v1/status", { token })).json.waiting;

/** The item is still waiting for its analysis, as it was the minute it was saved: nothing says it could not be read. */
async function stillWaiting(env: any, token: string, id: string, failures: number) {
  expect(await db(env, "SELECT item_id FROM analyses")).toEqual([]);
  expect(await itemRow(env, id)).toMatchObject({ analysed_at: null, ordinary: 0, outage: failures, claim_id: null });
  const got = await shown(env, token, id);
  expect(got.stage).toBe("triaged");
  expect(got.analysis).toBeNull();
  expect(await waiting(env, token)).toBe(1);
  // Every request that got no answer is a `retry` at the attempt it was: none is `failed`, and no hand-in is `unreadable`.
  expect(await usage(env)).toEqual(Array.from({ length: failures }, (_, i) => ({ calls: 0, items: 0, outcome: "retry", attempt: i + 1 })));
}

describe("core#137: the model's side is down", () => {
  it("what counts as down is said in the model client's own words: 5xx, 429, no answer in time, no connection; an answer of any other kind does not", async () => {
    const failure = async (out: Outbound, timeoutMs = 5000) =>
      (await askModel(makeEnv({ ...LLM, OUTBOUND: out }), { role: "worker", timeoutMs, maxTokens: 10, system: "s", content: "c" })).failure!;
    for (const code of [500, 502, 503, 504, 529, 429]) expect(`${code} ${modelDown(await failure(async () => answers(code)()))}`).toBe(`${code} true`);
    expect(modelDown(await failure(async () => unreachable()))).toBe(true);
    expect(modelDown(await failure((_u, init) => silent(init), 30))).toBe(true);
    // The model's side answered: a refused credential, a request it does not take, an answer with nothing to use.
    for (const code of [401, 403, 404, 422]) expect(`${code} ${modelDown(await failure(async () => answers(code)()))}`).toBe(`${code} false`);
    expect(modelDown(await failure(async () => Response.json({ type: "message", stop_reason: "refusal", content: [] })))).toBe(false);
    for (const words of ["the reply is not JSON", "the reply lacks a summary or a verdict", "reply is empty", "error: boom"]) expect(modelDown(words)).toBe(false);
  });

  for (const [name, how] of [
    ["503", answers(503)],
    ["429", answers(429)],
    ["cannot be reached", unreachable],
  ] as [string, Down][]) {
    it(`${name}, more than 60 times in a row: the item is not called unreadable, it is still handed out, and the first claim after the model is back analyses it`, async () => {
      const g = gateway(how);
      const env = makeEnv({ ...LLM, OUTBOUND: g.out });
      const ann = await signIn(env);
      const id = await saveText(env, ann.token, "Green tea likes cooler water.", "Tea");
      // An hour of one attempt a minute, then the 61st a quarter of an hour after the 60th.
      await minutes(env, 60);
      expect(g.asked).toBe(60);
      await stillWaiting(env, ann.token, id, 60);
      await minutes(env, 15);
      expect(g.asked).toBe(61);
      await stillWaiting(env, ann.token, id, 61);

      g.down = false;
      await minutes(env, 15);
      expect(g.asked).toBe(62);
      const got = await shown(env, ann.token, id);
      expect(got.stage).toBe("analysed");
      expect(got.analysis).toMatchObject({ summary: "About: Tea", verdict: "worth_deep_dive" });
      expect(got.analysis.unavailable).not.toBe(true);
      expect(await db(env, "SELECT unavailable FROM analyses")).toEqual([{ unavailable: 0 }]);
      expect(await waiting(env, ann.token)).toBe(0);
      expect((await usage(env)).map((r) => r.outcome).filter((o) => o !== "retry")).toEqual(["ok"]);
    });
  }

  it("no answer in time, at the 61st such failure: the item is not called unreadable, and it is analysed when the model answers again", { timeout: 60_000 }, async () => {
    // The shortest time the analysis of one item may be given: the request really runs out of it.
    const g = gateway(silent);
    const env = makeEnv({ ...LLM, OUTBOUND: g.out, ANALYSIS_BUDGET_MS: "8000" });
    const ann = await signIn(env);
    const id = await saveText(env, ann.token, "Green tea likes cooler water.", "Tea");
    // Sixty such failures are on record already (each takes the whole time: they are not waited for here).
    await db(env, `UPDATE items SET analysis_outage_attempts = ${ANALYSIS_OUTAGE_QUICK_ATTEMPTS} WHERE id = ?`, id);
    await minute(env);
    expect(g.asked).toBe(1);
    expect(await db(env, "SELECT item_id FROM analyses")).toEqual([]);
    expect(await itemRow(env, id)).toMatchObject({ analysed_at: null, ordinary: 0, outage: 61, claim_id: null });
    expect(await usage(env)).toEqual([{ calls: 0, items: 0, outcome: "retry", attempt: 61 }]);
    expect((await shown(env, ann.token, id)).analysis).toBeNull();

    g.down = false;
    await minutes(env, 15);
    expect(g.asked).toBe(2);
    expect((await shown(env, ann.token, id)).stage).toBe("analysed");
    expect(await db(env, "SELECT unavailable FROM analyses")).toEqual([{ unavailable: 0 }]);
  });

  it("the pace: one attempt a minute for the first 60, then one every 15 minutes: four in the hour that follows, not more", { timeout: 60_000 }, async () => {
    const g = gateway(answers(503));
    const env = makeEnv({ ...LLM, OUTBOUND: g.out });
    const ann = await signIn(env);
    const id = await saveText(env, ann.token, "Green tea likes cooler water.", "Tea");
    for (let n = 1; n <= 59; n++) {
      await minute(env);
      expect(g.asked).toBe(n);
    }
    // Up to the 59th failure there is no wait at all.
    expect(await itemRow(env, id)).toMatchObject({ outage: 59, retry_at: null });
    const at = now();
    await minute(env);
    expect(g.asked).toBe(60);
    expect(await itemRow(env, id)).toMatchObject({ outage: 60, retry_at: at + ANALYSIS_OUTAGE_WAIT_MS });
    // The hour after the 60th attempt, minute by minute: asked at its 15th, 30th, 45th and 60th minute only.
    const askedAt: number[] = [];
    for (let m = 1; m <= 60; m++) {
      const before = g.asked;
      await minute(env);
      if (g.asked > before) askedAt.push(m);
    }
    expect(askedAt).toEqual([15, 30, 45, 60]);
    // While it waits it is not offered as work, and is still counted as waiting for the user.
    expect(await itemRow(env, id)).toMatchObject({ analysed_at: null, ordinary: 0, outage: 64 });
    expect(await waiting(env, ann.token)).toBe(1);
    // No limit: a day later it is still tried, at the same pace, and still not given up.
    advance(24 * 60 * MINUTE);
    await minutes(env, 31);
    expect(g.asked).toBe(64 + 3);
    expect(await itemRow(env, id)).toMatchObject({ analysed_at: null, ordinary: 0, outage: 67 });
    expect(await db(env, "SELECT item_id FROM analyses")).toEqual([]);
  });

  it("the model is back: an item in its first 60 failures is analysed the next minute, one past them within 15 minutes at the latest", async () => {
    const g = gateway(answers(503));
    const env = makeEnv({ ...LLM, OUTBOUND: g.out });
    const ann = await signIn(env);
    const early = await saveText(env, ann.token, "Green tea likes cooler water.", "Tea");
    await minutes(env, 5);
    g.down = false;
    await minute(env);
    expect((await shown(env, ann.token, early)).stage).toBe("analysed");

    g.down = true;
    const late = await saveText(env, ann.token, "Coffee wants water just off the boil.", "Coffee");
    await minutes(env, 60);
    expect(await itemRow(env, late)).toMatchObject({ analysed_at: null, outage: 60 });
    // The worst moment to come back: right after an attempt, so the whole wait is still ahead.
    g.down = false;
    let took = 0;
    while (!(await itemRow(env, late)).analysed_at && took < 30) {
      await minute(env);
      took++;
    }
    expect(took).toBeLessThanOrEqual(15);
    expect((await shown(env, ann.token, late)).analysis).toMatchObject({ summary: "About: Coffee" });
  });

  it("an item saved while others wait for the model is tried at once: the wait is each item's own", async () => {
    const g = gateway(answers(503));
    const env = makeEnv({ ...LLM, OUTBOUND: g.out });
    const ann = await signIn(env);
    const old = await saveText(env, ann.token, "Green tea likes cooler water.", "Tea");
    await minutes(env, 61);
    expect(g.asked).toBe(60);
    const fresh = await saveText(env, ann.token, "Coffee wants water just off the boil.", "Coffee");
    await minute(env);
    expect(g.asked).toBe(61);
    expect(await itemRow(env, fresh)).toMatchObject({ outage: 1, retry_at: null });
    expect(await itemRow(env, old)).toMatchObject({ outage: 60 });
  });
});

describe("core#137: the model answered and the item could not be read: as before", () => {
  it("the model says it cannot read the item: handed in as unreadable at once", async () => {
    const g = gateway(answers(503), () => ({ unavailable: true }));
    g.down = false;
    const env = makeEnv({ ...LLM, OUTBOUND: g.out });
    const ann = await signIn(env);
    const id = await saveText(env, ann.token, "A text the model cannot read.");
    await minute(env);
    expect((await shown(env, ann.token, id)).analysis).toMatchObject({ unavailable: true });
    expect(await db(env, "SELECT unavailable FROM analyses")).toEqual([{ unavailable: 1 }]);
    expect((await usage(env)).map((r) => r.outcome)).toEqual(["unreadable"]);
  });

  it("after a long outage the model answers three times with nothing to use: the three are counted from one, and the third gives the item up", async () => {
    const g = gateway(answers(503), () => "I would rather write an essay.");
    const env = makeEnv({ ...LLM, OUTBOUND: g.out });
    const ann = await signIn(env);
    const id = await saveText(env, ann.token, "A text the model chokes on.");
    await minutes(env, 61);
    expect(await itemRow(env, id)).toMatchObject({ ordinary: 0, outage: 60 });
    expect((await itemRow(env, id)).retry_at).toBeGreaterThan(now());
    g.down = false;
    // The first answer comes when the wait is over; it takes the wait away, so the next two follow a minute apart.
    await minutes(env, 14);
    expect(await itemRow(env, id)).toMatchObject({ analysed_at: null, ordinary: 1, outage: 60, retry_at: null });
    await minute(env);
    expect(await itemRow(env, id)).toMatchObject({ analysed_at: null, ordinary: 2, outage: 60, retry_at: null });
    expect(await db(env, "SELECT item_id FROM analyses")).toEqual([]);
    await minute(env);
    const got = await shown(env, ann.token, id);
    expect(got.stage).toBe("analysed");
    expect(got.analysis).toMatchObject({ unavailable: true, summary: "Content could not be read" });
    // The 60 requests that got no answer are `retry`; the answers were paid for, and the last hand-in says unreadable.
    const all = await usage(env);
    expect(all.slice(0, 60).every((r) => r.outcome === "retry" && r.calls === 0)).toBe(true);
    expect(all.at(-1)).toMatchObject({ outcome: "unreadable", items: 1 });
    expect(all.filter((r) => r.outcome === "failed" && r.calls === 0)).toEqual([]);
  });

  it("an outage in between does not use up the three: two answers with nothing to use, 503 for a while, and the item is still waiting", async () => {
    const g = gateway(answers(503), () => "I would rather write an essay.");
    g.down = false;
    const env = makeEnv({ ...LLM, OUTBOUND: g.out });
    const ann = await signIn(env);
    const id = await saveText(env, ann.token, "A text the model chokes on.");
    await minutes(env, 2);
    g.down = true;
    await minutes(env, 10);
    expect(await itemRow(env, id)).toMatchObject({ analysed_at: null, ordinary: 2, outage: 10 });
    expect(await db(env, "SELECT item_id FROM analyses")).toEqual([]);
    g.down = false;
    await minute(env);
    expect((await shown(env, ann.token, id)).analysis).toMatchObject({ unavailable: true });
  });
});

describe("core#137: the wait is the built-in assistant's", () => {
  it("an item handed to another assistant while it waits for the model loses the wait and both counts, and that assistant can claim it at once", async () => {
    const g = gateway(answers(503));
    const { ann, helper } = await withHelper(makeEnv());
    const env = makeEnv({ ...LLM, OUTBOUND: g.out });
    const worker = (await call(env, "GET", "/v1/assistants", { token: ann.token })).json.assistants.find((a: any) => a.built_in);
    const id = await saveText(env, ann.token, "For the built-in assistant.");
    await call(env, "PATCH", `/v1/items/${id}`, { token: ann.token, body: { dispatch_to: worker.id } });
    await db(env, `UPDATE items SET analysis_outage_attempts = ${ANALYSIS_OUTAGE_QUICK_ATTEMPTS - 1} WHERE id = ?`, id);
    await minute(env);
    expect(g.asked).toBe(1);
    expect((await itemRow(env, id)).retry_at).toBeGreaterThan(now());
    expect((await call(env, "PATCH", `/v1/items/${id}`, { token: ann.token, body: { dispatch_to: helper.assistantId } })).status).toBe(200);
    expect(await itemRow(env, id)).toMatchObject({ ordinary: 0, outage: 0, retry_at: null });
    expect((await claim(env, helper.access, "analysis")).work.map((w: any) => w.ref)).toEqual([id]);
  });
});
