// core#180: a daily digest whose answer was not JSON, two evenings running, for one account (`answer not usable: not JSON`,
// the line core#169 added). The answers themselves were kept nowhere, so what they were like is not known. What is done:
//  - The digest's request asks the API for the form of its answer (`output_config.format`): the API then writes the JSON
//    and a quotation mark, a backslash or a line break in a sentence cannot make it unreadable. A gateway that does not
//    know the field answers 400 and the request is sent again without it, as for the effort.
//  - An answer the model wrote by hand is read as before; when that gives no object, it is read again with the three
//    faults such writing has inside a string put right (`mendJson`), and the log says so.
//  - The line of an answer that is still not JSON says what its text was like, without a word of it (`replyShape`).
//  - A text put right that shows it says less than the answer did is not used (core#182, the review's F1): words after
//    the place where its object closes, a property named twice, a property the form does not have.
//  - No text put right is used when the answer stopped at `max_tokens` (core#184): cut just after a quotation mark and
//    a brace in its words, it parses and says half a sentence with none of those signs.
// The three days cto asked for (core#180 comment 7731920444): two items, both marked, nothing worth listing, in Chinese;
// fifteen items or more; a Chinese answer that quotes a title in plain quotation marks. Every item, sentence, title and
// address here is made up, and every answer is the stand-in's: none was recorded from a model.
import { afterEach, describe, expect, it, vi } from "vitest";
import { advance } from "../src/clock";
import { runMinute } from "../src/cron";
import { askModel, extractJson, mendJson, readObject, replyShape } from "../src/services/model";
import { analysis, builtinModel, call, claim, coreTriage, db, HOUR_MS, LLM, makeEnv, saveText, shortLine, SHORT_SUMMARY, signIn, submit, withHelper, type Outbound, type Session } from "./helpers";

/** A word in every answer the stand-in gives here: it must never reach the log. */
const SAID = "紫袋鼠";
/** A word in everything saved here: it must never reach the log either. */
const SAVED = "乌龙";
const USAGE = { input_tokens: 120, output_tokens: 40 };
const SONNET = "claude-sonnet-5-5";

/** The form the digest's request asks for, written out: a change to it is a change to this. */
const FORM = {
  type: "object",
  properties: {
    summary: { type: "string" },
    worth: {
      type: "array",
      items: { type: "object", properties: { item_id: { type: "string" }, line: { type: "string" } }, required: ["item_id", "line"], additionalProperties: false },
    },
    question: { type: "string" },
  },
  required: ["summary", "worth", "question"],
  additionalProperties: false,
};

interface Digest {
  summary: string;
  worth: { item_id: string; line: string }[];
  question: string;
}

/** JSON the way a model writes it by hand: the words go in as they are, quotation marks and all. */
const byHand = (d: Digest) => `{"summary": "${d.summary}", "worth": [${d.worth.map((w) => `{"item_id": "${w.item_id}", "line": "${w.line}"}`).join(", ")}], "question": "${d.question}"}`;

const message = (text: string, extra: Record<string, unknown> = {}) =>
  Response.json({ id: "msg_test", type: "message", role: "assistant", model: "stand-in", stop_reason: "end_turn", content: [{ type: "text", text }], usage: USAGE, ...extra });

/** Everything written to the console from here on, one string a call. */
function logged(): string[] {
  const lines: string[] = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
  return lines;
}
afterEach(() => vi.restoreAllMocks());

/** Nothing of what was said or saved is in a line: neither of the two words, no Chinese character at all, no address. */
function saysNothing(lines: string[]): void {
  for (const line of lines) {
    expect(line).not.toContain(SAID);
    expect(line).not.toContain(SAVED);
    expect(line).not.toMatch(/\p{Script=Han}/u);
    expect(line).not.toContain("@");
  }
}

// ---------------------------------------------------------------- the model client: the form of an answer

