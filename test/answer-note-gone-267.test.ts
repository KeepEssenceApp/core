// core#267: a note an answer read is deleted while that answer waits for the model. The delete takes the note out of
// the answers stored by then (core#148, acceptance K42); this answer is stored only afterwards, and must be stored
// without the note as well. The model is a stand-in, every text is made up, and every key is made by the core while
// the test runs: none is written in this file.
import { describe, expect, it } from "vitest";
import { advance } from "../src/clock";
import { runMinute } from "../src/cron";
import type { Env } from "../src/env";
import { builtinModel, call, db, idem, LLM, makeEnv, modelStub, saveText, signIn, type Outbound } from "./helpers";

/** The answerer says this in its first sentence; the three built-in jobs do not. */
const ASK_MARK = "in a reading app.";
/** What the stand-in answers every question with: quotation marks, a backslash, other scripts, a line break. */
const SAID = 'The text says "cooler water" \\ 茶 🍵.\nSecond line.';

/** The user pastes a note. */
async function paste(env: Env, token: string, body: Record<string, unknown>) {
  const r = await call(env, "POST", "/v1/notes", { token, body, idem: idem() });
  if (r.status !== 201) throw new Error("note failed " + r.text);
  return r.json as { id: string };
}
const thread = async (env: Env, token: string, id: string) => (await call(env, "GET", `/v1/items/${id}/thread`, { token })).json.turns as any[];
/** The next question of a conversation, as a page sends it: after the last turn it has seen. Answers the turn. */
async function ask(env: Env, token: string, id: string, turn: string, question: string) {
  const seen = (await thread(env, token, id)).at(-1)?.id ?? null;
  const r = await call(env, "POST", `/v1/items/${id}/thread`, { token, body: { turn_id: turn, after: seen, question } });
  if (r.status !== 200 || r.json.turns.at(-1).status !== "answered") throw new Error("question failed " + r.text);
  return r.json.turns.at(-1);
}
/** The notes the model was handed with the last question about an item. */
const given = (calls: any[]) => {
  const last = calls.filter((c) => c.request.system.includes(ASK_MARK)).at(-1);
  return JSON.parse(last.request.messages[0].content.find((b: any) => b.type === "text").text).context.memory.notes as { title: string }[];
};

describe("core#267: a note is deleted while an answer that read it waits for the model", () => {
  it("K42: the answer is stored without the deleted note, neither its id nor its title; the other notes it read keep their order, and nothing else of the answer changes", async () => {
    const calls: any[] = [];
    // The stand-in model. `during` runs once, when the model has been asked about the item and has not answered yet:
    // that is where a delete lands that arrives while the answer is waited for.
    let during: (() => Promise<void>) | null = null;
    const jobs = builtinModel(calls);
    const asked = modelStub(() => SAID, calls);
    const outbound: Outbound = async (url, init) => {
      if (!String(init?.body).includes(ASK_MARK)) return jobs(url, init);
      const hook = during;
      during = null;
      if (hook) await hook();
      return asked(url, init);
    };
    const env = makeEnv({ ...LLM, OUTBOUND: outbound });
    const ann = await signIn(env);
    const tea = await saveText(env, ann.token, "Green tea likes cooler water. Steep it for two minutes.", "Brewing green tea");
    await runMinute(env);
    const oldest = await paste(env, ann.token, { title: "Plumthrush kettle", body: "Plumthrush: eighty degrees was right.", item_id: tea });
    advance(1000);
    const note = await paste(env, ann.token, { title: "Quincewren kettle", body: "Quincewren: seventy degrees was too cool.", item_id: tea });
    advance(1000);
    const newest = await paste(env, ann.token, { title: "Pearfinch kettle", body: "Pearfinch: two minutes was right.", item_id: tea });
    // Newest first, as an answer lists them: the note that will be deleted stands between the other two.
    const all = [{ id: newest.id, title: "Pearfinch kettle" }, { id: note.id, title: "Quincewren kettle" }, { id: oldest.id, title: "Plumthrush kettle" }];
    const others = [all[0], all[2]];

    // An answer stored before the delete lists the three.
    const first = await ask(env, ann.token, tea, "turn-made-up-000001", "Does this fit what I found?");
    expect(first.answer.read.notes).toEqual(all);

    // The second question. The note is deleted after the model was handed it and before the model answers.
    let waiting: any[] = [];
    let deleted: { status: number; text: string } | null = null;
    during = async () => {
      waiting = await db(env, "SELECT id, status, answer FROM item_thread_turns ORDER BY seq");
      deleted = await call(env, "DELETE", `/v1/notes/${note.id}`, { token: ann.token });
    };
    const second = await ask(env, ann.token, tea, "turn-made-up-000002", "And now?");

    // That is what happened: the turn was waiting without an answer, the model had the three notes, the delete was 204.
    expect(waiting.map((r) => [r.id, r.status, r.answer === null])).toEqual([["turn-made-up-000001", "answered", false], ["turn-made-up-000002", "pending", true]]);
    expect(given(calls).map((n) => n.title)).toEqual(["Pearfinch kettle", "Quincewren kettle", "Plumthrush kettle"]);
    expect(deleted).toMatchObject({ status: 204, text: "" });

    // The answer stored after the delete does not list the note, and the other two are where they were.
    expect(second.answer.read.notes).toEqual(others);
    const rows = await db(env, "SELECT id, status, answer FROM item_thread_turns ORDER BY seq");
    expect(rows.map((r) => [r.id, r.status])).toEqual([["turn-made-up-000001", "answered"], ["turn-made-up-000002", "answered"]]);
    const answers = rows.map((r) => JSON.parse(r.answer));
    expect(answers.map((a) => a.read.notes)).toEqual([others, others]);
    // Neither the id nor the title is left in what is stored, in the answer stored before the delete or in this one.
    for (const r of rows) {
      expect(r.answer).not.toContain(note.id);
      expect(r.answer).not.toContain("Quincewren");
    }
    // Nothing else of the answer changed: the words, who signed it, what else it read; one question fewer is left.
    expect(second.answer.answer).toBe(SAID);
    expect(answers[1]).toEqual({ ...answers[0], left_today: answers[0].left_today - 1 });
    // And the stored text is written as every other answer is: to the letter what JSON.stringify gives.
    expect(rows[1].answer).toBe(JSON.stringify(answers[1]));
    // As the conversation is read afterwards.
    expect((await thread(env, ann.token, tea)).map((t) => t.answer.read.notes)).toEqual([others, others]);
  });
});
