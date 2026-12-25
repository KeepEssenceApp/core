// core#142: what the reader service looked up about a post that says little (`related`, beside `data`) is read
// apart, kept apart, handed to the analysis as a block of its own and given to a client as a field of its own.
// It is never the item's text and never makes an item count as read.
//
// The reader service is a stand-in. Its answer for a Channels post that is only a title and topics is the one in
// auto-lookup-fixture.ts (the service's shape, every value made up); every other answer, address and text here is
// made up as well.
import { describe, expect, it } from "vitest";
import { advance, DAY, HOUR } from "../src/clock";
import { cleanArchive, expireItems, runMinute } from "../src/cron";
import type { Env } from "../src/env";
import { fetchContent, longEnough, usable } from "../src/services/fetchers";
import { isLookupPoint, LOOKUP_MAX_ITEMS, LOOKUP_SAID_CHARS, LOOKUP_URL_MAX_IN_POINT, lookupColumn, lookupForAnalysis, lookupNames, lookupPoints, lookupView, mentions, parseLookup, storedLookup } from "../src/services/lookup";
import { composeNotification } from "../src/services/notify";
import { POST_ANSWER, POST_ANSWER_OFF, POST_URL } from "./auto-lookup-fixture";
import { ADMIN, builtinModel, call, connectAssistant, db, idem, LLM, makeEnv, signIn, signInMine, tool, type Outbound, type Session } from "./helpers";

const RUNNER = "https://runner.example.net";
const REPO = "https://github.com/example-org/example-repo";
const ENTRY = POST_ANSWER.related.items[0];
const PREFIX_ZH = "自动查找（不是视频内容）：";
const PREFIX_EN = "Found automatically (not from the video): ";
/** What the stand-in for the model says of the item itself, and of the entry. */
const OWN = { summary: "一条视频号帖子，说一个开源排版工具半年涨到两万多星，没有写项目名称。", key_fact: "视频号帖子，作者示例作者", points: ["帖子只有标题和话题，没有写项目名称，视频没有读到。"], verdict: "good_to_know" };
const SAID = "这条帖子讲的可能是一个开源的排版工具，把纯文字排成可以直接印的版面。";
/**
 * The post of these tests is a title and topics with a cover picture, and its video is never read: its analysis is
 * of the cover and the caption, and its summary opens with the core's own sentence saying so (core#167; held word
 * for word in channels-cover-167.test.ts). What the model said comes after it.
 */
const opened = (summary: string) => `视频没读到，以下按封面和文案。${summary}`;

type Answer = (input: any, n: number) => unknown;

/** The core with the runner in the `jina` slot and the built-in assistants on a model stand-in. `analysis` answers the n-th request about an item (from 1). */
async function world(analysis: Answer = () => OWN, extra: Partial<Env> = {}) {
  const pages = new Map<string, unknown>();
  const modelCalls: any[] = [];
  let n = 0;
  const model = builtinModel(modelCalls, { analysis: (input) => analysis(input, ++n) });
  const outbound: Outbound = async (url, init) => {
    if (url.startsWith("https://model.test/")) return model(url, init);
    if (url.startsWith(RUNNER + "/")) {
      const answer = pages.get(url.slice(RUNNER.length + 1));
      return answer === undefined ? new Response("nope", { status: 404 }) : Response.json(answer);
    }
    return new Response("no", { status: 404 }); // the direct read finds nothing
  };
  const env = makeEnv({ ...LLM, OUTBOUND: outbound, ...extra });
  const set = await call(env, "PUT", "/admin/fetch", { token: ADMIN, body: { order: ["jina", "direct", "firecrawl"], jina: { enabled: true, endpoint: RUNNER, key: "runner-key-0123456789" } } });
  expect(set.status).toBe(200);
  // The account reads Chinese and always wants its own language: the stand-in answers in it.
  return { env, pages, modelCalls, ann: await signInMine(env, "ann@example.com", "zh") };
}

async function save(env: Env, who: Session, url: string): Promise<string> {
  const r = await call(env, "POST", "/v1/items", { token: who.token, body: { kind: "link", url }, idem: idem() });
  expect(r.status).toBe(201);
  return r.json.item_id;
}
const detail = async (env: Env, who: Session, id: string) => (await call(env, "GET", `/v1/items/${id}`, { token: who.token, headers: { "accept-language": "zh" } })).json;
const rowOf = async (env: Env, id: string) => (await db(env, "SELECT * FROM items WHERE id = ?", id))[0];
const analysisCalls = (calls: any[]) => calls.filter((c) => c.request.system.startsWith("You analyse"));
const inputOf = (c: any) => JSON.parse(typeof c.request.messages[0].content === "string" ? c.request.messages[0].content : c.request.messages[0].content.find((b: any) => b.type === "text").text);
/** Everything of a row but what names the item, its address and the lookup. */
const sameBut = (row: any) => {
  const { id: _id, user_id: _user, url: _url, url_key: _key, auto_lookup: _lookup, claim_id: _claim, dispatch_to: _to, ...rest } = row;
  return rest;
};
const related = (items: unknown[], more: Record<string, unknown> = {}) => ({ state: "found", note: "n", items, searched: [], cached: false, ...more });
const answerWith = (rel: unknown, content: string = POST_ANSWER.data.content) => ({ ...POST_ANSWER_OFF, data: { ...POST_ANSWER.data, content }, ...(rel === undefined ? {} : { related: rel }) });