describe("core#180: a request can ask the API for the form of its answer", () => {
  const REQ = { role: "worker" as const, system: "s", content: "c", maxTokens: 100, timeoutMs: 1000 };
  const ok = (extra: Record<string, unknown> = {}) => Response.json({ model: SONNET, stop_reason: "end_turn", content: [{ type: "text", text: "{}" }], usage: { input_tokens: 5, output_tokens: 2 }, ...extra });
  const BOTH = { effort: "medium", format: { type: "json_schema", schema: FORM } };

  /** A gateway that answers 400 to a request `refuses` says it does not know, and the ordinary answer to any other. What it was sent of `output_config`, in order. */
  async function sentTo(refuses: (config: any) => boolean, req: Record<string, unknown> = {}) {
    const configs: unknown[] = [];
    const sent: boolean[] = [];
    const out: Outbound = async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      configs.push(body.output_config);
      return refuses(body.output_config) ? new Response("unknown field", { status: 400 }) : ok();
    };
    const answer = await askModel(makeEnv({ ...LLM, OUTBOUND: out }), { ...REQ, format: FORM, onSent: (s) => sent.push(s.answered), ...req });
    return { configs, sent, answer };
  }

  it("the form goes out as `output_config.format`, a JSON Schema, beside the effort: one request, and nothing says a field was refused", async () => {
    const { configs, sent, answer } = await sentTo(() => false);
    expect(configs).toEqual([BOTH]);
    expect(sent).toEqual([true]);
    expect(answer.reply).toEqual({ text: "{}", model: SONNET, inputTokens: 5, outputTokens: 2, stopReason: "end_turn" });
  });

  it("a gateway that does not know the form: the request is sent again as it was before core#180, with the effort alone", async () => {
    const { configs, sent, answer } = await sentTo((c) => c?.format !== undefined);
    expect(configs).toEqual([BOTH, { effort: "medium" }]);
    expect(sent).toEqual([false, true]);
    expect(answer.reply).toEqual({ text: "{}", model: SONNET, inputTokens: 5, outputTokens: 2, stopReason: "end_turn", formatRefused: true });
  });

  it("a gateway that does not know the effort keeps the form: with both, with the effort alone, then with the form alone", async () => {
    const { configs, sent, answer } = await sentTo((c) => c?.effort !== undefined);
    expect(configs).toEqual([BOTH, { effort: "medium" }, { format: BOTH.format }]);
    expect(sent).toEqual([false, false, true]);
    expect(answer.reply).toEqual({ text: "{}", model: SONNET, inputTokens: 5, outputTokens: 2, stopReason: "end_turn", effortRefused: true });
  });

  it("a gateway that knows neither: the fourth request has no `output_config` at all, and the answer says both were refused", async () => {
    const { configs, sent, answer } = await sentTo((c) => c !== undefined);
    expect(configs).toEqual([BOTH, { effort: "medium" }, { format: BOTH.format }, undefined]);
    expect(sent).toEqual([false, false, false, true]);
    expect(answer.reply).toMatchObject({ effortRefused: true, formatRefused: true });
  });

  it("a 400 that stays a 400 ends there: four requests, no fifth, and no reply", async () => {
    const { configs, answer } = await sentTo(() => true);
    expect(configs).toHaveLength(4);
    expect(answer).toEqual({ reply: null, cost: null, failure: "model answered 400" });
  });

  it("a request told not to send the effort asks for the form alone, then for nothing", async () => {
    expect((await sentTo(() => false, { noEffort: true })).configs).toEqual([{ format: BOTH.format }]);
    const refused = await sentTo((c) => c !== undefined, { noEffort: true });
    expect(refused.configs).toEqual([{ format: BOTH.format }, undefined]);
    expect(refused.answer.reply).toMatchObject({ formatRefused: true });
    expect(refused.answer.reply?.effortRefused).toBeUndefined();
  });

  it("a request that asks for no form is sent as it always was: the effort, and once more without it on a 400", async () => {
    expect((await sentTo(() => false, { format: undefined })).configs).toEqual([{ effort: "medium" }]);
    const refused = await sentTo((c) => c !== undefined, { format: undefined });
    expect(refused.configs).toEqual([{ effort: "medium" }, undefined]);
    expect(refused.answer.reply).toEqual({ text: "{}", model: SONNET, inputTokens: 5, outputTokens: 2, stopReason: "end_turn", effortRefused: true });
  });

  it("why the model stopped is passed on only when it is the API's kind of word", async () => {
    const stopped = async (stop_reason: unknown) => (await askModel(makeEnv({ ...LLM, OUTBOUND: async () => ok({ stop_reason }) }), REQ)).reply?.stopReason;
    expect(await stopped("max_tokens")).toBe("max_tokens");
    expect(await stopped("end_turn")).toBe("end_turn");
    for (const odd of [`${SAID} said so`, "Stopped: see the text", "", 7, null, undefined]) expect(await stopped(odd)).toBeUndefined();
  });
});

// ---------------------------------------------------------------- reading an answer written by hand

describe("core#180: an answer that is not JSON as written is read with its strings put right", () => {
  const plain: Digest = { summary: "这份每日摘要汇总了 2 条解读。", worth: [], question: "明天想先读哪一篇？" };

  it("an answer that is JSON as written is read exactly as before, and nothing is put right", () => {
    const written = JSON.stringify({ ...plain, summary: '都在讲"长期主义"。' });
    for (const text of [written, `\`\`\`json\n${written}\n\`\`\``, `好的，摘要如下：\n${written}\n以上。`]) {
      expect(readObject(text)).toEqual({ value: extractJson(text), mended: null });
      expect(readObject(text).value).toEqual({ ...plain, summary: '都在讲"长期主义"。' });
    }
    // An object that lacks what the digest needs is still what was written: the caller says what is missing.
    expect(readObject('{"worth": []}')).toEqual({ value: { worth: [] }, mended: null });
  });

  it("a title quoted in plain quotation marks in the summary: the old reading finds only the empty list beside it, the new one the whole answer", () => {
    const d = { ...plain, summary: `这份每日摘要汇总了 2 条解读，都在讲"长期主义"和${SAID}的"慢思考"。` };
    const text = byHand(d);
    expect(() => JSON.parse(text)).toThrow();
    // What the digest did with this until now: `[]` has no summary, so the answer was thrown away as "no summary".
    expect(extractJson(text)).toEqual([]);
    const read = readObject(text);
    expect(read.value).toEqual(d);
    expect(read.mended).toMatchObject({ quotes: 4, escapes: 0, controls: 0 });
  });

  it("the same in the lines of what is worth reading: the old reading finds nothing at all (`not JSON`), the new one the whole answer", () => {
    const d = { ...plain, summary: `都在讲"长期主义"。`, worth: [{ item_id: "itm_1", line: `值得细读："${SAVED}与水温"这一篇。` }, { item_id: "itm_2", line: `"慢思考"值得再读。` }] };
    const text = byHand(d);
    expect(extractJson(text)).toBeNull();
    expect(readObject(text)).toMatchObject({ value: d, mended: { quotes: 6 } });
  });

  it("where a quotation mark ends its string is told by what follows it: a quoted title at the very end, and a comma between two quoted titles, stay in the words", () => {
    for (const summary of [`推荐"长期主义"`, `读了"甲", "乙"两篇`, `"长期主义"`, `他问："为什么？"`]) {
      const d = { ...plain, summary };
      expect(readObject(byHand(d)).value).toEqual(d);
    }
  });

  it("a backslash that begins no escape stands for itself, `\\'` is an apostrophe, and a line break or a tab written as it is becomes its escape", () => {
    const backslashes = readObject(byHand({ ...plain, summary: "路径 C:\\dir 里的 \\alpha 和 it\\'s" }));
    expect(backslashes.value).toEqual({ ...plain, summary: "路径 C:\\dir 里的 \\alpha 和 it's" });
    expect(backslashes.mended).toMatchObject({ quotes: 0, escapes: 3, controls: 0 });
    const controls = readObject(byHand({ ...plain, summary: "第一行\n第二行\t完" }));
    expect(controls.value).toEqual({ ...plain, summary: "第一行\n第二行\t完" });
    expect(controls.mended).toMatchObject({ quotes: 0, escapes: 0, controls: 2 });
  });

  it("the escapes JSON knows are left as they are, beside a fault that is put right", () => {
    const text = `{"summary": "他说\\"好\\"，路径 C:\\\\dir，换行\\n之后是\\u4e2d，还有"长期主义"", "worth": [], "question": "q"}`;
    expect(readObject(text)).toMatchObject({ value: { summary: `他说"好"，路径 C:\\dir，换行\n之后是中，还有"长期主义"`, worth: [], question: "q" }, mended: { quotes: 2, escapes: 0, controls: 0 } });
  });

  it("words before the answer, and a code fence around it, are still left out; words after an answer that had to be put right are not, and it is not used", () => {
    const d = { ...plain, summary: `都在讲"长期主义"。` };
    expect(readObject(`好的，摘要如下：\n\`\`\`json\n${byHand(d)}\n\`\`\``).value).toEqual(d);
    // Where the object of such a text closes is a guess, and words after that place are the sign of a wrong one (F1, below).
    expect(readObject(`好的，摘要如下：\n\`\`\`json\n${byHand(d)}\n\`\`\`\n以上是今天的摘要 {完}。`)).toEqual({ value: null, mended: null });
    // An answer that is JSON as written needs no guess: words after it are left out as they always were.
    expect(readObject(`\`\`\`json\n${JSON.stringify(d)}\n\`\`\`\n以上是今天的摘要。`).value).toEqual(d);
  });

  it("what cannot be put right is no object: a text that breaks off, words and no JSON, a list or a bare value and no object", () => {
    for (const text of [`{"summary": "都在讲"长期主义"，还有`, `{"summary": "abc covers the day", "question": "And tomo`, `${SAID}今天读了不少东西。`, `[1, 2]`, `"${SAID}"`, "42", ""]) {
      expect(readObject(text)).toEqual({ value: null, mended: null });
    }
    expect(mendJson(`${SAID}今天读了不少东西。`)).toBeNull();
  });

  it("an answer that breaks off after its list is no object either: the list is not taken for the answer", () => {
    const text = `{"summary": "这份每日摘要汇总了 2 条解读。", "worth": [], "question": "明天想先`;
    // As written, the only JSON value in it is the empty list.
    expect(extractJson(text)).toEqual([]);
    expect(readObject(text)).toEqual({ value: null, mended: null });
  });
});

