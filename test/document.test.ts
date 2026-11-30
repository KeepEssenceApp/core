// K30: the conversation about one item becomes one document to download (writeItemDocument). The model is a stand-in;
// every text is made up. test/fixtures/document-zh.md is the file a user would get, kept here so that it can be opened.
import { describe, expect, it } from "vitest";
import { advance, DAY } from "../src/clock";
import { runMinute } from "../src/cron";
import { answerOf, assemble, bodyOf, documentLang } from "../src/document";
import { builtinModel, call, connectDevice, db, idem, LLM, makeEnv, modelStub, saveText, signIn, signInMine, withHelper, type Outbound } from "./helpers";
import FIXTURE_ZH from "./fixtures/document-zh.md?raw";

const DOCUMENT_SYSTEM = "You are the owner's built-in assistant in a reading app. The owner read one saved item and asked about it. Now write the document";

/** Both kinds of answerer say this in their first sentence (so does the document's writer, which is looked for first). */
const ASK_SYSTEM = "in a reading app.";

/** The stand-in model: the built-in jobs as everywhere else, a fixed answer to a question, and `write` for a document. */
function model(calls: any[], write: (request: any) => unknown = () => BODY_EN): Outbound {
  const jobs = builtinModel(calls);
  const written = modelStub(write, calls);
  const asked = modelStub((req) => `Answer ${Math.ceil(req.messages.length / 2)}.`, calls);
  return (url, init) => {
    const body = String(init?.body);
    return body.includes(DOCUMENT_SYSTEM) ? written(url, init) : body.includes(ASK_SYSTEM) ? asked(url, init) : jobs(url, init);
  };
}
const written = (calls: any[]) => calls.filter((c) => c.request.system.startsWith(DOCUMENT_SYSTEM));
const inputOf = (c: any) => JSON.parse(c.request.messages[0].content);
const write = (env: any, token: string | null, id: string, body: unknown) => call(env, "POST", `/v1/items/${id}/document`, { token, body });
const turn = (role: string, text = "x") => ({ role, text });
const tid = (n: number) => `turn-0000-0000-${String(n).padStart(4, "0")}`;
const send = (env: any, token: string, id: string, body: Record<string, unknown>) => call(env, "POST", `/v1/items/${id}/thread`, { token, body });
const make = (env: any, token: string, name: string, instructions: string) => call(env, "POST", "/v1/assistants", { token, body: { name, instructions } });

const BODY_EN = "## Conclusions\n\nUse cooler water.\n\n## Points\n\n- Two minutes.\n\n## What it rests on\n\n- \"cooler water\"\n\n## Still open\n\nNothing was left open.";
const TEA = "Green tea likes cooler water. Steep it for two minutes. UNSENTWORD stands only in the item's own text.";
const TURNS_EN = [
  turn("user", "Which passage is the two-minute advice based on?"),
  turn("assistant", 'The text says: "Steep it for two minutes."'),
  turn("user", "Does it hold for tea bags?"),
  turn("assistant", "The text does not say."),
];

async function annWithItem(env: any, text = TEA, title = "Brewing green tea") {
  const ann = await signIn(env);
  const id = await saveText(env, ann.token, text, title);
  await runMinute(env);
  return { ann, id };
}