describe("core#142: with the lookup off, an item is what it was", () => {
  it("the service's answer without `related`: nothing is kept, nothing is named in the item, and the analysis is asked for in the words it was", async () => {
    const { env, pages, modelCalls, ann } = await world();
    pages.set(POST_URL, POST_ANSWER_OFF);
    const id = await save(env, ann, POST_URL);
    await runMinute(env);
    const row = await rowOf(env, id);
    expect(row).toMatchObject({ fetch_state: "done", content_unavailable: 0, video_state: "unavailable", body: POST_ANSWER.data.content, title: POST_ANSWER.data.title, auto_lookup: null });
    const view = await detail(env, ann, id);
    expect(view).toMatchObject({ stage: "analysed", body: POST_ANSWER.data.content });
    expect(view).not.toHaveProperty("auto_lookup");
    const asked = analysisCalls(modelCalls);
    expect(asked).toHaveLength(1);
    expect(asked[0].request.system).not.toContain("auto_lookup");
    expect(asked[0].request.system).not.toContain("from_lookup");
    expect(inputOf(asked[0])).not.toHaveProperty("auto_lookup");
    expect(view.analysis.points).toEqual(OWN.points);
    const exported = (await call(env, "GET", "/v1/export", { token: ann.token })).json;
    expect(exported.items[0]).not.toHaveProperty("auto_lookup");
  });

  it("the same post with and without `related`: the row differs in the one column, the item in the one field, the request in the one block", async () => {
    const { env, pages, modelCalls, ann } = await world();
    const bob = await signInMine(env, "bob@example.com", "zh");
    const [off, on] = [`${POST_URL}-off`, `${POST_URL}-on`];
    pages.set(off, POST_ANSWER_OFF);
    pages.set(on, POST_ANSWER);
    const without = await save(env, ann, off);
    const withIt = await save(env, bob, on);
    // Two accounts: the built-in assistants take them in turn, so both are done after the second minute at the latest.
    await runMinute(env);
    await runMinute(env);
    const [a, b] = [await rowOf(env, without), await rowOf(env, withIt)];
    expect(a.analysed_at).not.toBeNull();
    expect(sameBut(b)).toEqual(sameBut(a));
    expect(a.auto_lookup).toBeNull();
    expect(b.auto_lookup).not.toBeNull();
    const [va, vb] = [await detail(env, ann, without), await detail(env, bob, withIt)];
    const { auto_lookup: found, ...rest } = vb;
    expect(Object.keys(rest).sort()).toEqual(Object.keys(va).sort());
    expect(found).toBeDefined();
    for (const key of ["title", "body", "recognized_text", "content_unavailable", "video_state", "stage", "site", "kind"]) expect(rest[key], key).toEqual(va[key]);
    const asked = analysisCalls(modelCalls);
    expect(asked).toHaveLength(2);
    const [plain, given] = inputOf(asked[0]).auto_lookup ? [asked[1], asked[0]] : [asked[0], asked[1]];
    const { auto_lookup: block, ...facts } = inputOf(given);
    expect(facts).toEqual(inputOf(plain));
    expect(block).toHaveLength(1);
    // The instructions of the one are those of the other with the rule about the block after them.
    expect(given.request.system.startsWith(plain.request.system + " ")).toBe(true);
    expect(given.request.system.slice(plain.request.system.length)).toContain('"auto_lookup" is not the item');
  });
});