// ---------------------------------------------------------------- a text put right that says less than the answer did

/**
 * core#182, the review's F1. Whether a quotation mark ends its string is a guess, and a wrong guess can leave a text
 * that parses and says half a sentence. Each of these did: `stored` is what the digest kept of it, and `sign` is what
 * now speaks against using it. The first four are the review's; the last two are the same fault with a name that is
 * not one of the form's (no property is named twice then). All of them made up.
 */
const HALF: { name: string; text: string; sign: string; stored: (o: any) => unknown; half: unknown }[] = [
  {
    name: "a quotation mark with a brace after it in the last field",
    text: `{"summary": "这份每日摘要汇总了 2 条解读。", "worth": [], "question": "为什么${SAID}写成 {"a": "b"} 而不是别的？"}`,
    sign: "there is text after the object's end",
    stored: (o) => o.question,
    half: `为什么${SAID}写成 {"a": "b`,
  },
  {
    name: "the same in a summary that comes last",
    text: `{"worth": [], "question": "明天想先读哪一篇？", "summary": "${SAID}把配置写成 {"a": "b"} 这样，讲得很细。"}`,
    sign: "there is text after the object's end",
    stored: (o) => o.summary,
    half: `${SAID}把配置写成 {"a": "b`,
  },
  {
    name: "a quoted title that looks like the next property",
    text: `{"summary": "读了"${SAID}", "question": "乙"这篇，讲得好。", "worth": [], "question": "明天读什么？"}`,
    sign: "a property is named twice",
    stored: (o) => [o.summary, o.question],
    half: [`读了"${SAID}`, "明天读什么？"],
  },
  {
    name: "a line of what is worth reading whose quoted title carries another item's id",
    text: `{"summary": "这份每日摘要汇总了 2 条解读。", "worth": [{"item_id": "itm_1", "line": "值得细读："${SAID}", "item_id": "itm_9"}], "question": "明天读什么？"}`,
    sign: "a property is named twice",
    stored: (o) => o.worth,
    half: [{ item_id: "itm_9", line: `值得细读："${SAID}` }],
  },
  {
    name: "a quoted word that looks like a property the form does not have",
    text: `{"summary": "${SAID}提到"配置", "模式": "严格"这两个词。", "worth": [], "question": "明天读什么？"}`,
    sign: "it has a property the form does not have",
    stored: (o) => o.summary,
    half: `${SAID}提到"配置`,
  },
  {
    name: "the same in a line of what is worth reading",
    text: `{"summary": "这份每日摘要汇总了 2 条解读。", "worth": [{"item_id": "itm_1", "line": "${SAID}提到"配置", "模式": "严格"两个词"}], "question": "明天读什么？"}`,
    sign: "it has a property the form does not have",
    stored: (o) => o.worth[0].line,
    half: `${SAID}提到"配置`,
  },
];

