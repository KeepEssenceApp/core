// project#4: the conversation a user has about one item with one assistant that answers in the product, kept with
// the item (getItemThread, sendItemThreadQuestion, clearItemThread, updateItemThreadTurn), and the assistants the
// user makes for it (createAssistant). The model is a stand-in; every text is made up.
import { describe, expect, it } from "vitest";
import { advance, DAY, MINUTE } from "../src/clock";
import { expireItems, runMinute } from "../src/cron";
import { conversationOf } from "../src/services/thread";
import { builtinModel, call, connectAssistant, connectDevice, db, idem, LLM, makeEnv, modelStub, saveText, signIn, type Outbound, type Session } from "./helpers";

/** Both kinds of answerer say this in their first sentence; the three built-in jobs do not. */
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
const thread = (env: any, token: string, id: string, assistant?: string) => call(env, "GET", `/v1/items/${id}/thread${assistant ? `?assistant=${assistant}` : ""}`, { token });
const send = (env: any, token: string, id: string, body: Record<string, unknown>) => call(env, "POST", `/v1/items/${id}/thread`, { token, body });
const act = (env: any, token: string, id: string, turn: string, action: string, attempt = 1) => call(env, "POST", `/v1/items/${id}/thread/${turn}`, { token, body: { action, attempt } });
const make = (env: any, token: string, name: string, instructions: string) => call(env, "POST", "/v1/assistants", { token, body: { name, instructions } });
const turnRows = (env: any) => db(env, "SELECT user_id, item_id, assistant_id, id, status, attempt FROM item_thread_turns ORDER BY seq");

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

