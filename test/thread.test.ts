// project#8: the conversation a user has about one item with the built-in assistant, kept with the item
// (getItemThread, sendItemThreadQuestion, clearItemThread, updateItemThreadTurn). The model is a stand-in; every
// text is made up. The five cases the ticket's gate names are marked "gate:" in their titles.
import { env as testEnv } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { termsOf } from "../src/ask";
import { advance, DAY, MINUTE } from "../src/clock";
import { expireItems, runMinute } from "../src/cron";
import { resetSettingsCache } from "../src/services/settings";
import { ADMIN, builtinModel, call, connectAssistant, connectDevice, db, fillEmptyTables, idem, LLM, makeEnv, modelStub, saveText, signIn, signInMine, tablesWithUserId, type Outbound, type Session } from "./helpers";

/** The answerer says this in its first sentence; the three built-in jobs do not. */
const ASK_MARK = "in a reading app.";

/** The stand-in model: the three built-in jobs as everywhere else, and `answer` for a question about an item. */
function model(calls: any[], answer: (request: any) => unknown = (req) => `Answer ${Math.ceil(req.messages.length / 2)}: the text says "cooler water".`): Outbound {
  const jobs = builtinModel(calls);
  const asked = modelStub(answer, calls);
  return (url, init) => (String(init?.body).includes(ASK_MARK) ? asked(url, init) : jobs(url, init));
}

const asks = (calls: any[]) => calls.filter((c) => c.request.system.includes(ASK_MARK));
const contextOf = (c: any) => JSON.parse(c.request.messages[0].content.find((b: any) => b.type === "text").text).context;
const tid = (n: number | string) => `turn-0000-0000-${String(n).padStart(4, "0")}`;
const thread = (env: any, token: string, id: string) => call(env, "GET", `/v1/items/${id}/thread`, { token });
const send = (env: any, token: string, id: string, body: Record<string, unknown>) => call(env, "POST", `/v1/items/${id}/thread`, { token, body });
const act = (env: any, token: string, id: string, turn: string, action: string, attempt = 1) => call(env, "POST", `/v1/items/${id}/thread/${turn}`, { token, body: { action, attempt } });
const clear = (env: any, token: string, id: string) => call(env, "DELETE", `/v1/items/${id}/thread`, { token });
const reply = (text: string) => Response.json({ id: "msg", type: "message", role: "assistant", model: "m", stop_reason: "end_turn", content: [{ type: "text", text }], usage: { input_tokens: 10, output_tokens: 5 } });
const note = async (env: any, s: Session, title: string, body: string, itemId?: string) => {
  const r = await call(env, "POST", "/v1/notes", { token: s.token, body: { title, body, ...(itemId ? { item_id: itemId } : {}) }, idem: idem() });
  if (r.status !== 201) throw new Error("note failed " + r.text);
  return r.json.id as string;
};
let asked = 0;
/** The next question of the conversation as a page would send it: after the last turn it has seen. Answers with the reply and that question's answer. */
async function ask(env: any, token: string, id: string, question: string, headers?: Record<string, string>) {
  const seen = (await thread(env, token, id)).json?.turns?.at(-1)?.id ?? null;
  const r = await call(env, "POST", `/v1/items/${id}/thread`, { token, body: { turn_id: `turn-auto-0000-${String(++asked).padStart(6, "0")}`, after: seen, question }, headers });
  return { ...r, answer: r.json?.turns?.at(-1)?.answer };
}
const turnRows = (env: any) => db(env, "SELECT user_id, item_id, id, status, attempt FROM item_thread_turns ORDER BY seq");

const TEA = "Green tea likes cooler water. Steep it for two minutes. This holds for leaf tea, not for tea bags.";

/** Ann with one analysed item about tea. */
async function annWithItem(env: any, email = "ann@example.com", text = TEA, title = "Brewing green tea") {
  const ann = await signIn(env, email);
  const id = await saveText(env, ann.token, text, title);
  await runMinute(env);
  return { ann, id };
}

async function workerOf(env: any, s: Session): Promise<string> {
  return (await db(env, "SELECT id FROM assistants WHERE user_id = ? AND built_in = 'worker'", s.userId))[0].id;
}

