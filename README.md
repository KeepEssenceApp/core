# KeepEssence core

KeepEssence 的核心（服务器）：Node、SQLite、本地文件，用 Docker Compose 部署在一台 Linux 机器上，前面接 Cloudflare 隧道。你可以自己部署一套，自托管说明正在重写。<!-- 等说明写好后换成链接 -->不再支持在 Cloudflare 的 Workers、D1、R2 上自托管。
The KeepEssence server: Node, SQLite and local files, deployed with Docker Compose on one Linux machine behind a Cloudflare Tunnel. You can run your own; the self-hosting guide is being rewritten.<!-- link once it is ready --> Self-hosting on Cloudflare Workers, D1 and R2 is no longer supported.

状态：1.x，内测中，部署在 keepessence.app。本地自动测试全过（见下面「测试」）；线上验过登录、存入、内置助手的初筛和解读、每日摘要、短码接入、助手经 MCP 接入。验收标准和逐条结果见 [spec 的验收标准](https://github.com/KeepEssenceApp/spec/blob/main/product/acceptance.md)。

## 它做什么

| 部分 | 用什么 | 职责 |
|---|---|---|
| HTTP API | Node（Hono） | 客户端的接口：存入、读、管理 |
| MCP 端点 | Node | 助手取活、交回；REST 与 MCP 工具一一对应 |
| 授权 | Node | 邮箱验证码登录、客户端的短码接入、助手的 OAuth；自己运行、只能粘贴固定请求头的助手另有接入凭据这条备选的路 |
| 内置助手 | Node + 进程里的定时器 | 分派助手做初筛；工作助手出四项解读和每日摘要。它们走和外部助手同一套接口 |
| 定时任务 | 进程里的定时器（`CRON=0` 关掉） | 每分钟：补抓网页、初筛、解读、每日摘要、通知。每小时：过期归档、清理 |
| 数据 | SQLite（数据目录里的 `core.sqlite`） | 条目、解读、每日摘要、笔记、设备、授权、认领、用量 |
| 附件 | 本地文件目录（数据目录下的 `files/`） | 图片与文件，地址由核心自己签发，带期限 |

## 先读

- [架构](https://github.com/KeepEssenceApp/spec/blob/main/product/architecture.md)：组件、数据模型、接口清单、认领、过期。
- [第一期技术规格](https://github.com/KeepEssenceApp/spec/blob/main/product/techspec.md)：开工范围。
- [验收标准](https://github.com/KeepEssenceApp/spec/blob/main/product/acceptance.md)：第 3 节的 K1–K22 是核心要过的条目，测试按条目命名。
- [规则](https://github.com/KeepEssenceApp/spec/blob/main/product/rules.md)：必须遵守的产品规则。
- 接口只在 [spec/contract](https://github.com/KeepEssenceApp/spec/tree/main/contract) 定。这里的 `contract/openapi.yaml` 是它的副本，照着实现，不在这里改接口。

## 代码怎么摆

| 位置 | 内容 |
|---|---|
| `contract/openapi.yaml` | 契约的副本 |
| `scripts/gen-contract.mjs` | 从契约生成 `src/generated/contract.ts`：路由、参数和请求的校验规则、数字上限、共用规则、MCP 工具清单 |
| `scripts/spec-copies.mjs` | 拿一份 spec 检出逐字节比本仓里那几份 spec 的拷贝；哪几份，清单在 `scripts/spec-copies-lib.mjs`，只这一处 |
| `src/app.ts` | 路由。每条路由都来自生成的契约，一个 `operationId` 对一个处理函数 |
| `src/handlers/` | 各接口的处理函数；`admin.ts` 是管理接口 |
| `src/services/` | 账户、条目、抓网页、读取服务顺带查到的相关原文（`lookup.ts`，单独存，不是正文）、附件、认领与交回（`work.ts`）、每日摘要、通知、Web Push、模型 |
| `src/builtin.ts` | 两只内置助手。只调用 `services/work.ts` 里外部助手也在用的函数 |
| `src/mcp.ts` | MCP 端点 |
| `src/cron.ts` | 定时任务 |
| `src/clock.ts` | 唯一的时间来源，测试靠拨它来验过期、21:00、合并通知 |
| `migrations/` | 数据库的表。启动时按文件名补跑还没跑过的，记在 `d1_migrations` 表里 |
| `test/` | 自动测试，名字以验收条目开头，例如 `K9 claims: two assistants cannot hold the same item` |
| `docs/admin-api.md` | 管理接口的定义（不在契约里） |
| `docs/pitfalls.md` | 踩过的坑 |

契约改了之后：把新的 `openapi.yaml` 拷到 `contract/`，跑 `npm run gen`，再跑测试。生成的文件要提交；有一条测试专门检查它是不是最新的。

拷贝要和 spec `main` 上的那一份逐字节相同，谁来守、什么时候红（cto 在 core#252 定的：只有每夜那一趟红）：

- **每夜一趟，红**：`.github/workflows/spec-copies.yml`（名字 `spec-copies`，job `spec-copies-nightly`），每天 17:23 UTC（04:23 AEDT）在 `main` 上取一次 spec `main` 来比。有差就红，并报出是哪一份、从第几个字节起不同；那就该把拷贝同步上来（另开单）。红的是 `nothing was compared` 时，是 spec 没取下来，不是拷贝有差。看它：仓库 Actions 页的 `spec-copies`，或 `gh run list --workflow spec-copies.yml --limit 3`。也能手动跑：`gh workflow run spec-copies.yml --ref <分支>`。
- **`ci` 里只出提示，不红**：`check` 的最后两步（`.github/workflows/ci.yml`）在每次 push 和每张 PR 上也比一次，有差时在运行上挂一条 warning、点名是哪一份，job 照绿，不挡合，也不压版本。spec 取不下来同样只是一条提示。
- 没有哪里等这趟每夜的：`release` 只听 `ci`，`spec-copies-nightly` 也不是必过的检查。定时的 workflow 只在默认分支上跑；仓库连续 60 天没有动静，GitHub 会把定时停掉，要到 Actions 页上重新打开。

比的都是跑的那一刻的 spec `main`。本机也能比，拿任意一份 spec 检出：

```sh
git clone --depth 1 https://github.com/KeepEssenceApp/spec.git /tmp/spec
node scripts/spec-copies.mjs /tmp/spec            # 严格：0 都一样；1 有差（每份一行）；2 没东西可比
node scripts/spec-copies.mjs --notice /tmp/spec   # 提示：打出同样的行，退出恒为 0
```

以后本仓再多一份 spec 的拷贝：在 `scripts/spec-copies-lib.mjs` 的 `COPIES` 里加一行（spec 里的路径、本仓里的路径），别处不用改。

## 本地开发

需要 Node 26（长期支持线；`package.json` 的 `engines` 写的是 `>=26 <27`）。

```sh
npm install
cp .dev.vars.example .dev.vars    # 本地用的密钥，不进仓库；按需改里面的值
npm run dev                       # 建本地的表，然后在 http://localhost:8801 启动
```

端口是 **8801**。

本地开发这一节用的还是 `wrangler dev`：Workers 的本地运行时，加本地的 D1 和 R2，`npm test` 也在这个运行时里跑。`wrangler.toml` 只为本地开发和测试留着；`package.json` 里的 `deploy` 脚本是 V1 时的，还没删，不再用来部署。线上跑的是 Node 那一份，本机怎么起见下面“在 Node 上运行”。

没有配发信服务时，登录验证码用管理接口取。管理接口不在契约里，用 `ADMIN_SECRET` 保护；没配 `ADMIN_SECRET` 时这些地址一律 404。全部管理接口见 [docs/admin-api.md](docs/admin-api.md)。

```sh
B=http://localhost:8801
A="Authorization: Bearer change-me-local-admin"     # .dev.vars 里的 ADMIN_SECRET

# 1 把邮箱加进邀请名单
curl -X POST $B/admin/invites -H "$A" -H 'content-type: application/json' -d '{"email":"me@example.com"}'

# 2 取一个登录验证码（6 位，10 分钟有效，只能用一次）
curl -X POST $B/admin/login-codes -H "$A" -H 'content-type: application/json' -d '{"email":"me@example.com"}'

# 3 用验证码登录，得到这台设备的凭据（只返回这一次）
curl -X POST $B/v1/auth/sessions -H 'content-type: application/json' \
  -d '{"email":"me@example.com","code":"123456","device_name":"终端","client":"web","timezone":"Asia/Shanghai"}'

# 4 存入一条
curl -X POST $B/v1/items -H "Authorization: Bearer <上一步的 credential>" \
  -H 'Idempotency-Key: my-first-save' -H 'content-type: application/json' \
  -d '{"kind":"link","url":"https://example.com/"}'
```

`POST /admin/invites` 也可以一次加一批：`{"emails":["a@example.com","b@example.com"]}`。`GET /admin/invites` 列出名单，`DELETE /admin/invites`（请求体同第 1 步）移出名单。

### 管理接口

给运营者的后台用的接口，都在 `/admin/` 下，定义在 [docs/admin-api.md](docs/admin-api.md)，代码在 `src/handlers/admin.ts`。后台是做什么的见 [spec 的管理后台](https://github.com/KeepEssenceApp/spec/blob/main/product/admin.md)。

| 接口 | 做什么 |
|---|---|
| `GET /admin/overview` | 概览：用户、邀请、条目、解读、每日摘要、笔记的数量，等着初筛和解读的条数，内置助手的用量，定时任务上次跑完的时间，模型、发信、通知有没有配好 |
| `GET` `POST` `DELETE /admin/invites`、`POST /admin/login-codes` | 邀请名单和登录验证码 |
| `GET /admin/users`、`GET /admin/users/{id}` | 账户列表（可按邮箱查找、按状态筛选）和单个账户的设备、助手、近 30 天数量、各助手用量 |
| `POST /admin/users/{id}/suspend`、`…/restore` | 停用和恢复 |
| `POST /admin/users/{id}/sign-out`、`DELETE /admin/users/{id}/devices/{device_id}` | 让全部设备退出、撤销单个设备 |
| `DELETE /admin/users/{id}` | 删除账户和它的全部数据，请求体要带 `{"confirm_email":"对方的邮箱"}` |
| `GET /admin/usage` | 内置助手每天的调用次数和 token，用得最多的账户 |
| `GET` `POST /admin/audit` | 后台动作的记录 |

几条要记住的：

- **不看内容。** 这些接口只返回数量、时间、设备和助手的名称，不返回任何条目、解读、每日摘要、笔记的标题或正文。有一条测试专门往内容里放标记，再查所有管理接口的返回里有没有它。
- **停用**之后，这个账户的设备和助手的凭据一律 401，不能登录也取不到验证码，内置助手和定时任务跳过它，它的助手认领着的活当场放回。数据原样留着，恢复之后不用重新登录。
- **删除**不能恢复：数据库里每张带 `user_id` 的表（从表结构里现查，不靠手写的清单）、文件目录里 `u/{user_id}/` 下的文件、邀请，一并删掉。
- 每个动作都记在 `admin_audit` 表里，记录里不放验证码和凭据。
- 概览里的版本号缺省是 `package.json` 里的版本。用 Docker Compose 部署时，`deploy/docker-compose.yml` 把 `CORE_VERSION` 设成部署的那个提交（`deploy/.env` 里的 `KE_TAG`），概览里显示的就是它。

本地不会自动跑定时任务。要手动触发一次：

```sh
curl "http://localhost:8801/cdn-cgi/handler/scheduled?cron=*+*+*+*+*"     # 每分钟的那一组
curl "http://localhost:8801/cdn-cgi/handler/scheduled?cron=0+*+*+*+*"     # 每小时的那一组
```

没配 `LLM_API_KEY` 时内置助手什么都不做，这不算出错：条目照样能存入，等 10 分钟后核心自己补上初筛的缺省值，解读要等有助手来做。

## 在 Node 上运行

线上跑的就是这一种：同一套代码不经 Workers，直接在 Node 上跑，数据库是本地的 SQLite 文件，文件放本地目录，定时任务由进程里的定时器触发。

```sh
npm run build:node                          # 打包成 dist/server.mjs
ALLOW_HTTP=1 SIGNING_KEY=... ADMIN_SECRET=... npm run start:node   # http://127.0.0.1:8801，数据在 ./data
```

- **Node 版本固定在 26 的长期支持线。** 部署用的镜像固定在 26.14.0（`deploy/Dockerfile`）；开发机是 26.7.0，CI 用 26 的最新版，代码要在这几个版本上都过。数据库驱动是 Node 自带的 `node:sqlite`，它绑定数字的方式和 D1 一样，换别的大版本前要先重跑 `test-node/` 里对照 D1 的那些测试。
- 数据库只经过 `src/node/d1.ts` 访问，HTMLRewriter 只在 `src/node/globals.ts` 里引用 `html-rewriter-wasm`；别处不直接引用这两个包。
- 配置从环境变量读，名字和 `wrangler.toml` 里的 `[vars]`、密钥相同；另外有 `PORT`、`HOST`、`DATA_DIR`、`DB_PATH`、`FILES_DIR`、`MIGRATIONS_DIR`、`WEB_DIR`、`CRON`、`TRUSTED_PROXY`、`STOP_REQUESTS_MS`，说明在 `src/node/server.ts` 开头。
- **只监听本机。** `HOST` 缺省是 `127.0.0.1`，要对外监听必须显式设置。
- **调用方的地址。** 缺省用连接的对端地址，客户端发来的转发头一律丢掉。设了 `TRUSTED_PROXY=1`（前面只有 Cloudflare 的隧道）才信 `cf-connecting-ip` 这一个头，头缺失时退回对端地址；`x-forwarded-for`、`x-real-ip` 任何时候都不信。此时外层是不是 HTTPS 看 `x-forwarded-proto`。
- `EMAIL`（Cloudflare 的发信）在 Node 上没有：登录验证码只经 Resend（`RESEND_API_KEY` 加 `EMAIL_FROM`）发出。
- `WEB`（网页应用）在 Node 上由 `WEB_DIR` 顶替，见下一节。没设 `WEB_DIR` 时非接口路径返回 404。

### 同一个域名下的网页和接口

`keepessence.app` 整个域名归核心。核心自己答的路径之外，其余请求由核心从网页目录直接回答：设 `WEB_DIR=<web 仓库构建出的 dist 目录>`，由 `src/node/web.ts` 从这个目录回答。规则逐条照 V1 时的做法实现：V1 在 Workers 上经 `WEB` 绑定把这些请求转给 `keepessence-web`，一个没有代码、只有静态文件的 Worker（web 仓库的 `wrangler.toml`：`[assets] directory = "./dist"`、`not_found_handling = "single-page-application"`，其余都是平台的缺省值，没有 `_headers` 和 `_redirects`），也就是平台的静态文件服务（workers-sdk 的 `asset-worker`）。`src/index.ts` 一行没改，它看到的仍是一个 `WEB`。

**哪些路径归谁**（判断在 `src/index.ts`，两边共用；顺序就是表里的顺序）

| 请求 | 归谁 | 结果 |
| --- | --- | --- |
| 任何路径，外层是明文 http（本地开发 `ALLOW_HTTP=1` 加本机地址除外） | 核心 | GET、HEAD 回 308 到 https；其他方法回 400 |
| `/v1`、`/v1/…`（接口，含上传和下载地址） | 核心 | 接口的回答 |
| `/oauth/…`、`/.well-known/oauth-…` | 核心 | OAuth |
| `/mcp`、`/mcp/…` | 核心 | 助手接入 |
| `/admin/…` | 核心 | 管理接口（没设 `ADMIN_SECRET` 时 404） |
| `/c/…` | 核心 | 日历图片 |
| `POST /share` | 核心 | 303 到 `/share`（网页的 service worker 还没接管时分享落到这里） |
| 其余全部，包括 `/`、`/today`、`/authorize`、`/approve`、`/assets/…`、`/sw.js`、`/manifest.webmanifest`、`/icons/…`，也包括长得像但不是的 `/v1x`、`/admin`、`/oauth`、`/c`、`/.well-known/` 下别的文件 | 网页 | 见下表；没设 `WEB_DIR` 时是核心的 404（JSON） |

核心自己的回答带 `strict-transport-security`、缺省的 `cache-control: no-store` 和 CORS 头；网页的回答原样返回，这些头一个都不加（V1 就是这样）。

**网页这一侧的规则**

| 情形 | 回答 |
| --- | --- |
| 路径正好是一个文件（`/sw.js`、`/assets/index-xxx.js`） | 200，文件内容 |
| 路径不对应任何文件（`/today`、`/a/b/c`、`/icons/`） | 200，内容是 `/index.html`（单页应用回退，不是 404） |
| `/assets/` 下的路径不对应任何文件（已经不存在的 `/assets/旧文件.js`） | 404，没有内容，`Cache-Control: no-store`（见下面“不一样的地方”） |
| 路径里有一段以点开头（`/.名字`、`/.目录/文件`、`/a/.b`），`/.well-known/` 下确实有的文件除外 | 同样的 404（见下面“不一样的地方”） |
| `/index.html`、`/index` | 307 到 `/`，查询串保留 |
| 有 `foo.html`：`/foo` | 200；`/foo.html`、`/foo/`、`/foo/index`、`/foo/index.html` 回 307 到 `/foo` |
| 有 `foo/index.html`：`/foo/` | 200；`/foo`、`/foo.html`、`/foo/index`、`/foo/index.html` 回 307 到 `/foo/` |
| 路径里有连续的斜杠、多余的百分号编码、或该编码而没编码的字符（`//today`、`/sw%2Ejs`、`/[x]`） | 307 到规范的写法 |
| GET、HEAD 以外的方法 | 405，没有内容，没有头 |
| `If-None-Match` 正好等于 ETag 或它的弱形式 | 304，头和 200 时一样；列表和 `*` 不认 |
| 请求带 `Range` | 不分段，照常 200 回整个文件 |

| 头 | 值 |
| --- | --- |
| `Cache-Control` | 所有文件（含带哈希名的 `/assets/…`）都是 `public, max-age=0, must-revalidate`；请求带 `Authorization` 或 `Range` 时不发这个头。`/assets/` 下的 404 和点开头路径的 404 是 `no-store` |
| `ETag` | `"32 位十六进制"` |
| `Content-Type` | 按文件名查表（和 wrangler 上传时用的是同一个库 `mime`），`text/` 开头的补上 `; charset=utf-8`。现在这份构建里：`.html` 是 `text/html; charset=utf-8`，`.js` 是 `text/javascript; charset=utf-8`，`.css` 是 `text/css; charset=utf-8`，`.webmanifest` 是 `application/manifest+json`，`.svg` 是 `image/svg+xml`，`.png` 是 `image/png`，`.ico` 是 `image/vnd.microsoft.icon`。表里查不到的文件名（`.shortcut`、`.mobileconfig`、`.plist`、没有扩展名的 `LICENSE`）是 `application/octet-stream`：这一条和平台不同，见下面 |

和 Workers 上不一样的地方，都是有意的：

- **`/assets/` 下不存在的文件回 404，不回 `index.html`。** 那里的文件名都带着内容的哈希，这样的路径只可能是另一个版本的文件，不会是一个页面；回 200 加 `text/html` 的话，核对上线时一个不存在的文件看起来像是“取到了”。平台上（和 V1 上）这种请求回的是 `index.html`。网页首页里处理取不到文件的那段脚本（web 仓库 `index.html`，QA #77）对两种应答的反应相同：重新载入一次。404 带 `no-store`，免得前面的缓存记住一个下一个版本里会有的文件名“不存在”。只限 `/assets/` 之下；`/assets` 本身和别处的路径照旧回页面。
- **路径里有一段以点开头的回 404，不回 `index.html`，也不回文件。** 网页没有哪个页面的地址是这样的，目录里这样的文件也不是给人读的（现在的构建里一个都没有）。回的是和上一条同样的 404：没有内容，`Cache-Control: no-store`，没有别的头。只有 `/.well-known/` 这一个目录照旧读：那里确实有的文件照常 200；那里不对应任何文件的路径也是这个 404，因为问那里的都是要一个文件，不是要一个页面。`/.well-known/oauth-…` 是核心自己答的，到不了这里。路径和方法的规则在前：别的方法照旧 405，写法不规范的照旧先 307；`.` 和 `..` 两种段在读地址时就已经去掉了，不算；点在名字中间的（`/a.b`、`/robots.txt`）也不算。平台上（和 V1 上）这些请求回的是 `index.html` 或那个文件。
- **ETag 的值不同，形状相同。** 平台用它自己的哈希（内容加扩展名的 BLAKE3），这里用内容加扩展名的 SHA-256 的前 32 位。切换后浏览器对每个文件重新验证一次。
- **没有 `CF-Cache-Status`。** 那是平台缓存加的。
- **不压缩。** 平台的静态文件服务本身也不压缩，压缩是 Cloudflare 边缘做的，V2 前面同样有它。
- **目录在启动时读一次，放在内存里。** 和 Worker 的一次部署一样，对外的是同一版网页的全部文件；之后改动磁盘上的文件不生效，要有一个新进程（`deploy/web.sh use`，见下）。启动时打一行日志：文件数、字节数、目录；目录顶层有 `version.json`（web 仓库发版时写进去的）时还有它写的版本，`web app: 18 files, … bytes, version 1.12.15, read from /web`，同一个值也在 `/admin/overview` 的 `config.web_version` 里。没有这个文件时这一行和以前一样，`web_version` 这一项不出现。
- **目录里有 `_headers`、`_redirects`、`.assetsignore`、`_worker.js` 时拒绝启动。** 这些是平台静态文件服务的配置，这里没有实现；web 仓库哪天加了，要先在这里补上，不能悄悄地不生效。没有 `index.html` 也拒绝启动。
- **不跟符号链接。** wrangler 上传时会跟；这里不跟，目录之外的文件任何时候都送不出去。构建产物里没有符号链接。
- **表里查不到类型的文件名，这里发 `application/octet-stream`，平台什么类型都不发。** `mime` 这个库（4.1.2）不认识的名字，比如 `x.shortcut`（iPhone 的快捷指令）、`a.mobileconfig`、`a.plist`、没有扩展名的 `LICENSE`，`mime.getType()` 回的是 `null`。平台这一侧：wrangler 上传这样的文件时把类型写成 `application/null`，上传接口把它当作“不发 `Content-Type`”（Cloudflare 文档 [Static Assets › Direct upload](https://developers.cloudflare.com/workers/static-assets/direct-upload/)：“If you wish to avoid sending a `Content-Type` header in your deployment, `application/null` may be sent at upload time”；[Headers](https://developers.cloudflare.com/workers/static-assets/headers/)：“A `Content-Type` header is attached to the response if one is provided during the asset upload process”；workers-sdk 的 `deploy-helpers/src/deploy/helpers/assets.ts` 和 `asset-worker/src/utils/headers.ts`），所以线上回的是没有 `Content-Type` 的 200，浏览器看内容自己猜。本机用 `wrangler dev` 量到的也是没有这个头。线上没有发请求去量，这一句是按文档和源码说的。这里做不到“不发”：Node 的 HTTP 适配层（`@hono/node-server`）会给没有类型的内容补上 `text/plain; charset=UTF-8`，浏览器就把一个该下载的文件当成一页文字显示出来。所以明确发 `application/octet-stream`，浏览器按下载处理。这个库认识的扩展名比想的多（`a.xyz` 是 `chemical/x-xyz`），拿不准时用 `contentTypeOf()` 查。

**怎么核对的。** `node scripts/web-compare.mjs <dist 目录>` 在本机用 `wrangler dev` 起一个和 web 仓库同样配置的 Worker，再起 Node 这一侧，对同一个目录把每个文件和一组覆盖上面规则的请求各问一遍，逐个比较状态码、`Location`、`Content-Type`、`Cache-Control`、ETag 的形状和内容。不联网。有意的不同里脚本会碰到两条，各自单独数、单独打印（`AS MEANT`），不算进“不同”里；有别的不同时退出码是 1，没有是 0。一条是类型（上面最后一条）。另一条是 `/assets/` 下的 404 和点开头路径的 404（两种算在一起数）：哪些请求算这一条，脚本里没有名单，是按请求和平台的回答认的，路径（解码后）在 `/assets/` 之下或有一段以点开头，而且平台回的正是它对“不对应任何文件”的回答（和同样方法、同样请求头问 `/` 得到的一样）。这样的请求，这里必须正好是 404、没有内容、`Cache-Control: no-store`、没有别的头，才算有意的不同；回了别的（包括和平台一样回页面）都报 `DIFFERENT`，并写出本来该是什么。`/assets/` 下确实有的文件、`/assets/` 之外的路径，照旧整个比较。脚本自己拼出来的请求里有六个属于这一条：`/assets/gone-123.js`，“目录里第一个文件的名字后面加 `/`”（第一个文件在 `assets/` 里时），和四个点开头的 `/.well-known/x`、`/.name`、`/.folder/file`、`/a/.b`。

用 web 仓库 v1.16.0（`7aa785b`）的构建产物（21 个文件）问了 106 个请求：0 个不同，4 个是类型那一条，2 个是 `/assets/` 那一条。另拿一个 5 个文件的目录（`index.html`、`assets/a-1.css`、`ios/save.shortcut`、`ios/p.mobileconfig`、`LICENSE`）问了 74 个请求：0 个不同，17 个是类型那一条，1 个是 `/assets/` 那一条。加了点开头那一条之后，用 web 仓库带 `robots.txt` 的构建产物（26 个文件）问了 119 个请求：0 个不同，2 个是类型那一条，6 个是 404 那一条（`/assets/` 下 2 个，点开头 4 个）；`/robots.txt` 两边回的一样（200，`text/plain; charset=utf-8`）。`test-node/web.test.ts` 把这一节的规则写成了测试；`test-node/web-compare.test.ts` 试的是脚本的判断本身（`scripts/web-compare-lib.mjs`）：在 `/assets/` 下和点开头的路径上状态码、内容、缓存头任何一样不对都报不同。

**网页怎么来、怎么更新。** `WEB_DIR` 里放的是 web 仓库（`KeepEssenceApp/web`）某一个版本构建出的 `dist` 目录：`index.html`、`assets/`、`sw.js`、`manifest.webmanifest`、`icons/`、`brand/`、`favicon.ico`，从带附件的版本起还有 `version.json`。构建不需要任何密钥，产物和接口地址无关（网页和接口同域，用相对路径）。

网页的发布不再是 `wrangler deploy`，也不在服务器上构建。web 仓库发版时 CI 构建好 `dist`，作为附件 `keepessence-web-<tag>.tar.gz` 挂在 Release 上；部署的那台机器上（步骤和道理都在 [deploy/README.md](deploy/README.md) 的“网页”一节）：

1. **备料**：`deploy/web.sh fetch <tag> <sha256>` 下载、校验、检查，放进只属于这个版本的目录 `web-releases/<tag>`。目录建好之后不再改，这一步不碰任何在跑的东西。
2. **切换**：`deploy/web.sh use <tag>`。目录只在进程启动时读一次，所以换版本就是让一个新的应用进程带着新目录起来：新的应答之后代理切过去，旧的再停，**不停机**；新目录有问题时新的起不来，旧的照常服务。启动日志里的 `web app: …` 这一行和 `/version.json` 可以核对读到的是哪一版。
3. **回退**：`deploy/web.sh use <上一个 tag>`，同一个动作，不联网。

**不往正在用的目录里换文件**，也不整个目录换掉重启：换进去的文件会在那个容器下一次重启时生效，不管是谁触发的。Release 没有附件的旧版本怎么备，见 deploy/README.md 的“Release 没有附件的旧版本怎么办”。

已经打开的页面不受切换影响，继续跑旧的 JS 直到刷新；它们再请求已经不存在的旧文件名时拿到的是 404，网页自己会重新载入一次（web 仓库 `index.html` 里处理 QA #77 的那段脚本）。

### 从 V1 迁数据库

迁移已经做完，V1 的 Workers 和 D1 都删了。这一节和下一节记的是 2026-12 当时怎么导的、依据是什么；工具和它的测试还在仓库里。

`node dist/import-d1.mjs <导出> <要写出的 core.sqlite>`（`npm run build:node` 之后就有；`--migrations` 缺省是 `./migrations`；只需要 Node 和仓库，不需要 wrangler）。输出是 V2 用的 SQLite 文件。做法和依据写在 `src/node/import-d1.ts` 开头，要点：

- **导出文件按密钥对待，用完删除。** 里面有明文的取页服务密钥（`core_state` 表）、登录验证码和全部用户内容。工具自己不把任何一行的内容打出来：报告和报错里只有表名、列名、行号（SQL 文件的第几行、JSON 文件的第几条）和计数；SQLite 的语法错误会引用出错处的原文，这一段也去掉了。
- **`<导出>` 有两种形式，都能读，结果是同一个库**（同一个 V1 库的两种导出，导入后逐表逐行逐值、连同每个值的存储类型比较过，没有不同）：

  （a）**一个 SQL 文件**，`wrangler d1 export` 写的。库里有全文检索的虚拟表 `notes_fts`（0002），Cloudflare 的文档写明这样的库不支持标准导出，所以首选是：

  ```sh
  wrangler d1 export keepessence-core --remote --output export.sql --compatibility sqlite3_cli_only
  ```

  它的输出等同 `sqlite3 .dump`：整库，含每条索引、`d1_migrations`、虚拟表的影子表，末尾用 `PRAGMA writable_schema=ON` 加一条 `INSERT INTO sqlite_schema` 登记 `notes_fts`。**对线上库这条命令是成功的**（2026-12-04 由 V1 那边实测：4.5 秒，1.67 MB）。工具读它时，建表、建索引的语句只比对不执行，`notes_fts` 及其影子表的语句、`sqlite_schema` 那一条、`PRAGMA`、`BEGIN`/`COMMIT` 全部跳过，执行的只有普通表的 `INSERT`。这个选项 wrangler 4.167 只接受 `--remote`（对本地库报 `--compatibility sqlite3_cli_only is only supported for remote exports`），所以本机的测试和走查用的是同一个库的 `sqlite3 .dump`（`test-node/fixtures/sqlite3-dump.sql`），**线上那份真实输出本机没有读过**。D1 自己的格式（`--table` 逐张点名，名单用 `node dist/import-d1.mjs --print-tables` 打出）工具也能读。

  **有了这份整库 SQL，首选还是用这个工具**：2026-12-04 V1 那边用它（`c5cca63`，Node 26.14.0）对线上的试导出跑通了，完整性和外键检查通过，`notes_fts` 从 `notes` 重建。备选是不经过它、把 SQL 原样执行成库文件（`(umask 077; sqlite3 core.sqlite < export.sql)`，或者用 Node 自带的 SQLite），V2 在它上面启动，按 `d1_migrations` 里没有的文件名补跑迁移；`import-d1` 因为表结构比对不过之类的原因停下时用。两者的区别：直接执行照搬线上的表结构和全文索引，不做比对；本工具用迁移文件建结构、逐表核对行数、重建全文索引。本机用 sqlite3 3.54 把上面那份 `.dump` 直接导入过：退出码 0，`integrity_check` 是 `ok`，全文检索能查到。那份 `.dump` 里换行是用 `unistr()` 写的，sqlite3 命令行 3.50 起才认（3.40.1 实测报 `no such function: unistr`）。部署时两种做法的命令都在 [`deploy/README.md`](deploy/README.md) 的“带着 V1 的数据启动”。

  （b）**一个目录，每张表一个 `<表名>.json`**，SQL 导出被拒时的退路。每个文件是一次查询的原样输出：

  ```sh
  mkdir export && for t in $(node dist/import-d1.mjs --print-names) sqlite_sequence; do
    wrangler d1 execute keepessence-core --remote --json --command "SELECT * FROM $t" > export/$t.json
  done
  ```

  `--print-names` 一行打一个表名，`d1_migrations` 在里面。名单是照仓库里现有的迁移文件算的，所以现在打出来的比当时多：`jobs` 是迁移之后才加的表，V1 的 D1 里没有，不在导出之列（照上面的循环对 V1 的库查它会失败）。格式是 wrangler 4.167 对本地库实际打出来的：`[{"results":[{列名: 值, …}, …],"success":true,"meta":{…}}]`；查询失败时 wrangler 写的是 `{"error":{…}}`，这样的文件工具拒收并点名。做法：先用迁移文件建好空库，再按表把行灌进去。
  - 每个文件的列必须正好是那张表的列，每张表都要有文件（`d1_migrations.json` 没有就不知道线上跑到哪一步，直接停）；多列、少列、缺文件都算“和迁移不一致”，停下，`--allow-schema-difference` 才继续。
  - JSON 里整数和小数是同一种数：整数按 `INTEGER` 存回去，其余照原样；`BLOB` 是字节数组（现在的表里没有 `BLOB` 列）。超过 2^53 的整数 JSON 带不准，遇到就停（现在最大的是毫秒时间戳）。
  - `sqlite_sequence.json` 可有可无：有就把 `AUTOINCREMENT` 的计数对齐到线上的值，没有就是已导入行的最大值。
  - `notes_fts` 不从输入读，从 `notes` 重建（见下表）。目录里如果也放了 `notes_fts.json`（D1 不能导出它，但 `SELECT * FROM notes_fts` 本机是能查的），工具不导入它，只拿它和重建的结果比一下，报告里写一句行数是否一致。
  - **这些查询一张表一次，不是同一个时间点。** 导出期间 V1 还在写的话，各表之间可能对不上。要在 V1 停写之后导。
- **`d1_migrations` 这张表一定要带上。** 它记着线上跑过哪些迁移。没有它，本工具直接停（不知道数据属于哪一版结构）；把一个没有这张表的库文件直接交给 V2，V2 会把迁移从头跑一遍，在第一个文件上就失败、起不来（`table users already exists`）。整库导出自带它；逐表导出时别把它漏了（`--print-tables`、`--print-names` 的名单里都有它）。
- **写出的库文件权限是 0600**，不看 umask（导入过程中的临时文件也是）。它和导出文件装的是同样的东西。
- **表结构不取导出文件的，取迁移文件的。** `--table` 的导出里一条索引都没有（V1 有 26 条），虚拟表也没有，JSON 里更是只有行。工具先从导出的 `d1_migrations` 读出线上跑过哪些迁移，用这些迁移文件建好表、索引和 `notes_fts`，再只执行导出文件里的 `INSERT`（或灌 JSON 的行）；导出文件里的每条 `CREATE TABLE` 都拿来和迁移建出的表比对，不一样就停下（说明线上的表被手工改过），`--allow-schema-difference` 才继续。结构里该有的表在导出里缺了（`--table` 漏列）也算不一致。
- **跳过的内容和依据**（每一类跳过了多少条，结果里都列出）：

  | 导出文件里的 | 怎么处理 | 依据 |
  | --- | --- | --- |
  | `PRAGMA …`（D1 的导出第一行总是 `PRAGMA defer_foreign_keys=TRUE`） | 不执行 | 是导出那一端连接的设置。导入时自己关外键、最后用 `PRAGMA foreign_key_check` 查 |
  | `BEGIN`、`COMMIT` | 不执行 | `sqlite3` 格式自带事务；导入用自己的一个事务 |
  | `CREATE TABLE`、`CREATE INDEX` 等 | 只比对，不执行 | 见上一条 |
  | 名字以 `_cf_` 开头的表（`_cf_KV`、`_cf_METADATA`） | 整张跳过 | D1 自己的内部表。这个前缀是 D1 保留的：它的导出代码自己就跳过这些表（miniflare 的 `dumpSql.ts`，和线上是同一份逻辑），用户的语句碰这些名字会被拒绝。里面没有应用的数据 |
  | `sqlite_sequence` | 不照搬，导入完再对齐 | SQLite 给 `AUTOINCREMENT` 列记的计数（`d1_migrations.id`、`admin_audit.seq`）。只往高处对齐，不会低于已导入的行 |
  | `sqlite_stat1` 等、`ANALYZE` | 跳过 | 查询计划用的统计，是从数据算出来的，不是数据 |
  | `notes_fts` 和它的影子表（`notes_fts_data`、`_idx`、`_content`、`_docsize`、`_config`），以及 `INSERT INTO sqlite_schema …` | 跳过，导入后从 `notes` 重新写入 | 这张表没有触发器，只由代码写：保存笔记时 `services/notes.ts` 写一行 `(note_id, user_id, title, body)`，值就是这条笔记自己的四个字段；笔记没有修改和单独删除，另外唯一动它的是删账户（连同 `notes` 一起按 `user_id` 删）。重建用的是同样的四列、同样的值，按 `notes` 的顺序。代码里那次写入失败是被吞掉的，所以线上可能比重建的少几行，不会多 |
  | `d1_migrations` | **保留** | 不是 D1 的内部表，是 wrangler 记迁移进度的表；V2 的迁移（`src/node/migrate.ts`）用同一张表、同样的列，所以能接着往下跑 |
  | 其他任何语句（`UPDATE`、`DELETE`、`DROP`、`ALTER` …） | 停下并报行号（只报行号和语句的第一个关键字） | 导出文件里不该有 |

- **迁移进度按“哪些文件没跑过”算，不按最大编号。** 下面的编号是迁移当时的情况：线上是 0001–0009，可能加 0013；0010–0012 那时在还没合并的分支上，编号更小、以后才来。导入完，`d1_migrations` 里没有名字的迁移文件照服务启动时的同一段代码（`src/node/migrate.ts`，逐个文件名比对）补上：导出停在 0009 就补 0013；已经有 0013 就一个都不补（报告里是 `migrations applied now (0): none`）；以后仓库里多了 0010–0012，补的就正好是这三个，0013 不重跑。两种状态、两种输入都在本机走过（`test-node/migrate.test.ts`、`test-node/import-d1.test.ts`）。
- **检查**：每张表“执行了多少条 INSERT”和“表里有多少行”必须相等；`PRAGMA integrity_check` 必须是 `ok`；`PRAGMA foreign_key_check` 不能有结果（现在的表结构里一条外键都没有声明，这项眼下查不出东西，留着是为了以后）；最后打印每张表的行数。
- **可以重复运行**：目标文件已经在（或者旁边有它的 `-wal`、`-shm`）就拒绝，什么都不动，退出码 2；加 `--overwrite` 才替换。全程写在 `<目标>.importing` 里，全部检查通过才改名成目标文件，中途失败不留下任何文件，退出码 1。**导入时服务不能开着用这个文件。**
- 没有主键是整数的表，行在 SQLite 里的 `rowid` 两种导出都不带，导入后按原来的顺序重新编号。代码里用到 `rowid` 的地方（反馈的转发顺序和后台反馈列表的翻页序号、邀请列表的并列排序）只依赖先后，先后不变；反馈的翻页序号本身在中间删过行时会变小。
- 整个导出一次读进内存。测试用户的量没有问题；文件到几百 MB 时要改成分段读。

### 从 V1 迁文件

`node dist/import-files.mjs <从 R2 拷下来的目录> <V2 的文件目录> --db <core.sqlite> [--dry-run]`。输入目录里每个对象就放在它的 key 这个相对路径上（`rclone copy` 桶的结果）；`--db` 是上一步导入出来的库。说明在 `src/node/import-files.ts` 开头。

- **逐个文件核对，不合规的列出来、不导入、不中断**：
  - key 必须正好是 `u/{账户 ID}/{sha256}`：三段，账户 ID 只含字母、数字、`_`、`-`，最后一段是 64 位小写十六进制。别的形状（多一段、少一段、大写、带点、根目录下的杂文件、符号链接）列入“路径不是 key”。
  - 内容的 SHA-256 必须等于 key 里的那一段，不等的列入“内容和 key 不符”。
- **通过的文件经服务自己的文件驱动（`src/node/files.ts`）放进去**：路径、权限（目录 0700、文件 0600）、先写临时文件再改名，都和一次上传一样。放好之后再读回来算一次哈希。
- **和库里的 `assets` 表对账**，各列一张清单：
  - 库里是 `stored`、文件没有（或者文件没通过上面的核对）；
  - 文件有、库里没有对应的行。**这种文件照样拷过去**：多一个文件只占磁盘，少一个文件是丢数据；以后删账户时会连同 `u/{账户 ID}/` 一起清掉；
  - 文件大小和库里的 `bytes` 不一样；
  - 库里某一行的 `r2_key` 不是它自己的 `u/{user_id}/{sha256}`。
  - `pending`、`over_quota` 的行没有文件是正常的（没传完的上传），只计数不列出。
- **可以重复运行**：已经在位、内容对的文件不再写；在位但内容不对的（上次拷到一半）重写；所以中断后再跑一遍就是把剩下的做完。`--dry-run` 只核对和列清单，什么都不写。输入目录任何时候都不会被写。`--db` 的库任何时候都只读打开（带不带 `--dry-run` 都一样）：库文件不会被改（不会被切成 WAL），旁边也不会多出 `-wal`、`-shm`；库文件只读、所在目录只读都能跑。打不开或不是 SQLite 文件时是一行 `import failed: …`，退出码 1。
- 退出码：0 是全部在位、没有要看的清单；3 是做完了、但上面的清单里有东西；1 是失败；2 是没开始（参数不对）。

### 备份和恢复

两条命令，`npm run build:node` 时一起打包（`dist/backup.mjs`、`dist/restore.mjs`）。都要**以运行服务的那个用户**执行：文件目录是 0700，别的用户读不了；恢复出来的东西归执行的人所有，用别的用户（包括 root）恢复，服务会打不开。数据目录里有 `.restore-…`（恢复正在跑，或者中途断了）时两样都不做：服务不启动，`dist/backup.mjs` 不备份（一行 `backup failed: … is there: …`，退出码 1，什么都不写；库所在的目录和文件目录所在的目录都看），因为这时库和文件可能对不上；把同一条恢复命令带 `--force` 跑完再来。

**手动备份一次**（服务照常运行，不用停）：

```sh
# 环境变量和服务用的一样（DATA_DIR，以及设了的话 DB_PATH、FILES_DIR）
DATA_DIR=/path/to/data node dist/backup.mjs --to /path/to/backups      # 也可以不写 --to，设 BACKUP_DIR
```

成功时退出码是 0，打印备份所在的目录和几个数；失败时退出码是 1，不留半截的备份。每次备份是 `--to` 目录下的一个新目录，名字是开始时的 UTC 时间（`20261204T031500Z`），里面是：

- `core.sqlite`：数据库在某一个时刻的完整快照。用的是 SQLite 自己的在线备份，一步拷完，备份期间服务照常读写；不是直接拷库文件和 WAL。依据和量过的数字写在 `src/node/d1.ts` 的 `snapshotDatabase` 上面。
- `files/`：文件目录，不含 `.tmp/`（还没传完的上传）。
- `manifest.json`：每张表的行数、文件的个数和总大小、库的完整性检查结果、备份开始和结束的时间。

目录 0700、文件 0600，和数据目录一样。备份里有用户的内容和凭据的哈希，要按数据目录同样对待。命令只打印数量、大小、表名、目录和时间，不打印任何一行数据、文件名或文件内容。

- 备份先写在 `.partial-…` 目录里，完成后才改成时间戳的名字：名字是时间戳的目录一定是完整的。备份中途进程被杀掉会留下 `.partial-…`，可以直接删。
- 先拷库，后拷文件。库里已确认的附件，文件在备份里都有（备份期间正好被删掉的除外，清单里记在 `vanished`）；拷库之后才传上来的文件也会在备份里，但库里那条记录还是未确认，等同于一次没确认的上传。
- 这条命令只写本机的 `--to` 目录：不往别处推送，不删旧的备份，不定时。这几样由部署一侧安排。

**恢复**：

```sh
node dist/restore.mjs /path/to/backups/20261204T031500Z --to /path/to/new-data
DATA_DIR=/path/to/new-data ... node dist/server.mjs        # 其余环境变量照旧
```

- 得到的是服务缺省的布局：`--to` 目录下的 `core.sqlite` 和 `files/`。服务用这个目录当 `DATA_DIR`（不另设 `DB_PATH`、`FILES_DIR`）就能直接启动。
- 动目标目录之前先核对：拷出来的库过完整性检查，每张表的行数、文件的个数和总大小都和清单一致；**每个文件的内容再算一遍 SHA-256，要等于它的文件名**（服务写的文件都以内容的 SHA-256 命名，所以换成一个同样大小的坏文件也过不了）。不一致就失败，目标目录不变。名字不是 SHA-256 的文件没法这样核对，命令会报出有几个。
- **目标目录里已经有东西时拒绝**，什么都不改。确实要覆盖，加 `--force`：换掉其中的 `core.sqlite`（连同它的 `-wal`、`-shm`）和 `files/`，别的东西不动。覆盖前**先停掉用这个目录的服务**；库还被别的进程开着时，带 `--force` 也拒绝。被拒绝时（备份和清单或文件内容对不上，或者库还开着）目标目录和拒绝之前一样，旧库和它的 `-wal` 逐字节没变：“库是否被占用”在备份核对通过之后、替换之前才问，因为问这一下会把没人开着的旧库的日志并进库文件。
- **不带 `--force` 恢复到空目录、中途被杀掉怎么办**：目录里留着 `.restore-…`，不再是空的，原样重跑会被拒。给同一条命令加上 `--force` 再跑，或者清空目录后原样重跑。
- **覆盖到一半被杀掉怎么办**：**把同一条命令（带 `--force`）再跑一遍**（这期间服务起不来：数据目录里有 `.restore-…` 时 `dist/server.mjs` 在打开库之前就以退出码 1 退出，打一行 `not starting: …`，见 `src/node/data-dir.ts` 的 `unfinishedRestore`；用了 `DB_PATH` 时库所在的目录也看），它会做完并清掉上一次留下的东西。覆盖的顺序保证了这样做是安全的：新的库和文件先在目标目录里的 `.restore-…` 下备齐、核对完；然后旧库的 `-wal` 并进旧库后删掉，新库一次改名顶替旧库（任何时刻 `core.sqlite` 都是一个完整的库，旧的或新的，旁边不会有另一个库的日志）；旧的 `files/` 挪进 `.replaced-…`，新的 `files/` 挪进来；最后才删旧的。所以中途停下时，旧的和新的东西都还在目标目录里，没有哪一份已经被删。停在“新库已换上、新 `files/` 还没进来”的那一小段时，库是新的而 `files/` 不在原位，这时要是服务起来了附件会读不到；`.restore-…` 这时还在，服务不会起来，重跑之后才行。命令被杀时自己来不及说话；它因为别的错误中途停下时，会在报错里写明这几句。
- 签名密钥（`SIGNING_KEY`）等配置不在备份里。恢复后沿用原来的密钥，原有的登录继续有效；换了密钥就要重新登录。
- 备份目录本身不会被恢复改动，可以反复用。

### 用 Docker Compose 部署

用 Docker Compose：一个镜像，在服务器上从这个仓库的某个提交构建，不在宿主机上装 Node。`Dockerfile`、`docker-compose.yml`、设置文件的样例（密钥没有值），以及第一次部署、从空库起步、带着 V1 的数据启动、测试地址、升级、回退、备份、恢复、迁移、打开隧道的步骤都在 [`deploy/`](deploy/README.md)。这份步骤是给官方服务写的。

## 测试

```sh
npm test            # 自动测试：在本地的 Workers 运行时里跑真实的 D1 和 R2
npm run test:node   # 同一批测试，在 Node 上用本地的 SQLite 文件跑
npm run typecheck   # 类型检查
```

类型检查分三份，`npm run typecheck` 三份都查：`tsconfig.src.json` 只查两边共用的代码（`src/` 去掉 `src/node/`），只带 Workers 的类型；`tsconfig.json` 查 `src/` 和 Workers 上的测试，不带 Node 的类型；`tsconfig.node.json` 查 `src/node/`、`test-node/`、`test/node/`，只有这一份带 Node 的类型。共用的代码里写 `node:` 的导入，第一份会报错；`process` 和 `Buffer` 类型检查拦不住（Workers 的类型把这两个名字声明成了 `any`），由 `test-node/shared-code.test.ts` 读源码来拦。

测试不联网，也不会调用真的模型：模型、网页、推送服务、发信服务都换成了测试里的假的。测试不读 `.dev.vars`。

`npm run test:node` 跑的是 `test/` 里的同一批测试（条数以实跑打出的为准，这里不写死），其中 1 条在 Node 上不适用、跳过，其余都要通过：`K9 claims: status reads only live claims for the requested user`。它断言 `meta.rows_read`，这是 D1 才报的读取行数，SQLite 的驱动不提供，适配层也不凑一个数。它守的性质（查状态的那条语句只读该用户仍然有效的认领，不随全表变大）在 Node 上由 `test-node/d1-adapter.test.ts` 里的等价测试用查询计划来验。跳过的名单和原因写在 `vitest.node.config.ts`。

`test-node/` 里测 Valkey 客户端（`src/node/valkey.ts`）的用例连的是真的 Valkey，不用假的。`npm run test:node` 开头找它：设了 `KE_VALKEY_URL` 就用那一个（连不上整次测试算失败）；没设而本机有 Docker，就起一个临时容器（`valkey/valkey:9.2.1`，不落盘，只听 `127.0.0.1` 上系统给的一个端口，不碰 6379），跑完删掉；两样都没有，这些用例跳过，结尾打印跳过了多少条。每个测试进程用自己的逻辑库和自己的名字前缀（进程号加一段随机数：容器里的进程号几乎都一样，几个容器可以同时对着一个 Valkey 跑），每条用例前清掉自己前缀下的键，不清别人的，并把客户端的闸（一次失败之后先不试的那段时间）复位。起临时容器之前，先删掉上一次被杀掉的测试留下的 `ke-test-valkey-*` 容器（只删名字和标签都对得上、起它的进程已经不在或已超过一小时的）。设了 `KE_VALKEY_REQUIRED=1`（CI 是这样）而没有 Valkey 可用，整次测试在跑任何用例之前失败，不跳过；要自己停、起 Valkey 的两条用例还要 Docker，这时没有 Docker 也算失败。

## 部署

用 Docker Compose 部署在一台 Linux 机器上，前面接 Cloudflare 隧道；宿主机上只需要 Docker（带 compose 插件），不用装 Node。给自己部署的人的说明正在重写。<!-- 等说明写好后换成链接 -->

不再支持在 Cloudflare 的 Workers、D1、R2 上自托管。

模型的密钥可选；没有它就没有内置助手的解读和每日摘要。

### 可以调的数

都是环境变量。用 Docker Compose 部署时写在 `deploy/app.env` 里，改完跑一次 `deploy/upgrade.sh`（不带参数）让应用重读；`restart` 不会重读 env 文件。

其中六项（`TRIAGE_BATCH`、`ANALYSIS_BATCH`、`ANALYSIS_BUDGET_MS`、`ANALYSIS_PER_USER_PER_DAY`、`DIGEST_PER_USER_PER_DAY`、`ASK_PER_USER_PER_DAY`）还能在服务运行时经管理接口改（[docs/admin-api.md](docs/admin-api.md) 的 “The built-in assistants' numbers”）。**运行时存过的值赢过 `app.env` 里的那一行**：存过之后再改 `app.env` 不生效，要经管理接口改，或者先把运行时的那一项清掉（`PUT /admin/assistants/settings` 里给它 `null`）。

| 名字 | 样例 `app.env` 里的值 | 是什么 |
|---|---|---|
| `TRIAGE_BATCH`、`TRIAGE_USERS_PER_RUN` | 5、2 | 分派助手每分钟每个用户初筛几条、一次照顾几个用户 |
| `ANALYSIS_BATCH`、`ANALYSIS_USERS_PER_RUN` | 3、1 | 工作助手每分钟每个用户解读几条、一次照顾几个用户 |
| `ANALYSIS_BUDGET_MS` | 40000 | 解读一条用到的所有模型请求合在一起最多多久（第一次最多 25 秒，再问一次拿剩下的；请求最多 3 个） |
| `ANALYSIS_PER_USER_PER_DAY`、`DIGEST_PER_USER_PER_DAY` | 200、1 | 工作助手每个用户每天的上限。摘要这一项只分 0（内置助手不写摘要，核心也不替它写简版）和非 0：一天本来就只有一份。非 0 时，模型为这一份答过两次都没写成，或到账户所在时区 23:30 还没写成，核心自己写一份简版（`Digest.short`，不问模型） |
| `ASK_PER_USER_PER_DAY` | 0 | 条目上的对话（用户在条目页上问内置助手，`/v1/items/{id}/thread`）：每个账户每天几问，每问调一次模型。**0 是关**：条目详情的 `can_chat` 是假，提问回 409。这一行不写的话是代码里的缺省 50（开着）。开的时候不用重启：`PUT /admin/assistants/settings` 给 `{"ask_per_user_per_day": 50}` |
| `ASK_RATE_PER_MINUTE`、`ASK_TIMEOUT_MS`、`ASK_CONTENT_CHARS` | 样例里没有；缺省 10、45000、60000 | 每台设备每分钟几问；一问最多等模型多久（毫秒）；一问最多给模型看这一条原文的多少字 |
| `BODY_MAX_CHARS` | 100000 | 抓来的网页正文最多存多少字 |
| `SAVE_RATE_PER_MINUTE` | 120 | 每台设备每分钟最多存入几次 |
| `SAVE_HOLD_SECONDS` | 10 | 存入后这么多秒里，这一条的任何东西都不离开服务器：不去读它的网页（直读、读取服务、runner 都不拿到地址），也不交给任何助手（内置的、接入的都一样）。这段时间里删掉（「撤销」），它就没被送出去过；过了以后删照样真删，但地址或正文可能已经送出去处理过。0 是关。链接的标题和正文因此比存入晚这么多秒才到（core#141） |
| `PUBLIC_RATE_PER_10_MIN` | 30 | 不用登录的接口，每个来源地址每 10 分钟最多几次 |
| `DELETE_COPIES_ON_USER_DELETE` | true | 用户删除条目时是否连数据一起删。`false` 则只是藏起来，之后按下一项清理；**那样「撤销」就不是真删**（行、正文、附件都还在库里，只是谁也看不见），页面上「没有留下」那句话就不成立 |
| `ARCHIVE_RETENTION_DAYS` | 空 | 空：到期的条目一直留着（用户看不见）。N（大于 0 的整数）：到期满 N 天后清掉，每小时最多 20 条，最老的先走，每轮在日志里记一行 `cron archive: 删了几条、失败几条、还剩几条到点没删`；停用账户的不清，恢复后照常清。填成别的（`abc`、`30d`、`0`、`-3`、`1.5`）不会开清理，启动时记一行警告 |

代码里的缺省和它不全一样，不写就用代码的缺省，所以这一段要整段留在 `app.env` 里。

寿命、认领期限、大小上限这些数字在契约的 `x-limits` 里，不在这里改。

上表的数是当初按 Cloudflare Workers 免费档的限制（每次调用很少的 CPU 时间、50 次数据库查询）估的，没有在线上实测过；现在样例 `app.env` 沿用同样的值。

### 钥匙的三个开关和主密钥（core#186）

用户在网页上给助手做的固定钥匙（`/v1/keys`，两种：只存入的 `writer`、能读能做事的 `analyzer`）。三个开关也是环境变量，样例 `app.env` 里都注释着：一个开关一个变量，各设各的。写 `1`（`true`、`on` 一样）是开，写 `0`（`false`、`off` 一样）是关，**不写或留空就是契约里 `x-switches` 那一行 `default` 的值，现在三个都是关**。缺省只在契约那一处，代码里没有第二份；线上要开哪个，在部署的 `app.env` 里写那一行，不改契约。**写了别的（读不出是开还是关）当作没写**：照契约的缺省，启动时每个写错的变量警告一行，警告里不重复写错的值（写错的可能是本该填在下一行的密钥）。**只要 `KEY_COPY` 最后是关，留过的副本就全部清掉，回不来**：写的是关、没写、写错了、写的是开却没有可用的主密钥，都算关。

| 名字 | 是什么 |
|---|---|
| `KEY_COPY` | 开：此后做的每把钥匙，服务器在哈希之外留一份加密的副本，登录着的、管理档的设备可以再复制出来（`POST /v1/keys/{id}/copy`，每个账户每小时 30 次，答复带 `no-store`）。关：新钥匙不留副本，钥匙只在做出来的那一次答复里给一次，`copy` 回 409。**从开改成关，启动时（以及之后每小时）把留过的副本全部清掉**，钥匙照常能用，只是再也复制不出来；再打开也回不来 |
| `ANALYZER_KEY_DELETE` | 开：`analyzer` 钥匙可以删一条（`deleteItem`）。关：回 403，工具列表里也没有 `delete_item` |
| `KEY_DELETE_KEEPS_TITLE` | 开：用钥匙删掉的那一条，使用记录里留它的标题。关：只留编号。上一项没开时它没有东西可管 |
| `KEY_MASTER_KEYS` | **密钥，不是开关。** 副本用它加密（AES-256-GCM）。写法 `1:` 加 32 个随机字节的 base64url；只在服务器的配置里，不在任何表里，所以也不在数据库的备份里：**要另外留一份，别和备份放一起**。**`KEY_COPY` 写的是开却没有可用的主密钥（没填、填错）时，开关就是关**：复制不工作，启动时警告一行，**已有的副本在启动时、每小时、每次读钥匙页之前全部清掉，主密钥再填回来也回不来**（钥匙照常能用，只是再也复制不出来）。所以改这一行之前先确认它没被删掉、没被改坏。换主密钥：加一项编号更大的（`1:…,2:…`），编号最大的加密、列着的都能解密，每小时把旧编号下的副本改用新的加密一遍，日志里一行说了几份，然后把旧的那项拿掉 |

钥匙本身不进日志、不进任何明文列；库里只有它的 SHA-256、开头几位和最后四位。细节和踩过的坑见 [docs/pitfalls.md](docs/pitfalls.md) 的「固定钥匙」。

## 参与

版本由 `main` 上的提交信息决定，在 `main` 的检查（`ci`）通过之后发布（`.github/workflows/release.yml`），而且**只从检查通过的那个提交发布**：发布的那一刻 `main` 已经又往前走了的话，这一次什么都不发，等后一个提交自己的检查通过时一起发。所以 `main` 上后一个提交的检查没过时，前一个提交也发不出去，要等 `main` 上再有一个检查通过的提交。

见 [贡献指南](https://github.com/KeepEssenceApp/.github/blob/main/CONTRIBUTING.md)。安全问题见 [安全说明](https://github.com/KeepEssenceApp/.github/blob/main/SECURITY.md)。许可证：[AGPL-3.0](LICENSE)。
