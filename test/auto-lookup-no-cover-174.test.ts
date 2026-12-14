// core#174: two things the tests of the lookup (auto-lookup-142.test.ts) and of the list of sources a reader
// cannot get into (channels-cover-167.test.ts) left open between them.
//
// 1. A post of a source in the list that is only a title, with no cover and no picture of the screen, is analysed
//    because the lookup found something about it: the one place where the lookup has a say in whether the content
//    was had (core#167). Such a post has next to nothing of its own to fill a summary with, so it is where a model
//    is most likely to write what was found as if the post said it. The check against that (builtin.ts: a field
//    about the item that holds a name only the lookup gave) does not look at whether the item has a picture, but
//    every case that held it used a post with a cover. These hold it for the post without one.
// 2. An address outside the list that comes with something found and too few words is judged by its words, as
//    every item outside the list is: the content was not had, whatever was found.
//
// The reading service and the model are stand-ins. The answers have the service's shape; every value is made up
// (the captions, the author, the time, the counts, the addresses, the project the lookup "found"). Nothing here
// was read from anywhere, and no request leaves the test.
import { describe, expect, it } from "vitest";
import { runMinute } from "../src/cron";
import type { Env } from "../src/env";
import { closedSource } from "../src/services/sources";
import { POST_ANSWER } from "./auto-lookup-fixture";
import { ADMIN, builtinModel, call, db, idem, LLM, makeEnv, signInMine, type Outbound, type Session } from "./helpers";

const RUNNER = "https://runner.example.net";
/** A Channels share link: a row of the list (the cover is wanted, the video is never read, `video_only`). */
const SPH = "https://weixin.qq.com/sph/sphExample74";
/** What the lookup found about the post (core#142), in the service's shape: the made-up entry of the lookup's own tests. */
const FOUND = POST_ANSWER.related;
const ENTRY = FOUND.items[0];
const REPO = ENTRY.url;
const PREFIX_ZH = "自动查找（不是视频内容）：";
/** Words only the lookup gave: the post says none of them, so none may stand in a field about the post. */
const ONLY_LOOKUP = ["example-repo", "example-org", "github.com"];

/** The lines the service writes under a caption. */
const LINES = "\n\n作者：示例作者\n发布：2026-12-01 12:00（北京时间）\n点赞 128 · 转发 64 · 评论 8 · 收藏 256";
/** A caption that is a title and topics: 13 characters of the author's own. */
const CAPTION = "一个周末做的小工具，开源了#开源项目#效率工具";
const TITLE = "一个周末做的小工具，开源了";
/** The service's answer for the post: no `cover` beside `data`, and what it looked up. */
const POST = { code: 200, status: 20000, data: { title: TITLE, url: SPH, content: CAPTION + LINES }, video: { state: "unavailable", seconds: null }, related: FOUND };

/** What the stand-in for the model says of the post itself when it keeps the lookup apart, and of the entry. */
const OWN = { summary: "一条视频号帖子，只有一句标题，说周末做了一个小工具并且开源了。", key_fact: "视频号帖子，作者示例作者", points: ["帖子只有标题和话题，视频没有读到。"], verdict: "good_to_know" };
const SAID = "这条帖子讲的可能是一个开源的排版工具，把纯文字排成可以直接印的版面。";
/** What it says when it is asked without the lookup. Other words than `OWN`, so that which answer was kept can be told. */
const PLAIN = {
  summary: "一条只有标题的视频号帖子：作者说周末做了一个小工具，已经开源，没有说是什么工具。",
  key_fact: "视频号帖子，只有一句标题",
  points: ["帖子没有写工具的名字，也没有写它是做什么的。"],
  related_hint: "和之前存的几条讲开源小工具的帖子可以放在一起看。",
  verdict: "good_to_know",
};
/** The three fields the owner reads about the item, each with what only the lookup gave written into it as the post's own. */
const WRITTEN_AS_OWN = {
  summary: "一条视频号帖子，介绍开源排版工具 example-repo：把纯文字排成可以直接印的版面。",
  key_fact: "视频号帖子，讲的是开源项目 example-org/example-repo，半年涨到两万多星",
  related_hint: "可以和 github.com/example-org/example-repo 上的说明对照着看，那里写了它怎么排版。",
};