describe("core#142: an answer with `related` (a post that is only a title and topics)", () => {
  it("the body is the service's text and nothing of the lookup; the lookup is in its own column and its own field", async () => {
    const { env, pages, ann } = await world();
    pages.set(POST_URL, POST_ANSWER);
    const id = await save(env, ann, POST_URL);
    await runMinute(env);
    const row = await rowOf(env, id);
    expect(row.body).toBe(POST_ANSWER.data.content);
    expect(row.opening).toBe(POST_ANSWER.data.content);
    for (const text of [row.body, row.opening, row.title, row.recognized_text ?? ""]) {
      expect(text).not.toContain("example-repo");
      expect(text).not.toContain("github.com");
      expect(text).not.toContain("自动查找");
    }
    expect(row).toMatchObject({ fetch_state: "done", content_unavailable: 0, video_state: "unavailable", title: POST_ANSWER.data.title });
    // The column: the one entry the service marked as shown, with the fields the core reads. Not the service's note, state or the ways it looked.
    expect(JSON.parse(row.auto_lookup)).toEqual({ items: [{ kind: "repository", title: ENTRY.title, url: REPO, source: "github", reason: ENTRY.reason, confidence: 0.95, summary: ENTRY.summary }] });
    const view = await detail(env, ann, id);
    expect(view.body).toBe(POST_ANSWER.data.content);
    expect(view.auto_lookup).toEqual(JSON.parse(row.auto_lookup));
  });

  it("the analysis is given the lookup as a block of its own, and what it takes from it is a point with the mark and the link", async () => {
    const { env, pages, modelCalls, ann } = await world((input) => (input.auto_lookup ? { ...OWN, from_lookup: [{ url: REPO, text: SAID }] } : OWN));
    pages.set(POST_URL, POST_ANSWER);
    const id = await save(env, ann, POST_URL);
    await runMinute(env);
    const asked = analysisCalls(modelCalls);
    expect(asked).toHaveLength(1);
    const input = inputOf(asked[0]);
    // The author's text is `content`, as for any item; the lookup is beside it, never in it.
    expect(input.content).toBe(POST_ANSWER.data.content);
    expect(input.content).not.toContain("example-repo");
    expect(input.auto_lookup).toEqual([{ kind: "repository", title: ENTRY.title, url: REPO, source: "github", reason: ENTRY.reason, confidence: 0.95, summary: ENTRY.summary }]);
    const system: string = asked[0].request.system;
    expect(system).toContain(`"auto_lookup" is not the item`);
    expect(system).toContain("not the author's text and not what the video says");
    expect(system).toContain(`never says that the video, the post or the author says it`);
    const view = await detail(env, ann, id);
    expect(view.analysis).toMatchObject({ unavailable: false, summary: opened(OWN.summary), key_fact: OWN.key_fact, verdict: "good_to_know" });
    expect(view.analysis.points).toEqual([OWN.points[0], `${PREFIX_ZH}${SAID} ${REPO}`]);
    // Nothing the lookup gave is in the fields about the item.
    for (const text of [view.analysis.summary, view.analysis.key_fact, view.analysis.points[0]]) expect(text).not.toContain("example-repo");
  });

  it("lists, the lookup by keyword, the daily digest and the notification do not carry it", async () => {
    const { env, pages, modelCalls, ann } = await world((input) => (input.auto_lookup ? { ...OWN, from_lookup: [{ url: REPO, text: SAID }] } : OWN));
    pages.set(POST_URL, POST_ANSWER);
    const id = await save(env, ann, POST_URL);
    await runMinute(env);
    // The notification about it, put together from the events the core kept for this account, while there is one to
    // send: once the item's detail is read (further down) the item counts as seen and there is no notification at
    // all, and a sentence about what one carries would be about nothing. It is the heading line and the post's own
    // title, and nothing else.
    const [user] = await db(env, "SELECT * FROM users WHERE id = ?", ann.userId);
    const [batch] = await db(env, "SELECT events FROM notify_batches WHERE user_id = ?", ann.userId);
    expect(JSON.parse(batch.events)).toEqual([{ item_id: id, step: "analysis" }]);
    const note = await composeNotification(env, user, JSON.parse(batch.events));
    expect(note).toEqual({ title: "解读好了", body: POST_ANSWER.data.title, count: 1, item_id: id, kind: "analysis" });
    for (const word of ["example-repo", "github.com", "自动查找", "auto_lookup", SAID, ENTRY.reason.slice(0, 12), ENTRY.summary.slice(0, 12)]) expect(JSON.stringify(note), word).not.toContain(word);
    for (const path of ["/v1/items?state=today", "/v1/items?state=pinned", "/v1/items/search?q=example-repo", `/v1/items/search?q=${encodeURIComponent("排版工具")}`]) {
      const r = await call(env, "GET", path, { token: ann.token });
      expect(r.status, path).toBe(200);
      expect(r.text, path).not.toContain("auto_lookup");
      expect(r.text, path).not.toContain(ENTRY.reason.slice(0, 12));
    }
    // What the lookup found is not what the item says: a word only the lookup has finds nothing.
    expect((await call(env, "GET", "/v1/items/search?q=example-repo", { token: ann.token })).json.items).toEqual([]);
    expect((await call(env, "GET", `/v1/items/search?q=${encodeURIComponent("排版工具")}`, { token: ann.token })).json.items.map((i: any) => i.id)).toEqual([id]);
    advance(9 * HOUR);
    await runMinute(env);
    // The analysis has the point from the lookup; the daily digest is written from what the item says, without it.
    expect((await detail(env, ann, id)).analysis.points).toEqual([OWN.points[0], `${PREFIX_ZH}${SAID} ${REPO}`]);
    const digestCall = modelCalls.find((c) => !c.request.system.startsWith("You analyse") && !c.request.system.startsWith("You sort"));
    expect(digestCall).toBeDefined();
    expect(inputOf(digestCall).analyses).toMatchObject([{ item_id: id, summary: opened(OWN.summary), points: OWN.points }]);
    expect(JSON.stringify(digestCall.request)).not.toContain("example-repo");
    expect(JSON.stringify(digestCall.request)).not.toContain("自动查找");
    expect((await call(env, "GET", "/v1/digests/latest", { token: ann.token })).text).not.toContain("example-repo");
  });

  it("an assistant of the user's own is given the block for an analysis, with what it is and how a point begins; not for sorting, not for a conversation", async () => {
    const { env, pages, ann } = await world();
    const helper = await connectAssistant(env, ann, { name: "Helper", steps: ["analysis"] });
    const chat = await connectAssistant(env, ann, { name: "Talker", kind: "chat", scope: "deep_dive" });
    pages.set(POST_URL, POST_ANSWER);
    const id = await save(env, ann, POST_URL);
    expect((await call(env, "PATCH", `/v1/items/${id}`, { token: ann.token, body: { dispatch_to: helper.assistantId } })).status).toBe(200);
    const ctx = await tool(env, helper.access, "get_context", { id, for: "analysis" });
    expect(ctx.isError).toBe(false);
    expect(ctx.data.item.body).toBe(POST_ANSWER.data.content);
    expect(ctx.data.item.auto_lookup.items).toEqual([{ kind: "repository", title: ENTRY.title, url: REPO, source: "github", reason: ENTRY.reason, confidence: 0.95, summary: ENTRY.summary }]);
    // The account reads Chinese with the switch on, so its analyses are written in Chinese, and this request names
    // English (the helper `call` sends `accept-language: en`): how a point begins is in the language of the analysis,
    // what the block is is said in the request's, and it names that very opening (core#238).
    expect(ctx.data.item.auto_lookup.point_prefix).toBe(PREFIX_ZH);
    expect(ctx.data.item.auto_lookup.note).toContain(`that point begins with "${PREFIX_ZH}" and holds the link of the entry it comes from`);
    expect(ctx.data.item.auto_lookup.note).toContain("Found automatically. Not from the video and not the post's own text: looked up on the public web from the post's caption, author and topics, and it may be wrong.");
    expect(ctx.data.item.auto_lookup.note).toContain("holds the link of the entry it comes from");
    expect((await call(env, "GET", `/v1/assistant/items/${id}/context?for=analysis`, { token: helper.access })).json).toEqual(ctx.data);
    expect((await tool(env, chat.access, "get_context", { id, for: "deep_dive" })).data.item).not.toHaveProperty("auto_lookup");
  });

  it("the service's present way of answering with the section also at the end of `data.content` is not the one this is for: the text is kept as it came, never cut", async () => {
    const { env, pages, ann } = await world();
    const section = `\n——\n【可能相关的原文（自动查找，不是视频内容）】\n1. GitHub 项目：${ENTRY.title}\n   ${REPO}`;
    pages.set(POST_URL, answerWith(POST_ANSWER.related, POST_ANSWER.data.content + section));
    const id = await save(env, ann, POST_URL);
    await runMinute(env);
    // The core does not look for the section in the text. Until the service answers the field alone, its switch stays off.
    expect((await rowOf(env, id)).body).toBe(POST_ANSWER.data.content + section);
  });
});

