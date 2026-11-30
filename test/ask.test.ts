// K27: the user asks the built-in assistant about one item (askAboutItem). The model is a stand-in; every text is made up.
import { describe, expect, it } from "vitest";
import { advance, DAY, MINUTE } from "../src/clock";
import { runMinute } from "../src/cron";
import { termsOf } from "../src/ask";
import { builtinModel, call, connectDevice, db, idem, LLM, makeEnv, modelStub, saveText, signIn, signInMine, type Outbound, type Session } from "./helpers";

const ASK_SYSTEM = "You are the owner's built-in assistant";

/** The stand-in model: the three built-in jobs as everywhere else, and `answer` for a question about an item. */
function model(calls: any[], answer: (request: any) => unknown = () => "The text says: \"cooler water\"."): Outbound {
  const jobs = builtinModel(calls);
  const asked = modelStub(answer, calls);
  return (url, init) => (String(init?.body).includes(ASK_SYSTEM) ? asked(url, init) : jobs(url, init));
}

const asks = (calls: any[]) => calls.filter((c) => c.request.system.startsWith(ASK_SYSTEM));
/** The context the model was given with a question: the JSON of the first text block of the first message. */
const contextOf = (c: any) => JSON.parse(c.request.messages[0].content.find((b: any) => b.type === "text").text).context;
const ask = (env: any, token: string | null, id: string, body: unknown) => call(env, "POST", `/v1/items/${id}/ask`, { token, body });
const note = async (env: any, s: Session, title: string, body: string, itemId?: string) => {
  const r = await call(env, "POST", "/v1/notes", { token: s.token, body: { title, body, ...(itemId ? { item_id: itemId } : {}) }, idem: idem() });
  if (r.status !== 201) throw new Error("note failed " + r.text);
  return r.json.id as string;
};

/** Ann with one analysed item about tea. */
async function annWithItem(env: any, text = "Green tea likes cooler water. Steep it for two minutes. This holds for leaf tea, not for tea bags.") {
  const ann = await signIn(env);
  const id = await saveText(env, ann.token, text, "Brewing green tea");
  await runMinute(env);
  return { ann, id };
}