describe("core#182 F1: a text put right that says less than the answer did is not used", () => {
  for (const { name, text, sign, stored, half } of HALF) {
    it(`${name}: it parses once put right, with half a sentence in it, and is not read`, () => {
      // What putting its strings right gives: an object, and what the digest would keep of it is cut short.
      expect(stored(JSON.parse(mendJson(text)!.text))).toEqual(half);
      expect(readObject(text, FORM)).toEqual({ value: null, mended: null });
      // The line of such an answer says which sign it had, after the counts, and nothing of the text.
      const shape = replyShape(text, "end_turn", FORM);
      expect(shape.endsWith(`raw control characters; put right it is not used: ${sign}`)).toBe(true);
      saysNothing([shape]);
    });
  }

  it("the two signs the text itself shows need no form; the third is asked only when the form is given", () => {
    expect(HALF.map((h) => readObject(h.text).value === null)).toEqual([true, true, true, true, false, false]);
    expect(HALF.map((h) => [mendJson(h.text)!.trailing, mendJson(h.text)!.repeated])).toEqual([[true, false], [true, false], [false, true], [false, true], [false, false], [false, false]]);
    // A name every object answers to (`constructor`) is not a property of the form for that.
    const inherited = `{"summary": "读了"甲"", "worth": [], "question": "q", "constructor": "x"}`;
    expect(readObject(inherited).value).toMatchObject({ summary: `读了"甲"`, constructor: "x" });
    expect(readObject(inherited, FORM)).toEqual({ value: null, mended: null });
  });

  it("a text put right with none of the signs is read as before, with the form or without it", () => {
    const d = { summary: `都在讲"长期主义"和${SAID}的"慢思考"。`, worth: [{ item_id: "itm_1", line: `值得细读："${SAVED}与水温"这一篇。` }, { item_id: "itm_2", line: `"慢思考"值得再读。` }], question: `明天想先重读哪一篇"旧文"？` };
    for (const text of [byHand(d), `\`\`\`json\n${byHand(d)}\n\`\`\``, `好的：\n${byHand(d)}\n`]) {
      expect(readObject(text, FORM)).toMatchObject({ value: d, mended: { quotes: 10, trailing: false, repeated: false } });
      expect(readObject(text).value).toEqual(d);
      expect(replyShape(text, "end_turn", FORM)).not.toContain("put right it is not used");
    }
  });

  it("an answer that is JSON as written is not asked any of this: a property twice, one the form does not have, words after it", () => {
    expect(readObject(`{"summary": "a", "summary": "b", "worth": [], "question": "q", "note": "n"}\n以上。`, FORM)).toEqual({ value: { summary: "b", worth: [], question: "q", note: "n" }, mended: null });
  });

  it("a text with nothing to put right says nothing of the signs: nothing was tried", () => {
    // A comma too many is not one of the three faults: the object closes, words follow, and the line only says where reading stops.
    const text = `{"summary": "Notes on tea",}\nThat is all.`;
    expect(readObject(text, FORM)).toEqual({ value: null, mended: null });
    expect(replyShape(text, "end_turn", FORM)).not.toContain("put right");
  });
});

// ---------------------------------------------------------------- what a text was like, without a word of it

describe("core#180: what a reply's text was like is said in sizes, kinds and counts", () => {
  it("a fault in a string: how long, how it begins and ends, why the model stopped, how far reading gets, and how many of each fault", () => {
    const text = byHand({ summary: `都在讲"长期主义"和${SAID}。`, worth: [], question: "明天想先读哪一篇？" });
    // Reading stops at the first character after the quotation mark that the parser takes for the end of the string.
    const at = Math.round((100 * text.indexOf("长")) / text.length);
    expect(replyShape(text, "end_turn")).toBe(
      `${text.length} characters; begins with a brace, ends with a brace; no code fence; stop_reason end_turn; reading it as JSON stops at ${at}%; in its strings 2 bare quotation marks, 0 stray backslashes, 0 raw control characters`,
    );
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(50);
  });

  it("a text that breaks off stops at its end, and says the stop the API gave", () => {
    const text = `{"summary": "这份每日摘要汇总了 3 条解读，${SAID}`;
    expect(replyShape(text, "max_tokens")).toBe(
      `${text.length} characters; begins with a brace, ends with a CJK character; no code fence; stop_reason max_tokens; reading it as JSON stops at 100%; in its strings 0 bare quotation marks, 0 stray backslashes, 0 raw control characters`,
    );
  });

  it("words and no JSON, a code fence, and a stop that was not given", () => {
    const words = `${SAID}今天读了不少东西。`;
    expect(replyShape(words)).toBe(`${words.length} characters; begins with a CJK character, ends with punctuation; no code fence; stop_reason not given; no brace in it`);
    const fenced = `\`\`\`json\n{"summary": "Notes on tea",}\n\`\`\``;
    expect(replyShape(fenced, "end_turn")).toBe(
      `${fenced.length} characters; begins with a backtick, ends with a backtick; a code fence; stop_reason end_turn; reading it as JSON stops at 96%; in its strings 0 bare quotation marks, 0 stray backslashes, 0 raw control characters`,
    );
    expect(replyShape("Sorry, 42")).toBe("9 characters; begins with a letter, ends with a digit; no code fence; stop_reason not given; no brace in it");
  });

  it("a text that is JSON and not the object asked for says which kind of value it is", () => {
    const list = `[{"item_id": "itm_1", "line": "${SAID}"}]`;
    expect(replyShape(list, "end_turn")).toBe(
      `${list.length} characters; begins with a bracket, ends with a bracket; no code fence; stop_reason end_turn; it is JSON as written, a list; in its strings 0 bare quotation marks, 0 stray backslashes, 0 raw control characters`,
    );
    expect(replyShape(`"${SAID}"`, "end_turn")).toBe("5 characters; begins with a quotation mark, ends with a quotation mark; no code fence; stop_reason end_turn; it is JSON as written, a bare string");
    expect(replyShape("42")).toBe("2 characters; begins with a digit, ends with a digit; no code fence; stop_reason not given; it is JSON as written, a bare number");
    expect(replyShape("null")).toBe("4 characters; begins with a letter, ends with a letter; no code fence; stop_reason not given; it is JSON as written, null");
  });

  it("no character of the text is in it, whatever the text", () => {
    const texts = [
      byHand({ summary: `都在讲"长期主义"和${SAID}。`, worth: [{ item_id: "itm_1", line: `"${SAVED}"值得再读` }], question: "明天呢？" }),
      `${SAID}今天读了不少东西 ann@example.com。`,
      `{"summary": "${SAID} 路径 C:\\dir\n第二行`,
      `\`\`\`\n${SAID}\n\`\`\``,
    ];
    saysNothing(texts.map((t) => replyShape(t, "end_turn")));
    for (const t of texts) expect(replyShape(t, "end_turn")).not.toContain("itm_1");
  });
});

// ---------------------------------------------------------------- the digest

/** One analysed item, as the connected assistant hands it in. */
interface Piece {
  title: string;
  summary: string;
  points: string[];
  verdict: "worth_deep_dive" | "good_to_know" | "skippable";
  /** The owner has marked it as seen. */
  marked?: boolean;
}

/**
 * A day with these analysed items (by a connected assistant; the digest stays the built-in assistant's), for an account
 * that reads Chinese or English, and the clock past 21:00.
 */