describe("project#8 a conversation about an item, kept with the item", () => {
  it("records a question with its answer; the next one carries the earlier turn; another device of the account reads the same", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).json.can_chat).toBe(true);

    // Before anything was asked: no turns, and a question can be asked.
    const empty = await thread(env, ann.token, id);
    expect(empty.status).toBe(200);
    expect(empty.json).toEqual({
      title: "Brewing green tea", site: null, url: null,
      unavailable: null, original_available: true, turns: [],
    });

    const first = await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "Which passage is the two-minute advice based on?" });
    expect(first.status).toBe(200);
    expect(first.json.turns).toEqual([
      {
        id: tid(1), question: "Which passage is the two-minute advice based on?", attempt: 1, status: "answered", failure: null, note_id: null,
        answer: {
          answer: 'Answer 1: the text says "cooler water".',
          assistant: { id: await workerOf(env, ann), name: "Built-in assistant" },
          read: { analysis: true, deep_read: false, rules: false, preference: false, notes: [] },
          left_today: 49,
        },
      },
    ]);
    const [c1] = asks(calls);
    expect(c1.request.system.startsWith("You are the owner's built-in assistant in a reading app.")).toBe(true);
    expect(c1.request.messages).toHaveLength(1);
    expect(contextOf(c1).item).toMatchObject({ title: "Brewing green tea", url: null, original_available: true, content: expect.stringContaining("Steep it for two minutes") });
    expect(contextOf(c1).analysis).toMatchObject({ summary: "About: Brewing green tea" });

    // The second question: the model gets the first question (with the context), the first answer, then this one.
    const second = await send(env, ann.token, id, { turn_id: tid(2), after: tid(1), question: "And for tea bags?" });
    expect(second.json.turns.map((t: any) => [t.id, t.status])).toEqual([[tid(1), "answered"], [tid(2), "answered"]]);
    const c2 = asks(calls)[1];
    expect(c2.request.messages.map((m: any) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(contextOf(c2).item.title).toBe("Brewing green tea");
    expect(c2.request.messages[0].content.at(-1)).toEqual({ type: "text", text: "Which passage is the two-minute advice based on?" });
    expect(c2.request.messages[1].content).toBe('Answer 1: the text says "cooler water".');
    expect(c2.request.messages[2].content).toBe("And for tea bags?");
    expect(second.json.turns[1].answer.answer).toBe('Answer 2: the text says "cooler water".');

    // Another device of the same account (read tier) finds the same conversation and can go on with it.
    const phone = await connectDevice(env, ann, "read");
    const there = await thread(env, phone.token, id);
    expect(there.json.turns).toEqual(second.json.turns);
    const third = await send(env, phone.token, id, { turn_id: tid(3), after: tid(2), question: "How hot is cooler?" });
    expect(third.json.turns).toHaveLength(3);
    expect(asks(calls)[2].request.messages).toHaveLength(5);
    // A device that may only save cannot read or ask.
    const saver = await connectDevice(env, ann, "save");
    expect((await thread(env, saver.token, id)).status).toBe(403);
    expect((await send(env, saver.token, id, { turn_id: tid(4), after: tid(3), question: "q" })).status).toBe(403);
    // The usage is on record under the built-in assistant, measured by the core; three questions are counted.
    const usage = await db(env, "SELECT assistant_id, claim_id, kind, calls, items, self_reported, input_tokens, output_tokens, outcome FROM usage_records WHERE kind = 'ask'");
    expect(usage).toHaveLength(3);
    expect(usage[0]).toMatchObject({ assistant_id: await workerOf(env, ann), claim_id: null, calls: 1, items: 0, self_reported: 0, outcome: "ok" });
    expect(usage[0].input_tokens).toBeGreaterThan(0);
    expect(await db(env, "SELECT n FROM daily_caps WHERE kind = 'ask'")).toEqual([{ n: 3 }]);
  });

  it("sends the last ten answered turns and no more", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, ASK_RATE_PER_MINUTE: "100", OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    for (let i = 1; i <= 12; i++) {
      expect((await send(env, ann.token, id, { turn_id: tid(i), after: i === 1 ? null : tid(i - 1), question: `question ${i}` })).status).toBe(200);
    }
    const last = asks(calls).at(-1);
    // Ten earlier exchanges and the twelfth question; the first of them is question 2, and it carries the context.
    expect(last.request.messages).toHaveLength(21);
    expect(last.request.messages[0].content.at(-1)).toEqual({ type: "text", text: "question 2" });
    expect(last.request.messages.at(-1).content).toBe("question 12");
  });

  it("gate: the same turn_id sent again is one turn and one call to the model; a moved-on conversation and a second question while one waits are refused", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    const body = { turn_id: tid(1), after: null, question: "one" };
    expect((await send(env, ann.token, id, body)).status).toBe(200);
    const again = await send(env, ann.token, id, body);
    expect(again.status).toBe(200);
    expect(again.json.turns).toHaveLength(1);
    expect(again.json.turns).toEqual((await thread(env, ann.token, id)).json.turns);
    expect(asks(calls)).toHaveLength(1);
    expect((await turnRows(env)).map((r) => [r.id, r.status, r.attempt])).toEqual([[tid(1), "answered", 1]]);
    // Counted once, and one usage row.
    expect(await db(env, "SELECT n FROM daily_caps WHERE kind = 'ask'")).toEqual([{ n: 1 }]);
    expect(await db(env, "SELECT COUNT(*) AS n FROM usage_records WHERE kind = 'ask'")).toEqual([{ n: 1 }]);
    // Sent again while the first is still being answered (the page got no reply and sends again): still one.
    await db(env, "UPDATE item_thread_turns SET status = 'pending', answer = NULL WHERE id = ?", tid(1));
    const waiting = await send(env, ann.token, id, body);
    expect(waiting.status).toBe(200);
    expect(waiting.json.turns.map((t: any) => [t.id, t.status])).toEqual([[tid(1), "pending"]]);
    expect(asks(calls)).toHaveLength(1);
    await db(env, "UPDATE item_thread_turns SET status = 'answered', answer = ? WHERE id = ?", JSON.stringify(again.json.turns[0].answer), tid(1));
    // The same id with another question is not the same question.
    expect((await send(env, ann.token, id, { ...body, question: "another" })).status).toBe(409);
    // A page that has not seen turn 1 cannot add to the conversation.
    const stale = await send(env, ann.token, id, { turn_id: tid(2), after: null, question: "from an old page" });
    expect(stale.status).toBe(409);
    expect(stale.json.error.message).toBe("The conversation has moved on. Look at the latest before asking again.");
    // One question at a time: while a turn waits for its answer, the next is refused.
    await db(env, "UPDATE item_thread_turns SET status = 'pending', answer = NULL WHERE id = ?", tid(1));
    expect((await send(env, ann.token, id, { turn_id: tid(3), after: tid(1), question: "too early" })).status).toBe(409);
    expect((await turnRows(env)).map((r) => r.id)).toEqual([tid(1)]);
    expect(asks(calls)).toHaveLength(1);
    // What the contract does not allow: a turn id that is too short, a field it does not know.
    expect((await send(env, ann.token, id, { turn_id: "short", after: null, question: "q" })).status).toBe(400);
    expect((await send(env, ann.token, id, { turn_id: tid(9), after: null, question: "q", history: [] })).status).toBe(400);
    // There is no parameter that names another assistant.
    expect((await send(env, ann.token, id, { turn_id: tid(9), after: null, question: "q", assistant: "ast_x" })).status).toBe(400);
    expect((await send(env, ann.token, id, { turn_id: tid(9), after: null, question: "x".repeat(2001) })).status).toBe(400);
    expect((await send(env, ann.token, id, { turn_id: tid(9), after: null, question: "   " })).status).toBe(400);
  });

  it("gives the owner's rules, preference note and notes with a question", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { rules: "I only drink leaf tea." } });
    const noteId = (await call(env, "POST", "/v1/notes", { token: ann.token, body: { title: "Tea notes", body: "Two minutes was right for sencha.", item_id: id }, idem: idem() })).json.id;
    const r = await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "Does this fit what I drink?" });
    expect(r.json.turns[0].answer.read).toEqual({ analysis: true, deep_read: false, rules: true, preference: false, notes: [{ id: noteId, title: "Tea notes" }] });
    const memory = contextOf(asks(calls)[0]).memory;
    expect(memory.rules).toBe("I only drink leaf tea.");
    expect(memory.preference).toBe("");
    await env.DB.prepare("UPDATE users SET preference = ? WHERE id = ?").bind("Prefers practical advice over history.", ann.userId).run();
    const next = await ask(env, ann.token, id, "Is this practical?");
    expect(next.answer.read.preference).toBe(true);
    expect(contextOf(asks(calls).at(-1)).memory.preference).toBe("Prefers practical advice over history.");
    expect(memory.notes).toEqual([expect.objectContaining({ title: "Tea notes", from_this_item: true, excerpt: "Two minutes was right for sencha." })]);
  });

  it("gate: two accounts never read or write each other's conversation, and nothing of the other goes to the model", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { rules: "ANN-ONLY-RULE about silver herons." } });
    await call(env, "POST", "/v1/notes", { token: ann.token, body: { title: "ANN-ONLY-NOTE", body: "Green tea and silver herons.", item_id: id }, idem: idem() });
    await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "ANN-ONLY-QUESTION about green tea?" });
    const kept = (await act(env, ann.token, id, tid(1), "keep", 1)).json.turns[0].note_id;

    const bob = await signIn(env, "bob@example.com");
    // Ann's item is not Bob's: reading, asking, starting anew and acting on a turn are all 404, and nothing is asked.
    const before = asks(calls).length;
    expect((await thread(env, bob.token, id)).status).toBe(404);
    expect((await send(env, bob.token, id, { turn_id: tid(2), after: tid(1), question: "q" })).status).toBe(404);
    expect((await clear(env, bob.token, id)).status).toBe(404);
    for (const action of ["retry", "stop", "keep"]) expect((await act(env, bob.token, id, tid(1), action)).status).toBe(404);
    expect(asks(calls)).toHaveLength(before);
    expect((await turnRows(env)).map((r) => [r.user_id, r.id, r.status])).toEqual([[ann.userId, tid(1), "answered"]]);
    // The note Ann kept from her conversation is not Bob's to read, and is not in his list.
    expect((await call(env, "GET", `/v1/notes/${kept}`, { token: bob.token })).status).toBe(404);
    expect((await call(env, "GET", "/v1/notes", { token: bob.token })).json.notes).toEqual([]);

    // Bob saves the same text: his own item, his own empty conversation, and the model gets nothing of Ann's.
    const bobItem = await saveText(env, bob.token, TEA, "Brewing green tea");
    await runMinute(env);
    expect((await thread(env, bob.token, bobItem)).json.turns).toEqual([]);
    const r = await send(env, bob.token, bobItem, { turn_id: tid(3), after: null, question: "What about green tea and silver herons?" });
    expect(r.status).toBe(200);
    const sent = JSON.stringify(asks(calls).at(-1).request);
    expect(sent).not.toContain("ANN-ONLY");
    expect(contextOf(asks(calls).at(-1)).memory).toEqual({ rules: "", preference: "", notes: [] });
    expect(r.json.turns[0].answer.assistant.id).toBe(await workerOf(env, bob));
    // Each account's turns are its own rows.
    expect((await turnRows(env)).map((r) => [r.user_id, r.id])).toEqual([[ann.userId, tid(1)], [bob.userId, tid(3)]]);
    // Ann still reads her own, and Bob's item is not hers.
    expect((await thread(env, ann.token, id)).json.turns.map((t: any) => t.id)).toEqual([tid(1)]);
    expect((await thread(env, ann.token, bobItem)).status).toBe(404);
    expect((await send(env, ann.token, bobItem, { turn_id: tid(4), after: tid(3), question: "q" })).status).toBe(404);
  });

  it("a turn the model did not answer is failed, not counted, and can be asked again", async () => {
    const calls: any[] = [];
    let down = true;
    const jobs = builtinModel(calls);
    const good = modelStub(() => "Now it works.", calls);
    const outbound: Outbound = async (url, init) => {
      if (!String(init?.body).includes(ASK_MARK)) return jobs(url, init);
      if (!down) return good(url, init);
      calls.push({ url, request: JSON.parse(String(init?.body)) });
      return new Response("upstream", { status: 502 });
    };
    const env = makeEnv({ ...LLM, OUTBOUND: outbound });
    const { ann, id } = await annWithItem(env);
    const failed = await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "q" });
    expect(failed.status).toBe(200);
    expect(failed.json.turns).toEqual([{ id: tid(1), question: "q", attempt: 1, status: "failed", answer: null, failure: "No answer came this time.", note_id: null }]);
    expect(await db(env, "SELECT n FROM daily_caps WHERE kind = 'ask'")).toEqual([]);
    // The sentence says what happened and no more (the page has its own button for asking again), in both languages.
    expect((await call(env, "GET", `/v1/items/${id}/thread`, { token: ann.token, headers: { "accept-language": "zh" } })).json.turns[0].failure).toBe("这次没答上来。");
    // A failed turn is not part of what the next answer is given, and only the last turn can be asked again.
    down = false;
    const retried = await act(env, ann.token, id, tid(1), "retry", 1);
    expect(retried.status).toBe(200);
    expect(retried.json.turns).toEqual([expect.objectContaining({ id: tid(1), attempt: 2, status: "answered", failure: null, answer: expect.objectContaining({ answer: "Now it works.", left_today: 49 }) })]);
    expect(asks(calls).at(-1).request.messages).toHaveLength(1);
    // The same retry again (the old attempt) changes nothing and asks nobody.
    const n = asks(calls).length;
    expect((await act(env, ann.token, id, tid(1), "retry", 1)).json.turns[0].attempt).toBe(2);
    expect((await act(env, ann.token, id, tid(1), "retry", 2)).json.turns[0].attempt).toBe(2);
    expect(asks(calls)).toHaveLength(n);
    expect(await db(env, "SELECT n FROM daily_caps WHERE kind = 'ask'")).toEqual([{ n: 1 }]);
  });

  it("stop ends the wait: an answer that comes afterwards is not recorded, and the question can be asked again", async () => {
    const calls: any[] = [];
    const jobs = builtinModel(calls);
    let env: any;
    let ann: Session;
    let id = "";
    let stopNow = true;
    const outbound: Outbound = async (url, init) => {
      if (!String(init?.body).includes(ASK_MARK)) return jobs(url, init);
      calls.push({ url, request: JSON.parse(String(init?.body)) });
      // While the model is "thinking", the user presses stop on another request.
      if (stopNow) expect((await act(env, ann.token, id, tid(1), "stop", 1)).json.turns[0].status).toBe("stopped");
      return reply("A late answer.");
    };
    env = makeEnv({ ...LLM, OUTBOUND: outbound });
    ({ ann, id } = await annWithItem(env));
    const r = await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "q" });
    expect(r.json.turns).toEqual([{ id: tid(1), question: "q", attempt: 1, status: "stopped", answer: null, failure: null, note_id: null }]);
    // Stopping again, or stopping the attempt that is over, changes nothing.
    expect((await act(env, ann.token, id, tid(1), "stop", 1)).json.turns[0].status).toBe("stopped");
    stopNow = false;
    const retried = await act(env, ann.token, id, tid(1), "retry", 1);
    expect(retried.json.turns[0]).toMatchObject({ status: "answered", attempt: 2, answer: { answer: "A late answer." } });
    // A stop for the first attempt, arriving after the second was answered, does not undo the answer.
    expect((await act(env, ann.token, id, tid(1), "stop", 1)).json.turns[0].status).toBe("answered");
  });

  it("a turn left waiting past its deadline is failed by the minute's work with nobody reading, in every conversation", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    const other = await saveText(env, ann.token, "Oolong sits between green and black tea.", "Oolong");
    await runMinute(env);
    await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "q" });
    await send(env, ann.token, other, { turn_id: tid(2), after: null, question: "q" });
    // As if the process that was answering both had been stopped before either answer was stored.
    await db(env, "UPDATE item_thread_turns SET status = 'pending', answer = NULL");
    await runMinute(env);
    expect((await turnRows(env)).map((r) => r.status)).toEqual(["pending", "pending"]);
    // One second before the deadline (45 s for the model and 15 s more) and at it.
    advance(MINUTE - 1000);
    await runMinute(env);
    expect((await turnRows(env)).map((r) => r.status)).toEqual(["pending", "pending"]);
    advance(1000);
    await runMinute(env);
    expect((await turnRows(env)).map((r) => r.status)).toEqual(["failed", "failed"]);
    expect((await thread(env, ann.token, id)).json.turns[0]).toMatchObject({ status: "failed", failure: "No answer came this time.", answer: null });
    expect((await act(env, ann.token, other, tid(2), "retry", 1)).json.turns[0]).toMatchObject({ status: "answered", attempt: 2 });
  });

  it("a turn left waiting past its deadline is failed on the next read, and can be asked again", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "q" });
    // As if the work had been cut off before the answer was stored.
    await db(env, "UPDATE item_thread_turns SET status = 'pending', answer = NULL WHERE id = ?", tid(1));
    expect((await thread(env, ann.token, id)).json.turns[0].status).toBe("pending");
    advance(2 * MINUTE);
    const late = await thread(env, ann.token, id);
    expect(late.json.turns[0]).toMatchObject({ status: "failed", failure: "No answer came this time.", answer: null });
    expect((await act(env, ann.token, id, tid(1), "retry", 1)).json.turns[0]).toMatchObject({ status: "answered", attempt: 2 });
  });

  it("keeps an answer as a note of the item, signed by the built-in assistant, once", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "Which\npassage?" });
    const kept = await act(env, ann.token, id, tid(1), "keep", 1);
    const noteId = kept.json.turns[0].note_id;
    expect(noteId).toMatch(/^note_/);
    expect((await act(env, ann.token, id, tid(1), "keep", 1)).json.turns[0].note_id).toBe(noteId);
    const notes = await db(env, "SELECT id, title, body, item_id, assistant_name, submitted_by FROM notes");
    expect(notes).toEqual([{ id: noteId, title: "Brewing green tea", body: '> Question: Which passage?\n\nAnswer 1: the text says "cooler water".', item_id: id, assistant_name: "Built-in assistant", submitted_by: "user" }]);
    expect((await call(env, "GET", `/v1/notes/${noteId}`, { token: ann.token })).status).toBe(200);
    // Only an answer can be kept.
    await db(env, "UPDATE item_thread_turns SET status = 'failed', answer = NULL, note_id = NULL WHERE id = ?", tid(1));
    expect((await act(env, ann.token, id, tid(1), "keep", 1)).json.turns[0].note_id).toBeNull();
    expect(await db(env, "SELECT COUNT(*) AS n FROM notes")).toEqual([{ n: 1 }]);
  });

  it("a note kept from the conversation says which question it was kept from, in the list and on its own; two kept from one item say one each", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "  Which\n  passage is the two-minute\r\n\nadvice based on?  " });
    await send(env, ann.token, id, { turn_id: tid(2), after: tid(1), question: "And for tea bags?" });
    const first = (await act(env, ann.token, id, tid(1), "keep", 1)).json.turns[0].note_id;
    advance(1000);
    const second = (await act(env, ann.token, id, tid(2), "keep", 1)).json.turns[1].note_id;
    expect(first).not.toBe(second);

    // The list of the item's notes, newest first: the same title twice (the item's), and a question each.
    const list = (await call(env, "GET", `/v1/notes?item_id=${id}`, { token: ann.token })).json.notes;
    expect(list.map((n: any) => [n.id, n.title, n.question])).toEqual([
      [second, "Brewing green tea", "And for tea bags?"],
      [first, "Brewing green tea", "Which passage is the two-minute advice based on?"],
    ]);
    // The list of all notes says the same, and so does quick find.
    expect((await call(env, "GET", "/v1/notes", { token: ann.token })).json.notes.map((n: any) => n.question)).toEqual(list.map((n: any) => n.question));
    expect((await call(env, "GET", "/v1/notes?q=bags", { token: ann.token })).json.notes.map((n: any) => [n.id, n.question])).toEqual([[second, "And for tea bags?"]]);
    // Each note on its own.
    const one = (await call(env, "GET", `/v1/notes/${first}`, { token: ann.token })).json;
    const two = (await call(env, "GET", `/v1/notes/${second}`, { token: ann.token })).json;
    expect([one.question, two.question]).toEqual(["Which passage is the two-minute advice based on?", "And for tea bags?"]);
    // The body is as it was: it opens with the question behind its label, and `question` is that line without the label.
    expect(one.body).toBe('> Question: Which passage is the two-minute advice based on?\n\nAnswer 1: the text says "cooler water".');
    expect(one.body.split("\n")[0]).toBe("> Question: " + one.question);
    expect(list[1].excerpt).toBe('> Question: Which passage is the two-minute advice based on? Answer 1: the text says "cooler water".');
    // What is stored: the column, and nothing else of the row differs from a note kept before the column was there.
    expect(await db(env, "SELECT id, question FROM notes ORDER BY created_at")).toEqual([
      { id: first, question: "Which passage is the two-minute advice based on?" },
      { id: second, question: "And for tea bags?" },
    ]);
    // Keeping the same answer again is still one note, with the same question.
    expect((await act(env, ann.token, id, tid(1), "keep", 1)).json.turns[0].note_id).toBe(first);
    expect(await db(env, "SELECT COUNT(*) AS n FROM notes")).toEqual([{ n: 2 }]);
  });

  it("a note kept in a Chinese page has the same question, whatever label its body opens with", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "两分钟的说法\n凭的是哪一段？" });
    const kept = await call(env, "POST", `/v1/items/${id}/thread/${tid(1)}`, { token: ann.token, body: { action: "keep", attempt: 1 }, headers: { "accept-language": "zh" } });
    const noteId = kept.json.turns[0].note_id;
    const one = (await call(env, "GET", `/v1/notes/${noteId}`, { token: ann.token })).json;
    // The word before the question is stored with the note, in the language of the account (English here), not in
    // that of the page that kept it (core#236). A note whose body opens with the Chinese word: test/kept-note-language-236.test.ts.
    expect(one.body.split("\n")[0]).toBe("> Question: 两分钟的说法 凭的是哪一段？");
    expect(one.question).toBe("两分钟的说法 凭的是哪一段？");
    expect((await call(env, "GET", `/v1/notes?item_id=${id}`, { token: ann.token })).json.notes[0].question).toBe("两分钟的说法 凭的是哪一段？");
  });

  it("a note that came another way has no question, even when its body opens the way a kept one does", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    // Pasted back by the user, with a body written like a kept answer: the body is not read for it.
    const pasted = await note(env, ann, "Brewing green tea", "> Question: Which passage?\n\nThe first one.", id);
    const pastedZh = await note(env, ann, "Brewing green tea", "> 问：哪一段？\n\n第一段。", id);
    const free = await note(env, ann, "A thought", "Nothing saved led to this.");
    // Handed back by an assistant the user connected (what a deep dive ends with), of the item and of none.
    const chat = await connectAssistant(env, ann, { name: "Talker", kind: "chat", scope: "deep_dive" });
    const handed = await call(env, "POST", "/v1/assistant/notes", { token: chat.access, body: { title: "What came out of it", body: "> Question: Which passage?\n\nCooler water.", item_id: id }, idem: idem() });
    expect(handed.status).toBe(201);
    expect(handed.json.question).toBeNull();
    // A question sent along with a note is not taken: only the core's own keep writes the column.
    const sent = await call(env, "POST", "/v1/notes", { token: ann.token, body: { title: "Sent with a question", body: "b", question: "mine" }, idem: idem() });
    const sentByAssistant = await call(env, "POST", "/v1/assistant/notes", { token: chat.access, body: { title: "Sent with a question too", body: "b", question: "mine" }, idem: idem() });
    expect([sent.status, sent.json.question, sentByAssistant.status, sentByAssistant.json.question]).toEqual([201, null, 201, null]);

    const all = (await call(env, "GET", "/v1/notes", { token: ann.token })).json.notes;
    expect(all).toHaveLength(6);
    for (const n of all) expect(n).toHaveProperty("question", null);
    for (const nid of [pasted, pastedZh, free, handed.json.id, sent.json.id, sentByAssistant.json.id]) expect((await call(env, "GET", `/v1/notes/${nid}`, { token: ann.token })).json).toHaveProperty("question", null);
    expect(await db(env, "SELECT COUNT(*) AS n FROM notes WHERE question IS NOT NULL")).toEqual([{ n: 0 }]);
    // Beside them, one that is kept from the conversation has its question.
    await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "Which passage?" });
    const kept = (await act(env, ann.token, id, tid(1), "keep", 1)).json.turns[0].note_id;
    const ofItem = (await call(env, "GET", `/v1/notes?item_id=${id}`, { token: ann.token })).json.notes;
    expect(Object.fromEntries(ofItem.map((n: any) => [n.id, n.question]))).toEqual({ [kept]: "Which passage?", [handed.json.id]: null, [pastedZh]: null, [pasted]: null });
  });

  it("what migration 0106 fills in for a note kept before it is what keep stores now: the same notes, the same words", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "  Which\n  passage is the two-minute\r\n\nadvice based on?  " });
    await send(env, ann.token, id, { turn_id: tid(2), after: tid(1), question: "两分钟的说法\n凭的是哪一段？" });
    const en = (await act(env, ann.token, id, tid(1), "keep", 1)).json.turns[0].note_id;
    const zh = (await call(env, "POST", `/v1/items/${id}/thread/${tid(2)}`, { token: ann.token, body: { action: "keep", attempt: 1 }, headers: { "accept-language": "zh" } })).json.turns[1].note_id;
    // Two that came another way with the same opening: pasted back, and handed back by an assistant.
    const pasted = await note(env, ann, "Brewing green tea", "> 问：哪一段？\n\n第一段。", id);
    const chat = await connectAssistant(env, ann, { name: "Talker", kind: "chat", scope: "deep_dive" });
    const handed = (await call(env, "POST", "/v1/assistant/notes", { token: chat.access, body: { title: "What came out of it", body: "> Question: Which passage?\n\nCooler water.", item_id: id }, idem: idem() })).json.id;
    const rows = () => db(env, "SELECT * FROM notes ORDER BY id");
    const stored = await rows();
    expect(Object.fromEntries(stored.map((n) => [n.id, n.question]))).toEqual({
      [en]: "Which passage is the two-minute advice based on?",
      [zh]: "两分钟的说法 凭的是哪一段？",
      [pasted]: null,
      [handed]: null,
    });
    // The id is how the migration knows a kept note: `note_` and 64 hex digits, and no other note is named so.
    expect([en, zh].every((n) => /^note_[0-9a-f]{64}$/.test(n))).toBe(true);
    expect([pasted, handed].some((n) => n.length === 69)).toBe(false);

    // As before the migration: no note has a question. Then the statements of the file that fill it in.
    // (The file comes as one text under Node and statement by statement under workerd: either way, what follows the first UPDATE.)
    const file = ((testEnv as any).TEST_MIGRATIONS as { name: string; queries: string[] }[]).find((m) => m.name === "0106_note_question.sql")!.queries.join(";\n");
    const filling = file.slice(file.search(/^UPDATE notes$/m)).split(";").map((q) => q.trim()).filter((q) => q.startsWith("UPDATE notes"));
    expect(filling).toHaveLength(2);
    await db(env, "UPDATE notes SET question = NULL");
    for (const q of filling) await db(env, q);
    expect(await rows()).toEqual(stored);
    // Once more over what is there: nothing changes, and a value that is there stays.
    await db(env, "UPDATE notes SET question = 'written since' WHERE id = ?", zh);
    for (const q of filling) await db(env, q);
    expect(await rows()).toEqual(stored.map((n) => (n.id === zh ? { ...n, question: "written since" } : n)));
  });

  it("starting a new conversation deletes this one and nothing else; the kept note stays", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    const other = await saveText(env, ann.token, "Oolong sits between green and black tea.", "Oolong");
    await runMinute(env);
    await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "one" });
    await act(env, ann.token, id, tid(1), "keep", 1);
    await send(env, ann.token, id, { turn_id: tid(2), after: tid(1), question: "two" });
    await send(env, ann.token, other, { turn_id: tid(3), after: null, question: "on the other item" });

    const cleared = await clear(env, ann.token, id);
    expect(cleared.status).toBe(200);
    expect(cleared.json).toMatchObject({ unavailable: null, turns: [] });
    expect((await turnRows(env)).map((r) => [r.item_id, r.id])).toEqual([[other, tid(3)]]);
    expect(await db(env, "SELECT COUNT(*) AS n FROM notes")).toEqual([{ n: 1 }]);
    // The day's count and the usage records stay.
    expect(await db(env, "SELECT n FROM daily_caps WHERE kind = 'ask'")).toEqual([{ n: 3 }]);
    expect(await db(env, "SELECT COUNT(*) AS n FROM usage_records WHERE kind = 'ask'")).toEqual([{ n: 3 }]);
    // The new conversation starts from nothing: no earlier turn goes to the model.
    await send(env, ann.token, id, { turn_id: tid(4), after: null, question: "fresh" });
    expect(asks(calls).at(-1).request.messages).toHaveLength(1);
  });

  it("goes with the item: deleted by the user (with or without its copy kept), or expired; with the account; it is not in the account's export", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    const second = await saveText(env, ann.token, "Oolong sits between green and black tea.", "Oolong");
    await runMinute(env);
    await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "on the first" });
    await send(env, ann.token, second, { turn_id: tid(2), after: null, question: "on the second" });

    // Not in the account's export.
    const doc = await call(env, "GET", "/v1/export", { token: ann.token });
    expect(doc.status).toBe(200);
    expect(doc.text).not.toContain("on the first");
    expect(doc.text).not.toContain("thread");

    expect((await call(env, "DELETE", `/v1/items/${id}`, { token: ann.token })).status).toBe(204);
    expect((await turnRows(env)).map((r) => r.id)).toEqual([tid(2)]);
    expect((await thread(env, ann.token, id)).status).toBe(404);
    // The second item's term ends.
    advance(40 * DAY);
    expect(await expireItems(env)).toBe(1);
    expect(await turnRows(env)).toEqual([]);

    // Deleted with the copy kept out of sight (DELETE_COPIES_ON_USER_DELETE=false): the conversation goes at once.
    const keeping = makeEnv({ ...LLM, DELETE_COPIES_ON_USER_DELETE: "false", OUTBOUND: model(calls) });
    const third = await saveText(keeping, ann.token, "Pu-erh is aged.", "Pu-erh");
    await runMinute(keeping);
    await send(keeping, ann.token, third, { turn_id: tid(3), after: null, question: "on the third" });
    expect(await turnRows(keeping)).toHaveLength(1);
    expect((await call(keeping, "DELETE", `/v1/items/${third}`, { token: ann.token })).status).toBe(204);
    expect(await turnRows(keeping)).toEqual([]);

    // Turns of an item that is gone altogether (removed by a process of the version before this table, the other
    // one of an upgrade) go with the hour's work.
    await db(env, "INSERT INTO item_thread_turns (user_id, item_id, id, question, status, deadline, created_at) VALUES (?, 'itm_gone', ?, 'q', 'answered', 1, 1)", ann.userId, tid(8));
    await expireItems(env);
    expect(await turnRows(env)).toEqual([]);

    // With the account: the table has a user_id, so deleting the account empties it of that account's rows.
    const fourth = await saveText(env, ann.token, "Assam is malty.", "Assam");
    await runMinute(env);
    await send(env, ann.token, fourth, { turn_id: tid(4), after: null, question: "on the fourth" });
    expect(await tablesWithUserId(env)).toContain("item_thread_turns");
    expect((await call(env, "DELETE", `/admin/users/${ann.userId}`, { token: ADMIN, body: { confirm_email: ann.email } })).status).toBeLessThan(300);
    expect(await turnRows(env)).toEqual([]);
  });

  it("the table takes a row built from its columns alone, as the tests of account deletion build one", async () => {
    const env = makeEnv({ ...LLM, OUTBOUND: model([]) });
    const { ann } = await annWithItem(env);
    expect(await fillEmptyTables(env, ["item_thread_turns"], ann.userId)).toEqual(["item_thread_turns"]);
  });

  it("gate: with an analysis and no original the conversation goes on, and what the model is sent says original_available false; with neither, or with no model, it says why no question can be asked", async () => {
    const calls: any[] = [];
    const bare = makeEnv({ OUTBOUND: model(calls) });
    const ann = await signIn(bare);
    const id = await saveText(bare, ann.token, TEA, "Brewing green tea");
    // No model: the conversation is on and there is text to read, but nobody can answer now.
    expect((await call(bare, "GET", `/v1/items/${id}`, { token: ann.token })).json.can_chat).toBe(true);
    expect((await thread(bare, ann.token, id)).json.unavailable).toBe("assistant");
    const none = await send(bare, ann.token, id, { turn_id: tid(1), after: null, question: "q" });
    expect(none.status).toBe(409);
    expect(none.json.error.message).toBe("No assistant can answer right now. Try again later.");

    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    // Not analysed yet and nothing readable: nothing to go on.
    await env.DB.prepare("UPDATE items SET content_unavailable = 1, body = NULL WHERE id = ?").bind(id).run();
    expect((await thread(env, ann.token, id)).json).toMatchObject({ unavailable: "analysis", original_available: false });
    const nothing = await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "q" });
    expect(nothing.status).toBe(409);
    expect(nothing.json.error.message).toBe("This item has no usable analysis yet, and nothing to read.");
    expect(asks(calls)).toHaveLength(0);
    expect(await turnRows(env)).toEqual([]);

    // With a usable analysis and still no text: the conversation goes on from the analysis, and the model is told so.
    await env.DB.prepare(
      "INSERT OR REPLACE INTO analyses (item_id, user_id, unavailable, summary, key_fact, points, verdict, assistant_id, created_at) VALUES (?, ?, 0, 'About tea', 'Two minutes', '[]', 'good_to_know', 'ast_x', 1)",
    ).bind(id, ann.userId).run();
    const view = await thread(env, ann.token, id);
    expect(view.json).toMatchObject({ unavailable: null, original_available: false });
    const r = await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "What is this about?" });
    expect(r.json.turns[0].status).toBe("answered");
    const ctx = contextOf(asks(calls)[0]);
    expect(ctx.item).toMatchObject({ original_available: false, content: "" });
    expect(ctx.item).not.toHaveProperty("recognized_text");
    expect(ctx.analysis.summary).toBe("About tea");
    expect(asks(calls)[0].request.system).toContain('If "original_available" is false you were given no text of the item, only its analysis: say so');
    // Nothing of the item's own text was sent, in any part of the request.
    expect(JSON.stringify(asks(calls)[0].request)).not.toContain("Steep it for two minutes");
    expect(r.json.original_available).toBe(false);

    // The account's built-in assistant is gone: nobody to ask.
    await db(env, "UPDATE assistants SET revoked_at = 1 WHERE user_id = ? AND built_in = 'worker'", ann.userId);
    expect((await thread(env, ann.token, id)).json.unavailable).toBe("assistant");
    expect((await send(env, ann.token, id, { turn_id: tid(2), after: tid(1), question: "q" })).status).toBe(409);
  });

  it("stops at the day's limit before anything is recorded, and at ten questions a minute from one device", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, ASK_PER_USER_PER_DAY: "2", OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    expect((await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "one" })).json.turns[0].answer.left_today).toBe(1);
    expect((await send(env, ann.token, id, { turn_id: tid(2), after: tid(1), question: "two" })).json.turns[1].answer.left_today).toBe(0);
    const third = await send(env, ann.token, id, { turn_id: tid(3), after: tid(2), question: "three" });
    expect(third.status).toBe(429);
    expect(third.json.error).toEqual({ code: "rate_limited", message: "Today's 2 questions are used up. Ask again tomorrow." });
    expect(Number(third.headers.get("retry-after"))).toBe(12 * 3600);
    expect((await turnRows(env)).map((r) => r.id)).toEqual([tid(1), tid(2)]);
    expect(asks(calls)).toHaveLength(2);
    advance(DAY);
    expect((await send(env, ann.token, id, { turn_id: tid(3), after: tid(2), question: "three" })).status).toBe(200);

    const fast = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann: cy, id: item } = await annWithItem(fast, "cy@example.com");
    for (let i = 1; i <= 10; i++) expect((await send(fast, cy.token, item, { turn_id: tid(i), after: i === 1 ? null : tid(i - 1), question: `q${i}` })).status).toBe(200);
    const eleventh = await send(fast, cy.token, item, { turn_id: tid(11), after: tid(10), question: "q11" });
    expect(eleventh.status).toBe(429);
    expect((await thread(fast, cy.token, item)).json.turns).toHaveLength(10);
  });

  it("a question that failed or was stopped goes when the next one is asked: it is not part of the conversation", async () => {
    const calls: any[] = [];
    let down = true;
    const jobs = builtinModel(calls);
    const good = modelStub((req) => `Answer with ${req.messages.length} message(s).`, calls);
    const outbound: Outbound = async (url, init) => {
      if (!String(init?.body).includes(ASK_MARK)) return jobs(url, init);
      if (!down) return good(url, init);
      return new Response("upstream", { status: 502 });
    };
    const env = makeEnv({ ...LLM, OUTBOUND: outbound });
    const { ann, id } = await annWithItem(env);
    await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "lost" });
    expect((await turnRows(env)).map((r) => [r.id, r.status])).toEqual([[tid(1), "failed"]]);
    down = false;
    // The page saw the failed turn last, and asks something else instead of asking it again.
    const next = await send(env, ann.token, id, { turn_id: tid(2), after: tid(1), question: "another" });
    expect(next.json.turns.map((t: any) => [t.id, t.status])).toEqual([[tid(2), "answered"]]);
    expect((await turnRows(env)).map((r) => r.id)).toEqual([tid(2)]);
    // The model was given the new question alone.
    expect(next.json.turns[0].answer.answer).toBe("Answer with 1 message(s).");
  });

  it("a new conversation started while an answer is awaited: the answer does not come back, the question still counts", async () => {
    const calls: any[] = [];
    const jobs = builtinModel(calls);
    let env: any;
    let ann: Session;
    let id = "";
    const outbound: Outbound = async (url, init) => {
      if (!String(init?.body).includes(ASK_MARK)) return jobs(url, init);
      // While the model is "thinking", the user starts a new conversation.
      const cleared = await clear(env, ann.token, id);
      expect(cleared.json.turns).toEqual([]);
      return reply("A late answer.");
    };
    env = makeEnv({ ...LLM, OUTBOUND: outbound });
    ({ ann, id } = await annWithItem(env));
    const r = await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "q" });
    expect(r.json.turns).toEqual([]);
    expect(await turnRows(env)).toEqual([]);
    expect((await thread(env, ann.token, id)).json.turns).toEqual([]);
    // What was asked of the model is counted and its usage is on record, as numbers only.
    expect(await db(env, "SELECT n FROM daily_caps WHERE kind = 'ask'")).toEqual([{ n: 1 }]);
    const usage = await db(env, "SELECT * FROM usage_records WHERE kind = 'ask'");
    expect(usage).toHaveLength(1);
    expect(JSON.stringify(usage)).not.toContain("late answer");
  });

  it("keeps the question and the answer and nothing of what the model was given; the usage record holds numbers only", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { rules: "RULES-MARKER leaf tea only." } });
    await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "QUESTION-MARKER?" });
    const rows = await db(env, "SELECT * FROM item_thread_turns");
    expect(Object.keys(rows[0]).sort()).toEqual(["answer", "attempt", "created_at", "deadline", "failure", "id", "item_id", "note_id", "question", "seq", "status", "user_id"]);
    const stored = JSON.stringify(rows);
    expect(stored).toContain("QUESTION-MARKER?");
    // Not the item's text, not the rules, not the system text: the answer says only that the rules were read.
    expect(stored).not.toContain("Steep it for two minutes");
    expect(stored).not.toContain("RULES-MARKER");
    expect(stored).not.toContain("reading app");
    expect(JSON.parse(rows[0].answer).read.rules).toBe(true);
    const usage = JSON.stringify(await db(env, "SELECT * FROM usage_records WHERE kind = 'ask'"));
    expect(usage).not.toContain("QUESTION-MARKER");
    expect(usage).not.toContain("cooler water");
    // No assistant can fetch a conversation: the tools the contract gives an assistant name no such thing.
    expect(JSON.stringify(await db(env, "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%thread%'"))).toBe('[{"name":"item_thread_turns"}]');
  });
});