describe("K27 ask the built-in assistant about an item", () => {
  it("answers from the item and its analysis, signed by the built-in assistant, and says what it was given", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).json.can_ask).toBe(true);

    const r = await ask(env, ann.token, id, { question: "Which passage is the two-minute advice based on?" });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({
      answer: 'The text says: "cooler water".',
      assistant: { id: expect.any(String), name: "Built-in assistant" },
      read: { analysis: true, deep_read: false, rules: false, preference: false, notes: [] },
      left_today: 49,
    });
    const [c] = asks(calls);
    // The same model as the analysis (the worker's), one question, the item's own text and its analysis.
    expect(c.request.model).toBe("claude-sonnet-5-5");
    expect(c.request.messages).toHaveLength(1);
    const ctx = contextOf(c);
    expect(ctx.item).toMatchObject({ kind: "text", title: "Brewing green tea", content: expect.stringContaining("Steep it for two minutes") });
    expect(ctx.analysis).toMatchObject({ summary: "About: Brewing green tea", verdict: "worth_deep_dive" });
    // With nothing of the owner's to go by, the memory is empty and the model is told not to make any up.
    expect(ctx.memory).toEqual({ rules: "", preference: "", notes: [] });
    expect(c.request.system).toContain("Never make up anything about the owner");
    expect(c.request.messages[0].content.at(-1)).toEqual({ type: "text", text: "Which passage is the two-minute advice based on?" });
  });

  it("records the usage under the built-in assistant, measured by the core, and counts the question", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    await ask(env, ann.token, id, { question: "What is this about?" });
    const rows = await db(env, "SELECT kind, model, input_tokens, output_tokens, calls, items, self_reported, claim_id FROM usage_records WHERE user_id = ? AND kind = 'ask'", ann.userId);
    expect(rows).toEqual([{ kind: "ask", model: "claude-sonnet-5-5", input_tokens: 120, output_tokens: 40, calls: 1, items: 0, self_reported: 0, claim_id: null }]);
    expect(await db(env, "SELECT n FROM daily_caps WHERE user_id = ? AND kind = 'ask'", ann.userId)).toEqual([{ n: 1 }]);
    // It shows where the user sees usage: with the analysis, two calls of the built-in assistant, none self-reported.
    const usage = (await call(env, "GET", "/v1/usage", { token: ann.token })).json.assistants;
    expect(usage.find((u: any) => u.name === "Built-in assistant")).toMatchObject({ calls: 2, input_tokens: 240, output_tokens: 80, items: 1, self_reported: false });
  });

  it("gives the assistant the owner's rules and notes: the item's own note first, then the ones that bear on the question", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    await call(env, "PATCH", "/v1/settings", { token: ann.token, body: { rules: "I only care about what I can do in a small office kitchen." } });
    const own = await note(env, ann, "Tea notes", "Cooler water worked for the sencha.", id);
    advance(MINUTE);
    const office = await note(env, ann, "Office kettle", "The office kettle only boils: there is no way to set a temperature.");
    advance(MINUTE);
    const other = await note(env, ann, "Bicycle chain", "Oil it every month.");

    const r = await ask(env, ann.token, id, { question: "Does this apply to the office kettle I wrote about?" });
    expect(r.status).toBe(200);
    expect(r.json.read).toMatchObject({ rules: true, preference: false });
    // The item's own note, then the one that shares words with the question. The one about something else is not given.
    expect(r.json.read.notes.map((n: any) => n.id)).toEqual([own, office]);
    expect(r.json.read.notes.map((n: any) => n.id)).not.toContain(other);
    const memory = contextOf(asks(calls)[0]).memory;
    expect(memory.rules).toBe("I only care about what I can do in a small office kitchen.");
    expect(memory.notes[0]).toMatchObject({ title: "Tea notes", from_this_item: true, excerpt: "Cooler water worked for the sencha." });
    expect(memory.notes[1]).toMatchObject({ title: "Office kettle", from_this_item: false, kept_on: "2026-11-24" });
    expect(memory.notes).toHaveLength(2);
    expect(JSON.stringify(memory)).not.toContain("Bicycle");
    // A note is named by its title and is never shown its id.
    expect(JSON.stringify(memory)).not.toContain(office);
  });

  it("gives the preference note when the account has one, and nothing when it has none", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    await env.DB.prepare("UPDATE users SET preference = ? WHERE id = ?").bind("Prefers practical advice over history.", ann.userId).run();
    const r = await ask(env, ann.token, id, { question: "Is this practical?" });
    expect(r.json.read.preference).toBe(true);
    expect(contextOf(asks(calls)[0]).memory.preference).toBe("Prefers practical advice over history.");
  });

  it("never reads another user's item, rules, preference or notes", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    const bob = await signIn(env, "bob@example.com");
    const bobItem = await saveText(env, bob.token, "ZEBRAQUARTZ green tea and cooler water, the same words as Ann's item.", "Brewing green tea");
    await runMinute(env);
    await call(env, "PATCH", "/v1/settings", { token: bob.token, body: { rules: "ZEBRAQUARTZ rules about green tea" } });
    await env.DB.prepare("UPDATE users SET preference = ? WHERE id = ?").bind("ZEBRAQUARTZ preference", bob.userId).run();
    await note(env, bob, "ZEBRAQUARTZ green tea note", "Green tea, cooler water, brewing: every word of Ann's question.", bobItem);

    // Ann cannot ask about Bob's item: it does not exist for her, and the model is not asked.
    const before = asks(calls).length;
    const refused = await ask(env, ann.token, bobItem, { question: "What does it say?" });
    expect(refused.status).toBe(404);
    expect(asks(calls)).toHaveLength(before);

    // Ann asks about her own item with the very words of Bob's note: nothing of Bob's reaches the model or the answer.
    const r = await ask(env, ann.token, id, { question: "What about brewing green tea with cooler water?" });
    expect(r.status).toBe(200);
    expect(r.json.read).toEqual({ analysis: true, deep_read: false, rules: false, preference: false, notes: [] });
    const sent = JSON.stringify(asks(calls).at(-1).request);
    expect(sent).not.toContain("ZEBRAQUARTZ");
    // And Bob, asking about his, gets his own.
    const mine = await ask(env, bob.token, bobItem, { question: "What about brewing green tea?" });
    expect(mine.json.read).toMatchObject({ rules: true, preference: true, notes: [{ title: "ZEBRAQUARTZ green tea note" }] });
    // Each account's count is its own.
    expect(await db(env, "SELECT user_id, n FROM daily_caps WHERE kind = 'ask' ORDER BY user_id")).toEqual(
      [ann.userId, bob.userId].sort().map((user_id) => ({ user_id, n: 1 })),
    );
  });

  it("carries the earlier turns the client sends, with the context on the first question, and keeps none of it", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls, (req) => (req.messages.length === 1 ? "PLUMFIRST: it rests on the second sentence." : "PLUMSECOND: only for leaf tea.")) });
    const { ann, id } = await annWithItem(env);
    const first = await ask(env, ann.token, id, { question: "QUINCEONE which passage is the advice based on?" });
    const second = await ask(env, ann.token, id, {
      question: "QUINCETWO does it apply to tea bags?",
      history: [
        { role: "user", text: "QUINCEONE which passage is the advice based on?" },
        { role: "assistant", text: first.json.answer },
      ],
    });
    expect(second.json.answer).toBe("PLUMSECOND: only for leaf tea.");
    expect(second.json.left_today).toBe(48);
    const m = asks(calls).at(-1).request.messages;
    expect(m.map((x: any) => x.role)).toEqual(["user", "assistant", "user"]);
    expect(contextOf(asks(calls).at(-1)).item.content).toContain("not for tea bags");
    expect(m[0].content.at(-1).text).toBe("QUINCEONE which passage is the advice based on?");
    expect(m[1].content).toBe("PLUMFIRST: it rests on the second sentence.");
    expect(m[2].content).toBe("QUINCETWO does it apply to tea bags?");

    // The core keeps no conversation (rule D6): neither a question nor an answer is in any table.
    const tables = (await db(env, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'd1_%'")).map((t) => t.name as string);
    expect(tables.length).toBeGreaterThan(20);
    for (const table of tables) {
      const dump = JSON.stringify(await db(env, `SELECT * FROM "${table}"`));
      for (const word of ["QUINCEONE", "QUINCETWO", "PLUMFIRST", "PLUMSECOND"]) expect(dump, `${table} holds ${word}`).not.toContain(word);
    }
  });

  it("refuses turns that are not a conversation, and what is too long", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    const turn = (role: string, text = "x") => ({ role, text });
    const bad = [
      { question: "" },
      { question: "q".repeat(2001) },
      { question: "q", history: [turn("assistant")] },
      { question: "q", history: [turn("user")] },
      { question: "q", history: [turn("user"), turn("user")] },
      { question: "q", history: Array.from({ length: 22 }, (_, i) => turn(i % 2 ? "assistant" : "user")) },
      { question: "q", history: [turn("user"), turn("assistant", "a".repeat(8001))] },
      { question: "q", history: [turn("user"), turn("system")] },
      { question: "q", item_id: "itm_other" },
    ];
    for (const body of bad) expect((await ask(env, ann.token, id, body)).status, JSON.stringify(body).slice(0, 80)).toBe(400);
    expect(asks(calls)).toHaveLength(0);
    expect(await db(env, "SELECT n FROM daily_caps WHERE kind = 'ask'")).toEqual([]);
    // Twenty earlier turns are the most that is taken.
    const ok = await ask(env, ann.token, id, { question: "q", history: Array.from({ length: 20 }, (_, i) => turn(i % 2 ? "assistant" : "user")) });
    expect(ok.status).toBe(200);
    expect(asks(calls)[0].request.messages).toHaveLength(21);
  });

  it("needs a device that may read", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    expect((await ask(env, null, id, { question: "q" })).status).toBe(401);
    const saver = await connectDevice(env, ann, "save");
    expect((await ask(env, saver.token, id, { question: "q" })).status).toBe(403);
    const reader = await connectDevice(env, ann, "read");
    expect((await ask(env, reader.token, id, { question: "q" })).status).toBe(200);
    expect(asks(calls)).toHaveLength(1);
  });

  it("stops at the day's limit, says so with when to come back, and starts again the next day", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, ASK_PER_USER_PER_DAY: "2", OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    expect((await ask(env, ann.token, id, { question: "one" })).json.left_today).toBe(1);
    expect((await ask(env, ann.token, id, { question: "two" })).json.left_today).toBe(0);
    const third = await ask(env, ann.token, id, { question: "three" });
    expect(third.status).toBe(429);
    expect(third.json.error).toEqual({ code: "rate_limited", message: "Today's 2 questions are used up. Ask again tomorrow." });
    // 12:00 in Shanghai: midnight is twelve hours away.
    expect(Number(third.headers.get("retry-after"))).toBe(12 * 3600);
    expect(asks(calls)).toHaveLength(2);
    advance(DAY);
    expect((await ask(env, ann.token, id, { question: "four" })).status).toBe(200);
  });

  it("lets one device ask ten times a minute", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    for (let i = 0; i < 10; i++) expect((await ask(env, ann.token, id, { question: `q${i}` })).status).toBe(200);
    const next = await ask(env, ann.token, id, { question: "q10" });
    expect(next.status).toBe(429);
    expect(Number(next.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(asks(calls)).toHaveLength(10);
  });

  it("says one sentence when the model gives no answer, and does not count the question", async () => {
    const calls: any[] = [];
    let mode: "down" | "refusal" = "down";
    const jobs = builtinModel(calls);
    const outbound: Outbound = async (url, init) => {
      if (!String(init?.body).includes(ASK_SYSTEM)) return jobs(url, init);
      calls.push({ url, request: JSON.parse(String(init?.body)) });
      if (mode === "down") return new Response("upstream", { status: 502 });
      return Response.json({ type: "message", role: "assistant", model: "claude-sonnet-5-5", stop_reason: "refusal", content: [], usage: { input_tokens: 300, output_tokens: 2 } });
    };
    const env = makeEnv({ ...LLM, OUTBOUND: outbound });
    const { ann, id } = await annWithItem(env);
    const down = await ask(env, ann.token, id, { question: "q" });
    expect(down.status).toBe(500);
    expect(down.json.error).toEqual({ code: "server_error", message: "The built-in assistant did not answer this time. Ask again." });
    expect(await db(env, "SELECT 1 FROM usage_records WHERE kind = 'ask'")).toEqual([]);
    // An answer that was paid for and cannot be used is on record; it is not counted as a question either.
    mode = "refusal";
    expect((await ask(env, ann.token, id, { question: "q" })).status).toBe(500);
    expect(await db(env, "SELECT input_tokens, output_tokens, calls, items FROM usage_records WHERE kind = 'ask'")).toEqual([{ input_tokens: 300, output_tokens: 2, calls: 1, items: 0 }]);
    expect(await db(env, "SELECT n FROM daily_caps WHERE kind = 'ask'")).toEqual([]);
  });

  it("cannot be asked without a model, or about an item with nothing to read; the item says so", async () => {
    const calls: any[] = [];
    // No model key: the item is saved and nothing analyses it.
    const bare = makeEnv({ OUTBOUND: model(calls) });
    const ann = await signIn(bare);
    const id = await saveText(bare, ann.token, "Green tea likes cooler water.", "Brewing green tea");
    expect((await call(bare, "GET", `/v1/items/${id}`, { token: ann.token })).json.can_ask).toBe(false);
    const r = await ask(bare, ann.token, id, { question: "q" });
    expect(r.status).toBe(409);
    expect(r.json.error.message).toBe("There is no built-in assistant to ask right now.");

    // With a model, an item whose content was not fetched has nothing to ask about.
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).json.can_ask).toBe(true);
    await env.DB.prepare("UPDATE items SET content_unavailable = 1, body = NULL WHERE id = ?").bind(id).run();
    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).json.can_ask).toBe(false);
    const none = await ask(env, ann.token, id, { question: "q" });
    expect(none.status).toBe(409);
    expect(none.json.error.message).toBe("This item has nothing to read, so there is nothing to ask about.");
    // Still being read: not yet.
    await env.DB.prepare("UPDATE items SET content_unavailable = 0, body = 'text', fetch_state = 'video_wait' WHERE id = ?").bind(id).run();
    expect((await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).json.can_ask).toBe(false);
    expect((await ask(env, ann.token, id, { question: "q" })).status).toBe(409);
    expect(asks(calls)).toHaveLength(0);
  });

  it("answers in the language of the question, or the account's when the owner always wants it", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    await ask(env, ann.token, id, { question: "这个结论根据哪一段？" });
    expect(asks(calls)[0].request.system).toContain("Write in the language of the owner's latest question (if that cannot be told, English)");
    const li = await signInMine(env, "li@example.com", "zh");
    const liItem = await saveText(env, li.token, "绿茶要用低一点的水温。", "泡绿茶");
    await runMinute(env);
    const r = await call(env, "POST", `/v1/items/${liItem}/ask`, { token: li.token, body: { question: "why?" }, headers: { "accept-language": "zh" } });
    expect(r.json.assistant.name).toBe("内置助手");
    expect(asks(calls).at(-1).request.system).toContain("Write in 简体中文.");
  });

  it("counts as a sign of life for an item in the deep-dive queue, and changes nothing else about it", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    await call(env, "PUT", `/v1/deep-read-queue/${id}`, { token: ann.token });
    const [before] = await db(env, "SELECT status, last_activity_at, went_at, fetched_at FROM deep_read_queue WHERE item_id = ?", id);
    advance(3 * DAY);
    await ask(env, ann.token, id, { question: "q" });
    const [after] = await db(env, "SELECT status, last_activity_at, went_at, fetched_at FROM deep_read_queue WHERE item_id = ?", id);
    expect(after).toEqual({ ...before, last_activity_at: before.last_activity_at + 3 * DAY });
    // A deep-read report that is ready is given with the item.
    await env.DB.prepare("UPDATE deep_read_queue SET status = 'ready', report = ? WHERE item_id = ?")
      .bind(JSON.stringify({ read: "Read in full: sencha.", found: "Nothing more.", questions: ["Which leaf?"] }), id)
      .run();
    const r = await ask(env, ann.token, id, { question: "q" });
    expect(r.json.read.deep_read).toBe(true);
    expect(contextOf(asks(calls).at(-1)).deep_read).toEqual({ read: "Read in full: sencha.", found: "Nothing more.", questions: ["Which leaf?"] });
  });

  it("shows a long item up to the limit and says that the end was left out", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, ASK_CONTENT_CHARS: "50", OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    await ask(env, ann.token, id, { question: "q" });
    const item = contextOf(asks(calls)[0]).item;
    expect(item.content).toHaveLength(50);
    expect(item.content_cut).toBe(true);
  });
});