type Answer = (input: any, n: number) => unknown;

/** The core with the runner in the `jina` slot and the built-in assistants on a model stand-in. `analysis` answers the n-th request about an item (from 1). */
async function world(analysis: Answer) {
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
  const env = makeEnv({ ...LLM, OUTBOUND: outbound });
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
const picturesOf = (env: Env, id: string) => db(env, "SELECT asset_id FROM item_attachments WHERE item_id = ?", id);
const analysisCalls = (calls: any[]) => calls.filter((c) => c.request.system.startsWith("You analyse"));
const contentOf = (c: any) => c.request.messages[0].content;
const inputOf = (c: any) => JSON.parse(typeof contentOf(c) === "string" ? contentOf(c) : contentOf(c).find((b: any) => b.type === "text").text);

/**
 * The post as it stands once it was read: in the list, the content was had on account of what was found, and it has
 * no picture. Without what was found it would be one of which nothing was had (held in channels-cover-167.test.ts).
 */
async function expectHadByLookupAlone(env: Env, id: string) {
  expect(closedSource(SPH)).toMatchObject({ cover: true, reason: "video_only" });
  const row = await rowOf(env, id);
  expect(row).toMatchObject({ fetch_state: "done", content_unavailable: 0, unavailable_reason: null, title: TITLE, body: CAPTION + LINES, video_state: "unavailable" });
  expect(JSON.parse(row.auto_lookup).items.map((i: any) => i.url)).toEqual([REPO]);
  expect(await picturesOf(env, id)).toEqual([]);
}

/** The first request about such a post: one text and no picture, the lookup as a block of its own, the rule about it last. */
function expectAskedWithLookup(first: any) {
  expect(typeof contentOf(first)).toBe("string");
  expect(first.request.system).not.toContain("picture");
  expect(first.request.system).toContain(`"auto_lookup" is not the item`);
  expect(inputOf(first)).toMatchObject({ title: TITLE, content: CAPTION + LINES, auto_lookup: [{ url: REPO, title: ENTRY.title }] });
}

/** A request made as for an item that has no lookup: the first one's facts less the block, its instructions less the rule, no correction. */
function expectAskedWithout(again: any, first: any) {
  const { auto_lookup: _block, ...facts } = inputOf(first);
  expect(inputOf(again)).toEqual(facts);
  expect(typeof contentOf(again)).toBe("string");
  expect(again.request.system).not.toContain("auto_lookup");
  expect(again.request.system).not.toContain("from_lookup");
  expect(first.request.system.startsWith(again.request.system + " ")).toBe(true);
}

describe("core#174: only a title, no cover and no picture of the screen, analysed because the lookup found something", () => {
  it.each(Object.entries(WRITTEN_AS_OWN))("the model writes what was found into `%s` as the post's own: the answer asked for again without the lookup is the one kept, and nothing of the lookup is in the summary, the key fact or the hint", async (field, text) => {
    const leaking = { ...OWN, [field]: text, from_lookup: [{ url: REPO, text: SAID }] };
    const { env, pages, modelCalls, ann } = await world((input) => (input.auto_lookup ? leaking : PLAIN));
    pages.set(SPH, POST);
    const id = await save(env, ann, SPH);
    await runMinute(env);
    await expectHadByLookupAlone(env, id);

    const asked = analysisCalls(modelCalls);
    expect(asked).toHaveLength(2);
    expectAskedWithLookup(asked[0]);
    expectAskedWithout(asked[1], asked[0]);

    // The attempt did not fail: the item is analysed, and every field is the second answer's.
    expect(await rowOf(env, id)).toMatchObject({ analysis_attempts: 0, content_unavailable: 0, unavailable_reason: null });
    const view = await detail(env, ann, id);
    expect(view).toMatchObject({ content_unavailable: false, stage: "analysed" });
    expect(view).not.toHaveProperty("unavailable_reason");
    // No picture was looked at, so nothing of the core's stands before the model's own summary.
    expect(view.analysis).toMatchObject({ unavailable: false, summary: PLAIN.summary, key_fact: PLAIN.key_fact, related_hint: PLAIN.related_hint, verdict: PLAIN.verdict });
    // An answer asked for without the lookup says nothing from it: no point with the mark either.
    expect(view.analysis.points).toEqual(PLAIN.points);
    for (const word of ONLY_LOOKUP) expect(JSON.stringify(view.analysis), word).not.toContain(word);
    // The list does not carry it either.
    const today = await call(env, "GET", "/v1/items?state=today", { token: ann.token });
    expect(today.json.items.map((i: any) => i.id)).toEqual([id]);
    for (const word of ONLY_LOOKUP) expect(today.text, word).not.toContain(word);
    // The item still has what was found, for whoever shows it apart.
    expect(view.auto_lookup.items.map((i: any) => i.url)).toEqual([REPO]);
  });

  it("no second answer comes, and it is the key fact, a point and the hint that were written that way: they are left out, the summary is the model's own, and what it took from the lookup stays a point with the mark and the link", async () => {
    const leaking = {
      ...OWN,
      key_fact: WRITTEN_AS_OWN.key_fact,
      points: [OWN.points[0], "这个项目是 example-repo，半年前开源。"],
      related_hint: WRITTEN_AS_OWN.related_hint,
      from_lookup: [{ url: REPO, text: SAID }],
    };
    const { env, pages, modelCalls, ann } = await world((_input, n) => (n === 1 ? leaking : "sorry, no JSON this time"));
    pages.set(SPH, POST);
    const id = await save(env, ann, SPH);
    await runMinute(env);
    await expectHadByLookupAlone(env, id);

    const asked = analysisCalls(modelCalls);
    expect(asked).toHaveLength(2);
    expectAskedWithLookup(asked[0]);
    expectAskedWithout(asked[1], asked[0]);

    expect(await rowOf(env, id)).toMatchObject({ analysis_attempts: 0, content_unavailable: 0 });
    const view = await detail(env, ann, id);
    expect(view).toMatchObject({ content_unavailable: false, stage: "analysed" });
    expect(view.analysis).toMatchObject({ unavailable: false, summary: OWN.summary, key_fact: "", related_hint: null, verdict: OWN.verdict });
    expect(view.analysis.points).toEqual([OWN.points[0], `${PREFIX_ZH}${SAID} ${REPO}`]);
    // The three fields about the item, and the point that is the item's: nothing of the lookup.
    for (const text of [view.analysis.summary, view.analysis.key_fact, view.analysis.related_hint ?? "", view.analysis.points[0]]) {
      for (const word of ONLY_LOOKUP) expect(text, word).not.toContain(word);
    }
  });

  it("no second answer comes, and it is the summary: the attempt fails, the item stays one whose content was had, and the next attempt is made without the lookup and kept", async () => {
    const leaking = { ...OWN, summary: WRITTEN_AS_OWN.summary, from_lookup: [{ url: REPO, text: SAID }] };
    const { env, pages, modelCalls, ann } = await world((_input, n) => (n === 1 ? leaking : n === 2 ? "sorry, no JSON this time" : PLAIN));
    pages.set(SPH, POST);
    const id = await save(env, ann, SPH);
    await runMinute(env);
    await expectHadByLookupAlone(env, id);

    // A summary cannot be left out: nothing is handed in, and the owner is shown no analysis rather than this one.
    expect(await rowOf(env, id)).toMatchObject({ analysed_at: null, analysis_attempts: 1, analysis_outage_attempts: 0 });
    expect((await detail(env, ann, id)).analysis).toBeNull();
    const first = analysisCalls(modelCalls);
    expect(first).toHaveLength(2);
    expectAskedWithLookup(first[0]);
    expectAskedWithout(first[1], first[0]);

    await runMinute(env);
    const asked = analysisCalls(modelCalls);
    expect(asked).toHaveLength(3);
    expectAskedWithout(asked[2], asked[0]);
    // The failure did not make it an item of which nothing was had.
    await expectHadByLookupAlone(env, id);
    const view = await detail(env, ann, id);
    expect(view).toMatchObject({ content_unavailable: false, stage: "analysed" });
    expect(view).not.toHaveProperty("unavailable_reason");
    expect(view.analysis).toMatchObject({ unavailable: false, summary: PLAIN.summary, key_fact: PLAIN.key_fact, related_hint: PLAIN.related_hint });
    expect(view.analysis.points).toEqual(PLAIN.points);
    for (const word of ONLY_LOOKUP) expect(JSON.stringify(view.analysis), word).not.toContain(word);
    expect(view.auto_lookup.items.map((i: any) => i.url)).toEqual([REPO]);
  });
});

describe("core#174: an address outside the list, with something found and too few words", () => {
  /** Under the floor every page has (60 characters, blanks aside). */
  const FEW = "松木置物架 #手作";
  const shown = { kind: "repository", title: "pine/shelf", url: "https://github.com/pine/shelf", source: "github", reason: "r", confidence: 0.9, summary: "s".repeat(400), shown: true };
  const page = (more: Record<string, unknown> = {}) => ({ code: 200, data: { title: "松木置物架", content: FEW }, video: { state: "unavailable", seconds: null }, ...more });
  /** Everything of a row but what names the item, its address and the lookup. */
  const sameBut = (row: any) => {
    const { id: _id, user_id: _user, url: _url, url_key: _key, auto_lookup: _lookup, claim_id: _claim, dispatch_to: _to, ...rest } = row;
    return rest;
  };

  it.each([
    ["another site", "https://example.org/post/short"],
    ["the rest of the bare domain a Channels share link is on", "https://weixin.qq.com/sphx/short"],
    ["another page of Channels", "https://channels.weixin.qq.com/web/other/short"],
    ["an official-account article", "https://mp.weixin.qq.com/s/short"],
  ])("%s: too little text is too little text, whatever was found; the content was not had, no reason is given, and the model is not asked", async (_name, base) => {
    const { env, pages, modelCalls, ann } = await world(() => OWN);
    const bob = await signInMine(env, "bob@example.com", "zh");
    const [plain, looked] = [`${base}-plain`, `${base}-looked`];
    // In no row of the list: nothing but its words says whether its content was had.
    for (const addr of [plain, looked]) expect(closedSource(addr), addr).toBeNull();
    pages.set(plain, page());
    pages.set(looked, page({ related: { state: "found", note: "n", items: [shown], searched: [], cached: false } }));
    const without = await save(env, ann, plain);
    const withIt = await save(env, bob, looked);
    // Two accounts: the built-in assistants take them in turn, so both are done after the second minute at the latest.
    await runMinute(env);
    await runMinute(env);

    const [a, b] = [await rowOf(env, without), await rowOf(env, withIt)];
    expect(a).toMatchObject({ fetch_state: "failed", content_unavailable: 1, unavailable_reason: null, body: null, opening: "", title: "松木置物架", auto_lookup: null });
    expect(a.analysed_at).not.toBeNull();
    // What was found changes the one column, and nothing else of the row.
    expect(sameBut(b)).toEqual(sameBut(a));
    expect(JSON.parse(b.auto_lookup).items.map((i: any) => i.url)).toEqual([shown.url]);
    for (const [who, id] of [[ann, without], [bob, withIt]] as const) {
      const view = await detail(env, who, id);
      expect(view, id).toMatchObject({ content_unavailable: true, body: null, stage: "analysed", analysis: { unavailable: true } });
      // The reason is the list's to give, and this address is not in it.
      expect(view, id).not.toHaveProperty("unavailable_reason");
    }
    // Kept all the same, apart, and given with the item.
    expect((await detail(env, bob, withIt)).auto_lookup.items.map((i: any) => i.url)).toEqual([shown.url]);
    expect(await detail(env, ann, without)).not.toHaveProperty("auto_lookup");
    expect(analysisCalls(modelCalls)).toEqual([]);
  });
});
