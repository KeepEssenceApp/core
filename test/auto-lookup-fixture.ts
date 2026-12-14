// The reader service's answer for a Channels post that is only a title and topics (core#142), with `related`
// beside `data`.
//
// The shape is the service's: the fields, their order and the sentences the service itself writes (the note of
// `related`, the lines under a caption, the way an entry's `reason` and `summary` are put together, the routes in
// `searched`) are as it answers for such a post. Every value is made up: the caption, the author, the time, the
// counts, the address of the post, the project the lookup "found" (`example-org/example-repo`), its numbers and its
// text, and the name of the engine in `searched`. Nothing here was read from anywhere, and no request was made.
//
// `data.content` is the service's text for a Channels post as it is with the lookup off: the author's caption, then
// the service's own lines (author, time, counts). It does not hold the lookup's section: this is the way of asking
// in which the service answers `related` only as a field, the one the core is built for. Nor does it end with the
// service's sentence on why the video is not read: the service stopped writing it for the core when it began to
// give the post's cover picture beside `data` (`cover`, core#167), and this answer has both as the service gives
// them now. The picture is made up as well: the first bytes of a PNG and four more, nothing anyone could look at.
//
// The cover matters to these tests for one reason: they hold the same post with the lookup and without it side by
// side, and a post that is only a title and topics, with no picture and nothing found about it, is one of which
// nothing was had (core#167): it is not analysed at all. With its cover it is analysed either way, and what the
// analysis may do with the lookup is what is held here. (Without a cover, the post of which something was found is
// analysed as well, as it was before core#167: that is held in channels-cover-167.test.ts.)
export const POST_URL = "https://weixin.qq.com/sph/sphExample01";

export const POST_ANSWER = {
  "code": 200,
  "status": 20000,
  "data": {
    "title": "这个开源排版工具，半年涨到 2.1 万 Star",
    "url": "https://weixin.qq.com/sph/sphExample01",
    "content": "这个开源排版工具，半年涨到 2.1 万 Star#排版工具#开源项目#github#效率工具\n\n作者：示例作者\n发布：2026-12-01 12:00（北京时间）\n点赞 128 · 转发 64 · 评论 8 · 收藏 256"
  },
  "video": {
    "state": "unavailable",
    "seconds": null
  },
  "cover": {
    "state": "ok",
    "type": "image/png",
    "bytes": 12,
    "width": null,
    "height": null,
    "base64": "iVBORw0KGgoBAgME"
  },
  "related": {
    "state": "found",
    "note": "按文案、作者和话题自动找到的，不是视频内容，也不一定是作者本人写的；置信度 0.8 以上的 1 条已写在正文末尾。",
    "items": [
      {
        "kind": "repository",
        "title": "example-org/example-repo",
        "url": "https://github.com/example-org/example-repo",
        "source": "github",
        "reason": "文案说 2.1 万 Star，项目现在 21,340 star，很接近；项目名称、描述或话题里有 typesetting、layout；2026-06-01 创建，和文案「半年」一类的说法对得上；明显比第二个候选（example-org/another-repo）更符合",
        "confidence": 0.95,
        "summary": "A typesetting tool that lays plain text out as pages ready for print.。README：example-repo is an open-source typesetting tool: write plain text, get pages laid out for print. Most tools ask for a template first; this one reads the structure of the text and chooses the layout itself. Headings, notes and tables keep their place when the page size changes. It is a stand-in written for a test and stands for no real project…",
        "shown": true
      }
    ],
    "searched": [
      {
        "route": "find_wechat_author",
        "result": "not_found (example-engine: empty)"
      },
      {
        "route": "find_web_title",
        "result": "not_found (example-engine: empty)"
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
export const POST_ANSWER_OFF = { code: POST_ANSWER.code, status: POST_ANSWER.status, data: POST_ANSWER.data, video: POST_ANSWER.video, cover: POST_ANSWER.cover } as const;