describe("core#142: a post that is little more than a title is still judged by its own words", () => {
  const SHORT = "松木置物架 #手作";
  const shown = { kind: "repository", title: "pine/shelf", url: "https://github.com/pine/shelf", source: "github", reason: "r", confidence: 0.9, summary: "s".repeat(400), shown: true };

  it("too little text is too little text, whatever was looked up: the item is 'content could not be fetched', and is not analysed", async () => {
    const { env, pages, modelCalls, ann } = await world();
    const bob = await signInMine(env, "bob@example.com", "zh");
    const [plain, looked] = ["https://weixin.qq.com/sph/short-plain", "https://weixin.qq.com/sph/short-looked"];
    pages.set(plain, { code: 200, data: { title: "松木置物架", content: SHORT }, video: { state: "unavailable", seconds: null } });
    pages.set(looked, { code: 200, data: { title: "松木置物架", content: SHORT }, video: { state: "unavailable", seconds: null }, related: related([shown]) });
    const without = await save(env, ann, plain);
    const withIt = await save(env, bob, looked);
    await runMinute(env);
    await runMinute(env);
    const [a, b] = [await rowOf(env, without), await rowOf(env, withIt)];
    expect(a).toMatchObject({ fetch_state: "failed", content_unavailable: 1, body: null, opening: "", title: "松木置物架", auto_lookup: null });
    expect(a.analysed_at).not.toBeNull();
    expect(sameBut(b)).toEqual(sameBut(a));
    // Kept all the same, apart, and given with the item.
    expect(JSON.parse(b.auto_lookup).items).toHaveLength(1);
    const view = await detail(env, bob, withIt);
    expect(view).toMatchObject({ content_unavailable: true, body: null });
    expect(view.analysis).toMatchObject({ unavailable: true });
    expect(view.auto_lookup.items[0].url).toBe("https://github.com/pine/shelf");
    // The model was never asked to analyse either.
    expect(analysisCalls(modelCalls)).toEqual([]);
  });

  it("`usable` and `longEnough` do not look at the lookup, and the read brings it back beside the page", async () => {
    const { env, pages } = await world();
    const addr = "https://weixin.qq.com/sph/short-looked";
    pages.set(addr, { code: 200, data: { title: "松木置物架", content: SHORT }, related: related([shown]) });
    expect(longEnough(SHORT)).toBe(false);
    expect(usable({ title: "松木置物架", site: "", text: SHORT, lookup: { items: [{ ...shown, confidence: 0.9 }] } })).toBe(false);
    const got = await fetchContent(env, addr);
    expect(got).toMatchObject({ thin: true, path: "none", page: { title: "松木置物架", text: "" } });
    expect(got.page).not.toHaveProperty("lookup");
    expect(got.lookup?.items.map((i) => i.url)).toEqual(["https://github.com/pine/shelf"]);
  });
});

describe("core#142: `related` absent, empty, or not understood: the item and its analysis are as without it", () => {
  const CASES: [string, unknown][] = [
    ["absent", undefined],
    ["null", null],
    ["an empty object", {}],
    ["a list", [{ kind: "repository", title: "a/b", url: "https://github.com/a/b", shown: true }]],
    ["a text", "example-org/example-repo"],
    ["a number", 42],
    ["state none", { state: "none", note: "按文案、作者和话题自动查找，没有找到可能相关的原文。", items: [], searched: [{ route: "github", result: "ok (0)" }], cached: false }],
    ["state failed", { state: "failed", note: "自动查找没查成", items: [], searched: [], cached: false }],
    ["items that is not a list", related("example-org/example-repo" as never)],
    ["entries that are not objects", related([null, 1, "a", [], true])],
    ["an entry nobody marked as shown", related([{ ...ENTRY, shown: false }])],
    ["shown as a word, not as true", related([{ ...ENTRY, shown: "true" }, { ...ENTRY, shown: 1 }])],
    ["no mark at all, however sure", related([{ kind: "repository", title: "a/b", url: "https://github.com/a/b", confidence: 0.99 }])],
    ["an address that is no public page", related([{ ...ENTRY, url: "javascript:alert(1)" }, { ...ENTRY, url: "http://127.0.0.1/x" }, { ...ENTRY, url: "https://user:pw@github.com/a/b" }, { ...ENTRY, url: "github.com/a/b" }, { ...ENTRY, url: 7 }, { ...ENTRY, url: "" }])],
    ["an address and nothing said about it", related([{ url: "https://github.com/a/b", shown: true }, { url: "https://github.com/a/c", title: 5, summary: null, shown: true }])],
    ["a structure of another kind altogether", { version: 2, checks: [{ claim: "2.1 万 Star", verdict: "true", sources: ["https://github.com/a/b"] }] }],
  ];

  it("each of them: no column, no field, the request without the block, and the same row as the answer without `related`", async () => {
    const { env, pages, modelCalls, ann } = await world();
    pages.set(`${POST_URL}-base`, POST_ANSWER_OFF);
    const base = await save(env, ann, `${POST_URL}-base`);
    await runMinute(env);
    const want = sameBut(await rowOf(env, base));
    for (const [n, [name, rel]] of CASES.entries()) {
      // One account each: an item of the same site saved before is "related" to the next, which is not what is compared here.
      const who = await signInMine(env, `user${n}@example.com`, "zh");
      const addr = `${POST_URL}-${n}`;
      pages.set(addr, answerWith(rel));
      const id = await save(env, who, addr);
      await runMinute(env);
      const row = await rowOf(env, id);
      expect(row.auto_lookup, name).toBeNull();
      expect(sameBut(row), name).toEqual(want);
      const view = await detail(env, who, id);
      expect(view, name).not.toHaveProperty("auto_lookup");
      expect(view, name).toMatchObject({ stage: "analysed", content_unavailable: false, body: POST_ANSWER.data.content });
      expect(view.analysis.points, name).toEqual(OWN.points);
    }
    const asked = analysisCalls(modelCalls);
    expect(asked).toHaveLength(CASES.length + 1);
    for (const c of asked) {
      expect(c.request.system).toBe(asked[0].request.system);
      expect(inputOf(c)).toEqual(inputOf(asked[0]));
    }
    expect(asked[0].request.system).not.toContain("auto_lookup");
  });

  it("one entry that can be read among others that cannot is kept, alone", async () => {
    const { env, pages, ann } = await world();
    pages.set(POST_URL, answerWith(related([null, { ...ENTRY, url: "javascript:alert(1)" }, { ...ENTRY, shown: false, url: "https://github.com/a/low" }, ENTRY, "x"])));
    const id = await save(env, ann, POST_URL);
    await runMinute(env);
    expect((await detail(env, ann, id)).auto_lookup.items.map((i: any) => i.url)).toEqual([REPO]);
  });
});

