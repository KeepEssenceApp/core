// M3 PR 7b: which model each kind of job asks for, and how hard it thinks, can be changed while the server runs
// (PUT /admin/assistants/settings): runtime setting, then the environment variables as before, then the default in
// the code. A model or an effort is tried against the gateway before it is stored. The gateway here is a stand-in
// that decides by the model's name; every text is made up and no test reaches a real gateway.
import { afterEach, describe, expect, it, vi } from "vitest";
import { advance, MINUTE } from "../src/clock";
import { runMinute } from "../src/cron";
import { modelFor, modelInForce } from "../src/services/model";
import { SETTINGS_KEY, TEXT_SETTING_NAMES } from "../src/services/settings";
import { ADMIN, builtinModel, call, db, LLM, makeEnv, saveText, signIn, type Outbound } from "./helpers";

const PATH = "/admin/assistants/settings";
const HAIKU = "claude-haiku-5-5";
const SONNET = "claude-sonnet-5-5";
const admin = (env: any, method: string, body?: unknown, path = PATH) => call(env, method, path, { token: ADMIN, ...(body === undefined ? {} : { body }) });
const stored = async (env: any) => (await db(env, "SELECT value FROM core_state WHERE key = ?", SETTINGS_KEY))[0]?.value as string | undefined;
const audit = async (env: any) => (await db(env, "SELECT detail FROM admin_audit WHERE action = 'assistants.settings' ORDER BY seq")).map((r) => r.detail as string);
const jobOf = (system: string) => (system.startsWith("You sort") ? "triage" : system.startsWith("You analyse") ? "analysis" : system.startsWith("This is a test") ? "trial" : "digest");
/** What each captured request asked for, in order: the job, the model, and the effort field (absent: undefined). */
const asked = (calls: any[]) => calls.map((c) => [jobOf(c.request.system), c.request.model, c.request.output_config?.effort]);

/**
 * The stand-in gateway. By the model's name: "bad-…" is answered 400 (an unknown model), "down-…" 503, "empty-…" an
 * answer with no text, "slow-…" nothing at all until the request is given up, "plain-…" 400 only while the request
 * carries the effort field. Any other name is answered: the trial with {"ok": true}, the three jobs as builtinModel does.
 */
function gateway(calls: any[] = []): Outbound {
  const jobs = builtinModel();
  return async (url, init) => {
    const request = JSON.parse(String(init?.body));
    calls.push({ url, headers: init?.headers, request });
    const model = String(request.model);
    if (model.startsWith("bad-")) return new Response("unknown model", { status: 400 });
    if (model.startsWith("down-")) return new Response("unavailable", { status: 503 });
    if (model.startsWith("plain-") && request.output_config) return new Response("unknown field", { status: 400 });
    if (model.startsWith("slow-")) {
      return new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    }
    if (jobOf(request.system) !== "trial") return jobs(url, init);
    const text = model.startsWith("empty-") ? "" : '{"ok": true}';
    return Response.json({ id: "msg_test", type: "message", role: "assistant", model, stop_reason: "end_turn", content: [{ type: "text", text }], usage: { input_tokens: 30, output_tokens: 5 } });
  };
}