describe("K27 the two readers of project#4 (made-up data, a stand-in model: what is sent, not what a model answers)", () => {
  it("A's note and rules go with both of A's turns; B, with nothing on record, is sent nothing of A's", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls, () => "（替身的回答）") });
    const text = "本次试验，东田用水 12 升，西田用水 9 升。";
    const a = await signIn(env, "a@example.com", "zh");
    const aItem = await saveText(env, a.token, text, "两块试验田");
    await call(env, "PATCH", "/v1/settings", { token: a.token, body: { rules: "用升给出差值" } });
    await note(env, a, "西田的记录", "上次西田为 7 升，试验代号青穗。");
    const b = await signIn(env, "b@example.com", "zh");
    const bItem = await saveText(env, b.token, text, "两块试验田");
    await runMinute(env);
    await runMinute(env);

    // A, first question: the item's two numbers, A's rule and A's note are what the model is given.
    const q1 = "列出两块田本次用水，按东西顺序，并说说我的哪条记录相关";
    const a1 = await ask(env, a.token, aItem, { question: q1 });
    expect(a1.status).toBe(200);
    expect(a1.json.read).toMatchObject({ rules: true, preference: false, notes: [{ title: "西田的记录" }] });
    let ctx = contextOf(asks(calls).at(-1));
    expect(ctx.item.content).toContain("东田用水 12 升，西田用水 9 升");
    expect(ctx.memory).toMatchObject({ rules: "用升给出差值", notes: [{ title: "西田的记录", excerpt: "上次西田为 7 升，试验代号青穗。" }] });
    // A, the follow-up: the first turn goes along, and so do the note and the rule it needs ("more than last time", "my unit").
    const a2 = await ask(env, a.token, aItem, { question: "第二块比上次多多少？沿用我习惯的单位", history: [{ role: "user", text: q1 }, { role: "assistant", text: a1.json.answer }] });
    expect(a2.status).toBe(200);
    const second = asks(calls).at(-1);
    expect(second.request.messages.map((m: any) => m.role)).toEqual(["user", "assistant", "user"]);
    ctx = contextOf(second);
    expect(ctx.memory.rules).toBe("用升给出差值");
    expect(ctx.memory.notes[0].excerpt).toContain("7 升");

    // B reads a copy of the same text with nothing on record: two turns, and neither is sent A's code word or A's 7 litres.
    const before = asks(calls).length;
    const b1 = await ask(env, b.token, bItem, { question: "两块相差多少" });
    const b2 = await ask(env, b.token, bItem, { question: "我上次记的西田用量呢", history: [{ role: "user", text: "两块相差多少" }, { role: "assistant", text: b1.json.answer }] });
    expect([b1.status, b2.status]).toEqual([200, 200]);
    for (const r of [b1, b2]) expect(r.json.read).toMatchObject({ rules: false, preference: false, notes: [] });
    for (const c of asks(calls).slice(before)) {
      const sent = JSON.stringify(c.request);
      expect(sent).not.toContain("青穗");
      expect(sent).not.toContain("7 升");
      expect(contextOf(c).memory).toEqual({ rules: "", preference: "", notes: [] });
      // What it is told to do about "what I recorded last time" when there is no record.
      expect(c.request.system).toContain("say that you have no record of it");
    }
    // Reaching for the other's item is refused before any model is asked.
    const n = asks(calls).length;
    expect((await ask(env, b.token, aItem, { question: "西田上次多少" })).status).toBe(404);
    expect((await ask(env, a.token, bItem, { question: "西田上次多少" })).status).toBe(404);
    expect(asks(calls)).toHaveLength(n);
  });
});