describe("project#8 the switch: the questions a day, 0 is off", () => {
  const settings = (env: any, body: unknown) => call(env, "PUT", "/admin/assistants/settings", { token: ADMIN, body });

  it("gate: with the limit at 0, can_chat is false and a question is answered 409; nothing is recorded and the model is not asked", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, ASK_PER_USER_PER_DAY: "0", OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).json.can_chat).toBe(false);
    const view = await thread(env, ann.token, id);
    expect(view.status).toBe(200);
    expect(view.json).toMatchObject({ unavailable: "off", turns: [] });
    const refused = await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "q" });
    expect(refused.status).toBe(409);
    expect(refused.json.error).toEqual({ code: "conflict", message: "Questions cannot be asked right now." });
    expect(await turnRows(env)).toEqual([]);
    expect(asks(calls)).toHaveLength(0);
    expect(await db(env, "SELECT * FROM daily_caps WHERE kind = 'ask'")).toEqual([]);
    // The contract's number is what the meta document says either way: the switch is the operator's.
    expect((await call(env, "GET", "/v1/meta")).json.limits).toMatchObject({ ask_per_user_per_day: 50, ask_question_max_chars: 2000, thread_history_max_turns: 10 });
  });

  it("the operator turns it on and off while the server runs; what was said stays readable and an answer can still be kept, and a failed question cannot be asked again while it is off", async () => {
    const calls: any[] = [];
    let down = false;
    const jobs = builtinModel(calls);
    const good = modelStub(() => "An answer.", calls);
    const outbound: Outbound = async (url, init) => (!String(init?.body).includes(ASK_MARK) ? jobs(url, init) : down ? new Response("upstream", { status: 502 }) : good(url, init));
    // Off from the environment, as the release ships.
    const env = makeEnv({ ...LLM, ASK_PER_USER_PER_DAY: "0", OUTBOUND: outbound });
    const { ann, id } = await annWithItem(env);
    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).json.can_chat).toBe(false);

    // The runtime setting comes before the environment: 50 turns it on.
    const on = await settings(env, { ask_per_user_per_day: 50 });
    expect(on.status).toBe(200);
    expect((await call(env, "GET", "/admin/assistants/settings", { token: ADMIN })).json.settings.ask_per_user_per_day).toMatchObject({ value: 50, source: "runtime", without_runtime: 0 });
    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).json.can_chat).toBe(true);
    expect((await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "one" })).json.turns[0].answer.left_today).toBe(49);
    down = true;
    expect((await send(env, ann.token, id, { turn_id: tid(2), after: tid(1), question: "two" })).json.turns[1].status).toBe("failed");
    down = false;

    // Off again.
    expect((await settings(env, { ask_per_user_per_day: 0 })).status).toBe(200);
    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).json.can_chat).toBe(false);
    const view = await thread(env, ann.token, id);
    expect(view.json.unavailable).toBe("off");
    expect(view.json.turns.map((t: any) => [t.id, t.status])).toEqual([[tid(1), "answered"], [tid(2), "failed"]]);
    const n = asks(calls).length;
    expect((await send(env, ann.token, id, { turn_id: tid(3), after: tid(2), question: "three" })).status).toBe(409);
    expect((await act(env, ann.token, id, tid(2), "retry", 1)).status).toBe(409);
    expect(asks(calls)).toHaveLength(n);
    // Keeping an answer, and starting anew, ask no model and work while it is off.
    expect((await act(env, ann.token, id, tid(1), "keep", 1)).json.turns[0].note_id).toMatch(/^note_/);
    expect((await clear(env, ann.token, id)).json.turns).toEqual([]);
    // A number that is not a whole number from 0 to 10000 is not taken.
    for (const bad of [-1, 1.5, 10_001, "50"]) expect((await settings(env, { ask_per_user_per_day: bad })).status).toBe(400);
  });

  it("another process on the same database sees the change within the 30 seconds a process remembers the settings", async () => {
    const env = makeEnv({ ...LLM, OUTBOUND: model([]) });
    const { ann, id } = await annWithItem(env);
    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).json.can_chat).toBe(true);
    // As another process would write it: straight into the row, not through this process's handler.
    await db(env, "INSERT INTO core_state (key, value, updated_at) VALUES ('assistants.settings', ?, 1) ON CONFLICT (key) DO UPDATE SET value = excluded.value", JSON.stringify({ ask_per_user_per_day: 0 }));
    advance(31_000);
    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).json.can_chat).toBe(false);
    expect((await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "q" })).status).toBe(409);
    resetSettingsCache();
  });
});