describe("project#4 a conversation about an item, kept with the item", () => {
  it("records a question with its answer; the next one carries the earlier turn; another device of the account reads the same", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).json.can_chat).toBe(true);

    // Before anything was asked: the built-in assistant, no turns, and a question can be asked.
    const empty = await thread(env, ann.token, id);
    expect(empty.status).toBe(200);
    expect(empty.json).toEqual({
      title: "Brewing green tea", site: null, url: null,
      assistant: { id: await workerOf(env, ann), name: "Built-in assistant" },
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
    expect(await db(env, "SELECT kind, calls, items, self_reported FROM usage_records WHERE kind = 'ask'")).toHaveLength(3);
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

  it("the same question under the same id is one turn and one call; a moved-on conversation and a second question while one waits are refused", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    const body = { turn_id: tid(1), after: null, question: "one" };
    expect((await send(env, ann.token, id, body)).status).toBe(200);
    const again = await send(env, ann.token, id, body);
    expect(again.status).toBe(200);
    expect(again.json.turns).toHaveLength(1);
    expect(asks(calls)).toHaveLength(1);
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
    expect((await send(env, ann.token, id, { turn_id: tid(9), after: null, question: "   " })).status).toBe(400);
  });

  it("gives the owner's rules and notes with a question of a kept conversation, as with a single question", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { rules: "I only drink leaf tea." } });
    const noteId = (await call(env, "POST", "/v1/notes", { token: ann.token, body: { title: "Tea notes", body: "Two minutes was right for sencha.", item_id: id }, idem: idem() })).json.id;
    const r = await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "Does this fit what I drink?" });
    expect(r.json.turns[0].answer.read).toEqual({ analysis: true, deep_read: false, rules: true, preference: false, notes: [{ id: noteId, title: "Tea notes" }] });
    const memory = contextOf(asks(calls)[0]).memory;
    expect(memory.rules).toBe("I only drink leaf tea.");
    expect(memory.notes).toEqual([expect.objectContaining({ title: "Tea notes", from_this_item: true, excerpt: "Two minutes was right for sencha." })]);
  });

  it("never reads or writes another user's conversation, and sends nothing of theirs to the model", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { rules: "ANN-ONLY-RULE about silver herons." } });
    await call(env, "POST", "/v1/notes", { token: ann.token, body: { title: "ANN-ONLY-NOTE", body: "Green tea and silver herons.", item_id: id }, idem: idem() });
    await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "ANN-ONLY-QUESTION about green tea?" });
    const annMade = (await make(env, ann.token, "Ann's own", "ANN-ONLY-INSTRUCTIONS")).json.id;

    const bob = await signIn(env, "bob@example.com");
    // Ann's item is not Bob's: reading, asking, starting anew and acting on a turn are all 404, and nothing is asked.
    const before = asks(calls).length;
    expect((await thread(env, bob.token, id)).status).toBe(404);
    expect((await send(env, bob.token, id, { turn_id: tid(2), after: tid(1), question: "q" })).status).toBe(404);
    expect((await call(env, "DELETE", `/v1/items/${id}/thread?assistant=${await workerOf(env, ann)}`, { token: bob.token })).status).toBe(404);
    for (const action of ["retry", "stop", "keep"]) expect((await act(env, bob.token, id, tid(1), action)).status).toBe(404);
    expect(asks(calls)).toHaveLength(before);
    expect((await turnRows(env)).map((r) => [r.user_id, r.id, r.status])).toEqual([[ann.userId, tid(1), "answered"]]);

    // Bob saves the same text: his own item, his own empty conversation, and the model gets nothing of Ann's.
    const bobItem = await saveText(env, bob.token, TEA, "Brewing green tea");
    await runMinute(env);
    expect((await thread(env, bob.token, bobItem)).json.turns).toEqual([]);
    // Ann's assistants are not Bob's to ask: neither her built-in one nor the one she made.
    expect((await send(env, bob.token, bobItem, { turn_id: tid(3), after: null, question: "q", assistant: await workerOf(env, ann) })).status).toBe(404);
    expect((await send(env, bob.token, bobItem, { turn_id: tid(3), after: null, question: "q", assistant: annMade })).status).toBe(404);
    expect((await thread(env, bob.token, bobItem, annMade)).status).toBe(404);
    const r = await send(env, bob.token, bobItem, { turn_id: tid(3), after: null, question: "What about green tea and silver herons?" });
    expect(r.status).toBe(200);
    const sent = JSON.stringify(asks(calls).at(-1).request);
    expect(sent).not.toContain("ANN-ONLY");
    expect(contextOf(asks(calls).at(-1)).memory).toEqual({ rules: "", preference: "", notes: [] });
    expect(r.json.turns[0].answer.assistant.id).toBe(await workerOf(env, bob));
    // Each account's turns are its own rows.
    expect((await turnRows(env)).map((r) => [r.user_id, r.id])).toEqual([[ann.userId, tid(1)], [bob.userId, tid(3)]]);
    // The read function other jobs of the core use is bound to the user as well.
    expect(await conversationOf(env, bob.userId, id)).toBeNull();
    expect(await conversationOf(env, ann.userId, bobItem)).toBeNull();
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
    expect(failed.json.turns).toEqual([{ id: tid(1), question: "q", attempt: 1, status: "failed", answer: null, failure: "The built-in assistant did not answer this time. Ask again.", note_id: null }]);
    expect(await db(env, "SELECT n FROM daily_caps WHERE kind = 'ask'")).toEqual([]);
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
      return Response.json({ id: "msg", type: "message", role: "assistant", model: "m", stop_reason: "end_turn", content: [{ type: "text", text: "A late answer." }], usage: { input_tokens: 10, output_tokens: 5 } });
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
    expect(late.json.turns[0]).toMatchObject({ status: "failed", failure: "No reply arrived. You can retry.", answer: null });
    expect((await act(env, ann.token, id, tid(1), "retry", 1)).json.turns[0]).toMatchObject({ status: "answered", attempt: 2 });
  });

  it("keeps an answer as a note of the item, signed by who answered, once", async () => {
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

  it("starting a new conversation deletes this one and nothing else; the kept note stays", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    const worker = await workerOf(env, ann);
    const madeId = (await make(env, ann.token, "Skeptic", "Doubt every claim.")).json.id;
    const other = await saveText(env, ann.token, "Oolong sits between green and black tea.", "Oolong");
    await runMinute(env);
    await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "one" });
    await act(env, ann.token, id, tid(1), "keep", 1);
    await send(env, ann.token, id, { turn_id: tid(2), after: null, question: "to the skeptic", assistant: madeId });
    await send(env, ann.token, other, { turn_id: tid(3), after: null, question: "on the other item" });

    // The assistant has to be named: there is no "all of them".
    expect((await call(env, "DELETE", `/v1/items/${id}/thread`, { token: ann.token })).status).toBe(400);
    const cleared = await call(env, "DELETE", `/v1/items/${id}/thread?assistant=${worker}`, { token: ann.token });
    expect(cleared.status).toBe(200);
    expect(cleared.json).toMatchObject({ assistant: { id: worker }, turns: [] });
    expect((await turnRows(env)).map((r) => [r.item_id, r.assistant_id, r.id])).toEqual([[id, madeId, tid(2)], [other, worker, tid(3)]]);
    expect(await db(env, "SELECT COUNT(*) AS n FROM notes")).toEqual([{ n: 1 }]);
    // The new conversation starts from nothing: no earlier turn goes to the model.
    await send(env, ann.token, id, { turn_id: tid(4), after: null, question: "fresh" });
    expect(asks(calls).at(-1).request.messages).toHaveLength(1);
  });

  it("goes with the item: deleted by the user, or expired; it is not in the account's export", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    const second = await saveText(env, ann.token, "Oolong sits between green and black tea.", "Oolong");
    await runMinute(env);
    await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "on the first" });
    await send(env, ann.token, second, { turn_id: tid(2), after: null, question: "on the second" });

    // Not in the account's export (whether it should be is not decided), and not in what an assistant can look up.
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
  });

  it("says why no question can be asked: nothing to go on, or no model; with an analysis alone the conversation goes on from the analysis", async () => {
    const calls: any[] = [];
    const bare = makeEnv({ OUTBOUND: model(calls) });
    const ann = await signIn(bare);
    const id = await saveText(bare, ann.token, TEA, "Brewing green tea");
    // No model: there is text to read, so the item can be talked about, but nobody can answer now.
    expect((await call(bare, "GET", `/v1/items/${id}`, { token: ann.token })).json.can_chat).toBe(true);
    expect((await thread(bare, ann.token, id)).json.unavailable).toBe("assistant");
    const none = await send(bare, ann.token, id, { turn_id: tid(1), after: null, question: "q" });
    expect(none.status).toBe(409);
    expect(none.json.error.message).toBe("No assistant can answer right now. Try again later.");

    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    // Not analysed yet and nothing readable: nothing to go on.
    await env.DB.prepare("UPDATE items SET content_unavailable = 1, body = NULL WHERE id = ?").bind(id).run();
    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).json.can_chat).toBe(false);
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
    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).json.can_chat).toBe(true);
    const view = await thread(env, ann.token, id);
    expect(view.json).toMatchObject({ unavailable: null, original_available: false });
    const r = await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "What is this about?" });
    expect(r.json.turns[0].status).toBe("answered");
    const ctx = contextOf(asks(calls)[0]);
    expect(ctx.item).toMatchObject({ original_available: false, content: "" });
    expect(ctx.analysis.summary).toBe("About tea");
    expect(asks(calls)[0].request.system).toContain('If "original_available" is false you were given no text of the item');
  });

  it("stops at the day's limit before anything is recorded, and at ten questions a minute from one device", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, ASK_PER_USER_PER_DAY: "2", OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    expect((await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "one" })).json.turns[0].answer.left_today).toBe(1);
    // The day's count is shared with the single questions of askAboutItem.
    expect((await call(env, "POST", `/v1/items/${id}/ask`, { token: ann.token, body: { question: "two" } })).json.left_today).toBe(0);
    const third = await send(env, ann.token, id, { turn_id: tid(3), after: tid(1), question: "three" });
    expect(third.status).toBe(429);
    expect(third.json.error).toEqual({ code: "rate_limited", message: "Today's 2 questions are used up. Ask again tomorrow." });
    expect(Number(third.headers.get("retry-after"))).toBe(12 * 3600);
    expect((await turnRows(env)).map((r) => r.id)).toEqual([tid(1)]);
    expect(asks(calls)).toHaveLength(2);
    advance(DAY);
    expect((await send(env, ann.token, id, { turn_id: tid(3), after: tid(1), question: "three" })).status).toBe(200);

    const fast = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann: cy, id: item } = await annWithItem(fast, "cy@example.com");
    for (let i = 1; i <= 10; i++) expect((await send(fast, cy.token, item, { turn_id: tid(i), after: i === 1 ? null : tid(i - 1), question: `q${i}` })).status).toBe(200);
    const eleventh = await send(fast, cy.token, item, { turn_id: tid(11), after: tid(10), question: "q11" });
    expect(eleventh.status).toBe(429);
    expect((await thread(fast, cy.token, item)).json.turns).toHaveLength(10);
  });

  it("conversationOf reads the answered turns of one conversation back, for the owner only", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    const worker = await workerOf(env, ann);
    expect(await conversationOf(env, ann.userId, id)).toBeNull();
    await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "one" });
    await send(env, ann.token, id, { turn_id: tid(2), after: tid(1), question: "two" });
    await db(env, "UPDATE item_thread_turns SET status = 'failed', answer = NULL WHERE id = ?", tid(2));
    const madeId = (await make(env, ann.token, "Skeptic", "Doubt every claim.")).json.id;
    expect(await conversationOf(env, ann.userId, id)).toEqual({
      assistant: { id: worker, name: "Built-in assistant" },
      turns: [{ role: "user", text: "one" }, { role: "assistant", text: 'Answer 1: the text says "cooler water".' }],
    });
    // Named: that assistant's conversation, or null when it has none. Unnamed: the one asked last.
    expect(await conversationOf(env, ann.userId, id, madeId)).toBeNull();
    await send(env, ann.token, id, { turn_id: tid(3), after: null, question: "to the skeptic", assistant: madeId });
    expect((await conversationOf(env, ann.userId, id))?.assistant).toEqual({ id: madeId, name: "Skeptic" });
    expect((await conversationOf(env, ann.userId, id, worker))?.turns).toHaveLength(2);
    expect(await conversationOf(env, ann.userId, id, "ast_nobody")).toBeNull();
    // With a number, the latest that many answered questions, still oldest first.
    await db(env, "UPDATE item_thread_turns SET status = 'answered', answer = ? WHERE id = ?", JSON.stringify({ answer: "Second answer." }), tid(2));
    expect((await conversationOf(env, ann.userId, id, worker))?.turns.map((t) => t.text)).toEqual(["one", 'Answer 1: the text says "cooler water".', "two", "Second answer."]);
    expect((await conversationOf(env, ann.userId, id, worker, 1))?.turns).toEqual([{ role: "user", text: "two" }, { role: "assistant", text: "Second answer." }]);
    expect((await conversationOf(env, ann.userId, id, worker, 5))?.turns).toHaveLength(4);
    expect(await conversationOf(env, "usr_nobody", id)).toBeNull();
    expect(await conversationOf(env, ann.userId, "itm_nothing")).toBeNull();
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
    expect(await conversationOf(env, ann.userId, id)).toEqual({ assistant: expect.anything(), turns: [{ role: "user", text: "another" }, { role: "assistant", text: "Answer with 1 message(s)." }] });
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
      const cleared = await call(env, "DELETE", `/v1/items/${id}/thread?assistant=${await workerOf(env, ann)}`, { token: ann.token });
      expect(cleared.json.turns).toEqual([]);
      return Response.json({ id: "msg", type: "message", role: "assistant", model: "m", stop_reason: "end_turn", content: [{ type: "text", text: "A late answer." }], usage: { input_tokens: 10, output_tokens: 5 } });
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
    expect(Object.keys(rows[0]).sort()).toEqual(["answer", "assistant_id", "attempt", "created_at", "deadline", "failure", "id", "item_id", "note_id", "question", "seq", "status", "user_id"]);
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