async function dayOf(pieces: Piece[], lang: "zh" | "en"): Promise<{ ann: Session; day: string; ids: string[] }> {
  const off = makeEnv();
  const { ann, helper } = await withHelper(off, ["analysis"]);
  if (lang === "zh") expect((await call(off, "PATCH", "/v1/settings", { token: ann.token, body: { lang: "zh" } })).status).toBe(200);
  const ids: string[] = [];
  // Eight at a time: the core hands out at most ten items a claim.
  for (let from = 0; from < pieces.length; from += 8) {
    const batch = pieces.slice(from, from + 8);
    const saved: string[] = [];
    for (const p of batch) saved.push(await saveText(off, ann.token, `${p.title}。${p.summary}`, p.title));
    await coreTriage(off);
    const claimed = await claim(off, helper.access, "analysis");
    const of = new Map(saved.map((id, k) => [id, batch[k]]));
    const results = claimed.work.map((w: any) => analysis(w.ref, { summary: of.get(w.ref)!.summary, points: of.get(w.ref)!.points, verdict: of.get(w.ref)!.verdict }));
    const handed = await submit(off, helper.access, claimed.claim_id, results);
    expect(handed.status).toBe(200);
    expect(handed.json.outcomes.map((o: any) => o.accepted)).toEqual(saved.map(() => true));
    ids.push(...saved);
  }
  for (const [k, p] of pieces.entries()) {
    if (p.marked) expect((await call(off, "PUT", `/v1/items/${ids[k]}/signal`, { token: ann.token, body: { signal: "seen" } })).status).toBe(204);
  }
  advance(9 * HOUR_MS);
  return { ann, day: "2026-11-24", ids };
}

/** The digest's requests are answered by `answer` (which request for a digest this is, from 1, and its body); every other request by the usual stand-in. */
function digestModel(answer: (n: number, body: any) => Response) {
  const others: any[] = [];
  const usual = builtinModel(others);
  const asked: any[] = [];
  const out: Outbound = async (url, init) => {
    const body = url.endsWith("/v1/messages") ? JSON.parse(String(init?.body)) : null;
    if (!body || !String(body.system).startsWith("You write the owner's daily digest")) return usual(url, init);
    asked.push(body);
    return answer(asked.length, body);
  };
  return { out, asked, others, input: (n = 0) => JSON.parse(asked[n].messages[0].content) };
}

/** What is stored of the account's digest, straight from the database. */
async function stored(env: any, userId: string) {
  const rows = await db(env, "SELECT day, status, summary, question, worth FROM digests WHERE user_id = ?", userId);
  expect(rows).toHaveLength(1);
  return { ...rows[0], worth: JSON.parse(rows[0].worth ?? "[]") } as { day: string; status: string; summary: string | null; question: string | null; worth: { item_id: string; line: string }[] };
}
const usage = (env: any) => db(env, "SELECT calls, outcome FROM usage_records WHERE kind = 'digest' ORDER BY created_at, rowid");
const about = (lines: string[]) => lines.filter((l) => l.startsWith("digest "));

/** A sentence about tea of about this many characters, made up. */
const filler = (chars: number) => "较低的水温让茶汤更甜，较短的浸泡让苦味更少，换一把壶又是另一种味道，慢一点才喝得出来。".repeat(8).slice(0, chars);

/** The two items of the first evening: both marked by the owner, both worth a deep dive had they not been. */
const TWO_MARKED: Piece[] = [
  { title: `${SAVED}与长期主义`, summary: `讲${SAVED}为什么要慢慢喝，也讲长期主义为什么难。`, points: [filler(60)], verdict: "worth_deep_dive", marked: true },
  { title: `${SAVED}与慢思考`, summary: `讲慢思考怎样改变一个人泡${SAVED}的方式。`, points: [filler(60)], verdict: "worth_deep_dive", marked: true },
];
/** What the model says of them: nothing is worth listing, and the summary quotes two titles in plain quotation marks. */
const TWO_SAID: Digest = { summary: `这份每日摘要汇总了 2 条解读，都在讲"长期主义"和${SAID}的"慢思考"。`, worth: [], question: `明天想先重读哪一篇"旧文"？` };

/** Sixteen items, each with a full summary and three full points; six are worth a deep dive, and the owner has marked two of those. */
const SIXTEEN: Piece[] = Array.from({ length: 16 }, (_, k) => ({
  title: `${SAVED}笔记第 ${k + 1} 篇`,
  summary: `${SAVED}笔记第 ${k + 1} 篇：${filler(120)}`,
  points: [filler(240), filler(230), filler(220)],
  verdict: k % 3 === 0 ? ("worth_deep_dive" as const) : ("good_to_know" as const),
  marked: k === 0 || k === 3,
}));
/** What the model says of the day it was given: every line of what is worth reading quotes its item's title in plain quotation marks. */
const sixteenSaid = (input: any): Digest => ({
  summary: `这份每日摘要汇总了 ${input.total} 条解读，大多在讲"水温"和${SAID}的"浸泡时间"。`,
  worth: input.analyses.filter((a: any) => a.verdict === "worth_deep_dive" && a.signal === null).map((a: any) => ({ item_id: a.item_id, line: `值得细读："${a.title}"把${SAID}讲透了。` })),
  question: `明天想先试哪一种"冲泡方法"？`,
});

/** The stand-in's usual answer to a digest (test/helpers.ts), for an account that reads English. */
const usualSaid = (input: any): Digest => ({
  summary: `This digest covers ${input.analyses.length} things.`,
  worth: input.analyses.filter((a: any) => a.verdict === "worth_deep_dive").map((a: any) => ({ item_id: a.item_id, line: `Worth it: ${a.title}` })),
  question: "What would you brew tomorrow?",
});