describe("project#8 what happens to an answer that is awaited", () => {
  it("gate: the item is deleted while its answer is awaited: the answer is not stored anywhere", async () => {
    const calls: any[] = [];
    const jobs = builtinModel(calls);
    let env: any;
    let ann: Session;
    let id = "";
    const outbound: Outbound = async (url, init) => {
      if (!String(init?.body).includes(ASK_MARK)) return jobs(url, init);
      calls.push({ url, request: JSON.parse(String(init?.body)) });
      // While the model is "thinking", the user deletes the item on another request.
      expect((await db(env, "SELECT status FROM item_thread_turns")).map((r) => r.status)).toEqual(["pending"]);
      expect((await call(env, "DELETE", `/v1/items/${id}`, { token: ann.token })).status).toBe(204);
      return reply("LATE-ANSWER-MARKER about the deleted item.");
    };
    env = makeEnv({ ...LLM, OUTBOUND: outbound });
    ({ ann, id } = await annWithItem(env));
    const r = await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "q" });
    // The model was asked once, and answered.
    expect(asks(calls)).toHaveLength(1);
    // The item is gone, and so is its conversation: no row took the answer, and the question is answered as any
    // request about an item that is not there, not with what was read of the item before the wait.
    expect(r.status).toBe(404);
    expect(r.json.error.code).toBe("not_found");
    expect(r.text).not.toContain("Brewing green tea");
    expect(await turnRows(env)).toEqual([]);
    expect((await thread(env, ann.token, id)).status).toBe(404);
    // Not in any table at all: every table is read whole.
    const tables = (await db(env, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE '%_fts%' AND name <> 'd1_migrations'")).map((t) => t.name as string);
    expect(tables).toContain("item_thread_turns");
    for (const table of tables) expect(JSON.stringify(await db(env, `SELECT * FROM "${table}"`))).not.toContain("LATE-ANSWER-MARKER");
    expect(await db(env, "SELECT COUNT(*) AS n FROM notes")).toEqual([{ n: 0 }]);
  });

  it("the item is deleted with its copy kept, or its term ends, while the answer is awaited: the answer is not stored either", async () => {
    for (const how of ["kept", "expired"] as const) {
      const calls: any[] = [];
      const jobs = builtinModel(calls);
      let env: any;
      let ann: Session;
      let id = "";
      const outbound: Outbound = async (url, init) => {
        if (!String(init?.body).includes(ASK_MARK)) return jobs(url, init);
        if (how === "kept") expect((await call(env, "DELETE", `/v1/items/${id}`, { token: ann.token })).status).toBe(204);
        else {
          await db(env, "UPDATE items SET expires_at = 1, hard_expires_at = 1 WHERE id = ?", id);
          expect(await expireItems(env)).toBe(1);
        }
        return reply("LATE-ANSWER-MARKER");
      };
      env = makeEnv({ ...LLM, DELETE_COPIES_ON_USER_DELETE: "false", OUTBOUND: outbound });
      ({ ann, id } = await annWithItem(env, `${how}@example.com`));
      expect((await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "q" })).status).toBe(404);
      expect(await db(env, "SELECT archived_at IS NOT NULL AS archived FROM items WHERE id = ?", id)).toEqual([{ archived: 1 }]);
      expect(await db(env, "SELECT * FROM item_thread_turns WHERE item_id = ?", id)).toEqual([]);
    }
  });

  it("the item is gone while a question asked again is awaited (deleted, deleted with its copy kept, its term ended): 404, and the answer is not stored", async () => {
    for (const how of ["deleted", "kept", "expired"] as const) {
      const calls: any[] = [];
      const jobs = builtinModel(calls);
      let env: any;
      let ann: Session;
      let id = "";
      let again = false;
      const outbound: Outbound = async (url, init) => {
        if (!String(init?.body).includes(ASK_MARK)) return jobs(url, init);
        calls.push({ url, request: JSON.parse(String(init?.body)) });
        // The first time the model gives no answer. The second time, while it is "thinking", the item goes.
        if (!again) return new Response("upstream", { status: 502 });
        if (how === "expired") {
          await db(env, "UPDATE items SET expires_at = 1, hard_expires_at = 1 WHERE id = ?", id);
          expect(await expireItems(env)).toBe(1);
        } else expect((await call(env, "DELETE", `/v1/items/${id}`, { token: ann.token })).status).toBe(204);
        return reply("LATE-ANSWER-MARKER");
      };
      env = makeEnv({ ...LLM, ...(how === "deleted" ? {} : { DELETE_COPIES_ON_USER_DELETE: "false" }), OUTBOUND: outbound });
      ({ ann, id } = await annWithItem(env, `again-${how}@example.com`));
      const failed = await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "q" });
      expect(failed.status).toBe(200);
      expect(failed.json.turns.map((t: any) => t.status)).toEqual(["failed"]);
      again = true;
      const r = await act(env, ann.token, id, tid(1), "retry", 1);
      expect(asks(calls)).toHaveLength(2);
      expect(r.status).toBe(404);
      expect(r.json.error.code).toBe("not_found");
      expect(r.text).not.toContain("Brewing green tea");
      expect(await db(env, "SELECT * FROM item_thread_turns WHERE item_id = ?", id)).toEqual([]);
      expect((await thread(env, ann.token, id)).status).toBe(404);
    }
  });

  it("a turn that is no longer waiting when everything is read is not sent to the model at all", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    // The deadline is already behind when the turn is recorded: nothing is sent, and the turn says it got no answer.
    const slow = makeEnv({ ...LLM, ASK_TIMEOUT_MS: "-15000", OUTBOUND: model(calls) });
    const r = await send(slow, ann.token, id, { turn_id: tid(1), after: null, question: "q" });
    expect(r.json.turns.map((t: any) => t.status)).toEqual(["failed"]);
    expect(asks(calls)).toHaveLength(0);
    expect(await db(env, "SELECT * FROM daily_caps WHERE kind = 'ask'")).toEqual([]);
  });
});

