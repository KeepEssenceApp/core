// core#169: what the log says about a daily digest the built-in assistant could not write, and what a run does once the
// digest's two answers are spent.
//  - Every answer that cannot be used gets one line that names which of five kinds it was (refused, no text, not JSON,
//    no summary, no question), with the day and the account's internal id, and nothing of what the model wrote.
//  - That the two answers are spent is said once, at the moment the last one was spent. The runs that follow look at
//    the budget before they claim anything: no row in `claims`, the assistant is not marked as seen, nothing is logged.
// Since core#181 the run that spends the last answer goes on to write the digest itself, as a short version, and says so
// in one more line: the day is then written, not left waiting (test/digest-short-181.test.ts has the short version).
// Every item, sentence and address here is made up.
import { afterEach, describe, expect, it, vi } from "vitest";
import { advance } from "../src/clock";
import { runMinute } from "../src/cron";
import { analysed, builtinModel, db, HOUR_MS, LLM, makeEnv, refresh, shortLine, withHelper, type Connected, type Outbound, type Session } from "./helpers";

/** A word that stands in every answer the stand-in model gives here: it must never reach the log. */
const SAID = "QUOKKAVIOLET";
/** A word that stands in everything Ann saved here: it must never reach the log either. */
const SAVED = "oolong";
const USAGE = { input_tokens: 120, output_tokens: 40 };