/** An account with `n` saved texts and the stand-in gateway. */
async function withTexts(extra: Record<string, unknown> = {}, n = 6) {
  const calls: any[] = [];
  const env = makeEnv({ ...LLM, TRIAGE_BATCH: "10", ANALYSIS_BATCH: "2", OUTBOUND: gateway(calls), ...extra });
  const ann = await signIn(env);
  for (let i = 0; i < n; i++) await saveText(env, ann.token, `Note number ${i} about how tides follow the moon and why the sea rises twice a day.`);
  return { env, calls };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("assistant model settings: where the model and the effort come from", () => {
  it("nothing set: the jobs ask for the models and efforts they ask for today, and the overview says the same", async () => {
    const { env, calls } = await withTexts();
    expect(await modelInForce(env, "triage")).toEqual({ model: HAIKU, effort: "low" });
    expect(await modelInForce(env, "worker")).toEqual({ model: SONNET, effort: "medium" });
    await runMinute(env);
    expect(asked(calls)).toEqual([["triage", HAIKU, "low"], ["analysis", SONNET, "medium"], ["analysis", SONNET, "medium"]]);
    const view = (await admin(env, "GET")).json.settings;
    expect(Object.keys(view).slice(-4)).toEqual(TEXT_SETTING_NAMES);
    expect(view.llm_model_triage).toEqual({ value: HAIKU, source: "default", without_runtime: HAIKU, default: HAIKU, max_length: 200 });
    expect(view.llm_effort_triage).toEqual({ value: "low", source: "default", without_runtime: "low", default: "low", options: ["low", "medium", "high"] });
    expect(view.llm_model_worker).toEqual({ value: SONNET, source: "default", without_runtime: SONNET, default: SONNET, max_length: 200 });
    expect(view.llm_effort_worker).toEqual({ value: "medium", source: "default", without_runtime: "medium", default: "medium", options: ["low", "medium", "high"] });
    expect((await admin(env, "GET", undefined, "/admin/overview")).json.config).toMatchObject({
      model: `${HAIKU} (triage), ${SONNET} (analysis, digest)`,
      models: { triage: { model: HAIKU, effort: "low" }, worker: { model: SONNET, effort: "medium" } },
    });
    expect(await stored(env)).toBeUndefined();
  });

  it("with no runtime setting the environment's chain applies as before, and the view says where each comes from", async () => {
    const env = makeEnv({ LLM_MODEL: "old", LLM_MODEL_WORKER: "w-model", LLM_EFFORT_WORKER: "max", LLM_EFFORT_TRIAGE: " Medium " });
    for (const role of ["triage", "worker"] as const) expect(await modelInForce(env, role)).toEqual(modelFor(env, role));
    const view = (await admin(env, "GET")).json.settings;
    expect(view.llm_model_triage).toMatchObject({ value: "old", source: "env", without_runtime: "old", default: HAIKU });
    expect(view.llm_model_worker).toMatchObject({ value: "w-model", source: "env" });
    expect(view.llm_effort_triage).toMatchObject({ value: "medium", source: "env" });
    // Set, but not one of the three: the variable is not what is used.
    expect(view.llm_effort_worker).toMatchObject({ value: "medium", source: "default" });
  });
});

describe("assistant model settings: saving", () => {
  it("a model the gateway answers is stored after one trial, and the next analysis asks for it", async () => {
    const { env, calls } = await withTexts({ LLM_MODEL_WORKER: "env-model" });
    await runMinute(env);
    expect(asked(calls).slice(1)).toEqual([["analysis", "env-model", "medium"], ["analysis", "env-model", "medium"]]);
    const usageBefore = await db(env, "SELECT COUNT(*) AS n, SUM(calls) AS calls FROM usage_records");
    calls.length = 0;

    const put = await admin(env, "PUT", { llm_model_worker: "good-model" });
    expect(put.status).toBe(200);
    expect(put.json.trials).toEqual({ worker: { model: "good-model", effort: "medium", ok: true, effort_refused: false } });
    expect(put.json.settings.llm_model_worker).toMatchObject({ value: "good-model", source: "runtime", without_runtime: "env-model" });
    // One request, of the kind that was changed only, through the same client: same address, same credential.
    expect(asked(calls)).toEqual([["trial", "good-model", "medium"]]);
    expect(calls[0].url).toBe("https://model.test/v1/messages");
    expect(calls[0].headers["x-api-key"]).toBe("test-model-key");
    // Made-up content: nothing of the account's.
    expect(JSON.stringify(calls[0].request)).not.toContain("moon");
    // The trial is on no account: no usage row, no call counted.
    expect(await db(env, "SELECT COUNT(*) AS n, SUM(calls) AS calls FROM usage_records")).toEqual(usageBefore);
    expect(JSON.parse((await stored(env))!)).toEqual({ llm_model_worker: "good-model" });
    expect(await audit(env)).toEqual(["llm_model_worker unset -> good-model; trial worker good-model/medium passed"]);

    // The process that saved uses it at once (the clock moves only so that the next minute runs).
    expect(await modelInForce(env, "worker")).toEqual({ model: "good-model", effort: "medium" });
    calls.length = 0;
    advance(MINUTE);
    await runMinute(env);
    expect(asked(calls)).toEqual([["analysis", "good-model", "medium"], ["analysis", "good-model", "medium"]]);
    expect((await db(env, "SELECT model, SUM(calls) AS calls FROM usage_records WHERE kind = 'analysis' GROUP BY model ORDER BY model"))).toEqual([{ model: "env-model", calls: 2 }, { model: "good-model", calls: 2 }]);
    expect((await admin(env, "GET", undefined, "/admin/overview")).json.config).toMatchObject({
      model: `${HAIKU} (triage), good-model (analysis, digest)`,
      models: { triage: { model: HAIKU, effort: "low" }, worker: { model: "good-model", effort: "medium" } },
    });
  });

  it("a model the gateway answers 400 is refused: the settings are as before, field for field, and analysis keeps the old model", async () => {
    const { env, calls } = await withTexts();
    expect((await admin(env, "PUT", { analysis_batch: 1, llm_model_worker: "first-model", llm_effort_worker: "high" })).status).toBe(200);
    const rowBefore = await stored(env);
    const viewBefore = (await admin(env, "GET")).json;
    const auditBefore = await audit(env);
    calls.length = 0;

    // The number in the same request is not stored either.
    const put = await admin(env, "PUT", { llm_model_worker: "bad-model", analysis_batch: 2 });
    expect(put.status).toBe(400);
    expect(put.json.error.code).toBe("bad_request");
    expect(put.json.error.message).toContain("bad-model (high)");
    expect(put.json.error.message).toContain("model answered 400");
    // With the effort field and, as for a job, once more without it.
    expect(asked(calls)).toEqual([["trial", "bad-model", "high"], ["trial", "bad-model", undefined]]);
    expect(await stored(env)).toBe(rowBefore);
    expect((await admin(env, "GET")).json).toEqual(viewBefore);
    expect(await modelInForce(env, "worker")).toEqual({ model: "first-model", effort: "high" });
    // The refused trial is on record, and says that nothing was stored.
    expect((await audit(env)).slice(auditBefore.length)).toEqual([
      "nothing stored (asked: analysis_batch 1 -> 2; llm_model_worker first-model -> bad-model); trial worker bad-model/high failed: model answered 400",
    ]);

    calls.length = 0;
    await runMinute(env);
    expect(asked(calls)).toEqual([["triage", HAIKU, "low"], ["analysis", "first-model", "high"]]);
  });

  it("a trial that gets no answer in the job's time is refused the same way", async () => {
    const { env: base, calls } = await withTexts();
    // Told when the request has reached the gateway: by then the client's timer is running.
    let reached = () => {};
    const atGateway = new Promise<void>((done) => (reached = done));
    const env = { ...base, OUTBOUND: ((url, init) => (reached(), base.OUTBOUND!(url, init))) as Outbound };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = admin(env, "PUT", { llm_model_triage: "slow-model" });
    await atGateway;
    // The sort's own limit is 10 seconds: nothing yet just before it.
    await vi.advanceTimersByTimeAsync(9_999);
    let done = false;
    void pending.then(() => (done = true));
    await Promise.resolve();
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const put = await pending;
    vi.useRealTimers();
    expect(put.status).toBe(400);
    expect(put.json.error.message).toContain("no reply within 10000 ms");
    expect(asked(calls)).toEqual([["trial", "slow-model", "low"]]);
    expect(await stored(env)).toBeUndefined();
    expect(await modelInForce(env, "triage")).toEqual({ model: HAIKU, effort: "low" });
    expect(await audit(env)).toEqual(["nothing stored (asked: llm_model_triage unset -> slow-model); trial triage slow-model/low failed: no reply within 10000 ms"]);
  });

  it("a gateway that is down, an answer with nothing in it, and no credential are refused too", async () => {
    const { env, calls } = await withTexts();
    const down = await admin(env, "PUT", { llm_model_worker: "down-model" });
    expect(down.status).toBe(400);
    expect(down.json.error.message).toContain("model answered 503");
    const empty = await admin(env, "PUT", { llm_model_worker: "empty-model" });
    expect(empty.status).toBe(400);
    expect(empty.json.error.message).toContain("reply is empty");
    expect(asked(calls)).toEqual([["trial", "down-model", "medium"], ["trial", "empty-model", "medium"]]);
    const noKey = makeEnv({ OUTBOUND: gateway(calls) });
    const refused = await admin(noKey, "PUT", { llm_model_worker: "good-model" });
    expect(refused.status).toBe(400);
    expect(refused.json.error.message).toContain("no credential");
    expect(calls.length).toBe(2);
    expect(await stored(env)).toBeUndefined();
  });

  it("changing only the effort is tried too, with the model in force, and only for that kind of job", async () => {
    const { env, calls } = await withTexts({ LLM_MODEL_TRIAGE: "env-sorter" });
    const put = await admin(env, "PUT", { llm_effort_triage: "medium" });
    expect(put.status).toBe(200);
    expect(put.json.trials).toEqual({ triage: { model: "env-sorter", effort: "medium", ok: true, effort_refused: false } });
    expect(asked(calls)).toEqual([["trial", "env-sorter", "medium"]]);
    expect(await audit(env)).toEqual(["llm_effort_triage unset -> medium; trial triage env-sorter/medium passed"]);
    calls.length = 0;
    await runMinute(env);
    expect(asked(calls)).toEqual([["triage", "env-sorter", "medium"], ["analysis", SONNET, "medium"], ["analysis", SONNET, "medium"]]);

    // An effort the gateway refuses for a model that it answers otherwise: refused with a model that fails outright.
    calls.length = 0;
    const bad = await admin(env, "PUT", { llm_effort_worker: "high", llm_model_worker: "bad-model" });
    expect(bad.status).toBe(400);
    expect(JSON.parse((await stored(env))!)).toEqual({ llm_effort_triage: "medium" });
  });

  it("a gateway that refuses the effort field and answers without it passes, as it does for a job", async () => {
    const { env, calls } = await withTexts();
    const put = await admin(env, "PUT", { llm_model_worker: "plain-model" });
    expect(put.status).toBe(200);
    expect(put.json.trials.worker).toEqual({ model: "plain-model", effort: "medium", ok: true, effort_refused: true });
    expect(asked(calls)).toEqual([["trial", "plain-model", "medium"], ["trial", "plain-model", undefined]]);
    expect(await audit(env)).toEqual(["llm_model_worker unset -> plain-model; trial worker plain-model/medium passed (the gateway refused the effort field)"]);
  });

  it("both kinds changed: each is tried; one failing stores nothing of either", async () => {
    const { env, calls } = await withTexts();
    const bad = await admin(env, "PUT", { llm_model_triage: "good-sorter", llm_model_worker: "bad-model" });
    expect(bad.status).toBe(400);
    expect(asked(calls)).toEqual([["trial", "good-sorter", "low"], ["trial", "bad-model", "medium"], ["trial", "bad-model", undefined]]);
    expect(await stored(env)).toBeUndefined();
    calls.length = 0;
    const ok = await admin(env, "PUT", { llm_model_triage: "good-sorter", llm_model_worker: "good-model", llm_effort_worker: "low" });
    expect(ok.status).toBe(200);
    expect(asked(calls)).toEqual([["trial", "good-sorter", "low"], ["trial", "good-model", "low"]]);
    expect(Object.keys(ok.json.trials)).toEqual(["triage", "worker"]);
    // Saved again as it is: nothing changes, nothing is tried, nothing is recorded.
    calls.length = 0;
    const same = await admin(env, "PUT", { llm_model_triage: "good-sorter" });
    expect(same.status).toBe(200);
    expect(same.json.trials).toBeUndefined();
    expect(calls.length).toBe(0);
    expect((await audit(env)).length).toBe(2); // the refused one and the stored one
    // A number alone is not tried.
    expect((await admin(env, "PUT", { analysis_batch: 4 })).json.trials).toBeUndefined();
    expect(calls.length).toBe(0);
  });

  it("null takes the runtime setting away without a trial, also while the gateway is down", async () => {
    const { env, calls } = await withTexts({ LLM_MODEL_WORKER: "env-model" });
    expect((await admin(env, "PUT", { llm_model_worker: "good-model", llm_effort_worker: "high" })).status).toBe(200);
    calls.length = 0;
    const down = { ...env, OUTBOUND: (async () => new Response("down", { status: 503 })) as Outbound };
    const put = await admin(down, "PUT", { llm_model_worker: null, llm_effort_worker: null });
    expect(put.status).toBe(200);
    expect(put.json.trials).toBeUndefined();
    expect(put.json.settings.llm_model_worker).toMatchObject({ value: "env-model", source: "env" });
    expect(calls.length).toBe(0);
    expect(await modelInForce(env, "worker")).toEqual({ model: "env-model", effort: "medium" });
    expect((await audit(env))[1]).toBe("llm_model_worker good-model -> unset; llm_effort_worker high -> unset");
  });

  it("a value that is not a model's name or one of the three efforts is refused before anything is asked", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: gateway(calls) });
    for (const body of [
      { llm_effort_worker: "max" },
      { llm_effort_worker: "High" },
      { llm_effort_triage: 1 },
      { llm_model_worker: "" },
      { llm_model_worker: "two words" },
      { llm_model_worker: " padded" },
      { llm_model_worker: "模型" },
      { llm_model_worker: "m".repeat(201) },
      { llm_model_triage: 5 },
      { llm_model_triage: true },
      { llm_model: "x" },
      { llm_api_key: "x" },
      { llm_base_url: "https://elsewhere.test" },
      { llm_model_worker: "good-model", analysis_batch: 99 },
    ]) {
      const r = await admin(env, "PUT", body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    expect(calls.length).toBe(0);
    expect(await stored(env)).toBeUndefined();
    expect(await audit(env)).toEqual([]);
    expect((await admin(env, "PUT", { llm_model_worker: "m".repeat(200) })).status).toBe(200);
  });

  it("a stored row with a word that is not allowed: that one counts as not set, the rest is used", async () => {
    const env = makeEnv();
    await env.DB.prepare("INSERT INTO core_state (key, value, updated_at) VALUES (?, ?, 0)")
      .bind(SETTINGS_KEY, JSON.stringify({ llm_model_worker: "kept-model", llm_effort_worker: "max", llm_model_triage: "two words", llm_effort_triage: "high" }))
      .run();
    expect(await modelInForce(env, "worker")).toEqual({ model: "kept-model", effort: "medium" });
    expect(await modelInForce(env, "triage")).toEqual({ model: HAIKU, effort: "high" });
  });
});