describe("project#8 what the assistant is given", () => {
  it("answers in the language of the question, or the account's when the owner always wants it", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    await ask(env, ann.token, id, "这个结论根据哪一段？");
    expect(asks(calls)[0].request.system).toContain("Write in the language of the owner's latest question (if that cannot be told, English)");
    const li = await signInMine(env, "li@example.com", "zh");
    const liItem = await saveText(env, li.token, "绿茶要用低一点的水温。", "泡绿茶");
    await runMinute(env);
    const r = await ask(env, li.token, liItem, "why?", { "accept-language": "zh" });
    expect(r.answer.assistant.name).toBe("内置助手");
    expect(asks(calls).at(-1).request.system).toContain("Write in 简体中文.");
  });

  it("is asked with the model and the effort the analysis uses", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, LLM_MODEL_WORKER: "worker-model-x", LLM_EFFORT_WORKER: "high", OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    await ask(env, ann.token, id, "q");
    const analysis = calls.find((c) => c.request.model === "worker-model-x" && !c.request.system.includes(ASK_MARK));
    const question = asks(calls)[0];
    expect(analysis).toBeTruthy();
    expect(question.request.model).toBe("worker-model-x");
    expect(JSON.stringify(question.request.output_config ?? question.request.thinking ?? question.request)).toContain("high");
    expect(question.url).toBe(analysis.url);
  });

  it("counts as a sign of life for an item in the deep-dive queue, and changes nothing else about it", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    await call(env, "PUT", `/v1/deep-read-queue/${id}`, { token: ann.token });
    const [before] = await db(env, "SELECT status, last_activity_at, went_at, fetched_at FROM deep_read_queue WHERE item_id = ?", id);
    advance(3 * DAY);
    await ask(env, ann.token, id, "q");
    const [after] = await db(env, "SELECT status, last_activity_at, went_at, fetched_at FROM deep_read_queue WHERE item_id = ?", id);
    expect(after).toEqual({ ...before, last_activity_at: before.last_activity_at + 3 * DAY });
    // A deep-read report that is ready is given with the item.
    await env.DB.prepare("UPDATE deep_read_queue SET status = 'ready', report = ? WHERE item_id = ?")
      .bind(JSON.stringify({ read: "Read in full: sencha.", found: "Nothing more.", questions: ["Which leaf?"] }), id)
      .run();
    const r = await ask(env, ann.token, id, "q");
    expect(r.answer.read.deep_read).toBe(true);
    expect(contextOf(asks(calls).at(-1)).deep_read).toEqual({ read: "Read in full: sencha.", found: "Nothing more.", questions: ["Which leaf?"] });
  });

  it("shows a long item up to the limit and says that the end was left out; by default the first 60000 characters", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, ASK_CONTENT_CHARS: "50", OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    await ask(env, ann.token, id, "q");
    const item = contextOf(asks(calls)[0]).item;
    expect(item.content).toHaveLength(50);
    expect(item.content_cut).toBe(true);

    const usual = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    await db(usual, "UPDATE items SET body = ? WHERE id = ?", "字".repeat(60_000) + "TAIL-BEYOND-THE-LIMIT", id);
    await ask(usual, ann.token, id, "q");
    const long = contextOf(asks(calls).at(-1)).item;
    expect(long.content).toHaveLength(60_000);
    expect(long.content_cut).toBe(true);
    expect(JSON.stringify(asks(calls).at(-1).request)).not.toContain("TAIL-BEYOND-THE-LIMIT");
    // A text that fits is sent whole and not marked.
    await db(usual, "UPDATE items SET body = ? WHERE id = ?", "字".repeat(60_000), id);
    await ask(usual, ann.token, id, "q");
    expect(contextOf(asks(calls).at(-1)).item).not.toHaveProperty("content_cut");
  });

  it("opens no address and fetches nothing: the only request that goes out for a question is the one to the model", async () => {
    const calls: any[] = [];
    const urls: string[] = [];
    const inner = model(calls);
    const env = makeEnv({ ...LLM, OUTBOUND: (url, init) => (urls.push(url), inner(url, init)) });
    const { ann, id } = await annWithItem(env);
    await db(env, "UPDATE items SET url = 'https://pages.test/tea', site = 'pages.test' WHERE id = ?", id);
    urls.length = 0;
    const r = await ask(env, ann.token, id, "What does https://pages.test/tea say now?");
    expect(r.status).toBe(200);
    expect(urls).toHaveLength(1);
    expect(urls[0].startsWith(LLM.LLM_BASE_URL)).toBe(true);
    expect(contextOf(asks(calls)[0]).item).toMatchObject({ url: "https://pages.test/tea", site: "pages.test" });
  });
});

