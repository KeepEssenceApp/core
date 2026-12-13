// The reader service's answer for Cheney's post of 2026-12-13 (core#142), with `related` beside `data`.
//
// How it was made: by the reader service's own code at its main d871dd4 (the merge of its #54), run once on this
// machine over its own fixtures and written down as it came out: `channelsResult` on `channels-cheney-openviking.json`
// and `lookupRelated` with GitHub's recorded answers (`github-search-memory-43k.json`, `github-readme-openviking.md`),
// the two article lookups finding nothing. No request was made to anyone. The post itself is the one the service
// rebuilt from the screenshot (its link is not known, and its time is a stand-in), so the address here is made up.
// One thing is not as it came out: the author's name is a stand-in (`示例作者`, of the same length), here and wherever
// the service repeats it, since this repository is public and the name is of no use to a test.
//
// `data.content` is the service's text for a Channels post as it is with the lookup off: the author's caption, then
// the service's own lines (author, time, counts, why the video is not read). It does not hold the lookup's section:
// this is the way of asking in which the service answers `related` only as a field, the one the core is built for.
export const CHENEY_URL = "https://weixin.qq.com/sph/sphCheney01";

export const CHENEY_ANSWER = {
  "code": 200,
  "status": 20000,
  "data": {
    "title": "神级AI记忆系统，不到一年狂揽43.3K+ Star",
    "url": "https://weixin.qq.com/sph/sphCheney01",
    "content": "神级AI记忆系统，不到一年狂揽43.3K+ Star#AI记忆系统#开源工具#github#Agent记忆\n\n作者：示例作者\n发布：2026-12-12 20:00（北京时间）\n点赞 41 · 转发 596 · 评论 7 · 收藏 109\n\n（微信视频号：视频本身读不到——文件要临时凭据并且加密；这里只有作者写的文案和公开数据，没有视频转写。）"
  },
  "video": {
    "state": "unavailable",
    "seconds": null
  },
  "related": {
    "state": "found",
    "note": "按文案、作者和话题自动找到的，不是视频内容，也不一定是作者本人写的；置信度 0.8 以上的 1 条已写在正文末尾。",
    "items": [
      {
        "kind": "repository",
        "title": "volcengine/OpenViking",
        "url": "https://github.com/volcengine/OpenViking",
        "source": "github",
        "reason": "文案说 43.3K Star，项目现在 43,589 star，很接近；项目名称、描述或话题里有 memory、agent；2026-01-05 创建，和文案「不到一年」一类的说法对得上；明显比第二个候选（DeusData/codebase-memory-mcp）更符合",
        "confidence": 0.95,
        "summary": "Self-evolving Context Database for AI Agents. Unify Agent Memory, Knowledge RAG and Skills.。README：The Context Database for AI Agents OpenViking is an open-source context database for AI agents — one filesystem for everything an agent knows: knowledge, memory, and skills. Most agent memory is a black box: text goes in, embeddings come out, and nobody can see what was actually stored. OpenViking organizes context as a virtual filesystem under `viking://` instead. Agents navigate it like files —…",
        "shown": true
      }
    ],
    "searched": [
      {
        "route": "find_wechat_author",
        "result": "not_found (duckduckgo: empty)"
      },
      {
        "route": "find_web_title",
        "result": "not_found (duckduckgo: empty)"
      },
      {
        "route": "github",
        "result": "ok (4)"
      },
      {
        "route": "github",
        "result": "ok (4)"
      }
    ],
    "cached": false
  }
} as const;

/** The same answer without the lookup: what the service says while the lookup is off for the core. */
export const CHENEY_ANSWER_OFF = { code: CHENEY_ANSWER.code, status: CHENEY_ANSWER.status, data: CHENEY_ANSWER.data, video: CHENEY_ANSWER.video } as const;