describe("K27 which notes go with a question (project#4: QA's 59/60 comparison, Project's ruling)", () => {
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

    const r = await ask(env, ann.token, id, { question: "Does this apply to the thermometer I checked?" });
    expect(r.status).toBe(200);
    // The sources the answer names: the item's own note, and nothing else.
    expect(r.json.read.notes).toEqual([{ id: own, title: "Thermometer check" }]);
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

    const r = await ask(env, ann.token, id, { question: "Does this apply to the thermometer I checked?" });
    expect(r.status).toBe(200);
    expect(r.json.read).toEqual({ analysis: true, deep_read: false, rules: false, preference: false, notes: [] });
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

    const r = await ask(env, ann.token, id, { question: "Could I check it with the office kettle I wrote about?" });
    expect(r.status).toBe(200);
    expect(r.json.read.notes.map((x: any) => x.id)).toEqual(found ? [own, kettle] : [own]);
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

    const r = await ask(env, ann.token, id, { question: "Is the probe drifting?" });
    expect(r.status).toBe(200);
    // Three of the item's four notes (the newest three), then five of the seven that share a word with the question
    // (the newest five: they share the same words). The twenty about laundry are not among them.
    expect(r.json.read.notes.map((x: any) => x.id)).toEqual([own[3], own[2], own[1], ...probes.slice(-5).reverse()]);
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
    let r = await ask(env, ann.token, id, { question: "Anything else?" });
    expect(r.json.read.notes).toEqual([]);
    expect(sentWith(calls).notes).toEqual([]);

    await env.DB.prepare("UPDATE items SET url = ? WHERE id = ?").bind("https://example.com/thermometer", id).run();
    r = await ask(env, ann.token, id, { question: "Anything else?" });
    expect(r.json.read.notes).toEqual([{ id: same, title: "First reading" }]);
    expect(sentWith(calls).notes).toEqual([{ title: "First reading", kept_on: "2026-11-24", from_this_item: true, excerpt: "Nothing odd." }]);
  });
});

describe("K27 the words a note is matched by", () => {
  it("takes Latin words of three letters or more and pairs of Chinese characters, without the common ones", () => {
    expect(termsOf("Does this apply to the office kettle?")).toEqual(["apply", "office", "kettle"]);
    expect(termsOf("这个结论适用于小团队吗")).toEqual(["个结", "论适", "用于", "于小", "小团", "团队", "队吗"]);
    expect(termsOf("?? 12 a")).toEqual([]);
  });
});