describe("gate: the two readers of project#4's acceptance 1 and 2 (made-up data, a stand-in model: what is sent and stored, not what a model answers)", () => {
  it("A's note and rules go with both of A's turns; B, with a copy of the same text and nothing on record, is sent nothing of A's and reads nothing of A's", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls, () => "（替身的回答）") });
    const text = "本次试验，东田用水 12 升，西田用水 9 升。";
    const a = await signIn(env, "a@example.com", "zh");
    const aItem = await saveText(env, a.token, text, "两块试验田");
    await call(env, "PATCH", "/v1/settings", { token: a.token, body: { rules: "用升给出差值" } });
    const aNote = await note(env, a, "西田的记录", "上次西田为 7 升，试验代号青穗。");
    const b = await signIn(env, "b@example.com", "zh");
    const bItem = await saveText(env, b.token, text, "两块试验田");
    await runMinute(env);
    await runMinute(env);

    // A, first question: the item's two numbers, A's rule and A's note are what the model is given.
    const q1 = "列出两块田本次用水，按东西顺序，并说说我的哪条记录相关";
    const a1 = await ask(env, a.token, aItem, q1);
    expect(a1.status).toBe(200);
    expect(a1.answer.read).toMatchObject({ rules: true, preference: false, notes: [{ id: aNote, title: "西田的记录" }] });
    let ctx = contextOf(asks(calls).at(-1));
    expect(ctx.item.content).toContain("东田用水 12 升，西田用水 9 升");
    expect(ctx.memory).toMatchObject({ rules: "用升给出差值", notes: [{ title: "西田的记录", excerpt: "上次西田为 7 升，试验代号青穗。" }] });
    // A, the follow-up: the first turn goes along from what the core kept, and so do the note and the rule it needs.
    const a2 = await ask(env, a.token, aItem, "第二块比上次多多少？沿用我习惯的单位");
    expect(a2.status).toBe(200);
    const second = asks(calls).at(-1);
    expect(second.request.messages.map((m: any) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(second.request.messages[0].content.at(-1)).toEqual({ type: "text", text: q1 });
    ctx = contextOf(second);
    expect(ctx.memory.rules).toBe("用升给出差值");
    expect(ctx.memory.notes[0].excerpt).toContain("7 升");
    // A keeps the second answer as a note.
    const aTurn = a2.json.turns[1].id;
    const aKept = (await act(env, a.token, aItem, aTurn, "keep", 1)).json.turns[1].note_id;
    expect(aKept).toMatch(/^note_/);

    // B reads a copy of the same text with nothing on record: two turns, and neither is sent A's code word or A's 7 litres.
    const before = asks(calls).length;
    const b1 = await ask(env, b.token, bItem, "两块相差多少");
    const b2 = await ask(env, b.token, bItem, "我上次记的西田用量呢");
    expect([b1.status, b2.status]).toEqual([200, 200]);
    for (const r of [b1, b2]) expect(r.answer.read).toMatchObject({ rules: false, preference: false, notes: [] });
    expect(asks(calls).slice(before)).toHaveLength(2);
    for (const c of asks(calls).slice(before)) {
      const sent = JSON.stringify(c.request);
      expect(sent).not.toContain("青穗");
      expect(sent).not.toContain("7 升");
      expect(sent).not.toContain("沿用我习惯的单位");
      expect(contextOf(c).memory).toEqual({ rules: "", preference: "", notes: [] });
      // What it is told to do about "what I recorded last time" when there is no record.
      expect(c.request.system).toContain("say that you have no record of it");
    }
    // B's follow-up carried B's first turn, not A's.
    expect(asks(calls).at(-1).request.messages[0].content.at(-1)).toEqual({ type: "text", text: "两块相差多少" });

    // Neither reads the other's conversation: each sees their own two turns on their own item, and 404 on the other's.
    expect((await thread(env, a.token, aItem)).json.turns.map((t: any) => t.question)).toEqual([q1, "第二块比上次多多少？沿用我习惯的单位"]);
    expect((await thread(env, b.token, bItem)).json.turns.map((t: any) => t.question)).toEqual(["两块相差多少", "我上次记的西田用量呢"]);
    const n = asks(calls).length;
    expect((await thread(env, b.token, aItem)).status).toBe(404);
    expect((await thread(env, a.token, bItem)).status).toBe(404);
    expect((await ask(env, b.token, aItem, "西田上次多少")).status).toBe(404);
    expect((await ask(env, a.token, bItem, "西田上次多少")).status).toBe(404);
    expect((await clear(env, b.token, aItem)).status).toBe(404);
    expect((await act(env, b.token, aItem, aTurn, "keep", 1)).status).toBe(404);
    // A's turn id on B's own item is not a turn of B's.
    expect((await act(env, b.token, bItem, aTurn, "keep", 1)).status).toBe(404);
    expect(asks(calls)).toHaveLength(n);
    // Neither reads the other's notes: the one A wrote and the one A kept from the conversation.
    for (const id of [aNote, aKept]) expect((await call(env, "GET", `/v1/notes/${id}`, { token: b.token })).status).toBe(404);
    expect((await call(env, "GET", "/v1/notes", { token: b.token })).json.notes).toEqual([]);
    expect((await call(env, "GET", `/v1/notes?item_id=${aItem}`, { token: b.token })).json.notes).toEqual([]);
    expect((await call(env, "GET", "/v1/notes", { token: a.token })).json.notes.map((x: any) => x.id).sort()).toEqual([aNote, aKept].sort());
    // The rows are each account's own.
    expect(await db(env, "SELECT user_id, item_id, COUNT(*) AS n FROM item_thread_turns GROUP BY user_id, item_id ORDER BY user_id")).toEqual(
      [{ user_id: a.userId, item_id: aItem, n: 2 }, { user_id: b.userId, item_id: bItem, n: 2 }].sort((x, y) => (x.user_id < y.user_id ? -1 : 1)),
    );
  });
});

