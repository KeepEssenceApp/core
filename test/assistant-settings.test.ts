// The numbers of the built-in assistants that can be changed while the server runs (src/services/settings.ts,
// GET and PUT /admin/assistants/settings): runtime setting, then environment variable, then the default in the code.
import { describe, expect, it } from "vitest";
import { advance, MINUTE } from "../src/clock";
import { runMinute } from "../src/cron";
import { setting, SETTING_NAMES, SETTINGS, SETTINGS_KEY, TEXT_SETTING_NAMES } from "../src/services/settings";
import { ADMIN, builtinModel, call, db, LLM, makeEnv, saveText, signIn } from "./helpers";

const PATH = "/admin/assistants/settings";
// The test environment sets some of these variables (wrangler.test.toml); "nothing set" takes them all away.
const NONE = { TRIAGE_BATCH: undefined, ANALYSIS_BATCH: undefined, ANALYSIS_BUDGET_MS: undefined, ANALYSIS_PER_USER_PER_DAY: undefined, DIGEST_PER_USER_PER_DAY: undefined, ASK_PER_USER_PER_DAY: undefined };
const admin = (env: any, method: string, body?: unknown) => call(env, method, PATH, { token: ADMIN, ...(body === undefined ? {} : { body }) });
const values = async (env: any) => Object.fromEntries(await Promise.all(SETTING_NAMES.map(async (n) => [n, await setting(env, n)])));
/** The numbers of the lanes of the jobs table: no environment variable gives them, so they are these in both tests below. */
const LANES = { jobs_ingest_limit: 16, jobs_ingest_per_user: 4, jobs_reader_limit: 2, jobs_reader_per_user: 1, jobs_deliver_limit: 8 };
const analyses = async (env: any) => (await db(env, "SELECT COUNT(*) AS n FROM analyses"))[0].n as number;
const stored = async (env: any) => (await db(env, "SELECT value FROM core_state WHERE key = ?", SETTINGS_KEY))[0]?.value as string | undefined;
const audit = async (env: any) => db(env, "SELECT action, target, detail, source FROM admin_audit WHERE action = 'assistants.settings' ORDER BY seq");

/** An account with `n` saved texts, all triaged in the first minute (the triage batch is 10 from the environment). */
async function withTexts(extra: Record<string, unknown>, n = 9) {
  const env = makeEnv({ ...LLM, TRIAGE_BATCH: "10", OUTBOUND: builtinModel(), ...extra });
  const ann = await signIn(env);
  for (let i = 0; i < n; i++) await saveText(env, ann.token, `Note number ${i} about how tides follow the moon and why the sea rises twice a day.`);
  return env;
}

