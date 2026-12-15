// core#122: a digest written after midnight does not push the next days' digests to midnight. The limit "one digest
// per account per local day" was counted on the day of writing, so the late digest used up the next day's one; that
// day's digest then waited until the count turned over at midnight, used up the day after's, and so on for good.
import { describe, expect, it } from "vitest";
import { advance, MINUTE } from "../src/clock";
import { runMinute } from "../src/cron";
import { builtinModel, call, db, HOUR_MS, LLM, makeEnv, saveText, signIn } from "./helpers";

const today = async (env: any, token: string) => (await call(env, "GET", "/v1/items?state=today", { token })).json.items.map((i: any) => i.id);
const digests = async (env: any, token: string) => (await call(env, "GET", "/v1/digests", { token })).json.digests.map((d: any) => d.day).sort();
const reason = async (env: any, token: string) => (await call(env, "GET", "/v1/status", { token })).json.no_digest_reason;

describe("the daily digest after one that was written late", () => {
  it("a digest written after midnight: the next day's is written at 21:00 of its own day, and so is the one after", async () => {
    const env = makeEnv({ ...LLM, OUTBOUND: builtinModel() });
    const ann = await signIn(env);
    const one = await saveText(env, ann.token, "Day one thought.");
    await runMinute(env); // 12:00 on the 24th: analysed
    expect(await today(env, ann.token)).toEqual([one]);
    // The server was away over the evening: the digest of the 24th is written at 00:10 on the 25th.
    advance(12 * HOUR_MS + 10 * MINUTE);
    await runMinute(env);
    expect(await digests(env, ann.token)).toEqual(["2026-11-24"]);
    expect(await today(env, ann.token)).toEqual([]);
    // Since core#181 the model is not asked for a digest once 23:30 of its day has passed: what is written at 00:10 is
    // the core's own short version. It is that day's digest all the same, and the days after go as they did.
    expect((await call(env, "GET", "/v1/digests/2026-11-24", { token: ann.token })).json).toMatchObject({ short: true, question: "" });

    advance(12 * HOUR_MS); // 12:10 on the 25th
    const two = await saveText(env, ann.token, "Day two thought.");
    await runMinute(env);
    expect(await today(env, ann.token)).toEqual([two]);
    advance(8 * HOUR_MS + 40 * MINUTE); // 20:50: not yet
    await runMinute(env);
    expect(await digests(env, ann.token)).toEqual(["2026-11-24"]);
    expect(await reason(env, ann.token)).toBe("not_yet_time");
    advance(20 * MINUTE); // 21:10 on the 25th: its own digest, on its own evening
    expect(await reason(env, ann.token)).toBe("waiting_for_assistant");
    await runMinute(env);
    expect(await digests(env, ann.token)).toEqual(["2026-11-24", "2026-11-25"]);
    expect(await today(env, ann.token)).toEqual([]);
    expect(await reason(env, ann.token)).toBeNull();
    const [written] = await db(env, "SELECT created_at, due_at FROM digests WHERE user_id = ? AND day = '2026-11-25'", ann.userId);
    expect(written.created_at - written.due_at).toBe(10 * MINUTE);

    advance(15 * HOUR_MS); // 12:10 on the 26th
    const three = await saveText(env, ann.token, "Day three thought.");
    await runMinute(env);
    advance(9 * HOUR_MS); // 21:10 on the 26th
    await runMinute(env);
    expect(await digests(env, ann.token)).toEqual(["2026-11-24", "2026-11-25", "2026-11-26"]);
    expect(await today(env, ann.token)).not.toContain(three);
  });

  it("an ordinary day still has one digest: what is analysed after it waits for the next day's", async () => {
    const env = makeEnv({ ...LLM, OUTBOUND: builtinModel() });
    const ann = await signIn(env);
    await saveText(env, ann.token, "Before the digest.");
    await runMinute(env);
    advance(9 * HOUR_MS + 10 * MINUTE); // 21:10 on the 24th
    await runMinute(env);
    expect(await digests(env, ann.token)).toEqual(["2026-11-24"]);
    advance(50 * MINUTE); // 22:00
    const late = await saveText(env, ann.token, "After the digest.");
    for (let i = 0; i < 3; i++) {
      await runMinute(env);
      advance(MINUTE);
    }
    expect(await today(env, ann.token)).toEqual([late]);
    advance(2 * HOUR_MS + 10 * MINUTE); // past midnight: still the one digest, and the item still in today's list
    await runMinute(env);
    expect(await digests(env, ann.token)).toEqual(["2026-11-24"]);
    expect(await db(env, "SELECT day FROM digests WHERE user_id = ?", ann.userId)).toHaveLength(1);
    expect(await today(env, ann.token)).toEqual([late]);
    advance(21 * HOUR_MS); // 21:13 on the 25th
    await runMinute(env);
    expect(await digests(env, ann.token)).toEqual(["2026-11-24", "2026-11-25"]);
    expect(await today(env, ann.token)).toEqual([]);
  });

  it("the built-in digest turned off (0 a day): none is written, and the status does not say one is on its way", async () => {
    const env = makeEnv({ ...LLM, OUTBOUND: builtinModel(), DIGEST_PER_USER_PER_DAY: "0" });
    const ann = await signIn(env);
    const one = await saveText(env, ann.token, "A thought.");
    await runMinute(env);
    advance(9 * HOUR_MS + 10 * MINUTE); // 21:10
    await runMinute(env);
    expect(await digests(env, ann.token)).toEqual([]);
    expect(await today(env, ann.token)).toEqual([one]);
    expect(await reason(env, ann.token)).toBe("no_assistant");
    // Turned on again, the same evening's digest is written.
    const on = { ...env, DIGEST_PER_USER_PER_DAY: "1" };
    expect(await reason(on, ann.token)).toBe("waiting_for_assistant");
    await runMinute(on);
    expect(await digests(on, ann.token)).toEqual(["2026-11-24"]);
  });
});