// The unified acceptance material of project#4 (7278626941): the tester's made-up stream gauge record, word for word,
// asked about in the three rounds QA checks. The third is the one asked after coming back to the item. The answers
// and the document's text are a stand-in's, written to agree with the record: what it says, and what it does not.
const STREAM = [
  "溪流自动监测记录",
  "蓝石站水位在早上九点达到三点四米，监测记录代号银鹭九。",
  "站点记录了持续一夜的降雨。早晨巡检开始时，工作人员在上游桥面检查刻度，用统一水准面换算了标尺读数。他们重复测量两次并把读数和采集时间写入纸质日志，检查结束后将照片上传到监测档案，保留完整的测量条件。",
  "十点复测时水位有所回落。记录保留两个独立测点的照片，以及用于排除标尺误读的现场校对结果。下一轮复测安排在午后，使用同一条测量路线和同一块标尺。协调员要求用同一水准面复核，才比较不同时段的测值。",
].join("\n");
const TURNS_ZH = [
  turn("user", "九点的三点四米是当天的峰值吗？依据是哪一句？"),
  turn("assistant", "九点的水位是三点四米，依据是原文第一句：“蓝石站水位在早上九点达到三点四米，监测记录代号银鹭九。”\n\n原文没有用“峰值”这个词。它只写了九点达到三点四米、十点复测时有所回落，所以“九点是峰值”是从这两句推出来的，不是原文的话。"),
  turn("user", "用九点的两次测量和十点的复测，哪些结论能确认，哪些不能？"),
  turn("assistant", "能确认的，原文写了：\n\n- 九点水位三点四米；工作人员“重复测量两次并把读数和采集时间写入纸质日志”。\n- 十点复测时“水位有所回落”。\n\n不能确认的，原文没有写：\n\n- 十点的精确水位。原文只说回落，没有给读数。\n- 回落了多少，以及九点那两次测量各自的读数。"),
  turn("user", "下一轮复测打算用什么办法？"),
  turn("assistant", "原文写了办法：“下一轮复测安排在午后，使用同一条测量路线和同一块标尺。”另外，“协调员要求用同一水准面复核，才比较不同时段的测值。”\n\n午后那次复测的结果，原文没有。"),
];
const BODY_ZH = [
  "## 结论",
  "",
  "蓝石站九点的水位是三点四米，监测记录代号银鹭九；这个读数重复测量过两次。十点复测时水位有所回落，但原文没有给十点的读数。“九点是峰值”是从这两句推出来的，原文没有这么说。下一轮复测安排在午后，用同一条测量路线和同一块标尺，并用同一水准面复核。",
  "",
  "## 要点",
  "",
  "- 九点水位三点四米，重复测量两次，读数和采集时间写入纸质日志。",
  "- 十点复测时水位有所回落。",
  "- 下一轮复测在午后，用同一条测量路线和同一块标尺。",
  "- 协调员要求用同一水准面复核，才比较不同时段的测值。",
  "",
  "## 依据",
  "",
  "- “蓝石站水位在早上九点达到三点四米，监测记录代号银鹭九。”",
  "- “重复测量两次并把读数和采集时间写入纸质日志”",
  "- “水位有所回落”",
  "- “下一轮复测安排在午后，使用同一条测量路线和同一块标尺。”",
  "- “协调员要求用同一水准面复核，才比较不同时段的测值。”",
  "",
  "## 还没弄清的",
  "",
  "- 十点的精确水位：原文只说回落，没有给读数。",
  "- 九点是不是当天的峰值：是推断，原文没有说。",
  "- 午后那次复测的结果：原文没有。",
].join("\n");