describe("core#142: how `related` is read", () => {
  const one = (over: Record<string, unknown> = {}) => ({ kind: "repository", title: "a/b", url: "https://github.com/a/b", source: "github", reason: "r", confidence: 0.9, summary: "s", shown: true, ...over });

  it("the kind is the service's word, whatever it is, and fields the core does not know are passed over", () => {
    const got = parseLookup({
      state: "found",
      items: [one({ kind: "claim_check", claim: "2.1 万 Star", verdict: "true", evidence: [{ url: "https://example.com/e" }] }), one({ url: "https://example.com/n", kind: "something-new_2" })],
      checks: [{ claim: "x" }],
      refined: "facts",
    });
    expect(got).toEqual({
      items: [
        { kind: "claim_check", title: "a/b", url: "https://github.com/a/b", source: "github", reason: "r", confidence: 0.9, summary: "s" },
        { kind: "something-new_2", title: "a/b", url: "https://example.com/n", source: "github", reason: "r", confidence: 0.9, summary: "s" },
      ],
    });
  });

  it("every field is optional; one of the wrong type is as good as absent", () => {
    expect(parseLookup({ items: [{ url: "https://example.com/a", title: "T", shown: true }] })).toEqual({ items: [{ kind: "", title: "T", url: "https://example.com/a", source: "", reason: "", confidence: null, summary: "" }] });
    expect(parseLookup({ items: [one({ kind: 3, source: {}, reason: ["x"], confidence: "0.9", summary: 1 })] })).toEqual({ items: [{ kind: "", title: "a/b", url: "https://github.com/a/b", source: "", reason: "", confidence: null, summary: "" }] });
    // A kind that is not a word, and a confidence that is not between 0 and 1.
    for (const kind of ["two words", "<b>", "", "x".repeat(41), "1st"]) expect(parseLookup({ items: [one({ kind })] })?.items[0].kind, kind).toBe("");
    for (const confidence of [95, -0.1, Number.NaN, Number.POSITIVE_INFINITY, null]) expect(parseLookup({ items: [one({ confidence })] })?.items[0].confidence).toBeNull();
    expect(parseLookup({ items: [one({ confidence: 0 }), one({ url: "https://example.com/1", confidence: 1 })] })?.items.map((i) => i.confidence)).toEqual([0, 1]);
  });

  it("texts are one line, without control characters, and of bounded length; an answer keeps at most ten entries, each address once", () => {
    const got = parseLookup({ items: [one({ title: "  a\n\tb\u0000c  ", summary: "长".repeat(5000), reason: "r".repeat(5000), source: "s".repeat(500) })] })!.items[0];
    expect(got.title).toBe("a b c");
    expect([...got.summary].length).toBeLessThanOrEqual(1000);
    expect([...got.reason].length).toBeLessThanOrEqual(500);
    expect([...got.source].length).toBeLessThanOrEqual(100);
    const many = parseLookup({ items: Array.from({ length: 30 }, (_, n) => one({ url: `https://example.com/${n}` })) })!;
    expect(many.items).toHaveLength(LOOKUP_MAX_ITEMS);
    expect(parseLookup({ items: [one(), one({ title: "again" })] })!.items).toHaveLength(1);
    expect(parseLookup({ items: [one({ url: `https://example.com/${"a".repeat(2000)}` })] })).toBeNull();
    expect(parseLookup({ items: [one({ url: "https://example.com/a b" })] })).toBeNull();
  });

  it("reading never throws, and the column is read with the same care as the answer", () => {
    const hostile = { get items(): unknown[] { throw new Error("no"); } };
    expect(parseLookup(hostile)).toBeNull();
    expect(storedLookup(null)).toBeNull();
    expect(storedLookup("")).toBeNull();
    expect(storedLookup("not json")).toBeNull();
    expect(storedLookup('"text"')).toBeNull();
    expect(storedLookup('{"items":[{"url":"javascript:alert(1)","title":"x"}]}')).toBeNull();
    const kept = parseLookup({ items: [one()] });
    expect(storedLookup(lookupColumn(kept))).toEqual(kept);
    expect(lookupColumn(null)).toBeNull();
    expect(lookupView(lookupColumn(kept))).toEqual({ items: kept!.items });
    expect(lookupView(null)).toBeNull();
  });
});