describe("core#180: the digest asks for the form of its answer, and reads an answer written by hand", () => {
  it("the digest's request carries the form (three fields, all required, nothing the API refuses), beside the effort; the sort and the analysis carry none", async () => {
    const model = digestModel((_n, body) => message(JSON.stringify(usualSaid(JSON.parse(body.messages[0].content)))));
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    const ann = await signIn(env);
    await saveText(env, ann.token, "Green tea likes cooler water. Steep it for two minutes.", "Brewing green tea");
    await runMinute(env);
    advance(9 * HOUR_MS + 60_000);
    await runMinute(env);
    expect(await stored(env, ann.userId)).toMatchObject({ status: "done", summary: "This digest covers 1 things." });
    expect(model.asked.map((b) => b.output_config)).toEqual([{ effort: "medium", format: { type: "json_schema", schema: FORM } }]);
    expect(model.asked[0].max_tokens).toBe(4000);
    // The API answers 400 to a schema with a length or a number limit in it, and to an object that does not close its properties.
    const words = JSON.stringify(FORM).match(/"[a-zA-Z_]+":/g)!.map((w) => w.slice(1, -2));
    expect([...new Set(words)].sort()).toEqual(["additionalProperties", "item_id", "items", "line", "properties", "question", "required", "summary", "type", "worth"]);
    expect(model.others.length).toBeGreaterThanOrEqual(2);
    expect(model.others.map((c) => Object.keys(c.request.output_config))).toEqual(model.others.map(() => ["effort"]));
  });

  it("two items, both marked, nothing worth listing, in Chinese, the summary quoting two titles in plain quotation marks: the digest is written, and the log says how the answer was read", async () => {
    const { ann, day } = await dayOf(TWO_MARKED, "zh");
    const lines = logged();
    const text = byHand(TWO_SAID);
    const model = digestModel(() => message(text));
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    await runMinute(env);
    // The day as the model was given it: two analyses, both marked.
    expect(model.input().total).toBe(2);
    expect(model.input().analyses.map((a: any) => [a.signal, a.verdict])).toEqual([["seen", "worth_deep_dive"], ["seen", "worth_deep_dive"]]);
    // Until now this answer was thrown away: read as written it is only the empty list (so "no summary"), twice, and the day had no digest.
    expect(extractJson(text)).toEqual([]);
    expect(await stored(env, ann.userId)).toEqual({ day, status: "done", ...TWO_SAID });
    expect(model.asked).toHaveLength(1);
    expect(await usage(env)).toEqual([{ calls: 1, outcome: "ok" }]);
    expect(about(lines)).toEqual([
      `digest of ${day} (${ann.userId}): an answer was not JSON as it was written and was read with its strings put right (${replyShape(text, "end_turn")}; the answer's form was asked for)`,
    ]);
    expect(about(lines)[0]).toContain("in its strings 6 bare quotation marks, 0 stray backslashes, 0 raw control characters");
    saysNothing(lines);
  });

  it("the same day answered as the API writes it: the same digest, and nothing in the log", async () => {
    const { ann, day } = await dayOf(TWO_MARKED, "zh");
    const lines = logged();
    const env = makeEnv({ ...LLM, OUTBOUND: digestModel(() => message(JSON.stringify(TWO_SAID))).out });
    await runMinute(env);
    expect(await stored(env, ann.userId)).toEqual({ day, status: "done", ...TWO_SAID });
    expect(about(lines)).toEqual([]);
  });

  it("sixteen items, each as long as an analysis may be, every line of what is worth reading quoting a title: the digest is written with every line", async () => {
    const { ann, day, ids } = await dayOf(SIXTEEN, "zh");
    const lines = logged();
    let text = "";
    const model = digestModel((_n, body) => message((text = byHand(sixteenSaid(JSON.parse(body.messages[0].content))))));
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    await runMinute(env);
    // The size of what the model was given: sixteen analyses in more than 12,000 characters, nearly all of them Chinese
    // (the account's evening of 12-15 was 15 items in 6,942 tokens; this is counted in characters, not in tokens).
    const content: string = model.asked[0].messages[0].content;
    expect(model.input().total).toBe(16);
    expect(content.length).toBeGreaterThan(12_000);
    expect(content.match(/\p{Script=Han}/gu)!.length).toBeGreaterThan(10_000);
    // Until now: no JSON value anywhere in it, so "not JSON", twice.
    expect(extractJson(text)).toBeNull();
    const digest = await stored(env, ann.userId);
    expect(digest).toMatchObject({ day, status: "done", summary: `这份每日摘要汇总了 16 条解读，大多在讲"水温"和${SAID}的"浸泡时间"。`, question: `明天想先试哪一种"冲泡方法"？` });
    // The four that are worth a deep dive and not marked, each with its own line, quotation marks and all.
    expect(digest.worth).toEqual([6, 9, 12, 15].map((k) => ({ item_id: ids[k], line: `值得细读："${SAVED}笔记第 ${k + 1} 篇"把${SAID}讲透了。` })));
    expect(model.asked).toHaveLength(1);
    expect(about(lines)).toHaveLength(1);
    expect(about(lines)[0]).toContain("in its strings 14 bare quotation marks, 0 stray backslashes, 0 raw control characters");
    saysNothing(lines);
  });

  it("a gateway that does not know the form: one request more, the model's own JSON is read as above, and the refused request is a row of its own", async () => {
    const { ann, day } = await dayOf(TWO_MARKED, "zh");
    const lines = logged();
    const text = byHand(TWO_SAID);
    const model = digestModel((_n, body) => (body.output_config?.format ? new Response("unknown field: format", { status: 400 }) : message(text)));
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    await runMinute(env);
    expect(model.asked.map((b) => b.output_config)).toEqual([{ effort: "medium", format: { type: "json_schema", schema: FORM } }, { effort: "medium" }]);
    // The second request is the first without the form and nothing else: what the digest sent before core#180.
    expect({ ...model.asked[0], output_config: undefined }).toEqual({ ...model.asked[1], output_config: undefined });
    expect(await stored(env, ann.userId)).toEqual({ day, status: "done", ...TWO_SAID });
    expect(await usage(env)).toEqual([{ calls: 1, outcome: "ok" }, { calls: 0, outcome: "retry" }]);
    expect(about(lines)).toEqual([
      `digest of ${day} (${ann.userId}): an answer was not JSON as it was written and was read with its strings put right (${replyShape(text, "end_turn")}; the answer's form was refused by the model's side (400), so the model wrote the JSON itself)`,
    ]);
    saysNothing(lines);
  });

  it("an answer that is still not JSON says what its text was like, and only that: words, and a text that broke off at the limit", async () => {
    const { ann, day } = await dayOf(TWO_MARKED, "zh");
    const lines = logged();
    const words = `${SAID}今天读了不少关于${SAVED}的东西。`;
    const cut = `{"summary": "这份每日摘要汇总了 2 条解读，都在讲"长期主义"和${SAID}`;
    const model = digestModel((n) => (n === 1 ? message(words) : message(cut, { stop_reason: "max_tokens" })));
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    await runMinute(env);
    advance(60_000);
    await runMinute(env);
    expect(about(lines)).toEqual([
      `digest of ${day} (${ann.userId}): answer 1 of 2 not usable: not JSON (${words.length} characters; begins with a CJK character, ends with punctuation; no code fence; stop_reason end_turn; no brace in it; the answer's form was asked for)`,
      `digest of ${day} (${ann.userId}): answer 2 of 2 not usable: not JSON (${cut.length} characters; begins with a brace, ends with a CJK character; no code fence; stop_reason max_tokens; reading it as JSON stops at ${Math.round((100 * cut.indexOf("长")) / cut.length)}%; in its strings 2 bare quotation marks, 0 stray backslashes, 0 raw control characters; put right it is not used: the answer stopped at max_tokens; the answer's form was asked for)`,
      `digest of ${day} (${ann.userId}) not written: the model has already answered 2 times for it; said once, it is not asked again for this day`,
      // core#181: the two are spent, so the core wrote the digest itself. Both items are marked: nothing is listed as worth a deep dive.
      shortLine(day, ann.userId, "spent", 2, 0),
    ]);
    // Nothing of either answer is in what is stored: the summary is the short version's own sentence, in the day's language.
    expect(await stored(env, ann.userId)).toMatchObject({ day, status: "done", summary: SHORT_SUMMARY.zh, question: "", worth: [] });
    expect(await usage(env)).toEqual([{ calls: 1, outcome: "retry" }, { calls: 1, outcome: "retry" }]);
    saysNothing(lines);
  });

  it("an answer that broke off after its list, and one that is only a list, are not JSON, with what they were like: until now both were taken for an answer with no summary", async () => {
    const { ann, day } = await dayOf(TWO_MARKED, "zh");
    const lines = logged();
    const cut = `{"summary": "这份每日摘要汇总了 2 条解读，${SAID}。", "worth": [], "question": "明天想先`;
    const list = `[{"item_id": "itm_1", "line": "${SAID}"}]`;
    // As written, each is read as a list: no summary in a list, so the log said `no summary` and nothing of the cut.
    expect([extractJson(cut), Array.isArray(extractJson(list))]).toEqual([[], true]);
    const model = digestModel((n) => (n === 1 ? message(cut, { stop_reason: "max_tokens" }) : message(list)));
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    await runMinute(env);
    advance(60_000);
    await runMinute(env);
    expect(about(lines)).toEqual([
      `digest of ${day} (${ann.userId}): answer 1 of 2 not usable: not JSON (${cut.length} characters; begins with a brace, ends with a CJK character; no code fence; stop_reason max_tokens; reading it as JSON stops at 100%; in its strings 0 bare quotation marks, 0 stray backslashes, 0 raw control characters; the answer's form was asked for)`,
      `digest of ${day} (${ann.userId}): answer 2 of 2 not usable: not JSON (${list.length} characters; begins with a bracket, ends with a bracket; no code fence; stop_reason end_turn; it is JSON as written, a list; in its strings 0 bare quotation marks, 0 stray backslashes, 0 raw control characters; the answer's form was asked for)`,
      `digest of ${day} (${ann.userId}) not written: the model has already answered 2 times for it; said once, it is not asked again for this day`,
      shortLine(day, ann.userId, "spent", 2, 0),
    ]);
    // The list the second answer was is not taken for the digest's worth lines either: the short version is the core's own (core#181).
    expect(await stored(env, ann.userId)).toMatchObject({ day, status: "done", summary: SHORT_SUMMARY.zh, question: "", worth: [] });
    saysNothing(lines);
  });

  for (const { name, text, sign } of HALF) {
    it(`an answer that would be stored with half a sentence is not used (${name}): it is not JSON, with the sign it had, and the next answer is the digest`, async () => {
      const { ann, day } = await dayOf(TWO_MARKED, "zh");
      const lines = logged();
      const model = digestModel((n) => message(n === 1 ? text : JSON.stringify(TWO_SAID)));
      const env = makeEnv({ ...LLM, OUTBOUND: model.out });
      await runMinute(env);
      // Nothing of the first answer is kept: the day still has no digest.
      expect(await stored(env, ann.userId)).toMatchObject({ day, status: "due", summary: null, question: null, worth: [] });
      advance(60_000);
      await runMinute(env);
      expect(model.asked).toHaveLength(2);
      expect(await stored(env, ann.userId)).toEqual({ day, status: "done", ...TWO_SAID });
      expect(await usage(env)).toEqual([{ calls: 1, outcome: "retry" }, { calls: 1, outcome: "ok" }]);
      expect(about(lines)).toEqual([`digest of ${day} (${ann.userId}): answer 1 of 2 not usable: not JSON (${replyShape(text, "end_turn", FORM)}; the answer's form was asked for)`]);
      expect(about(lines)[0]).toContain(`; put right it is not used: ${sign}; the answer's form was asked for)`);
      saysNothing(lines);
    });
  }

  // The same literal for both: what is stored does not depend on whether the gateway knows the form.
  for (const knowsForm of [true, false]) {
    it(`an account with a small day whose answer was always readable gets the digest it got before, with a gateway that ${knowsForm ? "knows" : "does not know"} the form`, async () => {
      const SMALL: Piece[] = [1, 2, 3].map((k) => ({ title: `Tea note ${k}`, summary: `Thought number ${k} about tea and brewing.`, points: ["Cooler water for green tea."], verdict: k === 1 ? "worth_deep_dive" : "skippable" }));
      const { ann, day, ids } = await dayOf(SMALL, "en");
      const lines = logged();
      const model = digestModel((_n, body) => (!knowsForm && body.output_config?.format ? new Response("unknown field", { status: 400 }) : message(JSON.stringify(usualSaid(JSON.parse(body.messages[0].content))))));
      const env = makeEnv({ ...LLM, OUTBOUND: model.out });
      await runMinute(env);
      // The stand-in's usual answer, stored as it was before core#180.
      expect(await stored(env, ann.userId)).toEqual({ day, status: "done", summary: "This digest covers 3 things.", worth: [{ item_id: ids[0], line: "Worth it: Tea note 1" }], question: "What would you brew tomorrow?" });
      expect(model.asked).toHaveLength(knowsForm ? 1 : 2);
      expect((await usage(env)).filter((r: any) => r.calls > 0)).toEqual([{ calls: 1, outcome: "ok" }]);
      expect(about(lines)).toEqual([]);
    });
  }
});