describe("K30 a document from a conversation about an item", () => {
  it("is one whole file: the item's title, source and dates, the model's text, then the questions and answers word for word", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls, () => BODY_ZH) });
    const ann = await signIn(env, "ann@example.com", "zh");
    const id = await saveText(env, ann.token, STREAM, "溪流自动监测记录");
    await runMinute(env);
    // The item as a saved page: the file names its address. (The page itself is not fetched in a test.)
    await db(env, "UPDATE items SET kind = 'link', url = ? WHERE id = ?", "https://stream.example.org/bluestone/2026-11-23", id);

    const r = await write(env, ann.token, id, { turns: TURNS_ZH });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ title: "溪流自动监测记录", markdown: expect.any(String), assistant: { id: expect.any(String), name: expect.any(String) }, left_today: 49 });
    expect(r.json.markdown).toBe(FIXTURE_ZH);
    // It stands by itself: no image, no link to another file, one title, and the question's own "#" starts no heading.
    expect(r.json.markdown).not.toMatch(/!\[|\]\((?!https:)/);
    expect(r.json.markdown.match(/^# /gm)).toHaveLength(1);
    // Every round is there, the first and the last too, each question once and in order.
    expect([...r.json.markdown.matchAll(/^### 问 (\d)\n\n> (.*)$/gm)].map((m) => [m[1], m[2]])).toEqual([
      ["1", TURNS_ZH[0].text],
      ["2", TURNS_ZH[2].text],
      ["3", TURNS_ZH[4].text],
    ]);
    for (const t of TURNS_ZH) for (const line of t.text.split("\n")) expect(r.json.markdown).toContain(line);
  });

  it("asks the worker's model once, with the item's title, its analysis and the conversation, and not the item's text again", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    const r = await write(env, ann.token, id, { turns: TURNS_EN });
    expect(r.status).toBe(200);
    expect(written(calls)).toHaveLength(1);
    const [c] = written(calls);
    expect(c.request.model).toBe("claude-sonnet-5-5");
    expect(c.request.messages).toHaveLength(1);
    expect(inputOf(c)).toEqual({
      item: { kind: "text", title: "Brewing green tea" },
      analysis: { summary: "About: Brewing green tea", key_fact: "Text, short", points: ["First point.", "Second point."], verdict: "worth_deep_dive" },
      conversation: [
        { who: "owner", text: TURNS_EN[0].text },
        { who: "assistant", text: TURNS_EN[1].text },
        { who: "owner", text: TURNS_EN[2].text },
        { who: "assistant", text: TURNS_EN[3].text },
      ],
    });
    expect(JSON.stringify(c.request)).not.toContain("UNSENTWORD");
    expect(c.request.system).toContain("Add no fact, number, name or quotation of your own");
    expect(c.request.system).toContain('"Conclusions", "Points", "What it rests on", "Still open"');
    // An English conversation of an English account: the core's own words are English, and a text item has no source line.
    expect(r.json.markdown).toContain("# Brewing green tea\n\n- Saved: 2026-11-24\n- Written by: Built-in assistant, 2026-11-24, from the 2 questions and answers below\n");
    expect(r.json.markdown).toContain("## Questions and answers\n\n### Question 1\n\n> Which passage is the two-minute advice based on?\n\n**Built-in assistant answered:**\n\nThe text says:");
    expect(r.json.markdown).not.toContain("Source");
  });

  it("counts as one question of the day, records its usage by itself, and keeps nothing of the document", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls, () => "## Conclusions\n\nPEARBODY in the model's text.") });
    const { ann, id } = await annWithItem(env);
    const before = (await db(env, "SELECT COUNT(*) AS n FROM notes"))[0].n;
    const r = await write(env, ann.token, id, { turns: [turn("user", "PEARQUESTION?"), turn("assistant", "PEARANSWER.")] });
    expect(r.status).toBe(200);
    expect(await db(env, "SELECT kind, model, input_tokens, output_tokens, calls, items, self_reported, claim_id FROM usage_records WHERE user_id = ? AND kind IN ('ask', 'document')", ann.userId)).toEqual([
      { kind: "document", model: "claude-sonnet-5-5", input_tokens: 120, output_tokens: 40, calls: 1, items: 0, self_reported: 0, claim_id: null },
    ]);
    expect(await db(env, "SELECT kind, n FROM daily_caps WHERE user_id = ? AND kind IN ('ask', 'document')", ann.userId)).toEqual([{ kind: "ask", n: 1 }]);
    // A question after it has one fewer left: the two share the day's count.
    const asked = await call(env, "POST", `/v1/items/${id}/ask`, { token: ann.token, body: { question: "What is this about?" } });
    expect(asked.json.left_today).toBe(48);
    // Not a note, and in no table (rule D6).
    expect((await db(env, "SELECT COUNT(*) AS n FROM notes"))[0].n).toBe(before);
    const tables = (await db(env, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'd1_%'")).map((t) => t.name as string);
    expect(tables.length).toBeGreaterThan(20);
    for (const table of tables) {
      const dump = JSON.stringify(await db(env, `SELECT * FROM "${table}"`));
      for (const word of ["PEARBODY", "PEARQUESTION", "PEARANSWER"]) expect(dump, `${table} holds ${word}`).not.toContain(word);
    }
  });

  it("never writes from another user's item, and sends the model nothing of another user", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    const bob = await signIn(env, "bob@example.com");
    const bobs = await saveText(env, bob.token, "ZEBRAQUARTZ is in Bob's item about green tea.", "ZEBRAQUARTZ title");
    await call(env, "PATCH", "/v1/settings", { token: bob.token, body: { rules: "ZEBRAQUARTZ rules about green tea" } });
    await call(env, "POST", "/v1/notes", { token: bob.token, body: { title: "ZEBRAQUARTZ note", body: "ZEBRAQUARTZ green tea two minutes" }, idem: idem() });
    await runMinute(env);
    await runMinute(env);
    const before = calls.length;

    // Bob's item, with Ann's credential: not found, and the model is not asked.
    expect((await write(env, ann.token, bobs, { turns: TURNS_EN })).status).toBe(404);
    expect(calls.length).toBe(before);
    // Ann's own document: nothing of Bob's is in the request or in the file.
    const r = await write(env, ann.token, id, { turns: TURNS_EN });
    expect(r.status).toBe(200);
    expect(JSON.stringify(written(calls)[0].request)).not.toContain("ZEBRAQUARTZ");
    expect(r.json.markdown).not.toContain("ZEBRAQUARTZ");
  });

  it("refuses turns that are not a whole conversation", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    const bad = [
      { turns: [] },
      { turns: [turn("user")] },
      { turns: [turn("assistant"), turn("user")] },
      { turns: [turn("user"), turn("user")] },
      { turns: [turn("user"), turn("assistant"), turn("user")] },
      { turns: [turn("user"), turn("system")] },
      { turns: [turn("user"), turn("assistant", "   ")] },
      { turns: [turn("user"), turn("assistant", "a".repeat(8001))] },
      { turns: Array.from({ length: 42 }, (_, i) => turn(i % 2 ? "assistant" : "user")) },
      { turns: [turn("user"), turn("assistant")], title: "mine" },
    ];
    for (const body of bad) expect((await write(env, ann.token, id, body)).status, JSON.stringify(body).slice(0, 80)).toBe(400);
    expect(written(calls)).toHaveLength(0);
    // Forty turns, the most the contract takes, are written from.
    expect((await write(env, ann.token, id, { turns: Array.from({ length: 40 }, (_, i) => turn(i % 2 ? "assistant" : "user", `t${i}`)) })).status).toBe(200);
  });

  it("names the assistant the request says answered beside each answer, when it is one of this user's that answer in the product", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, helper } = await withHelper(env);
    const id = await saveText(env, ann.token, TEA, "Brewing green tea");
    await runMinute(env);
    const made = (await make(env, ann.token, "Skeptic", "Doubt every claim. MADEINSTRUCTIONS")).json.id as string;
    // An assistant Ann made answered: its name stands beside the answers; the document is still written by the built-in one,
    // and what Ann told her assistant is not part of what the writer is given.
    const r = await write(env, ann.token, id, { turns: TURNS_EN, assistant: made });
    expect(r.status).toBe(200);
    expect(r.json.markdown).toContain("**Skeptic answered:**");
    expect(r.json.markdown).not.toContain("**Built-in assistant answered:**");
    expect(r.json.markdown).toContain("- Written by: Built-in assistant, 2026-11-24");
    expect(r.json.assistant.name).toBe("Built-in assistant");
    expect(JSON.stringify(written(calls)[0].request)).not.toContain("MADEINSTRUCTIONS");
    expect(r.json.markdown).not.toContain("MADEINSTRUCTIONS");

    // Not an assistant that answers in the product: one Ann connected, one of Bob's, one that does not exist. With turns or without.
    const bob = await signIn(env, "bob@example.com");
    const bobsWorker = (await db(env, "SELECT id FROM assistants WHERE user_id = ? AND built_in = 'worker'", bob.userId))[0].id as string;
    const before = written(calls).length;
    for (const assistant of [helper.assistantId, bobsWorker, "ast_nobody"]) {
      expect((await write(env, ann.token, id, { turns: TURNS_EN, assistant })).status, assistant).toBe(404);
      expect((await write(env, ann.token, id, { assistant })).status, assistant).toBe(404);
    }
    expect(written(calls).length).toBe(before);
  });

  it("without turns, reads the conversation the core keeps for the item and the assistant: its answered turns, and no other conversation", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    const other = await saveText(env, ann.token, "OTHERITEM is about coffee, a different thing.", "Brewing coffee");
    await runMinute(env);
    const worker = (await db(env, "SELECT id FROM assistants WHERE user_id = ? AND built_in = 'worker'", ann.userId))[0].id as string;
    const made = (await make(env, ann.token, "Skeptic", "Doubt every claim.")).json.id as string;

    // Nothing asked yet: there is no conversation to write from, and no model is asked.
    const none = await write(env, ann.token, id, {});
    expect(none.status).toBe(409);
    expect(none.json.error.message).toBe("There are no questions and answers about this item to write from yet.");
    expect(written(calls)).toHaveLength(0);

    // Two rounds with the built-in assistant, one with the made one, and one about another item.
    expect((await send(env, ann.token, id, { turn_id: tid(1), after: null, question: "WORKERFIRST which passage?" })).status).toBe(200);
    expect((await send(env, ann.token, id, { turn_id: tid(2), after: tid(1), question: "WORKERSECOND and tea bags?" })).status).toBe(200);
    expect((await send(env, ann.token, other, { turn_id: tid(3), after: null, question: "OTHERQUESTION about coffee?" })).status).toBe(200);
    expect((await send(env, ann.token, id, { turn_id: tid(4), after: null, question: "MADEFIRST are you sure?", assistant: made })).status).toBe(200);

    // Named: the built-in assistant's conversation about this item, both rounds in order, and nothing else.
    const builtIn = await write(env, ann.token, id, { assistant: worker });
    expect(builtIn.status).toBe(200);
    expect([...builtIn.json.markdown.matchAll(/^> (.*)$/gm)].map((m) => m[1])).toEqual(["WORKERFIRST which passage?", "WORKERSECOND and tea bags?"]);
    expect(builtIn.json.markdown).toContain("**Built-in assistant answered:**\n\nAnswer 1.");
    expect(builtIn.json.markdown).toContain("**Built-in assistant answered:**\n\nAnswer 2.");
    expect(builtIn.json.markdown).toContain("from the 2 questions and answers below");
    for (const word of ["MADEFIRST", "OTHERQUESTION", "OTHERITEM", "Skeptic"]) expect(builtIn.json.markdown, word).not.toContain(word);
    const sent = inputOf(written(calls).at(-1));
    expect(sent.conversation.map((t: any) => t.who)).toEqual(["owner", "assistant", "owner", "assistant"]);
    expect(JSON.stringify(written(calls).at(-1).request)).not.toMatch(/MADEFIRST|OTHERQUESTION|OTHERITEM/);

    // Not named: the assistant asked last about this item, here the made one. Its name is beside the answer.
    const last = await write(env, ann.token, id, {});
    expect(last.status).toBe(200);
    expect([...last.json.markdown.matchAll(/^> (.*)$/gm)].map((m) => m[1])).toEqual(["MADEFIRST are you sure?"]);
    expect(last.json.markdown).toContain("**Skeptic answered:**");
    expect(last.json.markdown).toContain("- Written by: Built-in assistant");
    expect(last.json.markdown).not.toMatch(/WORKERFIRST|OTHERQUESTION/);

    // Writing documents changed nothing of the conversations.
    expect((await db(env, "SELECT COUNT(*) AS n FROM item_thread_turns WHERE status = 'answered'"))[0].n).toBe(4);
    // A question that did not get its answer is not part of the file: only answered rounds are.
    await db(env, "UPDATE item_thread_turns SET status = 'failed', answer = NULL WHERE user_id = ? AND id = ?", ann.userId, tid(2));
    const again = await write(env, ann.token, id, { assistant: worker });
    expect(again.status).toBe(200);
    expect(again.json.markdown).not.toContain("WORKERSECOND");
    expect(again.json.markdown).toContain("from the 1 question and its answer below");

    // Bob reads none of it.
    const bob = await signIn(env, "bob@example.com");
    expect((await write(env, bob.token, id, {})).status).toBe(404);
    expect((await write(env, bob.token, id, { assistant: worker })).status).toBe(404);
  });

  it("writes a kept conversation of more than twenty rounds from its latest twenty, and says twenty in the heading", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, ASK_RATE_PER_MINUTE: "100", OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    for (let n = 1; n <= 21; n++) {
      expect((await send(env, ann.token, id, { turn_id: tid(n), after: n === 1 ? null : tid(n - 1), question: `ROUND${String(n).padStart(2, "0")} asked` })).status, `round ${n}`).toBe(200);
    }
    // The core asks its database for the latest twenty rounds only (the contract's forty messages, halved), not for all of them.
    const limits: unknown[] = [];
    const prepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = ((sql: string) => {
      const statement = prepare(sql);
      if (!sql.includes("FROM item_thread_turns") || !sql.includes("LIMIT ?")) return statement;
      const bind = statement.bind.bind(statement);
      statement.bind = ((...values: unknown[]) => (limits.push(values.at(-1)), bind(...values))) as typeof statement.bind;
      return statement;
    }) as typeof env.DB.prepare;
    const r = await write(env, ann.token, id, {});
    env.DB.prepare = prepare;
    expect(r.status).toBe(200);
    expect(limits).toEqual([20]);
    const asked = [...r.json.markdown.matchAll(/^> (ROUND\d\d) asked$/gm)].map((m) => m[1]);
    expect(asked).toHaveLength(20);
    // Twenty-one rounds are kept: the earliest one is left out, the other twenty are there in order.
    expect(asked[0]).toBe("ROUND02");
    expect(asked.at(-1)).toBe("ROUND21");
    expect(r.json.markdown).not.toContain("ROUND01");
    expect(JSON.stringify(written(calls)[0].request)).not.toContain("ROUND01");
    expect(r.json.markdown).toContain("from the 20 questions and answers below");
    expect(r.json.markdown).toContain("### Question 1\n\n> ROUND02 asked");
    expect(inputOf(written(calls)[0]).conversation).toHaveLength(40);
    // The same rounds sent as turns give the same file, word for word: the two ways agree.
    const kept = (await db(env, "SELECT question, answer FROM item_thread_turns WHERE user_id = ? AND item_id = ? AND status = 'answered' ORDER BY seq", ann.userId, id)).slice(-20);
    const turns = kept.flatMap((t: any) => [turn("user", t.question), turn("assistant", JSON.parse(t.answer).answer)]);
    const sent = await write(env, ann.token, id, { turns });
    expect(sent.status).toBe(200);
    expect(sent.json.markdown).toBe(r.json.markdown);
    // Nothing of the kept conversation was cut away: all twenty-one rounds are still there.
    expect((await db(env, "SELECT COUNT(*) AS n FROM item_thread_turns WHERE user_id = ? AND item_id = ? AND status = 'answered'", ann.userId, id))[0].n).toBe(21);
    // More than the contract takes is refused, not cut: only a page cuts what it sends.
    expect((await write(env, ann.token, id, { turns: [turn("user", "one more"), turn("assistant", "answer"), ...turns] })).status).toBe(400);
  });

  it("shows the model a long conversation in even shares, and still puts every turn into the file whole", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    const long = "b".repeat(7990) + "ENDOFTURN";
    const turns = Array.from({ length: 20 }, (_, i) => turn(i % 2 ? "assistant" : "user", i === 1 ? long : `t${i}`));
    const r = await write(env, ann.token, id, { turns });
    expect(r.status).toBe(200);
    const sent = inputOf(written(calls)[0]).conversation;
    expect(sent[1]).toEqual({ who: "assistant", text: "b".repeat(2000), cut: true });
    expect(sent[2]).toEqual({ who: "owner", text: "t2" });
    expect(r.json.markdown).toContain(long);
  });

  it("needs a device that may read", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    const saver = await connectDevice(env, ann, "save");
    expect((await write(env, saver.token, id, { turns: TURNS_EN })).status).toBe(403);
    expect((await write(env, null, id, { turns: TURNS_EN })).status).toBe(401);
    const reader = await connectDevice(env, ann, "read");
    expect((await write(env, reader.token, id, { turns: TURNS_EN })).status).toBe(200);
    expect(written(calls)).toHaveLength(1);
  });

  it("stops at the day's limit of questions, says when to come back, and starts again the next day", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, ASK_PER_USER_PER_DAY: "2", OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    expect((await call(env, "POST", `/v1/items/${id}/ask`, { token: ann.token, body: { question: "One?" } })).json.left_today).toBe(1);
    expect((await write(env, ann.token, id, { turns: TURNS_EN })).json.left_today).toBe(0);
    const over = await write(env, ann.token, id, { turns: TURNS_EN });
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(written(calls)).toHaveLength(1);
    advance(DAY);
    expect((await write(env, ann.token, id, { turns: TURNS_EN })).status).toBe(200);
  });

  it("says one sentence when the model writes nothing, and does not count it", async () => {
    const calls: any[] = [];
    let mode: "down" | "empty" | "fence" = "down";
    const stub = model(calls, () => (mode === "empty" ? "   " : "```markdown\n```"));
    const env = makeEnv({
      ...LLM,
      OUTBOUND: (url, init) => (mode === "down" && String(init?.body).includes(DOCUMENT_SYSTEM) ? Promise.resolve(new Response("upstream", { status: 502 })) : stub(url, init)),
    });
    const ann = await signIn(env, "ann@example.com", "zh");
    const id = await saveText(env, ann.token, STREAM, "溪流自动监测记录");
    await runMinute(env);
    const down = await write(env, ann.token, id, { turns: TURNS_ZH });
    expect(down.status).toBe(500);
    expect(down.json.error.message).toBe("The built-in assistant did not write it this time. Try again.");
    const zh = await call(env, "POST", `/v1/items/${id}/document`, { token: ann.token, body: { turns: TURNS_ZH }, headers: { "accept-language": "zh" } });
    expect(zh.json.error.message).toBe("内置助手这次没写出来，再试一次。");
    // Nothing came back, so nothing was spent and nothing is on record.
    expect(await db(env, "SELECT COUNT(*) AS n FROM usage_records WHERE kind = 'document'")).toEqual([{ n: 0 }]);
    // An empty text, or an empty fence: the model answered, so what it cost is on record; the day's count does not move.
    for (const m of ["empty", "fence"] as const) {
      mode = m;
      expect((await write(env, ann.token, id, { turns: TURNS_ZH })).status, m).toBe(500);
    }
    expect(await db(env, "SELECT COUNT(*) AS n FROM daily_caps WHERE kind = 'ask'")).toEqual([{ n: 0 }]);
  });

  it("cannot be written without a model, or for an item with nothing to read", async () => {
    const calls: any[] = [];
    const env = makeEnv({ OUTBOUND: model(calls) });
    const ann = await signIn(env);
    const id = await saveText(env, ann.token, TEA, "Brewing green tea");
    const none = await write(env, ann.token, id, { turns: TURNS_EN });
    expect(none.status).toBe(409);
    expect(none.json.error.message).toBe("There is no built-in assistant to write it right now.");

    const env2 = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    await db(env2, "UPDATE items SET content_unavailable = 1 WHERE id = ?", id);
    const unread = await write(env2, ann.token, id, { turns: TURNS_EN });
    expect(unread.status).toBe(409);
    expect(unread.json.error.message).toBe("This item has nothing to read, so there is nothing to write from.");
    expect(written(calls)).toHaveLength(0);
  });

  it("writes the core's own words in the language of the questions, or the account's when the owner always wants it", async () => {
    const calls: any[] = [];
    const env = makeEnv({ ...LLM, OUTBOUND: model(calls) });
    const { ann, id } = await annWithItem(env);
    // An English account that asked in Chinese.
    const zh = await write(env, ann.token, id, { turns: [turn("user", "这段话的依据是哪一句原文？"), turn("assistant", "The text says so.")] });
    expect(zh.json.markdown).toContain("- 存入：2026-11-24");
    expect(zh.json.markdown).toContain("## 问答原文");
    expect(written(calls)[0].request.system).toContain("Write in 简体中文");
    expect(written(calls)[0].request.system).toContain('"结论", "要点", "依据", "还没弄清的"');

    const calls2: any[] = [];
    const env2 = makeEnv({ ...LLM, OUTBOUND: model(calls2) });
    const mine = await signInMine(env2, "cat@example.com", "en");
    const id2 = await saveText(env2, mine.token, TEA, "Brewing green tea");
    await runMinute(env2);
    const en = await write(env2, mine.token, id2, { turns: [turn("user", "这段话的依据是哪一句原文？"), turn("assistant", "原文是这么写的。")] });
    expect(en.json.markdown).toContain("## Questions and answers");
    expect(written(calls2)[0].request.system).toContain("Write in English");
  });
});