/**
 * `env` on a database where, the first time the settings row is read, somebody else's save lands right after the
 * read (the same stand-in as in assistant-settings.test.ts).
 */
function withSaveInBetween(env: any, save: () => Promise<unknown>) {
  let n = 0;
  const statement = (st: any): any => new Proxy(st, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (property === "bind") return (...args: unknown[]) => statement(value.apply(target, args));
      if (property === "first") {
        return async (...args: unknown[]) => {
          const row = await value.apply(target, args);
          if (n++ < 1) await save();
          return row;
        };
      }
      return value.bind(target);
    },
  });
  const DB = new Proxy(env.DB, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (property !== "prepare") return value.bind(target);
      return (sql: string) => (/SELECT value FROM core_state/.test(sql) ? statement(target.prepare(sql)) : target.prepare(sql));
    },
  });
  return { ...env, DB };
}

describe("assistant model settings: another save at the same moment", () => {
  it("another save of a number lands in between: the row is read again, the same pair is not asked a second time", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: gateway(calls) });
    const other = withSaveInBetween(env, () => admin(env, "PUT", { triage_batch: 7 }));
    const put = await admin(other, "PUT", { llm_model_worker: "good-model" });
    expect(put.status).toBe(200);
    expect(asked(calls)).toEqual([["trial", "good-model", "medium"]]);
    expect(JSON.parse((await stored(env))!)).toEqual({ triage_batch: 7, llm_model_worker: "good-model" });
    expect(await audit(env)).toEqual(["triage_batch unset -> 7", "llm_model_worker unset -> good-model; trial worker good-model/medium passed"]);
  });

  it("the other save changed the effort of the same kind: what is stored is the pair that was tried", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: gateway(calls) });
    const other = withSaveInBetween(env, () => admin(env, "PUT", { llm_effort_worker: "high" }));
    const put = await admin(other, "PUT", { llm_model_worker: "good-model" });
    expect(put.status).toBe(200);
    expect(put.json.trials).toEqual({ worker: { model: "good-model", effort: "high", ok: true, effort_refused: false } });
    // The other save's own trial (it landed right after this request's read), this request's with the row it had
    // read, and, the row having changed under it, once more with the effort it then found stored.
    expect(asked(calls)).toEqual([["trial", SONNET, "high"], ["trial", "good-model", "medium"], ["trial", "good-model", "high"]]);
    expect(JSON.parse((await stored(env))!)).toEqual({ llm_effort_worker: "high", llm_model_worker: "good-model" });
  });
});

describe("assistant model settings: what a process remembers", () => {
  // The two tests are a pair, in this order: the second starts on an emptied database at the same moment of the clock.
  it("a stored model is read and remembered by the process", async () => {
    const env = makeEnv({ ...LLM, OUTBOUND: gateway() });
    expect((await admin(env, "PUT", { llm_model_worker: "remembered-model" })).status).toBe(200);
    expect((await modelInForce(env, "worker")).model).toBe("remembered-model");
  });

  it("after the database was emptied the model is the default again, not what the last test left in the process", async () => {
    expect((await modelInForce(makeEnv(), "worker")).model).toBe(SONNET);
  });
});