/** A day with `n` analysed items (by a connected assistant; the digest stays the built-in assistant's) and the clock past 21:00. */
async function dayOf(n = 3): Promise<{ ann: Session; day: string; off: ReturnType<typeof makeEnv>; helper: Connected }> {
  const off = makeEnv();
  const { ann, helper } = await withHelper(off, ["analysis"]);
  await analysed(off, ann, helper, Array.from({ length: n }, (_, k) => `Thought number ${k + 1} about ${SAVED} and brewing.`), { verdict: "skippable" });
  advance(9 * HOUR_MS);
  await refresh(off, helper);
  return { ann, day: "2026-11-24", off, helper };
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
 * (core#180; test/digest-not-json-180.test.ts has it to the letter): here the line is read without that. The lines
 * themselves, brackets and all, are still looked through for what must not be in them.
 */
const about = (lines: string[]) => lines.filter((l) => l.startsWith("digest ")).map((l) => l.replace(/(not usable: not JSON) \(.*?\)(?=$|; it gave no usage)/, "$1"));

/** The request for a digest is answered by `answer` (given which request for a digest this is, from 1); every other request by the usual stand-in. */
function digestAnswers(answer: (n: number) => Response | null, good: Parameters<typeof builtinModel>[1] = {}): { out: Outbound; asked: () => number } {
  const usual = builtinModel([], good);
  let asked = 0;
  return {
    asked: () => asked,
    out: async (url, init) => {
      if (String(init?.body).includes("You write the owner's daily digest")) {
        const response = answer(++asked);
        if (response) return response;
      }
      return usual(url, init);
    },
  };
}

const message = (body: Record<string, unknown>) => Response.json({ id: "msg_test", type: "message", role: "assistant", model: "stand-in", stop_reason: "end_turn", usage: USAGE, ...body });
const text = (t: string) => message({ content: [{ type: "text", text: t }] });

/** The five kinds, each in every shape the core tells apart, every one with the word that must not be logged where it has room for words. */
const KINDS: [kind: string, shape: string, answer: () => Response][] = [
  ["refused", "the model declined", () => message({ stop_reason: "refusal", content: [{ type: "text", text: `${SAID}: I will not write this.` }] })],
  ["no text", "an answer with no block of text", () => message({ content: [] })],
  ["no text", "an answer with no content at all", () => message({ content: undefined, note: SAID })],
  ["no text", "an answer whose text is blank", () => message({ content: [{ type: "text", text: "  \n " }] })],
  ["not JSON", "words and no JSON", () => text(`${SAID} is what the day was about.`)],
  ["not JSON", "JSON that breaks off", () => text(`{"summary": "${SAID} covers the day", "question": "And tomo`)],
  ["no summary", "JSON with a question and no summary", () => text(JSON.stringify({ worth: [], question: `${SAID}?` }))],
  ["no summary", "JSON with a blank summary", () => text(JSON.stringify({ summary: "   ", worth: [], question: `${SAID}?` }))],
  ["no summary", "JSON with neither: the summary is looked for first", () => text(JSON.stringify({ worth: [], note: SAID }))],
  ["no question", "JSON with a summary and no question", () => text(JSON.stringify({ summary: `${SAID} covers the day.`, worth: [] }))],
  ["no question", "JSON whose question is not words", () => text(JSON.stringify({ summary: `${SAID} covers the day.`, worth: [], question: 7 }))],
];

const SPENT = (day: string, userId: string) => `digest of ${day} (${userId}) not written: the model has already answered 2 times for it; said once, it is not asked again for this day`;
/** What follows it since core#181: the core wrote the digest itself. The three items of `dayOf`, none of them worth a deep dive. */
const SHORT = (day: string, userId: string, items = 3) => shortLine(day, userId, "spent", items, 0);

describe("core#169: an answer to the digest's request that cannot be used says which kind it was", () => {
  for (const [kind, shape, answer] of KINDS) {
    it(`${kind} (${shape}): one line for each of the two answers, with the day and the account's id and nothing of the answer; then, once, that the two are spent, and that the core wrote the short version`, async () => {
      const { ann, day } = await dayOf();
      const lines = logged();
      const model = digestAnswers(answer);
      const env = makeEnv({ ...LLM, OUTBOUND: model.out });
      await runMinute(env);
      expect(about(lines)).toEqual([`digest of ${day} (${ann.userId}): answer 1 of 2 not usable: ${kind}`]);
      advance(60_000);
      await runMinute(env);
      expect(about(lines)).toEqual([
        `digest of ${day} (${ann.userId}): answer 1 of 2 not usable: ${kind}`,
        `digest of ${day} (${ann.userId}): answer 2 of 2 not usable: ${kind}`,
        SPENT(day, ann.userId),
        SHORT(day, ann.userId),
      ]);
      expect(model.asked()).toBe(2);
      // The day in the line is the digest's own. It is written now (core#181): by the core, so by no assistant.
      expect(await db(env, "SELECT day, status, assistant_id FROM digests")).toEqual([{ day, status: "done", assistant_id: null }]);
      // Only the kind and the two ids: not a word of what the model wrote, of what was saved, and no address.
      for (const line of lines) {
        expect(line).not.toContain(SAID);
        expect(line).not.toContain(SAVED);
        expect(line).not.toContain(ann.email);
        expect(line).not.toContain("@");
      }
    });
  }

  it("the two answers of one digest can be of two kinds: each line says its own", async () => {
    const { ann, day } = await dayOf();
    const lines = logged();
    const env = makeEnv({ ...LLM, OUTBOUND: digestAnswers((n) => (n === 1 ? text(`${SAID} and no JSON`) : text(JSON.stringify({ summary: `${SAID} covers the day.` })))).out });
    await runMinute(env);
    advance(60_000);
    await runMinute(env);
    expect(about(lines)).toEqual([
      `digest of ${day} (${ann.userId}): answer 1 of 2 not usable: not JSON`,
      `digest of ${day} (${ann.userId}): answer 2 of 2 not usable: no question`,
      SPENT(day, ann.userId),
      SHORT(day, ann.userId),
    ]);
  });

  it("a second answer that cannot be used after a first that could: its line is written, the digest is written, and nothing says the two are spent", async () => {
    const { ann, day } = await dayOf();
    const lines = logged();
    // The first answer has a number that is not the digest's (3), so the model is asked once more; the answer to that is not JSON.
    const model = digestAnswers((n) => (n === 1 ? null : text(`${SAID} and no JSON`)), { digest: () => ({ summary: "This digest covers 2 items.", worth: [], question: "What would you brew tomorrow?" }) });
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    await runMinute(env);
    expect(model.asked()).toBe(2);
    expect(await db(env, "SELECT status, summary, question FROM digests")).toEqual([{ status: "done", summary: "This daily digest covers 3 analyses.", question: "What would you brew tomorrow?" }]);
    expect(about(lines)).toEqual([`digest of ${day} (${ann.userId}): answer 2 of 2 not usable: not JSON`]);
  });

  it("an answer that says nothing of what it used is not one of the two: its line says the kind and that it is not counted, every time it comes", async () => {
    const { ann, day } = await dayOf();
    const lines = logged();
    const model = digestAnswers(() => Response.json({ type: "message", content: [] }));
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    for (let n = 0; n < 3; n++) {
      await runMinute(env);
      advance(60_000);
    }
    // As before core#169: nothing was paid, so the two answers are not spent and the model is asked again the next minute.
    expect(model.asked()).toBe(3);
    const line = `digest of ${day} (${ann.userId}): answer not usable: no text; it gave no usage, so it is not one of the 2`;
    expect(about(lines)).toEqual([line, line, line]);
  });

  it("no answer at all (the model's side is down) is none of the five: nothing is said about an answer, and nothing is spent", async () => {
    const { day } = await dayOf();
    const lines = logged();
    const model = digestAnswers((n) => (n <= 3 ? new Response(`${SAID} is down`, { status: 503 }) : null));
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    for (let n = 0; n < 3; n++) {
      await runMinute(env);
      advance(60_000);
    }
    expect(about(lines)).toEqual([]);
    await runMinute(env);
    expect(await db(env, "SELECT day, status FROM digests")).toEqual([{ day, status: "done" }]);
    expect(about(lines)).toEqual([]);
  });

  it("a digest that is written at the first answer leaves no line", async () => {
    await dayOf();
    const lines = logged();
    const env = makeEnv({ ...LLM, OUTBOUND: builtinModel() });
    await runMinute(env);
    expect(await db(env, "SELECT status FROM digests")).toEqual([{ status: "done" }]);
    expect(about(lines)).toEqual([]);
  });
});

describe("core#169: once the two answers are spent, the model is not asked again for that day (core#181: the day has its short version by then)", () => {
  /** What a run that claims the digest leaves behind. */
  const traces = async (env: any, userId: string) => ({
    claims: await db(env, "SELECT id, status FROM claims WHERE kind = 'digest' ORDER BY created_at, id"),
    seen: (await db(env, "SELECT last_seen_at FROM assistants WHERE user_id = ? AND built_in = 'worker'", userId))[0].last_seen_at,
    digests: await db(env, "SELECT day, status, claim_id, claim_expires_at FROM digests"),
    usage: await db(env, "SELECT id, calls, outcome FROM usage_records WHERE kind = 'digest' ORDER BY created_at, id"),
  });

  it("thirty more minutes: no claim, the assistant is not marked as seen, the model is not asked, and the lines that say it is spent and that the short version was written stay the ones", async () => {
    const { ann, day } = await dayOf();
    const lines = logged();
    const model = digestAnswers(() => text(`${SAID} and no JSON`));
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    await runMinute(env);
    advance(60_000);
    await runMinute(env);
    const before = await traces(env, ann.userId);
    // The two runs that asked the model each claimed the day and gave it back.
    expect(before.claims.map((c: any) => c.status)).toEqual(["released", "released"]);
    // The run that spent the second answer wrote the short version: the day is written, and nothing holds it.
    expect(before.digests).toEqual([{ day, status: "done", claim_id: null, claim_expires_at: null }]);
    // Writing it asked nobody and claimed nothing: the two rows are the two answers.
    expect(before.usage.map((u: any) => u.calls)).toEqual([1, 1]);
    const said = about(lines).length;
    expect(about(lines).filter((l) => l.includes("not written"))).toEqual([SPENT(day, ann.userId)]);
    expect(about(lines).filter((l) => l.includes("short version"))).toEqual([SHORT(day, ann.userId)]);

    for (let n = 0; n < 30; n++) {
      advance(60_000);
      await runMinute(env);
    }
    expect(await traces(env, ann.userId)).toEqual(before);
    expect(model.asked()).toBe(2);
    // Not one line more in thirty minutes, of any kind.
    expect(about(lines)).toHaveLength(said);
    expect(about(lines).filter((l) => l.includes("not written"))).toEqual([SPENT(day, ann.userId)]);
    expect(about(lines).filter((l) => l.includes("short version"))).toEqual([SHORT(day, ann.userId)]);
  });

  it("the next evening is another day with two answers of its own: it is claimed and asked again, and its lines name the new day", async () => {
    const { ann, day, off, helper } = await dayOf();
    const lines = logged();
    const model = digestAnswers(() => text(`${SAID} and no JSON`));
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    for (let n = 0; n < 5; n++) {
      await runMinute(env);
      advance(60_000);
    }
    expect(model.asked()).toBe(2);
    advance(24 * HOUR_MS);
    // The first evening's three items went into its short version (core#181), so the new day needs something of its own.
    await refresh(off, helper);
    await analysed(off, ann, helper, [`One more thought about ${SAVED}.`], { verdict: "skippable" });
    for (let n = 0; n < 5; n++) {
      await runMinute(env);
      advance(60_000);
    }
    expect(model.asked()).toBe(4);
    const next = "2026-11-25";
    expect(about(lines)).toEqual([
      `digest of ${day} (${ann.userId}): answer 1 of 2 not usable: not JSON`,
      `digest of ${day} (${ann.userId}): answer 2 of 2 not usable: not JSON`,
      SPENT(day, ann.userId),
      SHORT(day, ann.userId),
      `digest of ${next} (${ann.userId}): answer 1 of 2 not usable: not JSON`,
      `digest of ${next} (${ann.userId}): answer 2 of 2 not usable: not JSON`,
      SPENT(next, ann.userId),
      SHORT(next, ann.userId, 1),
    ]);
    expect((await db(env, "SELECT COUNT(*) AS n FROM claims WHERE kind = 'digest'"))[0].n).toBe(4);
  });

  it("one answer spent and the model down for the rest of the evening: the day is still claimed each minute, because an answer is left", async () => {
    const { ann, day } = await dayOf();
    const lines = logged();
    const model = digestAnswers((n) => (n === 1 ? text(`${SAID} and no JSON`) : new Response("down", { status: 503 })));
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    for (let n = 0; n < 4; n++) {
      await runMinute(env);
      advance(60_000);
    }
    // One answer and three requests that got none: the look at the budget stops nothing while an answer is left.
    expect(model.asked()).toBe(4);
    expect((await db(env, "SELECT COUNT(*) AS n FROM claims WHERE kind = 'digest'"))[0].n).toBe(4);
    expect(about(lines)).toEqual([`digest of ${day} (${ann.userId}): answer 1 of 2 not usable: not JSON`]);
  });
});