describe("project#4 a custom assistant in a kept conversation", () => {
  it("answers with the owner's instructions, under its own name, in its own conversation; the built-in assistant's stays apart", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls, (req) => (req.system.includes("Skeptic") ? "I doubt it." : "It says so.")) });
    const { ann, id } = await annWithItem(env);
    const worker = await workerOf(env, ann);
    const madeId = (await make(env, ann.token, "Skeptic", "Doubt every claim. Answer in three lines.")).json.id;

    await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "Is two minutes right?" });
    const r = await send(env, ann.token, id, { turn_id: tid(2), after: null, question: "Is two minutes right?", assistant: madeId });
    expect(r.status).toBe(200);
    expect(r.json.assistant).toEqual({ id: madeId, name: "Skeptic" });
    expect(r.json.turns).toEqual([expect.objectContaining({ id: tid(2), status: "answered", answer: expect.objectContaining({ answer: "I doubt it.", assistant: { id: madeId, name: "Skeptic" } }) })]);
    const c = asks(calls).at(-1);
    // The same model and the same reading as the built-in assistant; the owner's instructions are in the system text, marked as theirs.
    expect(c.request.model).toBe("claude-sonnet-5-5");
    expect(c.request.system.startsWith('You are "Skeptic", an assistant the owner made for themselves in a reading app.')).toBe(true);
    expect(c.request.system).toContain("<owner_instructions>\nDoubt every claim. Answer in three lines.\n</owner_instructions>");
    expect(c.request.system).toContain("wherever they do not go against the numbered rules below");
    expect(c.request.messages).toHaveLength(1);
    expect(contextOf(c).item.content).toContain("Steep it for two minutes");
    // The built-in assistant is not given them.
    expect(asks(calls)[0].request.system).not.toContain("owner_instructions");

    // Two conversations about the same item, one per assistant. Without a name, the one asked last.
    expect((await thread(env, ann.token, id)).json.assistant.id).toBe(madeId);
    expect((await thread(env, ann.token, id, worker)).json.turns.map((t: any) => t.id)).toEqual([tid(1)]);
    expect((await thread(env, ann.token, id, madeId)).json.turns.map((t: any) => t.id)).toEqual([tid(2)]);
    // The next question to the made assistant carries only its own earlier turn.
    await send(env, ann.token, id, { turn_id: tid(3), after: tid(2), question: "Why?", assistant: madeId });
    expect(asks(calls).at(-1).request.messages[1].content).toBe("I doubt it.");
    // Usage is on record under the assistant that answered; the day's count is the account's.
    expect((await db(env, "SELECT assistant_id FROM usage_records WHERE kind = 'ask' ORDER BY created_at, id")).map((u) => u.assistant_id).sort()).toEqual([madeId, madeId, worker].sort());
    expect(await db(env, "SELECT n FROM daily_caps WHERE kind = 'ask'")).toEqual([{ n: 3 }]);
    // A kept answer is signed by the made assistant.
    const noteId = (await act(env, ann.token, id, tid(2), "keep", 1)).json.turns[0].note_id;
    expect(await db(env, "SELECT assistant_id, assistant_name FROM notes WHERE id = ?", noteId)).toEqual([{ assistant_id: madeId, assistant_name: "Skeptic" }]);
    // New instructions apply from the next question on.
    await call(env, "PATCH", `/v1/assistants/${madeId}`, { token: ann.token, body: { instructions: "Now be Skeptic and brief." } });
    await send(env, ann.token, id, { turn_id: tid(4), after: tid(3), question: "Again?", assistant: madeId });
    expect(asks(calls).at(-1).request.system).toContain("<owner_instructions>\nNow be Skeptic and brief.\n</owner_instructions>");
  });

  it("removing a made assistant deletes its conversations; the note kept from them stays, and it can no longer be asked", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    const worker = await workerOf(env, ann);
    const madeId = (await make(env, ann.token, "Skeptic", "Doubt every claim.")).json.id;
    await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "to the built-in one" });
    await send(env, ann.token, id, { turn_id: tid(2), after: null, question: "to the skeptic", assistant: madeId });
    const noteId = (await act(env, ann.token, id, tid(2), "keep", 1)).json.turns[0].note_id;

    expect((await call(env, "DELETE", `/v1/assistants/${madeId}`, { token: ann.token })).status).toBe(204);
    expect((await turnRows(env)).map((r) => [r.assistant_id, r.id])).toEqual([[worker, tid(1)]]);
    expect((await call(env, "GET", `/v1/notes/${noteId}`, { token: ann.token })).json.assistant.name).toBe("Skeptic");
    expect((await call(env, "GET", "/v1/assistants", { token: ann.token })).json.assistants.map((a: any) => a.name)).toEqual(["Built-in assistant"]);
    // Asked for by name it is gone; unnamed, the conversation is the built-in assistant's again.
    expect((await thread(env, ann.token, id, madeId)).status).toBe(404);
    expect((await send(env, ann.token, id, { turn_id: tid(3), after: null, question: "q", assistant: madeId })).status).toBe(404);
    expect((await thread(env, ann.token, id)).json.assistant.id).toBe(worker);
    // The built-in assistant still cannot be removed, and a connected assistant cannot be asked in the product.
    expect((await call(env, "DELETE", `/v1/assistants/${worker}`, { token: ann.token })).status).toBe(409);
    const helper = await connectAssistant(env, ann, { name: "Helper" });
    expect((await send(env, ann.token, id, { turn_id: tid(3), after: tid(1), question: "q", assistant: helper.assistantId })).status).toBe(404);
  });
});