// ---------------------------------------------------------------- an answer that was cut short

describe("core#184: an answer that stopped at max_tokens is never read from a text put right", () => {
  /** An answer that breaks off just after a quotation mark and a brace in the words of its last field. Made up. */
  const CUT = `{"summary": "这份每日摘要汇总了 2 条解读。", "worth": [], "question": "为什么${SAID}写成 {"a": "b"}`;
  /** What putting its strings right makes of it: an object that closes where the text ends, its question cut short. */
  const HALF_SAID = { summary: "这份每日摘要汇总了 2 条解读。", worth: [], question: `为什么${SAID}写成 {"a": "b` };
  const WHY = "put right it is not used: the answer stopped at max_tokens";

  it("cut just after a quotation mark and a brace: put right it parses with half a sentence and none of the three signs, and it is not used: not JSON, with why, and the next answer is the digest", async () => {
    // The text alone: it parses once put right, and nothing in it speaks against using it.
    expect(mendJson(CUT)).toMatchObject({ quotes: 3, escapes: 0, controls: 0, trailing: false, repeated: false });
    expect(JSON.parse(mendJson(CUT)!.text)).toEqual(HALF_SAID);
    // So with any other stop, or none given, it is an answer that ends there and is read; stopped at the limit it is not.
    expect(readObject(CUT, FORM, "end_turn").value).toEqual(HALF_SAID);
    expect(readObject(CUT, FORM).value).toEqual(HALF_SAID);
    expect(readObject(CUT, FORM, "max_tokens")).toEqual({ value: null, mended: null });
    expect(readObject(CUT, undefined, "max_tokens")).toEqual({ value: null, mended: null });
    expect(replyShape(CUT, "max_tokens", FORM).endsWith(`raw control characters; ${WHY}`)).toBe(true);
    expect(replyShape(CUT, "end_turn", FORM)).not.toContain("put right it is not used");

    const { ann, day } = await dayOf(TWO_MARKED, "zh");
    const lines = logged();
    const model = digestModel((n) => (n === 1 ? message(CUT, { stop_reason: "max_tokens" }) : message(JSON.stringify(TWO_SAID))));
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    await runMinute(env);
    // Nothing of the cut answer is kept: the day still has no digest.
    expect(await stored(env, ann.userId)).toMatchObject({ day, status: "due", summary: null, question: null, worth: [] });
    advance(60_000);
    await runMinute(env);
    expect(model.asked).toHaveLength(2);
    expect(await stored(env, ann.userId)).toEqual({ day, status: "done", ...TWO_SAID });
    expect(await usage(env)).toEqual([{ calls: 1, outcome: "retry" }, { calls: 1, outcome: "ok" }]);
    expect(about(lines)).toEqual([`digest of ${day} (${ann.userId}): answer 1 of 2 not usable: not JSON (${replyShape(CUT, "max_tokens", FORM)}; the answer's form was asked for)`]);
    expect(about(lines)[0]).toContain("; stop_reason max_tokens; ");
    expect(about(lines)[0]).toContain(`; in its strings 3 bare quotation marks, 0 stray backslashes, 0 raw control characters; ${WHY}; the answer's form was asked for)`);
    saysNothing(lines);
  });

  it("every text put right, not only one that ends that way: a whole answer written by hand that stopped at the limit is not used either, and is read as before with any other stop", () => {
    const text = byHand(TWO_SAID);
    for (const stop of ["end_turn", "stop_sequence", undefined]) expect(readObject(text, FORM, stop)).toMatchObject({ value: TWO_SAID, mended: { quotes: 6 } });
    expect(readObject(text, FORM, "max_tokens")).toEqual({ value: null, mended: null });
    // Whatever the text ends with: here a list closes it, not a quotation mark.
    const listLast = `{"summary": "${TWO_SAID.summary}", "question": "${TWO_SAID.question}", "worth": []}`;
    expect(readObject(listLast, FORM, "end_turn").value).toEqual(TWO_SAID);
    expect(readObject(listLast, FORM, "max_tokens")).toEqual({ value: null, mended: null });
    // Said beside the sign the text shows, when it has one.
    const trailing = `${text}\n以上是今天的摘要。`;
    expect(replyShape(trailing, "max_tokens", FORM).endsWith(`; ${WHY} and there is text after the object's end`)).toBe(true);
    // A text with nothing to put right says nothing of it: nothing was tried (the stop is in the line as it always was).
    const plainCut = `{"summary": "这份每日摘要汇总了 2 条解读，${SAID}`;
    expect(readObject(plainCut, FORM, "max_tokens")).toEqual({ value: null, mended: null });
    expect(replyShape(plainCut, "max_tokens", FORM)).not.toContain("put right");
  });

  it("an answer that is JSON as written is read as it was, whatever its stop: the digest is written and nothing is logged", async () => {
    const text = JSON.stringify(TWO_SAID);
    expect(readObject(text, FORM, "max_tokens")).toEqual({ value: TWO_SAID, mended: null });
    expect(readObject(`${text}\n以上是今天的摘要。`, FORM, "max_tokens")).toEqual({ value: TWO_SAID, mended: null });
    const { ann, day } = await dayOf(TWO_MARKED, "zh");
    const lines = logged();
    const model = digestModel(() => message(text, { stop_reason: "max_tokens" }));
    const env = makeEnv({ ...LLM, OUTBOUND: model.out });
    await runMinute(env);
    expect(await stored(env, ann.userId)).toEqual({ day, status: "done", ...TWO_SAID });
    expect(model.asked).toHaveLength(1);
    expect(about(lines)).toEqual([]);
  });
});
