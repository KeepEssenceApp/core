// internal-qa#104: a Channels share link, weixin.qq.com/sph/<id>, is a WeChat link. With the runner on it is
// asked first, so the title that is kept is the one the runner gave (the author's own sentence) and not the
// title of the shell of scripts the direct read ends on ("视频号"). Only that path of the bare domain: every
// other address keeps its class and its order, and the floor (60 characters) and the triage are as they were.
// Everything here is made up: the ids, the author, the sentences and the runner are stand-ins.
import { describe, expect, it } from "vitest";
import { runMinute } from "../src/cron";
import type { Env } from "../src/env";
import { fetchContent, platformOf } from "../src/services/fetchers";
import { ADMIN, builtinModel, call, db, idem, LLM, makeEnv, signIn, type Outbound, type Session } from "./helpers";

const RUNNER = "https://runner.example.net";
const KEY = "runner-key-0123456789";
const SHARE = "https://weixin.qq.com/sph/QaSynth104a";
const SHELL_TITLE = "视频号";
const SHELL_SITE = "Synthetic Shell Site";
/** What an author wrote, 18 characters: a title, and too little to be content. */
const SAID = "阳台两盆薄荷同日扦插靠窗那盆先生根了";
const TOPICS = "#阳台种植#扦插记录";
const AUTHOR_TITLE = "合成作者 的视频号";
/** 59 characters; with a full stop after it, 60. */
const WORDS_59 = "阳台两盆薄荷同日扦插靠窗那盆先生根了背阴那盆晚了四天才冒白根后来把两盆挪到窗边每天早上浇一次水第三周叶子大小看不出差别";

/**
 * The page the direct read ends on for a Channels share link: a title and scripts, no text. The site name is made
 * up, to show whose answer an item's site comes from.
 */
const shell = () =>
  new Response(`<html><head><title>${SHELL_TITLE}</title><meta property="og:site_name" content="${SHELL_SITE}"></head><body><script>window.__INIT__ = {"feed":"synthetic"};</script></body></html>`, {
    headers: { "content-type": "text/html; charset=utf-8" },
  });

/** What the runner answers for a Channels post: a title, the author's own words (perhaps none), and that the video cannot be read. */
const post = (address: string, title: string, content: string) => ({ code: 200, status: 20000, data: { title, url: address, content }, video: { state: "unavailable", seconds: null } });

type Hop = { by: "runner" | "direct"; address: string };

/**
 * The core with the operator's usual order (the direct read first), a stand-in runner in the `jina` slot, on or off,
 * and a direct read that only ever gets the shell. Every request is written down in the order it was made.
 */
async function world(runnerOn: boolean, extra: Partial<Env> = {}) {
  const asked: Hop[] = [];
  const posts = new Map<string, unknown>();
  const modelCalls: any[] = [];
  const model = builtinModel(modelCalls);
  const outbound: Outbound = async (url, init) => {
    if (url.startsWith("https://model.test/")) return model(url, init);
    if (url.startsWith(RUNNER + "/")) {
      const address = url.slice(RUNNER.length + 1);
      asked.push({ by: "runner", address });
      const body = posts.get(address);
      return body ? Response.json(body) : new Response("nope", { status: 502 });
    }
    asked.push({ by: "direct", address: url });
    return shell();
  };
  const env = makeEnv({ OUTBOUND: outbound, ...extra });
  const set = await call(env, "PUT", "/admin/fetch", { token: ADMIN, body: { order: ["direct", "jina", "firecrawl"], jina: { enabled: runnerOn, endpoint: RUNNER, key: KEY } } });
  expect(set.status).toBe(200);
  expect(set.json.order).toEqual(["direct", "jina", "firecrawl"]);
  expect(set.json.jina.enabled).toBe(runnerOn);
  return { env, asked, posts, modelCalls, ann: await signIn(env) };
}