describe("assistant settings: where a number comes from", () => {
  it("nothing set: every number is the default in the code, and one minute analyses two items as before", async () => {
    const env = await withTexts(NONE);
    expect(await values(env)).toEqual({ triage_batch: 5, analysis_batch: 2, analysis_budget_ms: 40_000, analysis_per_user_per_day: 200, digest_per_user_per_day: 1, ask_per_user_per_day: 50, ...LANES });
    const view = (await admin(env, "GET")).json;
    expect(Object.keys(view.settings)).toEqual([...SETTING_NAMES, ...TEXT_SETTING_NAMES]);
    for (const name of SETTING_NAMES) {
      expect(view.settings[name]).toEqual({ value: SETTINGS[name].fallback, source: "default", without_runtime: SETTINGS[name].fallback, default: SETTINGS[name].fallback, min: SETTINGS[name].min, max: SETTINGS[name].max });
    }
    await runMinute(env);
    expect((await db(env, "SELECT COUNT(*) AS n FROM items WHERE triaged_at IS NOT NULL"))[0].n).toBe(5);
    expect(await analyses(env)).toBe(2);
    expect(await stored(env)).toBeUndefined();
  });

  it("the environment variable applies when no runtime setting does, as it is read today (any finite number)", async () => {
    const env = await withTexts({ ...NONE, TRIAGE_BATCH: "10", ANALYSIS_BATCH: "3", ANALYSIS_BUDGET_MS: "700", ANALYSIS_PER_USER_PER_DAY: "x", DIGEST_PER_USER_PER_DAY: " " });
    expect(await values(env)).toEqual({ triage_batch: 10, analysis_batch: 3, analysis_budget_ms: 700, analysis_per_user_per_day: 200, digest_per_user_per_day: 1, ask_per_user_per_day: 50, ...LANES });
    const view = (await admin(env, "GET")).json.settings;
    expect(view.analysis_batch).toMatchObject({ value: 3, source: "env", without_runtime: 3, default: 2 });
    expect(view.analysis_budget_ms).toMatchObject({ value: 700, source: "env" });
    expect(view.digest_per_user_per_day).toMatchObject({ value: 1, source: "default" });
    // Set, but not a number: the variable is not what is used, so the source is not "env".
    expect(view.analysis_per_user_per_day).toMatchObject({ value: 200, source: "default", without_runtime: 200 });
    await runMinute(env);
    expect(await analyses(env)).toBe(3);
  });

  it("a runtime setting wins over the environment, at once in the process that saved it; null gives the environment back", async () => {
    const env = await withTexts({ ANALYSIS_BATCH: "3" });
    await runMinute(env);
    expect(await analyses(env)).toBe(3); // and this process now remembers "nothing stored"
    const put = await admin(env, "PUT", { analysis_batch: 4 });
    expect(put.status).toBe(200);
    expect(put.json.settings.analysis_batch).toMatchObject({ value: 4, source: "runtime", without_runtime: 3 });
    expect(await setting(env, "analysis_batch")).toBe(4); // the clock has not moved
    advance(MINUTE);
    await runMinute(env);
    expect(await analyses(env)).toBe(7);
    expect(JSON.parse((await stored(env))!)).toEqual({ analysis_batch: 4 });

    const back = await admin(env, "PUT", { analysis_batch: null });
    expect(back.json.settings.analysis_batch).toMatchObject({ value: 3, source: "env" });
    expect(await setting(env, "analysis_batch")).toBe(3);
    expect(JSON.parse((await stored(env))!)).toEqual({});
  });

  it("the daily limit for analyses is read from the runtime setting too", async () => {
    const env = await withTexts({ ANALYSIS_BATCH: "3" });
    expect((await admin(env, "PUT", { analysis_per_user_per_day: 1 })).status).toBe(200);
    await runMinute(env);
    advance(MINUTE);
    await runMinute(env);
    expect(await analyses(env)).toBe(1);
  });
});

describe("assistant settings: changing them", () => {
  it("a value outside its range, not a whole number, or an unknown name is refused, and what was stored stays", async () => {
    const env = makeEnv();
    expect((await admin(env, "PUT", { analysis_batch: 4, triage_batch: 7 })).status).toBe(200);
    const before = await stored(env);
    const entries = (await audit(env)).length;
    for (const body of [
      { analysis_batch: 0 },
      { analysis_batch: 11 },
      { analysis_batch: 2.5 },
      { analysis_batch: "3" },
      { analysis_batch: true },
      { analysis_budget_ms: 7_999 },
      { analysis_budget_ms: 120_001 },
      { analysis_per_user_per_day: -1 },
      { digest_per_user_per_day: 11 },
      { triage_users_per_run: 2 },
      { llm_model: "x" },
      { triage_batch: 9, analysis_batch: 99 }, // one good, one bad: neither is stored
    ]) {
      const r = await admin(env, "PUT", body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.json.error.code).toBe("bad_request");
    }
    expect(await stored(env)).toBe(before);
    expect((await audit(env)).length).toBe(entries);
    expect(await values(env)).toMatchObject({ analysis_batch: 4, triage_batch: 7 });
    // The ends of each range are allowed.
    for (const name of SETTING_NAMES) {
      expect((await admin(env, "PUT", { [name]: SETTINGS[name].min })).status).toBe(200);
      expect((await admin(env, "PUT", { [name]: SETTINGS[name].max })).status).toBe(200);
    }
  });

  it("each change writes one audit entry that names what changed; a save that changes nothing writes none", async () => {
    const env = makeEnv();
    await admin(env, "PUT", { analysis_batch: 4, digest_per_user_per_day: 2 });
    await admin(env, "PUT", { analysis_batch: 4 }); // already 4
    await admin(env, "PUT", { triage_batch: null }); // was not set
    await admin(env, "PUT", {});
    await admin(env, "PUT", { analysis_batch: 5, digest_per_user_per_day: null, triage_batch: 5 });
    expect(await audit(env)).toEqual([
      { action: "assistants.settings", target: "assistants", detail: "analysis_batch unset -> 4; digest_per_user_per_day unset -> 2", source: "core" },
      { action: "assistants.settings", target: "assistants", detail: "analysis_batch 4 -> 5; digest_per_user_per_day 2 -> unset; triage_batch unset -> 5", source: "core" },
    ]);
    expect((await call(env, "GET", "/admin/audit", { token: ADMIN })).json.entries[0]).toMatchObject({ action: "assistants.settings", target: "assistants" });
  });

  it("a row that is not JSON, or holds values out of range, counts as nothing stored for those values", async () => {
    const env = makeEnv({ ...NONE, ANALYSIS_BATCH: "3" });
    await db(env, "INSERT INTO core_state (key, value, updated_at) VALUES (?, ?, 0)", SETTINGS_KEY, JSON.stringify({ analysis_batch: 500, triage_batch: 6, other: 1 }));
    expect(await values(env)).toMatchObject({ analysis_batch: 3, triage_batch: 6 });
    await db(env, "UPDATE core_state SET value = 'not json' WHERE key = ?", SETTINGS_KEY);
    expect((await admin(env, "GET")).json.settings.triage_batch).toMatchObject({ value: 5, source: "default" });
  });
});