describe("core#142: what the built-in assistant may do with the lookup", () => {
  const entries = [{ kind: "repository", title: "example-org/example-repo", url: REPO, source: "github", reason: "r", confidence: 0.95, summary: "s" }];

  it("a point is the mark, what is said, and the link; never longer than a point, and the link is never cut", () => {
    expect(lookupPoints([{ url: REPO, text: SAID }], entries, PREFIX_ZH, 300)).toEqual([`${PREFIX_ZH}${SAID} ${REPO}`]);
    expect(lookupPoints([{ url: `${REPO}/`, text: "  It is a\ntypesetting tool.  " }], entries, PREFIX_EN, 300)).toEqual([`${PREFIX_EN}It is a typesetting tool. ${REPO}`]);
    // The mark and the link are the core's to write: an answer that wrote them too does not get them twice.
    expect(lookupPoints([{ url: REPO, text: `${PREFIX_ZH}${SAID} ${REPO}` }], entries, PREFIX_ZH, 300)).toEqual([`${PREFIX_ZH}${SAID} ${REPO}`]);
    const long = `https://example.com/${"a".repeat(LOOKUP_URL_MAX_IN_POINT - 20)}`;
    expect([...long].length).toBe(LOOKUP_URL_MAX_IN_POINT);
    const [point] = lookupPoints([{ url: long, text: "字".repeat(500) }], [{ ...entries[0], url: long }], PREFIX_EN, 300);
    expect([...point].length).toBeLessThanOrEqual(300);
    expect(point.endsWith(` ${long}`)).toBe(true);
    expect(point.startsWith(PREFIX_EN)).toBe(true);
    // What the model is asked to keep its sentence to is said whole, in either language, beside the longest address a point may hold.
    for (const mark of [PREFIX_ZH, PREFIX_EN]) expect(300 - [...mark].length - 1 - LOOKUP_URL_MAX_IN_POINT).toBeGreaterThanOrEqual(LOOKUP_SAID_CHARS);
    const said = `${"a".repeat(LOOKUP_SAID_CHARS - 1)}.`;
    expect(lookupPoints([{ url: long, text: said }], [{ ...entries[0], url: long }], PREFIX_EN, 300)).toEqual([`${PREFIX_EN}${said} ${long}`]);
  });

  it("an address that was not handed out, an entry named twice, nothing said, and anything that is not such a list are left out; at most two", () => {
    const three = [entries[0], { ...entries[0], url: "https://example.com/2" }, { ...entries[0], url: "https://example.com/3" }];
    expect(lookupPoints([{ url: "https://evil.example/x", text: SAID }, { url: REPO, text: "" }, { url: REPO }, { text: SAID }, null, "x", 3], three, PREFIX_ZH, 300)).toEqual([]);
    expect(lookupPoints([{ url: REPO, text: "一" }, { url: REPO, text: "二" }], three, PREFIX_ZH, 300)).toEqual([`${PREFIX_ZH}一 ${REPO}`]);
    expect(lookupPoints(three.map((e) => ({ url: e.url, text: "一句话。" })), three, PREFIX_ZH, 300)).toHaveLength(2);
    for (const raw of [undefined, null, "x", {}, 7]) expect(lookupPoints(raw, three, PREFIX_ZH, 300)).toEqual([]);
  });

  it("the names only the lookup gave: its address, its title, the name of a repository; not what the item itself says", () => {
    expect(lookupNames(entries, POST_ANSWER.data.title).sort()).toEqual(["example-org/example-repo", "example-repo", "github.com/example-org/example-repo"]);
    // The post names the project itself: the name is the item's, and may be written about it.
    expect(lookupNames(entries, "Example-Repo 上手：三步装好")).toEqual(["github.com/example-org/example-repo", "example-org/example-repo"]);
    expect(lookupNames([{ ...entries[0], title: "a/b", url: "https://x.io/a" }], "")).toEqual(["x.io/a"]);
    expect(mentions("介绍 Example-Repo 的帖子", ["example-repo"])).toBe(true);
    expect(mentions("见 github.com/example-org/Example-Repo", ["github.com/example-org/example-repo"])).toBe(true);
    // A name in Latin letters counts as a whole word only.
    expect(mentions("a high score", ["core"])).toBe(false);
    expect(mentions("the core of it", ["core"])).toBe(true);
    expect(mentions("讲松木置物架的做法", ["松木置物架"])).toBe(true);
    expect(mentions(undefined, ["example-repo"])).toBe(false);
    expect(isLookupPoint(`${PREFIX_ZH}一句话 ${REPO}`, entries, PREFIX_ZH)).toBe(true);
    expect(isLookupPoint(`一句话 ${REPO}`, entries, PREFIX_ZH)).toBe(false);
    expect(isLookupPoint(`${PREFIX_ZH}一句话`, entries, PREFIX_ZH)).toBe(false);
  });

  it("an entry whose address a point cannot hold is not handed to the analysis; the item still has it", async () => {
    const long = `https://mp.weixin.qq.com/s?__biz=${"A".repeat(200)}`;
    const column = lookupColumn(parseLookup(related([{ ...ENTRY, url: long }, ENTRY])));
    expect(lookupView(column)!.items.map((i) => i.url)).toEqual([long, REPO]);
    expect(lookupForAnalysis(column).map((i) => i.url)).toEqual([REPO]);
    const { env, pages, modelCalls, ann } = await world();
    pages.set(POST_URL, answerWith(related([{ ...ENTRY, url: long }])));
    const id = await save(env, ann, POST_URL);
    await runMinute(env);
    expect((await detail(env, ann, id)).auto_lookup.items[0].url).toBe(long);
    const [asked] = analysisCalls(modelCalls);
    expect(inputOf(asked)).not.toHaveProperty("auto_lookup");
    expect(asked.request.system).not.toContain("auto_lookup");
  });

  it("an answer that writes what was found as the item's own is asked for again without the lookup, and that answer is the one kept", async () => {
    const leaking = { ...OWN, summary: "介绍开源排版工具 example-repo，半年涨到两万多星。", from_lookup: [{ url: REPO, text: SAID }] };
    const { env, pages, modelCalls, ann } = await world((input) => (input.auto_lookup ? leaking : OWN));
    pages.set(POST_URL, POST_ANSWER);
    const id = await save(env, ann, POST_URL);
    await runMinute(env);
    const asked = analysisCalls(modelCalls);
    expect(asked).toHaveLength(2);
    expect(inputOf(asked[0])).toHaveProperty("auto_lookup");
    // The second request is the one an item without a lookup gets: no block, no rule, no correction.
    expect(inputOf(asked[1])).not.toHaveProperty("auto_lookup");
    expect(inputOf(asked[1])).not.toHaveProperty("correction");
    expect(asked[1].request.system).not.toContain("auto_lookup");
    const { auto_lookup: _block, ...facts } = inputOf(asked[0]);
    expect(inputOf(asked[1])).toEqual(facts);
    const view = await detail(env, ann, id);
    expect(view.analysis.summary).toBe(opened(OWN.summary));
    expect(view.analysis.points).toEqual(OWN.points);
    expect(JSON.stringify(view.analysis)).not.toContain("example-repo");
    // The item still has what was found, for whoever shows it apart.
    expect(view.auto_lookup.items[0].url).toBe(REPO);
  });

  it("when no second answer comes: a point, a key fact or a hint written that way is left out, and the points from the lookup stay", async () => {
    const leaking = {
      ...OWN,
      key_fact: "开源项目 example-repo，两万多星",
      points: [OWN.points[0], "这个项目是 example-org/example-repo，半年前开源。", `见 ${REPO}`],
      related_hint: "和之前存的 example-repo 文章有关。",
      from_lookup: [{ url: REPO, text: SAID }],
    };
    const { env, pages, modelCalls, ann } = await world((input, n) => (n === 1 ? leaking : "sorry, no JSON this time"));
    pages.set(POST_URL, POST_ANSWER);
    const id = await save(env, ann, POST_URL);
    await runMinute(env);
    expect(analysisCalls(modelCalls)).toHaveLength(2);
    const view = await detail(env, ann, id);
    expect(view.analysis).toMatchObject({ unavailable: false, summary: opened(OWN.summary), key_fact: "", related_hint: null });
    expect(view.analysis.points).toEqual([OWN.points[0], `${PREFIX_ZH}${SAID} ${REPO}`]);
  });

  it("when no second answer comes and it is the summary: the attempt fails, and the next one is made as for an item without a lookup", async () => {
    const leaking = { ...OWN, summary: "介绍开源排版工具 example-repo，半年涨到两万多星。" };
    const { env, pages, modelCalls, ann } = await world((input, n) => (n === 1 ? leaking : n === 2 ? "sorry, no JSON this time" : OWN));
    pages.set(POST_URL, POST_ANSWER);
    const id = await save(env, ann, POST_URL);
    await runMinute(env);
    expect(await rowOf(env, id)).toMatchObject({ analysed_at: null, analysis_attempts: 1, analysis_outage_attempts: 0 });
    expect((await detail(env, ann, id)).analysis).toBeNull();
    await runMinute(env);
    const asked = analysisCalls(modelCalls);
    expect(asked).toHaveLength(3);
    expect(inputOf(asked[2])).not.toHaveProperty("auto_lookup");
    expect(asked[2].request.system).not.toContain("auto_lookup");
    const view = await detail(env, ann, id);
    expect(view.analysis).toMatchObject({ unavailable: false, summary: opened(OWN.summary) });
    expect(view.analysis.points).toEqual(OWN.points);
  });

  it("an answer asked for again for its points or its language, that then writes what was found as the item's own, does not take the place of a first that kept it apart", async () => {
    // The second answer has neither flaw and can be handed in, so by the two flaws alone it is the better one.
    const leaking = { ...OWN, summary: "介绍开源排版工具 example-repo，半年涨到两万多星。", from_lookup: [{ url: REPO, text: SAID }] };
    const english = { summary: "A post about an open-source typesetting tool that reached 21K stars in half a year, with no project named.", key_fact: "Short-video post", points: ["The post is only a title and topics."], verdict: "good_to_know" };
    const CASES: { name: string; first: Record<string, unknown>; told: string; points: string[] }[] = [
      { name: "no key point", first: { ...OWN, points: [], from_lookup: [{ url: REPO, text: SAID }] }, told: "had no key point", points: [`${PREFIX_ZH}${SAID} ${REPO}`] },
      { name: "not in the language the owner reads", first: english, told: "was not in", points: english.points },
    ];
    for (const [n, { name, first, told, points }] of CASES.entries()) {
      // One account and one address each: the two share a database.
      const { env, pages, modelCalls } = await world((_input, nth) => (nth === 1 ? first : leaking));
      const who = await signInMine(env, `reader${n}@example.com`, "zh");
      const addr = `${POST_URL}-${n}`;
      pages.set(addr, POST_ANSWER);
      const id = await save(env, who, addr);
      await runMinute(env);
      const asked = analysisCalls(modelCalls);
      expect(asked, name).toHaveLength(2);
      // The first answer kept the lookup apart, so the second request is the first with the correction: the lookup is still given.
      const { correction, ...again } = inputOf(asked[1]);
      expect(correction, name).toContain(told);
      expect(again, name).toEqual(inputOf(asked[0]));
      expect(again, name).toHaveProperty("auto_lookup");
      expect(asked[1].request.system, name).toBe(asked[0].request.system);
      // The first answer is the one kept, with its flaw: the item is analysed, the attempt did not fail, and no
      // field about the item holds the name only the lookup gave.
      expect(await rowOf(env, id), name).toMatchObject({ analysis_attempts: 0 });
      const view = await detail(env, who, id);
      expect(view.analysis, name).toMatchObject({ unavailable: false, summary: opened(String(first.summary)), key_fact: first.key_fact });
      expect(view.analysis.points, name).toEqual(points);
      expect(view.analysis.summary, name).not.toContain("example-repo");
    }
  });

  it("a point the answer itself wrote in the core's form is kept as it is, and its entry is not said twice; the points of the item make room", async () => {
    const own = `${PREFIX_ZH}可能是一个开源的排版工具。 ${REPO}`;
    const { env, pages, ann } = await world(() => ({ ...OWN, points: ["第一点，说帖子本身。", "第二点，也说帖子本身。", own], from_lookup: [{ url: REPO, text: SAID }] }));
    pages.set(POST_URL, POST_ANSWER);
    const id = await save(env, ann, POST_URL);
    await runMinute(env);
    expect((await detail(env, ann, id)).analysis.points).toEqual(["第一点，说帖子本身。", "第二点，也说帖子本身。", own]);

    const second = await signInMine(env, "bob@example.com", "zh");
    pages.set(`${POST_URL}-2`, answerWith(related([ENTRY, { ...ENTRY, url: "https://github.com/a/other", title: "a/other" }])));
    const world2 = await world(() => ({ ...OWN, points: ["第一点。", "第二点。", "第三点。"], from_lookup: [{ url: REPO, text: "甲。" }, { url: "https://github.com/a/other", text: "乙。" }] }));
    world2.pages.set(`${POST_URL}-2`, answerWith(related([ENTRY, { ...ENTRY, url: "https://github.com/a/other", title: "a/other" }])));
    const id2 = await save(world2.env, second, `${POST_URL}-2`);
    await runMinute(world2.env);
    expect((await detail(world2.env, second, id2)).analysis.points).toEqual(["第一点。", `${PREFIX_ZH}甲。 ${REPO}`, `${PREFIX_ZH}乙。 https://github.com/a/other`]);
  });

  it("an analysis written in English begins such a point in English", async () => {
    const { env, pages } = await world(() => ({ summary: "A post about an open-source typesetting tool that reached 21K stars in half a year, with no project named.", key_fact: "Short-video post", points: ["The post is only a title and topics."], verdict: "good_to_know", from_lookup: [{ url: REPO, text: "The post may be about an open-source typesetting tool for print." }] }));
    const eve = await signInMine(env, "eve@example.com", "en");
    pages.set(POST_URL, POST_ANSWER);
    const id = await save(env, eve, POST_URL);
    await runMinute(env);
    const view = (await call(env, "GET", `/v1/items/${id}`, { token: eve.token })).json;
    expect(view.analysis.points).toEqual(["The post is only a title and topics.", `${PREFIX_EN}The post may be about an open-source typesetting tool for print. ${REPO}`]);
  });
});