/** Who was asked for this address, in order; the direct read's second User-Agent is the same hop. */
const hops = (asked: Hop[], address: string) =>
  asked
    .filter((a) => a.address === address)
    .map((a) => a.by)
    .filter((by, i, all) => by !== all[i - 1]);

async function save(env: Env, who: Session, url: string) {
  const r = await call(env, "POST", "/v1/items", { token: who.token, body: { kind: "link", url }, idem: idem() });
  expect(r.status).toBe(201);
  const id = r.json.item_id as string;
  const item = (await call(env, "GET", `/v1/items/${id}`, { token: who.token })).json;
  const [row] = await db(env, "SELECT title, title_from, site, body, fetch_state, content_unavailable, video_state FROM items WHERE id = ?", id);
  return { id, item, row };
}
const statsOf = async (env: Env) => (await db(env, "SELECT platform, path, n FROM fetch_stats ORDER BY platform, path")) as { platform: string; path: string; n: number }[];

describe("internal-qa#104: which addresses are WeChat", () => {
  it("the bare domain is WeChat only under /sph/; its other paths, look-alike hosts and every other class are as before", () => {
    const cases: [string, string][] = [
      // The share link, however it is written.
      ["https://weixin.qq.com/sph/QaSynth104a", "wechat"],
      ["http://weixin.qq.com/sph/QaSynth104a", "wechat"],
      ["https://WEIXIN.QQ.COM/sph/QaSynth104a", "wechat"],
      ["https://weixin.qq.com:443/sph/QaSynth104a", "wechat"],
      ["https://weixin.qq.com/sph/QaSynth104a?from=share#top", "wechat"],
      ["https://weixin.qq.com/sph/QaSynth104a/more", "wechat"],
      // The path that is asked for, after the address is normalized.
      ["https://weixin.qq.com/x/../sph/QaSynth104a", "wechat"],
      // The rule is the start of the path, "/sph/".
      ["https://weixin.qq.com/sph/", "wechat"],
      // The rest of the bare domain is not WeChat.
      ["https://weixin.qq.com", "other"],
      ["https://weixin.qq.com/", "other"],
      ["https://weixin.qq.com/other", "other"],
      ["https://weixin.qq.com/sph", "other"],
      ["https://weixin.qq.com/sphx/QaSynth104a", "other"],
      ["https://weixin.qq.com/SPH/QaSynth104a", "other"],
      ["https://weixin.qq.com/x/sph/QaSynth104a", "other"],
      ["https://weixin.qq.com//sph/QaSynth104a", "other"],
      ["https://weixin.qq.com/%73ph/QaSynth104a", "other"],
      ["https://weixin.qq.com/?next=/sph/QaSynth104a", "other"],
      ["https://weixin.qq.com/other#/sph/QaSynth104a", "other"],
      // Another host with the same path is not WeChat.
      ["https://notweixin.qq.com/sph/QaSynth104a", "other"],
      ["https://weixin.qq.com.example.org/sph/QaSynth104a", "other"],
      ["https://qq.com/sph/QaSynth104a", "other"],
      ["https://example.org/sph/QaSynth104a", "other"],
      ["https://example.org/weixin.qq.com/sph/QaSynth104a", "other"],
      ["not an address", "other"],
      // As before.
      ["https://mp.weixin.qq.com/s?__biz=synthetic&mid=1", "wechat"],
      ["https://mp.weixin.qq.com/", "wechat"],
      ["https://channels.weixin.qq.com/finder-preview/pages/sph?id=QaSynth104a", "wechat"],
      ["https://channels.weixin.qq.com/", "wechat"],
      ["https://www.weixin.qq.com/other", "wechat"],
      ["https://www.xiaohongshu.com/explore/QaSynth104a", "xiaohongshu"],
      ["https://xhslink.cn/o/QaSynth104a", "xiaohongshu"],
      ["https://blog.example.org/tea", "other"],
    ];
    for (const [url, platform] of cases) expect(`${url} ${platformOf(url)}`).toBe(`${url} ${platform}`);
  });
});