describe("project#8 which notes go with a question (project#4: QA's 59/60 comparison, Project's ruling)", () => {
  const MARK = "THERMO-OLD-7";
  const LAUNDRY = "Wash the towels at sixty and hang them out.";
  /** Ann with one item about a thermometer; then what `before` keeps; then `n` newer notes about laundry, a second apart. */
  async function annWithLaundry(env: any, n: number, before: (ann: Session, id: string) => Promise<void> = async () => {}) {
    const ann = await signIn(env);
    const id = await saveText(env, ann.token, "Put the probe in ice water. A good thermometer reads zero there.", "Calibrating a kitchen thermometer");
    await runMinute(env);
    await before(ann, id);
    for (let i = 1; i <= n; i++) {
      advance(1000);
      await note(env, ann, `Laundry ${i}`, LAUNDRY);
    }
    return { ann, id };
  }
  /** What was sent to the model with the latest question: the notes in its context, and the whole request as text. */
  const sentWith = (calls: any[]) => {
    const c = asks(calls).at(-1);
    return { notes: contextOf(c).memory.notes as any[], text: JSON.stringify(c.request) };
  };

  it.each([59, 60, 150])("the one note kept from this item is in the sources and in what the model is given after %i newer notes about something else, and none of those is sent", async (n) => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    let own = "";
    const { ann, id } = await annWithLaundry(env, n, async (ann, id) => {
      own = await note(env, ann, "Thermometer check", `My probe read 1.5 degrees in ice water. ${MARK}`, id);
    });
    expect(await db(env, "SELECT COUNT(*) AS n FROM notes WHERE user_id = ?", ann.userId)).toEqual([{ n: n + 1 }]);

    const r = await ask(env, ann.token, id, "Does this apply to the thermometer I checked?");
    expect(r.status).toBe(200);
    // The sources the answer names: the item's own note, and nothing else.
    expect(r.answer.read.notes).toEqual([{ id: own, title: "Thermometer check" }]);
    // What the model was sent: that note, marked as kept from this item, with its text; not one note about laundry.
    const sent = sentWith(calls);
    expect(sent.notes).toEqual([{ title: "Thermometer check", kept_on: "2026-11-24", from_this_item: true, excerpt: `My probe read 1.5 degrees in ice water. ${MARK}` }]);
    expect(sent.text.split(MARK)).toHaveLength(2);
    expect(sent.text).not.toContain("Laundry");
    expect(sent.text).not.toContain("towels");
  });

  it("with only notes about something else, the model is given no note and the answer names none", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithLaundry(env, 61);

    const r = await ask(env, ann.token, id, "Does this apply to the thermometer I checked?");
    expect(r.status).toBe(200);
    expect(r.answer.read).toEqual({ analysis: true, deep_read: false, rules: false, preference: false, notes: [] });
    const c = asks(calls)[0];
    expect(contextOf(c).memory).toEqual({ rules: "", preference: "", notes: [] });
    expect(JSON.stringify(c.request)).not.toContain("Laundry");
    expect(JSON.stringify(c.request)).not.toContain("towels");
    // What it is told to do then: answer from the item alone, and make nothing up about the owner.
    expect(c.request.system).toContain('When "memory" is empty or holds nothing on the point, answer from the item alone.');
  });

  // The limit of the search by words is the one written at NOTES_SEARCHED_BY_WORDS in src/ask.ts. The item's own note is not under it.
  it.each([
    [59, true],
    [60, false],
  ])("looks for a note that only shares words with the question among the newest 60 notes that are not this item's: behind %i newer ones, found = %s", async (newer, found) => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    let own = "";
    let kettle = "";
    const { ann, id } = await annWithLaundry(env, newer, async (ann, id) => {
      own = await note(env, ann, "Thermometer check", `My probe read 1.5 degrees in ice water. ${MARK}`, id);
      advance(1000);
      kettle = await note(env, ann, "Office kettle", "The office kettle only boils: there is no way to set a temperature.");
    });

    const r = await ask(env, ann.token, id, "Could I check it with the office kettle I wrote about?");
    expect(r.status).toBe(200);
    expect(r.answer.read.notes.map((x: any) => x.id)).toEqual(found ? [own, kettle] : [own]);
    const sent = sentWith(calls);
    expect(sent.notes.map((x: any) => x.title)).toEqual(found ? ["Thermometer check", "Office kettle"] : ["Thermometer check"]);
    expect(sent.text.includes("only boils")).toBe(found);
    expect(sent.text).not.toContain("Laundry");
  });

  it("gives at most three notes kept from this item, the newest first, and eight notes in all", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const own: string[] = [];
    const probes: string[] = [];
    const { ann, id } = await annWithLaundry(env, 20, async (ann, id) => {
      for (let i = 1; i <= 4; i++) {
        own.push(await note(env, ann, `Reading ${i}`, "Ice water, zero.", id));
        advance(1000);
      }
      for (let i = 1; i <= 7; i++) {
        probes.push(await note(env, ann, `Probe ${i}`, "The probe drifts when the battery is low."));
        advance(1000);
      }
    });

    const r = await ask(env, ann.token, id, "Is the probe drifting?");
    expect(r.status).toBe(200);
    // Three of the item's four notes (the newest three), then five of the seven that share a word with the question
    // (the newest five: they share the same words). The twenty about laundry are not among them.
    expect(r.answer.read.notes.map((x: any) => x.id)).toEqual([own[3], own[2], own[1], ...probes.slice(-5).reverse()]);
    expect(sentWith(calls).notes.map((x: any) => x.from_this_item)).toEqual([true, true, true, false, false, false, false, false]);
  });

  it("counts a note kept from the same address as kept from this item, behind 61 newer notes; an item with no address has no such note", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    let same = "";
    const { ann, id } = await annWithLaundry(env, 61, async (ann) => {
      // A note kept earlier from another saving of the same page: it carries the address, not this item's id.
      same = await note(env, ann, "First reading", "Nothing odd.");
      await env.DB.prepare("UPDATE notes SET item_url = ? WHERE id = ?").bind("https://example.com/thermometer", same).run();
    });
    // The item has no address: the note with an address is not this item's, and it shares no word with the question.
    let r = await ask(env, ann.token, id, "Anything else?");
    expect(r.answer.read.notes).toEqual([]);
    expect(sentWith(calls).notes).toEqual([]);

    await env.DB.prepare("UPDATE items SET url = ? WHERE id = ?").bind("https://example.com/thermometer", id).run();
    r = await ask(env, ann.token, id, "Anything else?");
    expect(r.answer.read.notes).toEqual([{ id: same, title: "First reading" }]);
    expect(sentWith(calls).notes).toEqual([{ title: "First reading", kept_on: "2026-11-24", from_this_item: true, excerpt: "Nothing odd." }]);
  });
});

describe("project#8 the words a note is matched by", () => {
  it("takes Latin words of three letters or more and pairs of Chinese characters, without the common ones", () => {
    expect(termsOf("Does this apply to the office kettle?")).toEqual(["apply", "office", "kettle"]);
    expect(termsOf("这个结论适用于小团队吗")).toEqual(["个结", "论适", "用于", "于小", "小团", "团队", "队吗"]);
    expect(termsOf("?? 12 a")).toEqual([]);
  });
});