describe("core#142: the lookup goes with the item", () => {
  it("in the export; gone when the item is deleted, when its term ends and its copy is removed, and with the account", async () => {
    const { env, pages, ann } = await world(undefined, { ARCHIVE_RETENTION_DAYS: "7" });
    for (const n of [1, 2, 3]) pages.set(`${POST_URL}-${n}`, POST_ANSWER);
    const [deleted, expiring, kept] = [await save(env, ann, `${POST_URL}-1`), await save(env, ann, `${POST_URL}-2`), await save(env, ann, `${POST_URL}-3`)];
    await runMinute(env);
    const exported = (await call(env, "GET", "/v1/export", { token: ann.token })).json;
    expect(exported.items).toHaveLength(3);
    for (const item of exported.items) expect(item.auto_lookup.items[0].url).toBe(REPO);

    // Deleted by the user: the row is gone, and the column with it.
    expect((await call(env, "DELETE", `/v1/items/${deleted}`, { token: ann.token })).status).toBe(204);
    expect(await db(env, "SELECT id FROM items WHERE id = ?", deleted)).toEqual([]);

    // Its term ends: nobody is given it any more; the archived copy holds it until the copy is removed, as it holds the body.
    expect((await call(env, "PUT", `/v1/items/${kept}/pin`, { token: ann.token })).status).toBe(204);
    advance(31 * DAY);
    expect(await expireItems(env)).toBe(1);
    expect((await call(env, "GET", `/v1/items/${expiring}`, { token: ann.token })).status).toBe(404);
    expect((await call(env, "GET", "/v1/export", { token: ann.token })).json.items.map((i: any) => i.id)).toEqual([kept]);
    advance(8 * DAY);
    await cleanArchive(env);
    expect(await db(env, "SELECT id FROM items WHERE id = ?", expiring)).toEqual([]);

    // With the account.
    expect((await db(env, "SELECT auto_lookup FROM items"))[0].auto_lookup).toContain("example-repo");
    expect((await call(env, "DELETE", "/v1/account", { token: ann.token, body: { confirm_email: ann.email } })).status).toBe(204);
    expect(await db(env, "SELECT id FROM items")).toEqual([]);
  });

  it("the words a client shows with it are served from the contract", async () => {
    const meta = (await call(makeEnv(), "GET", "/v1/meta")).json;
    expect(meta.shared_rules.auto_lookup.label).toEqual({ zh: "自动查找，不是视频内容", en: "Found automatically, not from the video" });
    expect(meta.shared_rules.auto_lookup.point_prefix).toEqual({ zh: PREFIX_ZH, en: PREFIX_EN });
    // The line under the heading, as the user-experience review settled it (spec#49).
    expect(meta.shared_rules.auto_lookup.note).toEqual({
      zh: "根据这条帖子上的文字、作者和话题自动找到的。不是视频里说的，也不是帖子里写的，可能找错。",
      en: "Found automatically from this post's caption, author and topics. Not what the video says, and not written in the post. It may be wrong.",
    });
    // What an assistant is told has a place where the mark goes: served here as written, with the place not filled
    // (core#238). With a context the core puts in the mark it gives beside it (auto-lookup-note-language-238.test.ts).
    expect(meta.shared_rules.auto_lookup.assistant_note.zh).toContain("那条要点以「{point_prefix}」开头");
    expect(meta.shared_rules.auto_lookup.assistant_note.zh).toContain("根据这条帖子上的文字、作者和话题在公开网页上自动找到的");
    expect(meta.shared_rules.auto_lookup.assistant_note.en).toContain('that point begins with "{point_prefix}" and holds the link');
    // The heading of the block and the mark of a point say the same thing in the same words.
    expect(PREFIX_EN.startsWith("Found automatically")).toBe(true);
    expect(meta.shared_rules.auto_lookup.label.en.startsWith("Found automatically")).toBe(true);
    expect(Object.keys(meta.shared_rules.auto_lookup).sort()).toEqual(["assistant_note", "description", "label", "note", "point_prefix"]);
    // The words the product does not use are not in them.
    for (const text of Object.values(meta.shared_rules.auto_lookup).flatMap((v: any) => (typeof v === "string" ? [v] : Object.values(v)))) expect(String(text)).not.toMatch(/搜索|search/i);
  });
});

void signIn;