describe("internal-qa#104: a Channels share link with the runner on", () => {
  it("the runner is asked before the direct read; under the floor the title the runner gave is kept, not the shell's, and the content is \"not fetched\"", async () => {
    expect([...SAID]).toHaveLength(18);
    const { env, asked, posts, ann } = await world(true);
    const cases: [string, string, string, string][] = [
      // what the author wrote, the runner's title, the runner's text, the id
      ["nothing", AUTHOR_TITLE, "", "QaSynth104none"],
      ["only topics", TOPICS, "", "QaSynth104topics"],
      ["18 characters and topics", SAID, SAID, "QaSynth104short"],
    ];
    for (const [name, title, content, id] of cases) {
      const url = `https://weixin.qq.com/sph/${id}`;
      posts.set(url, post(url, title, content));
      const { item, row } = await save(env, ann, url);
      expect(hops(asked, url), name).toEqual(["runner", "direct"]);
      expect(row, name).toEqual({ title, title_from: "fetch", site: "weixin.qq.com", body: null, fetch_state: "failed", content_unavailable: 1, video_state: "unavailable" });
      expect(row.title, name).not.toBe(SHELL_TITLE);
      // The page that is kept is the runner's, and the runner names no site: the item keeps the host it was saved
      // with. The site name of the shell, which was taken while the shell came first, is no longer taken.
      expect(row.site, name).not.toBe(SHELL_SITE);
      expect(item, name).toMatchObject({ title, content_unavailable: true, body: null, video_state: "unavailable", recognized_text: null, url });
    }
    // Nothing was asked for but the three links.
    expect(new Set(asked.map((a) => a.address)).size).toBe(3);
    // Counted as WeChat now: no way read them, and their videos were not read.
    expect(await statsOf(env)).toEqual([
      { platform: "wechat", path: "none", n: 3 },
      { platform: "wechat", path: "video_failed", n: 3 },
    ]);
  });

  it("the reading itself says so: thin, by no way, with the runner's title and no text", async () => {
    const { env, asked, posts } = await world(true);
    posts.set(SHARE, post(SHARE, SAID, SAID));
    const got = await fetchContent(env, SHARE);
    expect(got).toMatchObject({ thin: true, path: "none", page: { title: SAID, text: "" }, video: { state: "unavailable" } });
    expect(hops(asked, SHARE)).toEqual(["runner", "direct"]);
  });

  it("the floor is where it was: 59 characters are \"not fetched\" with the runner's title; 60 are the content, and the direct read is not asked", async () => {
    const { env, asked, posts, ann } = await world(true);
    const under = "https://weixin.qq.com/sph/QaSynth104u59";
    const over = "https://weixin.qq.com/sph/QaSynth104o60";
    const sixty = `${WORDS_59}。`;
    expect([WORDS_59.length, sixty.length]).toEqual([59, 60]);
    posts.set(under, post(under, SAID, WORDS_59));
    posts.set(over, post(over, SAID, sixty));

    const short = await save(env, ann, under);
    expect(hops(asked, under)).toEqual(["runner", "direct"]);
    expect(short.row).toEqual({ title: SAID, title_from: "fetch", site: "weixin.qq.com", body: null, fetch_state: "failed", content_unavailable: 1, video_state: "unavailable" });

    const long = await save(env, ann, over);
    expect(hops(asked, over)).toEqual(["runner"]);
    expect(long.row).toEqual({ title: SAID, title_from: "fetch", site: "weixin.qq.com", body: sixty, fetch_state: "done", content_unavailable: 0, video_state: "unavailable" });
    expect(long.item).toMatchObject({ title: SAID, content_unavailable: false, body: sixty });
    expect(await statsOf(env)).toEqual([
      { platform: "wechat", path: "jina", n: 1 },
      { platform: "wechat", path: "none", n: 1 },
      { platform: "wechat", path: "video_failed", n: 2 },
    ]);
  });

  it("the triage is as it was: one call that sees the author's sentence as the title, the site and an empty opening; no analysis is asked for", async () => {
    const { env, posts, modelCalls, ann } = await world(true, LLM);
    posts.set(SHARE, post(SHARE, SAID, SAID));
    const { id } = await save(env, ann, SHARE);
    await runMinute(env);
    await runMinute(env);
    const kinds = modelCalls.map((c) => (c.request.system.startsWith("You sort") ? "triage" : c.request.system.startsWith("You analyse") ? "analysis" : "digest"));
    expect(kinds).toEqual(["triage"]);
    const content = modelCalls[0].request.messages[0].content;
    const input = JSON.parse(typeof content === "string" ? content : content.find((b: any) => b.type === "text").text);
    expect(input.items).toEqual([{ item_id: id, kind: "link", title: SAID, site: "weixin.qq.com", opening: "" }]);
    const after = (await call(env, "GET", `/v1/items/${id}`, { token: ann.token })).json;
    expect(after).toMatchObject({ title: SAID, content_unavailable: true, body: null, analysis: { unavailable: true } });
  });
});