describe("the parts of the file, without a model or a database", () => {
  it("takes the model's text without a fence around it, without a title of its own, and without a second copy of the core's last section", () => {
    expect(bodyOf("```markdown\n# A title\n\n## Conclusions\n\nText.\n```", "Questions and answers")).toBe("## Conclusions\n\nText.");
    expect(bodyOf("# A title\n## Conclusions\nText.\n## Questions and answers\nMade up.", "Questions and answers")).toBe("## Conclusions\nText.\n### Questions and answers\nMade up.");
    // A first-level heading further down would be a second title: it goes one level down.
    expect(bodyOf("## 结论\n\n字。\n\n# 另一个标题", "问答原文")).toBe("## 结论\n\n字。\n\n## 另一个标题");
    expect(bodyOf("   ", "x")).toBe("");
    expect(bodyOf("a".repeat(30_000), "x")).toHaveLength(20_000);
  });

  it("keeps a title on one line, and a question inside its quotation", () => {
    const md = assemble({
      lang: "en",
      title: "A title\n## broken over two lines",
      url: null,
      savedOn: "2026-11-24",
      writtenOn: "2026-11-25",
      assistant: "Built-in assistant",
      body: "## Conclusions\n\nText.",
      turns: [turn("user", "First line\n\n## not a heading") as any, turn("assistant", "An answer.") as any],
    });
    expect(md.split("\n")[0]).toBe("# A title ## broken over two lines");
    expect(md).toContain("> First line\n>\n> ## not a heading\n");
    expect(md).toContain("from the 1 question and its answer below");
    expect(md.endsWith("An answer.\n")).toBe(true);
  });

  it("puts an answer's own headings below its question, and leaves a code fence as it is", () => {
    expect(answerOf("# Title\n\nText #1 and a #tag.\n## Part\n   ### Deep\n###### Six")).toBe("#### Title\n\nText #1 and a #tag.\n##### Part\n   ###### Deep\n###### Six");
    expect(answerOf("Run:\n```sh\n# a comment\n~~~\n```\n# after")).toBe("Run:\n```sh\n# a comment\n~~~\n```\n#### after");
    expect(answerOf("#hashtag is no heading\n#")).toBe("#hashtag is no heading\n####");
    const md = assemble({ lang: "en", title: "T", url: null, savedOn: "2026-11-24", writtenOn: "2026-11-24", assistant: "A", body: "## Conclusions\n\nText.", turns: [turn("user", "Q?") as any, turn("assistant", "# Mine\n\nWords.") as any] });
    expect(md.match(/^#{1,2} .*$/gm)).toEqual(["# T", "## Conclusions", "## Questions and answers"]);
    expect(md).toContain("#### Mine\n\nWords.");
  });

  it("names the assistant that answered beside each answer when it is not the one that wrote the document", () => {
    const md = assemble({
      lang: "zh",
      title: "标题",
      url: "https://example.org/a",
      savedOn: "2026-11-24",
      writtenOn: "2026-11-25",
      assistant: "内置助手",
      answeredBy: "水文\n助手",
      body: "## 结论\n\n字。",
      turns: [turn("user", "问？") as any, turn("assistant", "答。") as any],
    });
    expect(md).toContain("- 整理：内置助手，2026-11-25，根据下面的 1 轮问答");
    expect(md).toContain("**水文 助手 答：**\n\n答。");
    expect(md).not.toContain("**内置助手 答：**");
  });

  it("tells the language by the questions, not by the answers", () => {
    const u = (lang: "zh" | "en", mine = 0) => ({ lang, always_my_language: mine });
    expect(documentLang(u("en"), [turn("user", "这个结论的依据是什么？") as any, turn("assistant", "English answer here.") as any])).toBe("zh");
    expect(documentLang(u("zh"), [turn("user", "What does this rest on?") as any, turn("assistant", "中文的回答。") as any])).toBe("en");
    expect(documentLang(u("zh"), [turn("user", "ok?") as any, turn("assistant", "English answer here.") as any])).toBe("zh");
    expect(documentLang(u("en", 1), [turn("user", "这个结论的依据是什么？") as any, turn("assistant", "回答。") as any])).toBe("en");
  });
});