/**
 * `env` on a database where, the first `times` times the settings row is read, somebody else's save lands right
 * after the read: what a second request does between this request's read and its write.
 */
function withSavesInBetween(env: any, times: number, save: (n: number) => Promise<unknown>) {
  let n = 0;
  const statement = (st: any): any => new Proxy(st, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (property === "bind") return (...args: unknown[]) => statement(value.apply(target, args));
      if (property === "first") {
        return async (...args: unknown[]) => {
          const row = await value.apply(target, args);
          if (n < times) await save(n++);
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

describe("assistant settings: two saves at the same moment", () => {
  it("two requests that change different numbers at once: both are stored, each with its audit entry", async () => {
    const env = makeEnv(NONE);
    for (let round = 0; round < 5; round++) {
      const [a, b] = await Promise.all([admin(env, "PUT", { analysis_batch: 3 + round }), admin(env, "PUT", { triage_batch: 4 + round })]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect(JSON.parse((await stored(env))!)).toEqual({ analysis_batch: 3 + round, triage_batch: 4 + round });
      expect((await admin(env, "GET")).json.settings).toMatchObject({ analysis_batch: { value: 3 + round, source: "runtime" }, triage_batch: { value: 4 + round, source: "runtime" } });
    }
    expect((await audit(env)).length).toBe(10);
  });

  it("another save lands between this request's read and its write: the row is read again and the other save is kept", async () => {
    const env = makeEnv(NONE);
    expect((await admin(env, "PUT", { analysis_batch: 4 })).status).toBe(200);
    const other = withSavesInBetween(env, 1, () => admin(env, "PUT", { triage_batch: 7, analysis_batch: 6 }));
    const put = await admin(other, "PUT", { analysis_batch: 5, digest_per_user_per_day: 2 });
    expect(put.status).toBe(200);
    expect(put.json.settings).toMatchObject({ analysis_batch: { value: 5 }, triage_batch: { value: 7, source: "runtime" }, digest_per_user_per_day: { value: 2 } });
    expect(JSON.parse((await stored(env))!)).toEqual({ analysis_batch: 5, triage_batch: 7, digest_per_user_per_day: 2 });
    // The entry says what this save changed on the row it was applied to (6 -> 5, not 4 -> 5), and there is one
    // entry for it, not two.
    expect((await audit(env)).map((e) => e.detail)).toEqual([
      "analysis_batch unset -> 4",
      "triage_batch unset -> 7; analysis_batch 4 -> 6",
      "analysis_batch 6 -> 5; digest_per_user_per_day unset -> 2",
    ]);
    expect(await values(other)).toMatchObject({ analysis_batch: 5, triage_batch: 7, digest_per_user_per_day: 2 });
  });

  it("it happens again on the second try: 409, nothing of this request is stored or recorded", async () => {
    const env = makeEnv(NONE);
    const other = withSavesInBetween(env, 2, (n) => admin(env, "PUT", { triage_batch: 7 + n }));
    const put = await admin(other, "PUT", { analysis_batch: 5 });
    expect(put.status).toBe(409);
    expect(put.json.error.code).toBe("conflict");
    expect(JSON.parse((await stored(env))!)).toEqual({ triage_batch: 8 });
    expect((await audit(env)).map((e) => e.detail)).toEqual(["triage_batch unset -> 7", "triage_batch 7 -> 8"]);
    // The process that answered 409 did not keep the numbers it failed to store.
    expect(await setting(other, "analysis_batch")).toBe(2);
    // Asked again, with nobody in between, it goes through.
    expect((await admin(other, "PUT", { analysis_batch: 5 })).status).toBe(200);
    expect(JSON.parse((await stored(env))!)).toEqual({ triage_batch: 8, analysis_batch: 5 });
  });

  it("a row that is not JSON is replaced by the next save, and a save that changes nothing does not touch the row", async () => {
    const env = makeEnv(NONE);
    await db(env, "INSERT INTO core_state (key, value, updated_at) VALUES (?, 'not json', 0)", SETTINGS_KEY);
    expect((await admin(env, "PUT", { analysis_batch: null })).status).toBe(200);
    expect(await stored(env)).toBe("not json");
    expect((await admin(env, "PUT", { analysis_batch: 4 })).status).toBe(200);
    expect(JSON.parse((await stored(env))!)).toEqual({ analysis_batch: 4 });
    expect((await audit(env)).map((e) => e.detail)).toEqual(["analysis_batch unset -> 4"]);
  });
});

/**
 * `env` with a database whose first read of the settings row gets its answer and then waits for `release`: a read
 * that is still on its way while something else happens. Later reads are not held.
 */
function withFirstReadHeld(env: any) {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let reached!: () => void;
  const read = new Promise<void>((r) => (reached = r));
  let first = true;
  const statement = (inner: any): any =>
    new Proxy(inner, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        if (property === "bind") return (...args: unknown[]) => statement(target.bind(...args));
        if (property !== "first" || !first) return value.bind(target);
        first = false;
        return async (...args: unknown[]) => {
          const row = await target.first(...args);
          reached();
          await held;
          return row;
        };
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
  return { env: { ...env, DB }, read, release };
}

describe("assistant settings: a save while a read is on its way", () => {
  it("the read that comes back with the row from before the save does not put the old numbers back in memory", async () => {
    const base = makeEnv(NONE);
    expect((await admin(base, "PUT", { analysis_batch: 4 })).status).toBe(200);
    // In this order: the read gets the row (4) and is held; the save stores 7 and remembers it; the read comes back.
    const { env, read, release } = withFirstReadHeld(base);
    const onItsWay = setting(env, "analysis_batch");
    await read;
    expect((await admin(env, "PUT", { analysis_batch: 7, triage_batch: 9 })).status).toBe(200);
    release();
    // The read itself answers with what was saved meanwhile, and so does every read after it, without waiting for
    // what this process remembers to run out.
    expect(await onItsWay).toBe(7);
    expect(await values(env)).toMatchObject({ analysis_batch: 7, triage_batch: 9 });
    expect((await admin(env, "GET")).json.settings).toMatchObject({ analysis_batch: { value: 7, source: "runtime" }, triage_batch: { value: 9, source: "runtime" } });
    advance(MINUTE);
    expect(await values(env)).toMatchObject({ analysis_batch: 7, triage_batch: 9 });
  });

  it("with no save in between, the read is kept as before: the database is not asked again inside the half minute", async () => {
    const base = makeEnv(NONE);
    expect((await admin(base, "PUT", { analysis_batch: 4 })).status).toBe(200);
    const { env, read, release } = withFirstReadHeld(base);
    const onItsWay = setting(env, "analysis_batch");
    await read;
    release();
    expect(await onItsWay).toBe(4);
    // Changed behind this process's back (another process): not seen until what is remembered runs out.
    await db(base, "UPDATE core_state SET value = ? WHERE key = ?", JSON.stringify({ analysis_batch: 6 }), SETTINGS_KEY);
    expect(await setting(env, "analysis_batch")).toBe(4);
    advance(MINUTE);
    expect(await setting(env, "analysis_batch")).toBe(6);
  });
});

// The two tests below are one check, in this order: the first leaves 9 in this process's memory at T0; the second
// starts on an emptied database at the same T0 and must read the default, not the 9.
describe("assistant settings: what a process remembers does not outlive the database", () => {
  it("first: a setting is stored and read back", async () => {
    const env = makeEnv();
    await admin(env, "PUT", { analysis_batch: 9 });
    expect(await setting(env, "analysis_batch")).toBe(9);
  });

  it("then: on the emptied database the default is read", async () => {
    const env = makeEnv(NONE);
    expect(await stored(env)).toBeUndefined();
    expect(await setting(env, "analysis_batch")).toBe(2);
  });
});