describe("internal-qa#104: what is not changed", () => {
  it("the runner off: the order is the operator's and the runner is not asked; the link is counted as WeChat all the same", async () => {
    const { env, asked, posts, ann } = await world(false);
    posts.set(SHARE, post(SHARE, SAID, SAID));
    const { item, row } = await save(env, ann, SHARE);
    expect(hops(asked, SHARE)).toEqual(["direct"]);
    expect(asked.some((a) => a.by === "runner")).toBe(false);
    // Nobody read the post, so nobody has the author's sentence: the shell's title is all there is (a known limit, not this ticket's).
    expect(row).toEqual({ title: SHELL_TITLE, title_from: "fetch", site: SHELL_SITE, body: null, fetch_state: "failed", content_unavailable: 1, video_state: null });
    expect(item).toMatchObject({ title: SHELL_TITLE, content_unavailable: true, body: null });
    expect(await statsOf(env)).toEqual([{ platform: "wechat", path: "none", n: 1 }]);
  });

  it("the runner on: another path of the bare domain, a look-alike host and any other site keep the operator's order and their class", async () => {
    const { env, asked, posts, ann } = await world(true);
    const urls = ["https://weixin.qq.com/other/QaSynth104b", "https://weixin.qq.com/sphx/QaSynth104b", "https://weixin.qq.com.example.org/sph/QaSynth104b", "https://blog.example.org/sph/QaSynth104b"];
    for (const url of urls) {
      posts.set(url, post(url, SAID, SAID));
      const { row } = await save(env, ann, url);
      expect(`${url} ${hops(asked, url)}`).toBe(`${url} direct,runner`);
      // The shared rule for a link no way could read is not touched here: the first shell's title is the one kept.
      expect(row, url).toMatchObject({ title: SHELL_TITLE, title_from: "fetch", site: SHELL_SITE, body: null, fetch_state: "failed", content_unavailable: 1, video_state: "unavailable" });
    }
    expect(await statsOf(env)).toEqual([
      { platform: "other", path: "none", n: urls.length },
      { platform: "other", path: "video_failed", n: urls.length },
    ]);
  });

  it("the runner on: the WeChat addresses that already went to it first still do", async () => {
    const { env, asked, posts, ann } = await world(true);
    const urls = ["https://channels.weixin.qq.com/finder-preview/pages/sph?id=QaSynth104c", "https://mp.weixin.qq.com/s?__biz=synthetic&mid=104"];
    for (const url of urls) {
      posts.set(url, post(url, SAID, SAID));
      const { row } = await save(env, ann, url);
      expect(`${url} ${hops(asked, url)}`).toBe(`${url} runner,direct`);
      expect(row, url).toMatchObject({ title: SAID, title_from: "fetch", body: null, content_unavailable: 1 });
    }
    expect(await statsOf(env)).toEqual([
      { platform: "wechat", path: "none", n: urls.length },
      { platform: "wechat", path: "video_failed", n: urls.length },
    ]);
  });
});
