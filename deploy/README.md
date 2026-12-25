# 用 Docker Compose 部署 V2

一台机器，一个镜像。镜像在这台机器上从仓库的某个提交构建，不推到任何镜像仓库。网页不在这台机器上构建：按版本从 web 仓库的 Release 下载（见“网页”）。宿主机上只需要 Docker（带 compose 插件），不需要装 Node；git 有就用宿主机的，没有就用容器里的（见“宿主机上没有 git 时”），rsync 哪里都用不到。应用前面有一个小的反向代理，升级时新旧两个应用容器在它后面换班，不停机（见“升级到某个提交”）。

| 文件 | 是什么 |
|---|---|
| `Dockerfile` | 镜像：Node 26.14.0（`node:26.14.0-bookworm-slim`，有 linux/arm64 和 linux/amd64），三段构建，运行段只有打包结果（服务和迁移、备份、恢复这几条命令）、运行时的四个包和迁移文件 |
| `docker-compose.yml` | `app`（反向代理，隧道连的就是它）、`core-blue` 和 `core-green`（应用，同一时刻只有一个在服务）、`core`（跑一次性命令和构建用，不随 `up` 启动）、`cloudflared`（隧道，在 `tunnel` 这个 profile 里）。`valkey` 到 M3 再加 |
| `proxy/Caddyfile` | 代理的全部配置。它旁边的 `proxy/upstream`（一行，现在转给哪个颜色）由 `upgrade.sh` 写，不进仓库 |
| `proxy-log-check.sh` | 在本机用编的请求核对代理的访问日志：每行只有该有的六样，查询串、请求头、请求体里的东西一样都没进去，路径里的凭据没进去，清理之后没有超龄的行（见“代理的访问日志”）。不碰正在跑的容器 |
| `proxy-log-clean.sh` | 宿主机上每小时跑一次的清理：访问日志里超过 13×24 小时的行去掉，按每一行自己的时刻。不靠代理 |
| `proxy-log-clean.service`、`proxy-log-clean.timer` | 跑它的 systemd 服务和定时器（服务是模板，目录和用户由安装脚本填） |
| `proxy-log-clean-install.sh` | 把上面三样装到宿主机的固定位置、打开定时器；`--remove` 拆掉 |
| `proxy-log-clean-check.sh` | 在本机用编的文件核对 `proxy-log-clean.sh`，不用 docker |
| `upgrade.sh` | 第一次启动、升级、回退、改了设置后重读，都是它：起新的 → 等它应答 → 代理切过去 → 停旧的 |
| `web.sh` | 网页的版本：按 tag 下载并校验一个版本、放进它自己的目录（`fetch`），切到某个版本或退回上一个（`use`，经 `upgrade.sh --web`），列出（`list`），清理（`prune`） |
| `compose.env.example` | 复制成 `deploy/.env`：compose 自己读的设置（镜像标签、uid、宿主机目录、上限），没有密钥 |
| `app.env.example` | 复制成 `deploy/app.env`：应用的全部设置和密钥。密钥没有值；V1 的 20 个普通设置带着 `wrangler.toml` 现在的值 |
| `cloudflared.env.example` | 复制成 `deploy/cloudflared.env`：隧道令牌 |

三个真正的 env 文件都不进仓库（`.gitignore` 里的 `.env*` 和 `deploy/*.env`）。

**所有命令都在仓库根目录下执行，并且都带这两个参数。** 下面用 `$C` 代表：

```sh
C="docker compose -f deploy/docker-compose.yml --env-file deploy/.env"
```

应用有两个服务名（`core-blue`、`core-green`），哪一个在服务每次升级换一次。要点名“正在服务的那个”时（看日志、进容器、停它），下面写作 `$LIVE`：

```sh
LIVE=$(deploy/upgrade.sh --live)      # core-blue 或 core-green；每次升级之后重新取
```

**命令行上不要再带 `--profile`。** 哪个颜色在服务、隧道开没开，记在 `deploy/.env` 的 `COMPOSE_PROFILES` 一行里（比如 `green,tunnel`），`$C up -d`、`$C ps`、`$C stop`、`$C down` 管的就是代理、这个颜色和隧道。命令行上的 `--profile tunnel` 会**顶掉**这一行而不是加在它上面：带着它，compose 眼里就没有应用了。

## 容器是怎么跑的

- **不是 root。** 容器以 `KE_UID:KE_GID` 运行（compose 的 `user:`），定为 `10001:10001`。这只是一个数字：宿主机上和镜像里都不需要有这个用户，把三个目录 `chown` 给它就行。文件目录的驱动只认属主：uid 对不上，服务拒绝启动，这是要的结果。
- **根文件系统只读**（`read_only: true`，`/tmp` 是内存盘），去掉全部 capability。库文件不可能误写进容器自己的那一层：没挂上数据目录时服务起不来。
- **`app` 是反向代理（Caddy，固定在 `caddy:2.11.9-alpine`，有 arm64 版本），不是应用。** 它沿用了应用原来的服务名，所以 Cloudflare 那边的 `http://app:8801` 不用改。它只做一件事：把请求原样转给 `proxy/upstream` 里写的那个颜色。不缓存、不压缩、不改写，对请求体大小和响应时间没有限制；`x-forwarded-proto`、`cf-connecting-ip` 原样带给应用；应用的响应头原样带回（它自己的 `Via` 头去掉了）。同样以 `KE_UID:KE_GID` 运行、根文件系统只读、去掉全部 capability；它只往宿主机的一个目录里写访问日志（`KE_PROXY_LOG_DIR`，见“代理的访问日志”），别的什么都不存。
  - **切换时不丢正在处理的请求**：重新加载配置时，已经转给旧应用的请求由旧应用答完，之后到的才去新应用。**但重新加载不是全无痕迹的**：它会关掉调用方连到代理的空闲连接，恰好在那一瞬间沿着已有连接发到的请求会被断开。调用方看到的是连接被关（不是 5xx），应用没收到这个请求，所以不会有执行了一半的写入；调用方重发即可。复核时故意连着重新加载 40 次，33,722 个请求里断了 39 个，大约每次重新加载一个；本机后来的走查里 7 次重新加载断了 9 个，最多的一次 4 个（6 个调用方，每个答完 15 毫秒内就在同一条连接上发下一个，这是最容易撞上的发法），每次库里的条数都和答了 201 的条数相等。一次升级只重新加载一次。隧道（`cloudflared`）碰到这种断开会不会自己重发，没有量过。
  - **应用连不上时把请求按住**：每 250 毫秒重连一次，最多 90 秒（Cloudflare 那边 100 秒放弃），连上了就照常转过去，调用方只是多等了一会儿；90 秒还连不上才回 502。
  - **代理自己的重试只管“没连上”**（`lb_retry_match` 配成不匹配任何请求）。**交给了应用之后，还有一种情况会发第二遍**：请求是沿着代理和应用之间一条用过的连接发出去的，应用收下之后一个字节没回就断了连接（应用被杀、崩了）。这时代理底下的 HTTP 库会把**不带请求体的 `GET`、`HEAD`、`OPTIONS`**，以及**不带请求体、但带着 `Idempotency-Key` 的任何请求**在新连接上重发一次，这是库的行为，Caddy 没有开关。**不带请求体也不带 `Idempotency-Key` 的 `POST`、`PATCH`、`PUT`、`DELETE`（归档、标记、删除这一类）不会重发，带请求体的不管什么方法都不会重发**：应用只收到一次，调用方得到 502。会重发的那两类重复执行都无害：`GET` 不改数据；带 `Idempotency-Key` 的接口本来就按这个键去重（同一个键答同一个结果），客户端只在这类接口上带它。所以没有把代理和应用之间的连接改成一次一用。正常的停止不走到这一步：应用收到停止信号后把手上的请求答完才关连接（见下）。
- **应用是两个服务，`core-blue` 和 `core-green`**，配置一模一样（同一个镜像、同样的挂载、环境变量和上限），平时只有一个在跑。**都不发布宿主机端口**，只在 compose 的内部网络里被代理连到。
- **端口只发布在宿主机的 `127.0.0.1`**（缺省 8801，`KE_PORT` 可改），发布的是代理的端口：打它就是打正在服务的那个应用。对外的入口只有隧道，隧道走 compose 的内部网络连 `app:8801`。
- **本机探活**：经代理，`curl -H 'x-forwarded-proto: https' http://127.0.0.1:8801/v1/meta`；绕过代理直接问某一个颜色（比如升级中途看新起来的那个），在它的容器里问：`$C exec -T core-green node -e "fetch('http://127.0.0.1:8801/v1/meta',{headers:{'x-forwarded-proto':'https'}}).then(r=>console.log(r.status))"`，或者从代理的容器里问：`$C exec -T app wget -qO- --header 'x-forwarded-proto: https' http://core-green:8801/v1/meta`。`upgrade.sh` 等新容器用的就是前一种。
- **三个绑定挂载**，宿主机目录不存在时 compose 报错，不会替你建一个属主是 root 的：

  | 宿主机 | 容器里 | 内容 |
  |---|---|---|
  | `KE_DATA_DIR` | `/data` | `core.sqlite`（连同 `-wal`、`-shm`）和 `files/`（文件目录） |
  | `KE_WEB_DIR` | `/web`（只读） | 构建好的网页：某一个版本的目录（见“网页”） |
  | `KE_BACKUP_DIR` | `/backups` | 备份 |

  文件目录是数据目录下的 `files/`，没有单独挂一个：恢复命令写出来的就是这个布局（一个目录里放 `core.sqlite` 和 `files/`），覆盖恢复时要整个换掉 `files/`，它是挂载点的话换不了。以后文件要放到另一块盘上，就把那块盘挂在宿主机的 `KE_DATA_DIR/files` 上。数据目录要在区分大小写的文件系统上。
- **上限**：应用的每个容器内存 2g、1.5 个 CPU、512 个进程（升级时两个并排跑几秒，各有各的上限）；代理 256m、0.5 个 CPU；`cloudflared` 256m、0.5 个 CPU。这六个数在 `deploy/.env` 里可改。
- **日志**：`json-file`，每个文件 10m，留 5 个。这是 docker 留的容器输出（`$C logs …`）；代理的访问日志不在这里，在它自己的目录里（见“代理的访问日志”）。
- **答了 4xx、5xx 的请求，日志里各有一行**：`request failed <时间> <方法> <路径> <状态码> code=<错误码> device=<设备 id> client=<哪一类客户端>`，比如 `request failed 2026-12-05T03:10:00.123Z POST /v1/items 400 code=idempotency_key_required device=dev_… client=shortcut`。错误码是契约里那份固定名单中的一个（`bad_request`、`not_found`、`idempotency_key_required`、`too_large`……），和应答里 `error.code` 是同一个值；应答里 `error.message` 那句话不写。不是核心自己那种错误应答的（OAuth、JSON-RPC 的错误，网页里没有的文件）是 `code=-`。路径是路由的写法（参数写成 `{id}`、`{secret}`），不是实际的地址；没有路由接的地址（拼错的、多一段的），只有路由自己写法里出现过的固定词（`v1`、`items`、`device-codes`、`admin`……）照写，其余每一段都写成 `{}`，不管它像不像单词；方法不对（405）的写那条路由的写法。不写查询串、请求头、请求和应答的内容、凭据、邮箱、来源地址；没认出设备时是 `device=- client=-`。**401 和 429 不逐条写**，按分钟计数，那一分钟有的话写一行：`requests refused 2026-12-05T03:10Z 401 x 12 (POST /v1/items x 10, GET /v1/status x 2); 429 x 3 (…)`（每个状态码点名最多 10 种请求，其余合成 `other`）。**没带设备凭据的 4xx**（没有的地址、不对的方法、不合格的内容——谁都打得出来）每分钟只逐条写前 20 条，那一分钟其余的并进这一行，按状态码计数（`404 x 13371 (GET /{} x 13371)`）；认出了设备的 4xx 和所有 5xx 照旧每条都写。每个进程各记各的；进程停下时把没满一分钟的那一段也写出来。查某台设备为什么存不进去：`$C logs $LIVE | grep 'request failed' | grep <设备 id>`。
- **`restart: unless-stopped`**：崩了、机器重启后自己起来；`$C stop` 停掉的不会自己起来。
- **应用怎么停。** 收到停止信号（`$C stop`、升级、机器关机）后：不再接新连接；正在答的请求答完，响应里带 `Connection: close`；答完的这条连接，和没人在用的连接（上面没有还没写完的响应，也没有正在到的请求）一样，是告诉对方到此为止：应用关掉自己这一边，对方把还在路上的读完、关掉它那一边，这条连接才算没了（响应「写完」指最后一个字节交给了系统，不是代码里说了「结束」；信号之前就开始答、没来得及带 `Connection: close` 的响应，写完后 0.1 秒内这样告诉对方）；**10 秒后还没答完的请求、还没把答复读完的调用方被断开**，日志里各有一行说有几个（`deploy/app.env` 里的 `STOP_REQUESTS_MS` 可改，单位毫秒）；然后等后台的活（模型调用、已经开始的定时任务）做完，关库，退出码 0（刚存入、还在等 `SAVE_HOLD_SECONDS` 那几秒的链接不等：等待随信号结束，网页留给下一个进程的每分钟任务去读）。**任务的执行者**（`JOBS=1` 时才有；现在还没有任何一种任务）从收到信号那一刻起和上面几步同时停：不再取新任务，手上的任务有 5 秒（`STOP_JOBS_MS`，总是小于 `STOP_REQUESTS_MS`，设得不小于它时取它的一半）做完，到点还没做完的把租约放回、不算失败，由下一个进程接着做，不等处理函数返回；所以任务不会把停止拖长。compose 给容器 40 秒（`stop_grace_period`），到时还没退出就强杀。**升级时旧应用是在代理切走之后才停的，这 10 秒只关系到切走那一刻还没答完的请求**：一个跨过升级、此后超过 13 秒（切走后等的 3 秒加这 10 秒）还没传完的上传会被断开，调用方重传。`baf1e5c` 和它之前的镜像没有这一段：对方一直在用的连接它会一直等，直到 40 秒后被强杀。**手动 `$C stop $LIVE` 和升级不一样**：这时代理还指着它，它关掉空闲连接的那一刻，代理正沿着这条连接发过来的带请求体的请求会回 502（本机每秒两三百个请求时：走查里停 20 次碰到 1 个，复核时停 10 次碰到 4 个，那 4 个都是写入、都没有进库）；之后到的请求被代理按住，等 `$C start $LIVE`。
- **健康检查**：应用的容器里每 30 秒请求一次 `/v1/meta`（带 `x-forwarded-proto: https`，和隧道发来的一样），200 才算健康。代理的健康检查是同一个请求经它自己转一遍：`app` 显示 healthy 的意思是“经代理打得到应用”，隧道等的就是这个。`TRUSTED_PROXY=1` 和 `ALLOW_HTTP=1` 一个都没设时，应用把所有请求都重定向到 https，谁也用不了，这时显示 unhealthy。

## 宿主机上没有 git 时

下面各节里的 `git …` 是在检出目录里取代码、换提交、看两个提交之间差了什么、取短提交号。宿主机上没有 git 的，在当前这个 shell 里先定义这一个函数，之后每一条 `git …` 照原样执行（`TAG=$(git rev-parse --short HEAD)` 也一样）：

```sh
# 用容器里的 git 管当前目录：以这个目录属主的身份跑，只挂当前目录，路径和宿主机上一样
git() { docker run --rm --user "$(stat -c %u:%g .)" -e HOME=/tmp -v "$PWD":"$PWD" -w "$PWD" alpine/git:v2.54.1 "$@"; }
```

- **只管当前目录**：先 `cd` 到检出目录（`/srv/keepessence/app`）再用，下面的步骤本来就是这样写的。给它别处的路径它看不见。
- **以目录属主的身份跑**，所以它写出来的文件和原来的属主一致。检出目录最初是用 root 在容器里建的，这里就还是 root，不用改。
- **先看一眼：`stat -c %u:%g . .git`，两行要一样。** git 要求顶层目录和 `.git` 都属于执行它的那个用户；整个检出是一个属主时，上面的函数不会碰到“目录属主不是你”那条拒绝（`fatal: detected dubious ownership in repository`）。两行不一样时（比如 `.git` 是 root 建的，顶层目录后来改给了别人）以谁的身份跑都会被拒绝，而且这时 `TAG=$(git rev-parse --short HEAD)` 得到的是**空串**，报错只在屏幕上：后面的 `KE_TAG=$TAG … build core` 会带着空标签往下走，所以取到 `TAG` 之后先 `echo "$TAG"` 看一眼。处理办法是把 `.git` 交给顶层目录的属主（不需要 sudo，用同一个镜像）：

  ```sh
  docker run --rm --network none --entrypoint chown -v "$PWD":"$PWD" alpine/git:v2.54.1 -R "$(stat -c %u:%g .)" "$PWD/.git"
  ```

  只改 `.git`，不要对整个检出目录 `chown -R`：`deploy/.env`、`deploy/app.env` 在里面，它们的属主另有讲究（见“网页”一节里 `.env` 是怎么写的）。之后 `git checkout` 如果对某些文件报 `Permission denied`，那些文件也是另一个属主的：`find . -xdev -not -user "$(stat -c %u .)" -not -path './deploy/*'` 列出来，照样改。
- 镜像钉在一个版本上（`alpine/git:v2.54.1`，入口就是 `git`）；第一次用时会拉取，之后在本机。核心仓库是公开的，取代码不需要凭据。
- 定义只在这个 shell 里有效，新开的 shell 要重新定义。`deploy/upgrade.sh` 和 `deploy/web.sh` 自己都不调 git，不受影响。

**为什么是这样，而不是让 `upgrade.sh` 自己去取代码，或者不用 git、改成下载源码包：**

- `upgrade.sh` 就在它要换掉的那个检出目录里。由它来换提交，等于一个脚本在执行中途把自己和 compose 文件换掉；而且换提交之后、升级之前，有一步是人要看的（这次带不带迁移、是哪一类，决定用重叠还是 `--stop-first`）。所以取代码留在脚本外面，`upgrade.sh` 只认一个已经构建好的镜像标签。
- 下载某个提交的源码包再用 `cp -R` 盖上去，上一个提交有、这个提交删掉的文件会留在目录里（`migrations/` 里多一个文件就会被执行），也没有了“现在停在哪个提交”和“两个提交之间 `migrations/` 差了什么”这两样；回退时要再下一份。检出目录是一个 git 检出时，这些都是一条命令，而且和有 git 的机器上逐字相同。
- 所以文档只有一套步骤，区别只在 `git` 这个名字是宿主机的程序还是上面这个函数。

放文件用的都是 `cp`、`install`、`tar`（见各节），没有哪一步需要 rsync。

## 第一次部署

```sh
# 1 四个目录，属于容器运行用的 uid（10001:10001，样例 deploy/.env 里已经是这个数；宿主机上不用建用户）。
#   web-releases 下面一个网页版本一个目录（见“网页”一节）；proxy-logs 是代理的访问日志（见“代理的访问日志”）
sudo mkdir -p /srv/keepessence/{data,web-releases,backups,proxy-logs}
sudo chown 10001:10001 /srv/keepessence/{data,web-releases,backups,proxy-logs}
sudo chmod 700 /srv/keepessence/{data,web-releases,backups,proxy-logs}

# 2 代码：main 上指定的那个提交。宿主机上没有 git 的，cd 之后先定义“宿主机上没有 git 时”的那个函数
sudo install -d -o "$(id -u)" -g "$(id -g)" /srv/keepessence/app
cd /srv/keepessence/app
git clone https://github.com/KeepEssenceApp/core.git .
git checkout --detach <提交>

# 3 三个 env 文件
cp deploy/compose.env.example deploy/.env                 # 填 KE_TAG（见下）和四个目录；KE_UID、KE_GID 已经是 10001。
                                                          # KE_WEB_DIR 填 /srv/keepessence/web-releases/<tag>：第 5 步备的那个版本；
                                                          # KE_PROXY_LOG_DIR 填 /srv/keepessence/proxy-logs
cp deploy/app.env.example deploy/app.env                  # 填应用的设置和密钥
chmod 600 deploy/app.env
git rev-parse --short HEAD                                # 这个值填进 KE_TAG

# 4 构建镜像
$C build core

# 5 网页：备好第 3 步填的那个版本（见“网页”一节；它在应用的镜像里干活，所以排在构建之后）。
#   KE_WEB_DIR 指的目录不存在、或者里面没有 index.html，服务不启动
deploy/web.sh fetch <tag> <sha256>

# 6 启动
deploy/upgrade.sh                                         # 什么都没在跑时：起 core-blue，等它应答，再起代理
$C ps                                                     # app 和 core-blue，STATUS 里要看到 (healthy)
$C logs core-blue                                         # 头几行：跑了哪些迁移、读了多少个网页文件、监听地址
```

宿主机上的 `data`、`web`、`backups` 三个目录和代理的日志目录 `proxy-logs` 要属于这个 uid（10001）、权限 700。服务器上不需要单独的 `files` 目录：上传的文件在 `data/files/` 下，由服务自己建。

第 6 步之前先定数据目录里有什么：空的，见“从空库起步”；要带着 V1 的数据，先按“带着 V1 的数据启动”把库放进去。

启动后日志开头应当有这几行（按顺序）：

```
migrations applied: 0001_init.sql, …                        只在这次启动跑了新迁移时才有
database /data/core.sqlite: journal_mode wal, synchronous 2, secure_delete 1 每次提交都落盘（2 是 FULL）：断电时不丢已经答复的提交；删掉的内容当场用零盖掉（1 是开）
web app: N files, N bytes, read from /web
keepessence core listening on http://0.0.0.0:8801 (data in /data)
```

（`0.0.0.0` 是容器自己的地址；宿主机上只有代理的端口发布在 `127.0.0.1`，用 `ss -ltn | grep 8801` 核对。）

`app.env` 里要注意的：

- **V1 的 20 个普通设置要整段留着，不能靠代码里的缺省。** 在 Node 上设置只从 `app.env` 来，不读 `wrangler.toml`；没写的用代码里的缺省值，而缺省值不都等于 V1 的值。样例里已经把 `wrangler.toml` 的 `[vars]` 20 项全列了，值是那个文件现在的写法；**以线上实际生效的值为准，部署时由管服务器的一方填入。** 特别是这三项，不写的话内置助手每分钟照顾的账户数和条数、调模型的次数都会和 V1 不一样：

  | 变量 | 不写时（代码里的缺省） | V1 的配置 |
  |---|---|---|
  | `ANALYSIS_BATCH` | 2 | 3 |
  | `ANALYSIS_USERS_PER_RUN` | 2 | 1 |
  | `TRIAGE_USERS_PER_RUN` | 3 | 2 |

  另外三项不写也和 V1 不一样：`LLM_BASE_URL`（缺省是模型厂商自己的接口，V1 走的是网关）、`EMAIL_FROM`（没有缺省，不写就不发登录邮件）、`APP_ORIGIN`（没有缺省）。其余 14 项现在的缺省和配置相同，也照样留着。
- **`TRUSTED_PROXY` 和 `ALLOW_HTTP`。** 隧道后面（正式服务）和任何别的代理后面（测试地址）：`TRUSTED_PROXY=1`，`ALLOW_HTTP=0`。应用只接受 HTTPS；隧道到本机这一段是明文，`TRUSTED_PROXY=1` 让应用信代理带来的 `x-forwarded-proto`（外面是不是 HTTPS）和 `cf-connecting-ip`（调用方的地址）。`ALLOW_HTTP=1` 是另一回事：前面完全没有隧道、从宿主机的 `127.0.0.1:8801` 直接用明文访问时用，只对 `localhost`、`127.0.0.1`、`[::1]` 这几个主机名放行，正式服务上永远不设 1。两个都没设时所有请求都被重定向到 https，容器显示 unhealthy。
- **这一版没有对外调用的总开关**（没有 `OUTBOUND` 这个设置，写了也不起作用）。哪个出口的密钥填了，哪个出口就真的往外发：模型（`LLM_API_KEY`）、登录邮件（`RESEND_API_KEY` 加 `EMAIL_FROM`）、推送（`VAPID_PUBLIC_KEY`、`VAPID_PRIVATE_KEY`）、反馈转发（`FEEDBACK_GITHUB_TOKEN` 加 `FEEDBACK_GITHUB_REPO`）。测试阶段不想发的，先不填那个密钥；没配发信时登录验证码照常生成，用 `POST /admin/login-codes` 取。读网页没有密钥可以不填：存入链接就会去读，直接读，也经库里 `core_state` 的 `fetch.settings` 配的取页服务读（带着 V1 的数据启动时这份设置跟着库过来）。
- **正式服务的 `SIGNING_KEY` 和推送那一对**：拿得到 V1 在用的值就沿用。换了 `SIGNING_KEY`，之前发出去的上传、下载地址失效。推送那一对（`VAPID_PUBLIC_KEY`、`VAPID_PRIVATE_KEY`）要让现有的订阅继续工作就必须沿用 V1 的：换新之后，在 V1 上订阅过的设备会一直收不到通知，也不会自己恢复。
- **`ADMIN_SECRET`** 必须等于管理后台那边配置的 `CORE_ADMIN_SECRET`（后台就是拿它来调核心的）；没设时 `/admin/*` 全是 404。
- **钥匙的三个开关和主密钥（core#186）**：`KEY_COPY`、`ANALYZER_KEY_DELETE`、`KEY_DELETE_KEEPS_TITLE` 在样例里都注释着，一个开关一行，各设各的：不写（或留空）就是契约 `x-switches` 的缺省，现在三个都是关；要开的那一行写 `1`，要明确关的写 `0`。写了别的（读不出是开还是关）当作没写，照契约的缺省，启动时警告一行，警告里只有变量名，没有写错的那个值。`KEY_COPY` 要和 `KEY_MASTER_KEYS` 一起填：主密钥是密钥，只在这个文件里，不在库里也不在备份里，**丢了的话留着的副本全打不开**（钥匙照常能用，只能换新的），所以要在备份之外另存一份。`KEY_COPY` 最后是关，下一次启动（以及之后每小时、每次读钥匙页之前）就把留过的副本全清掉，回不来。**算关的有四种**：写 `0`；那一行注释掉或留空；值写错了；写的是开、但 `KEY_MASTER_KEYS` 没填或填坏了。后两种是手滑，后果和前两种一样，所以动这两行之前先看清楚。各项的意思见根目录 README 的「钥匙的三个开关和主密钥」。
- compose 读 env 文件时，`NAME=`（等号后面是空的）是把它设成空串，不等于没设。可选的变量没有值就保持注释。

## 从空库起步

V2 不带 V1 的数据上线时（数据迁不过来，测试用户重新注册）就是这样起步的，不需要任何额外的命令。

**库是怎么建的。** `KE_DATA_DIR` 是空目录（里面没有 `core.sqlite`）时，第一次启动自动建库：建 `core.sqlite`，按文件名顺序跑镜像里 `/app/migrations` 下的全部迁移，每个文件记进 `d1_migrations` 表。启动日志的第一行列出这次跑的每一个文件（现在是 10 个：`0001`–`0009` 和 `0013`）；以后每次启动只补跑表里没有的文件名，没有新的就没有这一行。启动时还把数据目录收成 0700、库文件（连同 `-wal`、`-shm`）收成 0600，不管目录原来是什么权限、进程的 umask 是什么。

不要自己预先放一个库文件进去：`core.sqlite` 已经存在但里面没有 `d1_migrations` 表时（比如只灌了各张表的数据），服务会从 `0001` 重跑，在 `table users already exists` 上启动失败。带数据起步见下一节“带着 V1 的数据启动”。

**怎么确认是一个干净的新库。** 启动后，下面几条都要对得上：

```sh
BASE=http://127.0.0.1:8801                                  # deploy/.env 里改过 KE_PORT 的话换成它
ADMIN=$(grep '^ADMIN_SECRET=' deploy/app.env | cut -d= -f2-)
HTTPS='x-forwarded-proto: https'                            # 直接打本机端口的每一条 curl 都要带，原因见下

$C logs --no-log-prefix $LIVE | grep '^migrations applied'  # 恰好一行（不加 --no-log-prefix 时每行前面有 "core-blue-1  | "，^ 匹配不到），从 0001_init.sql 列到最后一个文件
$C exec -T $LIVE sh -c 'ls /app/migrations/*.sql | wc -l'   # 镜像里的迁移文件数 ……
$C exec -T $LIVE node -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("/data/core.sqlite",{readOnly:true});
  console.log(d.prepare("SELECT (SELECT count(*) FROM d1_migrations) AS migrations,(SELECT count(*) FROM users) AS users,(SELECT count(*) FROM invites) AS invites,(SELECT count(*) FROM items) AS items,(SELECT count(*) FROM devices) AS devices,(SELECT count(*) FROM assets) AS assets,(SELECT count(*) FROM login_codes) AS login_codes").get(),
  d.prepare("PRAGMA integrity_check").get())'               # …… 等于 migrations；其余全是 0；integrity_check 是 ok
curl -fsS $BASE/admin/overview -H "authorization: Bearer $ADMIN" -H "$HTTPS"    # users.total、invites.total、items.live 都是 0；config.version 是 KE_TAG
sudo ls -la /srv/keepessence/data                            # 目录 drwx------，core.sqlite、-wal、-shm 都是 -rw-------，属主是 KE_UID；files/ 里只有空的 .tmp
```

`/admin/overview` 回 401 是 `ADMIN_SECRET` 不对；回 404 是 `app.env` 里根本没设它。

**为什么要带 `x-forwarded-proto: https`。** `app.env` 照样例是 `TRUSTED_PROXY=1`、`ALLOW_HTTP=0`：应用只接受 HTTPS，外面是不是 HTTPS 听代理带来的这个头。从宿主机直接打 `127.0.0.1:8801` 没有隧道替你带（本机的代理只是原样转，不替你加），不带它时 `GET` 回 308（跳到同一个地址的 https；`curl -fsS` 这时退出码是 0、什么都不打印，看上去像成功了），`POST` 回 400。这份说明里所有直接打本机端口的 `curl` 都带着它；经隧道或测试地址（`https://…`）访问时不用带。

**第一个管理动作：用管理密钥加邀请。** 新库里没有任何账号，也没有任何邀请；没被邀请的地址申请登录验证码时，接口照样回 202，但不生成验证码、不发信，所以在加邀请之前谁也登录不了。

```sh
curl -fsS -X POST $BASE/admin/invites -H "authorization: Bearer $ADMIN" -H "$HTTPS" -H 'content-type: application/json' \
  -d '{"emails":["<第一个地址>","<第二个地址>"]}'                      # 201
```

被邀请的地址之后在网页上用邮箱登录，第一次登录时建账号。`app.env` 里没填发信的设置（`RESEND_API_KEY` 加 `EMAIL_FROM`）时验证码生成了但发不出去，由管理接口取出来交给对方；填了就不需要这一步：

```sh
curl -fsS -X POST $BASE/admin/login-codes -H "authorization: Bearer $ADMIN" -H "$HTTPS" -H 'content-type: application/json' \
  -d '{"email":"<地址>"}'                                             # 201，code 是六位数字，有期限
```

再看一次 `/admin/overview`：`invites.total` 是邀请的个数，第一个人登录后 `users.total` 变成 1。管理接口的其余部分见 `docs/admin-api.md`。

从空库上线之后，这个库就是唯一的一份数据：上线当天就做第一次备份（见“备份”），并安排好定时。

## 带着 V1 的数据启动

和“从空库起步”并列：第一次启动（`deploy/upgrade.sh`）之前把 V1 的库和文件放进数据目录，V2 直接在它上面启动。

**放在哪、叫什么、归谁。**

| | |
|---|---|
| 库文件 | 宿主机的 `KE_DATA_DIR/core.sqlite`，容器里是 `/data/core.sqlite`。`docker-compose.yml` 把 `DB_PATH` 固定在这里，名字不能换 |
| 上传的文件 | 宿主机的 `KE_DATA_DIR/files/`，每个对象在它的 key 这个相对路径上（`files/u/{账户 ID}/{sha256}`） |
| 属主 | `KE_UID:KE_GID`（10001:10001），容器就是以它运行的。下面两条命令都在这个容器里跑，写出来的东西属主自然是对的 |
| 权限 | `KE_DATA_DIR` 0700，`core.sqlite` 0600，`files/` 下目录 0700、文件 0600。两条命令写出来就是这样；另外服务每次启动都把数据目录收成 0700、库文件连同 `-wal`、`-shm` 收成 0600。属主不是 `KE_UID` 时它改不了，启动失败 |
| 旁边不能有 | 别的库留下的 `core.sqlite-wal`、`core.sqlite-shm`、`core.sqlite-journal`。放新库之前数据目录里不应当有这几个文件 |

导出的文件拷到宿主机的一个目录（下面是 `/srv/keepessence/import`），只读挂进容器。**导出文件含全部用户内容和明文的取页服务凭据（还有登录验证码），按密钥对待，用完删除。**

**导出文件和桶的拷贝也要让 10001 读得到。** 容器里的两条命令是以 `KE_UID`（10001）跑的，不是 root；`:ro` 只管不让写，不管读不读得到。用 root `scp`、`cp` 上来的文件通常属主是 root、权限 600，10001 打不开。拷上来之后先把属主改过去，权限不用放宽（它是密钥，别改成 644）：

```sh
sudo chown -R 10001:10001 /srv/keepessence/import
sudo chmod -R u=rwX,go= /srv/keepessence/import              # 目录 700、文件 600，只有 10001 能读
```

没改时看到的是（arm-syd-3 上演练时遇到过）：`import-d1` 在开始之前就停下，一行 `import failed: /import/<导出文件>.sql: permission denied for uid 10001: the export, and the directories it is in, must be readable by the user this runs as`，退出码 2；文件读不了、它所在的目录进不去、目录形式的输入里某一张表的文件读不了，都是这一行（写的是读不了的那个路径）。`/data` 里什么也没写，改完属主重跑即可。

（`4b8f5e6` 到 `2571a3f` 的镜像里这一行还不是这样：文件读不了时是 Node 的 `Error: EACCES: permission denied, open '/import/…'` 带一段调用栈，退出码 1；目录进不去时是 `import failed: …: no such file or directory`，退出码 2——文件其实在，只是 10001 看不见。原因和处理相同。）

**1 库：镜像里的 `import-d1`（首选）。** 输入是 V1 那边 `wrangler d1 export … --compatibility sqlite3_cli_only` 写出的整库 SQL 文件，输出就是服务要用的那个库文件：

```sh
$C run --rm --no-deps -v /srv/keepessence/import:/import:ro core \
  node dist/import-d1.mjs /import/<导出文件>.sql /data/core.sqlite
```

- 它不照搬导出里的表结构：表、索引和 `notes_fts` 用镜像里的迁移文件建，导出里的建表语句只拿来比对；执行的只有普通表的 `INSERT`；`notes_fts` 从 `notes` 重建；D1 自己的表（`_cf_…`）跳过；没跑过的迁移补上。
- 它自己核对：每张表“执行了多少条 INSERT”和“表里有多少行”相等，`integrity_check` 是 `ok`，`foreign_key_check` 没有结果；最后打印每张表的行数。**把这份行数留下来**，启动后对一遍。
- 全部通过才出现 `/data/core.sqlite`（0600），退出码 0；失败不留任何文件，退出码 1。`/data/core.sqlite`（或它的 `-wal`、`-shm`）已经在时什么都不动，退出码 2，`--overwrite` 才替换。
- **导出里必须带着 `d1_migrations` 这张表**（整库导出自带）：没有它，这个工具直接停。
- 也能读另外两种输入：D1 自己的逐表导出，和一个目录（每张表一个 JSON 文件）；见下面“数据迁移和文件迁移”和仓库 README 的“从 V1 迁数据库”。
- 2026-12-04 V1 那边用这个工具（`c5cca63`，Node 26.14.0）对线上的试导出跑通过：完整性和外键检查通过，`notes_fts` 从 `notes` 重建。

**2 文件：`import-files`。** 输入是从 R2 拷下来的目录，每个对象在它的 key 这个相对路径上；先 `--dry-run` 看一遍清单，再真的放：

```sh
$C run --rm --no-deps -v /srv/keepessence/import:/import:ro core \
  node dist/import-files.mjs /import/<桶的拷贝> /data/files --db /data/core.sqlite --dry-run
$C run --rm --no-deps -v /srv/keepessence/import:/import:ro core \
  node dist/import-files.mjs /import/<桶的拷贝> /data/files --db /data/core.sqlite
```

退出码：0 全部就位；3 做完了但有清单要看（库里有而文件没有的、文件有而库里没有的、内容和 key 不符的）；1 失败；2 没开始。

**3 启动，核对。**

```sh
deploy/upgrade.sh                                            # 第一次启动：起 core-blue 和代理
$C ps                                                        # (healthy)
LIVE=$(deploy/upgrade.sh --live)
$C logs $LIVE                                                # 没有 migrations applied 一行：该补的迁移导入时已经补了
BASE=http://127.0.0.1:8801; ADMIN=$(grep '^ADMIN_SECRET=' deploy/app.env | cut -d= -f2-)
# 各表行数（和第 1 步打印的对一遍）和完整性检查
$C exec -T $LIVE node -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("/data/core.sqlite",{readOnly:true});
  for (const {name} of d.prepare("SELECT name FROM sqlite_schema WHERE type = ? AND name NOT LIKE ? ORDER BY name").all("table","sqlite_%")) console.log(name, d.prepare(`SELECT count(*) AS n FROM "${name}"`).get().n);
  console.log(d.prepare("PRAGMA integrity_check").get())'
curl -fsS $BASE/admin/overview -H "authorization: Bearer $ADMIN" -H 'x-forwarded-proto: https'    # 用户数、条目数和线上对得上；version 是 KE_TAG
sudo ls -la /srv/keepessence/data                            # 目录 drwx------，core.sqlite、-wal、-shm 都是 -rw-------，属主 10001
```

再用一个原有的账户登录一次（没配发信时用 `POST /admin/login-codes` 取码），看条目、搜一条笔记。

**备选：把导出的 SQL 直接执行成库文件，不经过 `import-d1`。** `import-d1` 因为表结构比对不过之类的原因停下、而又要赶时间时用。照搬线上的表结构和全文索引，不做比对，D1 自己的表（`_cf_METADATA`）会留在库里（V2 不读它）。

- 镜像里**没有** `sqlite3` 命令行，有的是 Node 自带的 SQLite（Node 26.14.0 里是 3.54.1），也就是 V2 运行时用的那一个。用它在一次性的容器里执行，不用别的镜像，不用联网，写出来的文件直接归 `KE_UID`：

  ```sh
  $C run --rm --no-deps -v /srv/keepessence/import:/import:ro core node -e '
  const { DatabaseSync } = require("node:sqlite"), fs = require("node:fs");
  const out = "/data/core.sqlite";
  for (const f of [out, out + "-wal", out + "-shm", out + "-journal"]) if (fs.existsSync(f)) throw new Error(f + " is already there");
  const db = new DatabaseSync(out, { defensive: false });
  db.exec(fs.readFileSync("/import/<导出文件>.sql", "utf8"));
  console.log("integrity_check:", db.prepare("PRAGMA integrity_check").all().map((r) => Object.values(r)[0]).join("; "));
  console.log("tables:", db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type = ?").get("table").n);
  console.log("migrations:", db.prepare("SELECT name FROM d1_migrations ORDER BY id").all().map((r) => r.name).join(" "));
  db.close();
  fs.chmodSync(out, 0o600);'
  ```

  `defensive: false` 是必须的：这种 SQL 在末尾用 `PRAGMA writable_schema=ON` 加 `INSERT INTO sqlite_schema` 登记 `notes_fts`，Node 的 SQLite 缺省不许这样写（报 `table sqlite_master may not be modified`）。
- 用 `sqlite3` 命令行本身（`sqlite3 core.sqlite < 导出文件.sql`）也行，**版本要 3.50 以上**：导出里的换行是用 `unistr()` 写的，这个函数 3.50 才有。实测 Debian bookworm 自带的 3.40.1 报 `no such function: unistr`；`alpine:3`（3.24）装出来的是 3.53.4，`alpine:edge` 是 3.54.1（2026-12-04）。在容器里以 root 做的话，做完要 `chown 10001:10001`、`chmod 600`。
- 这两种做法和本机的 sqlite3 3.54.0 对同一份 `sqlite3 .dump` 文件做出的库，再 `.dump` 出来逐字节相同。
- 这样做出来的库在 V2 第一次启动时会补跑它没跑过的迁移（日志里有 `migrations applied: …`）。

**V2 启动时对这个库做什么**（`src/node/server.ts`、`data-dir.ts`、`d1.ts`、`migrate.ts`、`files.ts`）：

1. 把数据目录收成 0700、库文件（连同已有的 `-wal`、`-shm`）收成 0600，然后打开库，依次设 `busy_timeout = 5000`、`journal_mode = WAL`、`synchronous = FULL`（等锁的 5 秒排在第一句：另一个进程正在开库或关库的那一刻，后面两句也等，不直接报 `database is locked`。这靠 `busy_timeout` 只对已经是 WAL 模式的库成立；库还不是 WAL 模式时（文件刚建出来，或是导入做出来的），两个进程同时去改模式，SQLite 会让后到的那个立刻失败、不等，所以改模式这一句由程序自己重试，同样最多 5 秒），再设 `secure_delete = ON`（删掉的行、被改掉的内容，在库文件里当场用零盖掉，不留在空闲页里等备份带走；core#141。不做 VACUUM，以前删的不回头盖。日志文件 `-wal` 里最初写入的那几页不归它管：用户删掉一条或者账户被删之后，答复完另做一次 `wal_checkpoint(TRUNCATE)` 把日志并进库文件、截成 0 字节，服务每次启动时也做一次；那一刻有别的连接在读就做不成，记在 `core_state` 的 `log.empty_owed` 一行里，每分钟的定时任务接着做，直到做成，见 `docs/pitfalls.md`），并把读回来的值打在日志里（`database /data/core.sqlite: journal_mode wal, synchronous 2, secure_delete 1`，2 就是 `FULL`，1 就是开）。`FULL` 是每次提交都把日志落盘：答复过的提交，断电或系统崩溃之后还在（`NORMAL` 只保证进程被杀时不丢，断电时最近几次提交可能回滚）。这个设置是每个连接自己的，不记在库文件里：升级时并排的两个进程各设各的；跑着旧镜像（`NORMAL`）的那个进程在并排的几秒里的提交，由新进程的下一次提交或下一次检查点一起落盘。导入做出来的库不是 WAL 模式，第一次启动改成 WAL，旁边出现 `core.sqlite-wal` 和 `core.sqlite-shm`，所以数据目录对 `KE_UID` 必须可写。
2. 迁移：`d1_migrations` 表没有就建；读出里面记的文件名；镜像的 `/app/migrations` 里没记过的文件按名字顺序逐个执行并记进去（按“哪些没跑过”判断，不按最大编号）。读名单和执行在同一把写锁下，一个文件一个事务：两个进程同时启动时，后到的那个等前一个提交（最多 5 秒，`busy_timeout`），再读名单时这个文件已经记过，不会再跑一遍。有执行的，日志里有 `migrations applied: …` 一行；一个都不用跑就没有这一行。**库里必须有 `d1_migrations`**：没有的话 V2 把它当空库从 `0001_init.sql` 跑起，撞上已有的表（`table users already exists`），启动失败。
3. 不做的事：不做完整性检查；不重建 `notes_fts`；不动 `_cf_METADATA` 这类 D1 自己的表。
4. 打开文件目录 `/data/files`：没有就建（0700），连同 `.tmp`；目录不属于 `KE_UID` 就启动失败。
5. 读网页目录，开始监听。之后每分钟和每整点的定时任务照常跑（每一分钟、每一个整点先在库里认领，认领到的进程才跑：升级时两个进程并排的那几秒里也只跑一遍），接着做库里等着的事（待读的链接、待解读的条目、待转发的反馈、到点的通知）；哪个出口的密钥填了就真的往外发，见上面“这一版没有对外调用的总开关”。要先看一眼再放行，可以先带着 `CRON=0` 启动。

## 测试地址

正式切换之前，服务先在内网的测试地址上验证（比如宿主机上的 `tailscale serve` 把一个 HTTPS 主机名转到 `127.0.0.1:8801`）。

- **必须设 `TRUSTED_PROXY=1`，`ALLOW_HTTP` 保持 0。** 那层代理到本机是明文，应用信了它带来的 `x-forwarded-proto: https` 才知道外面是 HTTPS；不设的话每个请求都被 308 跳回它自己的 https 地址。`ALLOW_HTTP=1` 只对 `localhost`、`127.0.0.1`、`[::1]` 这几个主机名起作用，对测试主机名没用。
- **限流共用一份，这是预期的。** `TRUSTED_PROXY=1` 时调用方的地址取 `cf-connecting-ip`；测试地址前面不是 Cloudflare，没有这个头，于是退回连接的对端地址，所有人都是代理那一个地址，按地址的限流（`PUBLIC_RATE_PER_10_MIN`）大家共用一份额度。只有测试地址这样，正式入口（隧道）带 `cf-connecting-ip`。不要为它放宽对转发头的规则。
- **和域名有关的变量**：

  | 变量 | 用在哪 | 测试地址上 | 正式切换时 |
  |---|---|---|---|
  | `APP_ORIGIN` | 授权页和设备批准页的链接指向的网页地址；允许跨域调用接口的网页来源；推送的发送方标识；没设 `PUBLIC_ORIGIN` 时每日摘要里的链接 | `https://<测试主机名>` | 改回正式地址（`wrangler.toml` 里是 `https://keepessence.app`） |
  | `PUBLIC_ORIGIN` | 核心描述自己用的地址（`/v1/meta`、每日摘要里的链接）；不设时用请求的地址 | 不设 | 不设（网页和接口同域） |
  | `ALLOWED_ORIGINS` | 另外允许跨域调用接口的来源 | 不设 | 不设（线上的 20 个普通变量里没有它） |
  | `TRUSTED_PROXY` | 信不信代理带来的头 | `1` | `1` |
  | `ALLOW_HTTP` | 本机明文访问 | `0` | `0` |

  `EMAIL_FROM` 里的域名是发信的域名，和服务的地址无关，不用改。
- **切换时要改的是 `APP_ORIGIN` 这一项**：测试主机名改回正式地址，然后 `deploy/upgrade.sh`（不带参数：同一个镜像在另一个颜色上带着新设置起来，切过去，不停机；`restart` 不重读 env 文件）。测试阶段 `APP_ORIGIN` 对不上访问用的主机名时，授权和设备批准的链接会指到 `APP_ORIGIN` 写的那个地址上去，切换前那里还是 V1。

## 网页（`KE_WEB_DIR` 指的那个版本目录）

网页在另一个仓库（`KeepEssenceApp/web`），不放进核心的镜像：两个仓库各有各的版本，网页更新不该重建核心的镜像，核心回退也不该把网页带回去。**服务器上不构建网页**：web 仓库发版时由它的 CI 构建好，作为附件 `keepessence-web-<tag>.tar.gz` 挂在 GitHub Release 上（tag 带 `v`，比如 `keepessence-web-v1.12.15.tar.gz`；包里就是构建产物本身，`index.html` 在最上层，外面不套目录；旁边还有一个同名加 `.sha256` 的附件，是 `sha256sum` 写的那一行）；服务器按 tag 下载、校验、放进一个只属于这个版本的目录，再切过去。

```
/srv/keepessence/
  web-releases/           属主 10001:10001，权限 700。建一次：
                          sudo install -d -o 10001 -g 10001 -m 700 /srv/keepessence/web-releases
    v1.12.15/             一个 tag 一个目录，内容就是那个附件解出来的 dist；建好之后不再改（只读）
    v1.12.16/
```

`deploy/.env` 的 `KE_WEB_DIR` 记着现在服务的是哪个目录，`KE_WEB_DIR_BEFORE` 记着上一个。三件事都由 `deploy/web.sh` 做（宿主机上只用到 `curl`、`tar`、`gzip`、`sha256sum`、`flock` 和 docker；不用 git、rsync、Node，也不用 `sudo`：目录里的活是在应用镜像的一个容器里以 `10001:10001` 做的，没有网络，只有 `web-releases` 可写）：

```sh
cd /srv/keepessence/app

# 备料：不碰任何容器，没有任何配置指向新目录。sha256 由定下这次上线的人给（GitHub 对每个附件算了一份）：
#   gh release view v1.12.15 -R KeepEssenceApp/web --json assets -q '.assets[] | "\(.name)  \(.digest)"'
# （Release 上 keepessence-web-v1.12.15.tar.gz.sha256 那个附件里是同一个数。fetch 不去下载它：它和包来自同一个地方，
#  说明不了更多；要核对的是“定下这次上线的人给的数”和下载到的包对得上）
deploy/web.sh fetch v1.12.15 <64 位 sha256>

# 切换：新颜色带着这个目录起来，应答后代理切过去，旧颜色停下。不停机
deploy/web.sh use v1.12.15

# 回退：同一条命令，换成上一个版本；不联网，几秒
deploy/web.sh use v1.12.14
deploy/web.sh use /srv/keepessence/web        # 上一个不在 web-releases 里时（有版本目录之前的那一份）给绝对路径

deploy/web.sh list                            # 有哪些版本；哪个是 .env 指着的、哪个是上一个、哪个被容器挂着
deploy/web.sh prune --dry-run                 # 清理旧版本之前先看会删哪些；去掉 --dry-run 才删
```

- **`fetch` 依次做**：先看应用的镜像和 `web-releases` 在不在 → 匿名下载（只走 https，最多 50 MB）→ sha256 对不上就停，不解包 → 解开之后超过 200 MB 的不解（解之前过一遍 gzip 数出来的，不落盘）→ 解到临时目录，**再量一次**解出来的东西，按读的人看到的大小算（带空洞的文件在包里和盘上都只有几个字节，读起来是它声称的那么大），超过 200 MB 就停、什么都不放进去 → 检查顶层有 `index.html`，没有 `_headers`、`_redirects`、`.assetsignore`、`_worker.js`（有这些或没有 `index.html`，服务拒绝启动，见仓库 README 的“同一个域名下的网页和接口”），里面只有文件和目录（没有符号链接），`version.json` 是 `{"name":"keepessence-web","version":"<不带 v 的 tag>","commit":"<40 位提交号>"}`：**真的按 JSON 解析**（在应用镜像的一个容器里用 node，文件从标准输入给它，没有网络、什么都不挂），不是 JSON、不是一个对象、名字不对、版本不是这个 tag、提交号不是 40 位小写十六进制，都拒绝；只是文字里含这几个词的不算 → 以 `10001:10001` 拷进 `web-releases/.tmp-<tag>`，改成只读，再改名成 `web-releases/<tag>`。哪一步不对都以退出码 1 结束，不留东西。**`web-releases/<tag>` 已经在了就拒绝，不覆盖**：先弄清它为什么在（`list` 看谁在用）。
- **`fetch` 的两个上限和临时目录**：`KE_WEB_MAX_DOWNLOAD_MB`（缺省 50）、`KE_WEB_MAX_UNPACKED_MB`（缺省 200），环境变量，单位 MB。临时目录（下载的包和解开的内容）设了 `KE_WEB_TMP` 就建在那里；没设时建在 `web-releases` 旁边（同一个文件系统；执行的人在那里能写的话），否则建在 `deploy/` 里。**不放 `/tmp`**（可能是内存盘），除非 `KE_WEB_TMP` 指过去。名字是 `.web-fetch.<随机>`，`fetch` 不管怎么结束都删掉它，包里的目录是什么权限（哪怕 000）都删得掉；`fetch` 被杀掉留下的，下一次 `fetch` 开始时清掉。 **`KE_WEB_TMP` 要是一条绝对路径**，只含字母、数字和 `. _ @ + -`（和这里其他路径同一条规矩）：相对路径、带逗号或空格的，在下载之前就拒绝（它最后要交给 docker 挂载，那时才报错就晚了）；没设 `KE_WEB_TMP`、退到 `web-releases` 旁边或 `deploy/` 时，那个目录的路径不合规矩也在这里拒绝，并请你用 `KE_WEB_TMP` 另指一处。**两套实例可以把 `KE_WEB_TMP` 指到同一处**：每个 `fetch` 在运行期间锁着自己的 `.web-fetch.<随机>`，开始时只清没有人锁着的（被杀掉的 `fetch` 留下的），不会删另一套实例正在用的。退到 `deploy/` 时的 `.web-fetch.*` 不进仓库也不进镜像的构建上下文（`.gitignore`、`.dockerignore`）。
- **`use` 就是 `deploy/upgrade.sh --web <目录>`**（重叠切换，和“同一个镜像再起一遍”是同一个动作，只是新颜色挂的是新目录），切换成功之后由 `upgrade.sh` 在写 `KE_TAG` 的同一处把 `KE_WEB_DIR` 写进 `deploy/.env`，原来的值记成 `KE_WEB_DIR_BEFORE`。`.env` 这一次要改的几行（`KE_TAG`、`COMPOSE_PROFILES`、`KE_WEB_DIR`、`KE_WEB_DIR_BEFORE`）**一次写完**：写进同一个目录里的一份拷贝，落盘，再改名顶替原文件（权限、属主和组都不变），所以不会有“写了前两行、后两行没写”的 `.env`。然后打印新应用启动日志里的那一行（`web app: 18 files, … bytes, version 1.12.15, read from /web`）、它挂的目录和 `version.json`。从外面核对：`curl -s https://<主机名>/version.json`，或 `/admin/overview` 的 `config.web_version`。
- **`deploy/.env` 换得了才开始。** 改名顶替之后新文件要和原来同一个属主、同一个组，所以 `upgrade.sh`（带不带 `--web`）在动任何东西之前先试：执行的人能不能把一个文件交给 `.env` 的属主和组。不能（比如 `.env` 是 `0:955`、执行的人是组里的普通用户）就在开头拒绝，说明是谁的、怎么办：以属主或 root 的身份跑，或者把 `.env` 改给执行的人。`.env` 是符号链接的也在开头拒绝（改名会把链接换成普通文件）。两种都是“Nothing was changed”。
- **切换做完了、`.env` 却没写成**（盘满是最常见的原因）：脚本以 `THE SWITCH IS DONE` 开头的一句结束，退出码 1，说清楚新的已经在服务、`.env` 还是原来的内容、哪几行没写进去。腾出空间后**再跑同一条命令**：它用同一个镜像、同一个网页目录再切一次，把文件写上。在那之前不要不带参数跑 `upgrade.sh`（它会照 `.env` 里的旧值切回去）。
- **`list`、`prune` 看每个容器挂了什么时，容器正好没了**（别人的短命容器，在列出和查看之间退出并被删掉）：跳过它，不算错。docker 答不上来的其他情形（连不上 daemon 之类）`prune` 一个目录都不删、`list` 也到此为止：拿不准某个目录有没有被挂着，就不删。
- **新目录有问题（没有 `index.html`、读不了、不存在）**：新颜色起不来，被停掉，退出码 1；旧颜色一直在服务，发的还是原来的网页，`deploy/.env` 没变。目录不存在时 docker 根本不启动容器，脚本在 docker 的原话（`bind source path does not exist`）后面补一句 `core-<颜色> (<标签>) served all along; nothing was changed`。
- **`--web` 只收“就是一条路径”的绝对路径**：字母、数字和 `. _ @ + -`，末尾没有 `/`，中间没有 `.` 或 `..` 这样的段（`prune` 按路径的最后一段认目录，`…/v1.12.15/.` 它认不出来）。`.env` 里**原来的** `KE_WEB_DIR` 要被记成 `KE_WEB_DIR_BEFORE`，所以带 `--web` 时它也要过同一条规则：不合（带空格、`|`、`&`、末尾有 `/`……）就在动任何东西之前拒绝，把那一行手工改对（`deploy/web.sh list` 看现在挂的是哪个目录）再来。
- **带着 `--web` 的升级被打断了，重跑时也要带同一个 `--web <目录>`**（`deploy/web.sh use <同一个 tag>` 就是）。`KE_WEB_DIR` 和 `KE_TAG` 一样，要到成功的最后一步才写；不带 `--web` 重跑，新起的应用挂的是 `.env` 里还没改的那个目录，等于悄悄退回了旧网页。
- **`--web` 不和 `--stop-first` 一起用**（脚本直接拒绝；从单容器的布局迁过来的那一次也拒绝，它本身就是先停后起）。理由：先停后起的路上，新镜像起不来时是原来的镜像在新颜色上顶上、请求一直被按着；带着新网页的话，要么旧镜像顶上时带的是新网页，要么得连网页一起换回去，而且“起不来”分不清是镜像的事还是目录的事，这些都发生在调用方等着的时候。重叠切换里同样的问题不用任何人等就查出来了。所以分两步：先 `deploy/upgrade.sh --stop-first <标签>`，再 `deploy/web.sh use <tag>`。
- **核心和网页一起换**：没有重建表的迁移时可以一步，`deploy/upgrade.sh --web /srv/keepessence/web-releases/<tag> <标签>`。新网页要用到核心的新接口时，分开做就**先升核心，再换网页**；回退反过来，先退网页，再退核心。`deploy/upgrade.sh <标签>`（不带 `--web`）不动网页：它读的是 `.env` 里的 `KE_WEB_DIR`。
- **每次换网页都换了一次应用进程**：代理重新加载的那一瞬间可能有个别请求被断开，旧进程 40 秒内没做完的后台的活会被打断、下一轮重做（见“容器是怎么跑的”）。所以不必每个 tag 都上线。
- **`prune` 不会删**：`.env` 的 `KE_WEB_DIR` 指着的、`KE_WEB_DIR_BEFORE` 记着的、这台机器上任何容器（在跑的和停着的，包括演练那一套的）挂着的；其余的里面再留最新的 2 个（`--keep N` 可改，N 是 0 到 9999；别的写法在动任何东西之前拒绝）。有人手放在 `web-releases` 里的符号链接按名字和别的一样算，删它就是删这个链接：不跟过去，不改也不读它指的东西。`.env` 指着的目录没了，应用下次起不来，备份的一次性命令（它挂的是同一组目录）也起不来。升级正在跑的时候 `prune` 拒绝执行。
- 已经打开的页面继续跑旧的 JS，直到刷新。切换之后旧版本的带哈希名的文件不在了，请求它们回 404（见仓库 README）；网页自己会重新载入一次。

**不要往正在用的目录里换文件**（`rsync`、`cp` 进 `KE_WEB_DIR` 指的目录，或者把一个版本目录删了重建）。服务只在启动时把网页读进内存一次，所以换了文件当时看不出变化；但这些文件会在这个容器下一次重启时生效，不管那次重启是谁、为什么触发的（崩溃、内存超限、机器重启），重启要是撞在拷贝中途，读到的是半套文件。新版本只进新目录，上线只经 `use`。同样的理由不用符号链接当 `KE_WEB_DIR`：Docker 在容器每次启动时重新解析挂载源，链接一翻，下一次计划外的重启就把新版本发出去了，`docker inspect` 里还看不出实际读的是哪一版。

### Release 没有附件的旧版本怎么办

web 仓库从开始带附件的那个版本起才能用 `fetch`。更早的 tag（比如要退回 v1.12.14），或者附件还没有的时候非上不可的版本，可以这样备：在容器里从那个提交的源码构建，再照同样的规矩放进版本目录。这是手工的路，`fetch` 做的每一项检查都要自己做；需要 `sudo`，构建时要连 npm；用到的只有 `curl`、`tar`、`cp`、`chown`、`chmod`、`mv` 和 docker，不需要 rsync，也不需要 git。web v1.12.15 是在还没有 `web.sh` 的时候照这个办法手工备的：容器里 `npm ci && npm run build`，核对文件数、字节数（17 个文件、723,109 字节）和整包的指纹，`cp -R` 之后 `chown`、`chmod`（属主 10001，目录 700、文件 600），最后 `mv -T` 改名到位。

```sh
TAG=v1.12.14; COMMIT=b7b87bf482101df6e5cbf005ee7f29da511d0349   # 那个 tag 的完整提交号，由定下这次上线的人给
REL=/srv/keepessence/web-releases
T=$(mktemp -d) && cd "$T"
curl -fsSL -o src.tar.gz "https://github.com/KeepEssenceApp/web/archive/$COMMIT.tar.gz"
mkdir src && tar -xzf src.tar.gz -C src --strip-components 1
docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$T/src":/src -w /src \
  node:26.14.0-bookworm-slim sh -c "npm ci && npm run build"          # 产物在 src/dist；和核心是同一个 Node 镜像
D=src/dist
test -f $D/index.html                                                    # 下面每一行都是一道关，哪一行失败就停
! ls -A $D | grep -qxE '_headers|_redirects|\.assetsignore|_worker\.js'
test -z "$(find $D ! -type f ! -type d)"
sudo test ! -e "$REL/$TAG"                                               # 版本目录只建一次，不覆盖
sudo cp -R $D "$REL/.tmp-$TAG"
sudo chown -R 10001:10001 "$REL/.tmp-$TAG" && sudo chmod -R u=rX,go= "$REL/.tmp-$TAG"
sudo mv -T "$REL/.tmp-$TAG" "$REL/$TAG"
cd /srv/keepessence/app && deploy/web.sh list                            # 看得到它了；上线仍然是 deploy/web.sh use $TAG
```

这样备的版本里没有 `version.json`（那是发版的流程写进去的）：启动日志那一行只有文件数和字节数，`/admin/overview` 里没有 `web_version`，核对靠文件数、字节数和首页引用的文件名（v1.12.14 是 17 个文件、721,605 字节）。构建在 x86_64 上验过是可重现的（同一个提交三次构建逐文件相同），arm64 上没有验。

## 升级到某个提交

升级不停机：新镜像在另一个颜色上起来，应答了，代理切过去，旧的再停。全程由 `deploy/upgrade.sh` 做，`deploy/.env` 里的 `KE_TAG` 和 `COMPOSE_PROFILES` 在切换成功之后由它改，不用手改。

```sh
cd /srv/keepessence/app
$C run --rm --no-deps core node dist/backup.mjs           # 先备份（见下）。新提交带的迁移在启动时自动跑，没有回头路
git fetch origin
git diff --stat HEAD <提交> -- migrations/                # 这次带不带迁移、是哪一类：决定下面用哪一条
git checkout --detach <提交>
TAG=$(git rev-parse --short HEAD)
KE_TAG=$TAG $C build core                                 # 新镜像 keepessence-core:$TAG；旧的还在，服务没停，deploy/.env 没动

deploy/upgrade.sh $TAG                                    # 没有迁移，或者只有新增的迁移：重叠切换
deploy/upgrade.sh --stop-first $TAG                       # 有重建表一类的迁移：先停旧的再起新的，代理按住请求

$C ps; $C logs --tail 20 $(deploy/upgrade.sh --live)
```

跑的是哪个提交：`$C ps` 的 IMAGE 一列，或者 `/admin/overview` 里的 `version`（构建时写进镜像）。

**两种升级，按这次带的迁移选。**

| | 重叠切换（缺省） | 先停旧再起新（`--stop-first`） |
|---|---|---|
| 什么时候用 | 没有迁移；或者迁移只是新增：加表、加索引、加可空或带默认值的列 | 迁移重建表、删表删列、改名、改列的类型或约束；或者迁移要跑很久（见下） |
| 顺序 | 起新的 → 等它应答 → 代理切过去 → 等 3 秒 → 停旧的 | 代理先指向新的（还没起，请求被按住）→ 停旧的（它把手上的请求答完）→ 起新的（跑迁移）→ 它一应答，按住的请求放行 |
| 两个进程同时开着库 | 是，几秒 | 从不 |
| 调用方看到的 | 除了重新加载那一瞬间可能断开的个别请求（见“容器是怎么跑的”），没有变化 | 这段时间里的请求多等几秒到几十秒，不报错。代理对一个请求最多按住 90 秒，到点回 502 |
| 等新的多久 | 120 秒 | 从代理开始按住请求算起 60 秒（旧的停下用掉的时间也算在里面），留出 30 秒给原来的镜像接手，赶在第一个被按住的请求满 90 秒之前 |
| 新的容器反复重启（一启动就退出） | 重启到第二次就不等了，一两秒 | 同左 |
| 新的起不来 | 把新的停掉，退出码 1。旧的一直在服务，什么都没变 | 在新的那个颜色上把**原来的镜像**起起来，由它答掉被按住的请求；退出码 1，`KE_TAG` 没变，`COMPOSE_PROFILES` 换成这个颜色。中间这段请求被按住，不报错。脚本说它“接手了、在应答”之前，同样要经代理问到一次 200（容器里在应答还不算）；等到期限还问不到，就不算接手，接着走下一行最后那条路（切回旧颜色）。**“原来的镜像”是从旧颜色的容器上读的**（迁布局的那一次是 `app` 的容器），不是 `deploy/.env` 里的 `KE_TAG`：那一行被手工改过、或者是从别处抄来的时候，它不是正在跑的那个。两者不一样时，开头那一句会说出来，顶上之后 `KE_TAG` 改成实际在跑的那个标签 |
| docker 不肯建、或不肯起新的容器（`deploy/.env` 里的目录不在、镜像不在、限额不对、网络出错） | 脚本以 docker 的原话结束，退出码不是 0。旧的一直在服务，代理没动 | **停任何东西之前**先让 docker 把新的容器建出来（不启动）。建不出来（目录不在、镜像不在、限额不对都在这一步）：到此结束，退出码 1，什么都没停、没改，旧的一直在服务。建得出来、启动时才被拒绝：同上一行，原来的镜像在新颜色上接手。**原来的镜像在新颜色上也起不来**：代理切回旧颜色，旧颜色的容器原样起回来；这中间被按住的那几个请求回 502，之后的照常；`deploy/.env` 一行没变，退出码 1，改对之后再跑同一条命令。脚本说“起回来了、在应答”之前，要经代理问到一次 200（容器里在应答还不算：旧颜色停着的时候代理找不到它的名字，它回来之后代理可能还要十来秒才连得上）；等到时限还问不到，就以 `NOTHING SERVES` 结束 |
| 设了 `KE_UPGRADE_WAIT=N` | 等 N 秒 | 从新的启动算起等 N 秒，不再管 90 秒：给已知要跑很久的迁移用。按住超过 90 秒的请求回 502，新的起不来时原来的镜像接手也在 90 秒之后 |

- **代理不肯切（`caddy reload` 被拒，多半是 `proxy/Caddyfile` 被改坏了）：什么都没变。** 脚本把 `proxy/upstream` 写回代理实际指着的那个颜色再结束，退出码 1：`--live`、下一次升级和代理下次启动读到的都还是对的。`--stop-first` 在这一步时还什么都没停；重叠切换在这一步时新颜色已经起来了，脚本把它停掉，旧颜色一直在服务。修好 `Caddyfile`（`$C exec app caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile`）后重跑同一条命令。**另一种原因：代理的容器是在有访问日志之前建的。** 这时 `$C logs --tail 5 app` 里是 `opening log writer … mkdir /var/log/caddy: read-only file system`：新的 `Caddyfile` 要往日志目录里写，而这个容器没有挂它。照“代理的访问日志”里“在已经在跑的部署上打开”做一遍（建目录、`.env` 加一行、重建代理），再重跑同一条命令。
- **`proxy/upstream` 写不进去（`deploy/proxy` 对运行脚本的用户不可写、盘满）：当作没切成，什么都不停。** 脚本不让代理重读，文件还是原来那一行，结束时说 `the proxy was not moved: …/deploy/proxy/upstream could not be written`，退出码 1。`--stop-first` 在这一步时还什么都没停；重叠切换时新颜色已经起来了，脚本把它停掉，旧颜色一直在服务；迁布局的那一次 `app` 还没停。把目录的写权限或磁盘空间弄好之后重跑同一条命令。（出错往回切的路上写不回去时，结尾照实说代理还在哪个颜色上。）
- **升级没成时新颜色的容器。** 只建出来、从没启动过的（`created`：`--stop-first` 开头那一步建的，或者 docker 拒绝启动的）脚本结束前删掉，`$C ps -a` 里不会多出一个说不清来历的容器；启动过又起不来的留着、停着，日志在 `COMPOSE_PROFILES=blue,green $C logs core-<颜色>` 里，下一次升级时被重建。
- **为什么新增的迁移可以重叠。** 新进程启动时跑迁移，这时旧进程还在同一个库上服务：旧代码不认识新表、新列、新索引，但也不受它们妨碍；之后几秒里新旧代码都读写这个库。重建表的迁移不行：旧代码会在表被换掉的中途读写它。**迁移只许新增**是现在的规矩，所以平时都走重叠切换；`--stop-first` 留给破例的那一次。
- **迁移要跑很久时也走 `--stop-first`。** 迁移在一个事务里跑，这期间别的进程的写入要等锁，最多等 5 秒（`busy_timeout`），等不到就失败。在大表上建索引这一类，哪怕只是新增，重叠着跑会让旧进程的写入报错。**迁移估计超过 50 秒的，要带上 `KE_UPGRADE_WAIT=<秒数>`**：不带的话脚本在 60 秒处认定新的起不来，把正在跑迁移的容器换掉（迁移在事务里，被打断就整个回滚，库没变），换回原来的镜像。带上之后，按住超过 90 秒的请求会回 502，这是这种迁移免不了的，挑没人用的时候做。
- **脚本被打断了（Ctrl-C、终端断了、机器重启）：用同一个标签把同一条命令再跑一遍。** 脚本每一步都是先看现在的样子再动手，重跑会从当前状态接着把这次升级做完。**不要不带参数重跑**：`deploy/.env` 里的 `KE_TAG` 要到升级成功的最后一步才改，这时它还是旧标签，不带参数就是“把旧镜像再起一遍”，等于换回去了。被打断时的状态：重叠切换在代理切过去之前被打断，旧的照常服务，旁边多一个起了一半或已经起来的新容器，不碍事；在切过去之后被打断，新的在服务，旧的可能还没停（两个都在库上，定时任务靠认领不会跑两遍），重跑会把它换下来。`--stop-first` 在旧的停下之后被打断，新的照常被 compose 起起来、应答后被按住的请求放行，只是 `deploy/.env` 没改；重跑一遍让它改过来。被强杀（`kill -9`）时如果正好在“代理已经指向新颜色、新颜色的容器只建出来还没启动”之间，重跑会把那个 `created` 的容器当成代理指着的颜色、在另一个颜色上把升级做完，成功后把这个从没启动过的容器删掉（它没有日志，也不是退路）；别的时刻被打断后要是 `$C ps -a` 里还看得到一个 `created` 的 `core-<颜色>`，它不服务、不会自己启动，下一次升级用到那个颜色时被重建，不用管。拿不准现在谁在服务：`deploy/upgrade.sh --live` 和 `$C ps -a`。
- **定时任务不会跑两遍，也不会漏。** 每个进程都有自己的定时器，重叠的那几秒里如果正好跨过一分钟的开头，两个定时器同时响；每个进程先在库里认领这一分钟（整点还要认领这一小时），认领是一条带条件的写入，只有一个进程成功，成功的才跑。认领记在 `core_state` 的两行里（`cron.minute_claimed`、`cron.hourly_claimed`，值是最近认领的那一分钟、那一小时），每次是改值，不加行。所以重叠切换**不用避开整点**。`--stop-first` 中间有一段谁都没在跑：这段里要是跨过整点，这一小时的清理任务就跳过、不补，下一个整点照常；要避开的话，别在整点前一两分钟内开始。
- **认领只在两个进程都带着这段代码时才管用。** `baf1e5c` 和它之前的镜像不认领、到点就跑；和它重叠，定时任务会跑两遍。所以从那样的镜像升上来的那一次不重叠（见“从单容器的布局迁过来”）；回退到那样的镜像、以及之后从它再升上来，都用 `--stop-first`。
- **同一个镜像再起一遍**：`deploy/upgrade.sh` 不带参数，就是用 `KE_TAG` 现在的值走一遍重叠切换。改了 `deploy/app.env` 之后用它：新设置在另一个颜色上起来，切过去，不停机。换网页是同一个动作加一个目录：`deploy/web.sh use <tag>`，也就是 `deploy/upgrade.sh --web <版本目录>`（见“网页”）。
- **脚本每一步都点名服务**，不看 `COMPOSE_PROFILES`；它最后把这一行改成新的颜色，原来有的别的 profile（`tunnel`）留着。同一时刻只能跑一个（`deploy/.upgrade.lock`）。停下来的旧容器留着不删（`$C ps -a` 里是 Exited），它的日志还能看：`$C logs core-blue`；下次升级用到这个颜色时重建。

## 回退到上一个镜像

和升级是同一个动作，标签换成上一个：

```sh
docker images keepessence-core                            # 本机上有哪些标签
deploy/upgrade.sh <上一个标签>                             # 不用构建：旧镜像在另一个颜色上起来，应答后切过去，不停机
```

- **回退到 `baf1e5c` 或更早的镜像（没有定时任务认领的）用 `deploy/upgrade.sh --stop-first <标签>`**，不重叠。compose 文件还是现在这一份（有代理），不用换代码：那些镜像在代理后面照常跑。
- compose 文件有改动的升级，回退时把代码也 `git checkout --detach <上一个提交>`，再 `deploy/upgrade.sh <上一个标签>`。
- **库不会跟着回退。** 升级时跑过新迁移的，旧镜像面对的是新的表结构。只加表、加列、加索引的迁移通常不碍事；拿不准，或者回退后服务不正常，就恢复升级前的那份备份（见下）。
- 旧镜像不会自己消失，磁盘紧了手动删：`docker image rm keepessence-core:<标签>`。
- **连代理一起退掉，回到单容器的布局**（`baf1e5c` 和它之前的 compose 文件）：见“从单容器的布局迁过来”末尾。

## 从单容器的布局迁过来（只做一次）

`baf1e5c` 和它之前，`app` 这个服务就是应用本身，没有代理。迁到现在这个布局的那一次升级免不了几秒中断：旧容器占着 `app` 这个名字和宿主机的端口，代理要用同一个名字，而且旧镜像不认领定时任务，不能和新的重叠。之后的升级才是不停机的。

```sh
cd /srv/keepessence/app
$C run --rm --no-deps app node dist/backup.mjs            # 还是旧的 compose 文件：这时 app 是应用
git fetch origin
git checkout --detach <提交>                              # 从这里起 compose 文件是新的；正在跑的容器不受影响
TAG=$(git rev-parse --short HEAD)
KE_TAG=$TAG $C build core                                 # 服务没停
docker pull caddy:2.11.9-alpine                           # 代理的镜像先拉好，别让它算进中断的时间里
deploy/upgrade.sh $TAG                                    # 中断就是这一下
$C ps
```

`upgrade.sh` 认得出旧布局（`app` 的容器跑的是 `keepessence-core:…`），这一次它按下面的顺序做：

0. **先核对，这时旧的还在服务。** 新镜像在不在；让 docker 把 `core-blue` 的容器建出来、不启动（`deploy/.env` 里的三个目录有一个不在，docker 在这一步就拒绝）；把代理的镜像跑一次、读一遍 `proxy/Caddyfile`（镜像不在本机又拉不下来、配置读不通，都在这一步；代理的日志目录也在这一步查：`KE_PROXY_LOG_DIR` 指的目录不在，docker 拒绝，目录不属于 `KE_UID`，代理打不开日志文件，所以迁之前先建好目录、在 `.env` 里写上这一行，见“代理的访问日志”）。哪一样不成，脚本到此结束，退出码 1，**什么都没停**。
1. 停旧的应用容器，**最多等 10 秒，到点强杀**（`KE_UPGRADE_LEGACY_STOP` 可改）。**中断从这里开始。** 旧镜像收到停止信号后不再接新连接，但对方一直在用的连接它会一直服务下去、等不到空闲，自己退不出来（见“容器是怎么跑的”里的“应用怎么停”）；compose 文件给的是 40 秒，这一步不用它，否则连不上的这一段可能长达 41 秒。被强杀时还在答的请求会被断开，在跑的后台活（模型调用）中断、下一轮定时任务重做；库是完整的。强杀线上旧镜像时，正在处理的带 `Idempotency-Key` 的请求可能留下一个“处理中”的键，同一个键七天内重试得到 409，所以**迁布局要在没人用的时候做**。
2. 在 `app` 这个名字上起代理（旧容器这时被换掉），指向还没起来的 `core-blue`。**连不上的中断到这里结束**：从这一刻起到的请求被代理按住。
3. 起 `core-blue`（新镜像，启动时补跑迁移），等它应答；被按住的请求放行。
4. 把 `deploy/.env` 里的 `KE_TAG` 改成新标签，加上 `COMPOSE_PROFILES=blue`；隧道的容器在的话是 `blue,tunnel`。

- **中断分两段。** 第 1 步到第 2 步之间没有东西在听 `app:8801`：隧道那边连不上，调用方看到的是 Cloudflare 的 502；宿主机上 `127.0.0.1:8801` 是连接被拒；旧容器停下的那一刻正发到它的少数请求会被断开。第 2 步之后到的请求不报错，被按住到 `core-blue` 应答。本机走的那一遍（每秒约 200 个请求不停地发）：连不上的那一段 1.3 秒，这期间 477 个请求没有得到应答，没有一个 5xx；之后被按住的请求最长等了 4.2 秒（见“核对过和没核对过的”）。服务器上这两个数取决于旧容器停得多快、代理的镜像是不是已经拉好、迁移跑多久。
- **`cloudflared` 不用动**：它一直连 `app:8801`，这个名字换成代理之后它下一次连接就连到代理。
- 第 3 步新镜像起不来（不应答、反复重启，或者 docker 不肯启动它）：脚本在 `core-blue` 上把**原来的镜像**起起来（旧镜像在代理后面照常跑），由它答掉被按住的请求；退出码 1，`KE_TAG` 没变（“原来的镜像”是迁之前 `app` 的容器上那一个；`KE_TAG` 写的不是它时改成它），`COMPOSE_PROFILES=blue`。这时布局已经是新的，只是镜像还是旧的：查清原因后再 `deploy/upgrade.sh --stop-first <新标签>`。
- **新布局整个起不来时，脚本把旧的单容器起回来。** 两种情形：第 2 步代理起不来；或者第 3 步 `core-blue` 在新镜像和原来的镜像上都起不来。脚本停掉代理和 `core-blue`，把应用重新起在 `app` 这个名字上：用的是 `deploy/layout-before.yml`（`app` = compose 文件里的 `core` 那个服务，加上宿主机的端口和自动重启，和旧布局里的 `app` 一样），镜像是迁之前 `app` 跑的那一个。退出码 1，`deploy/.env` 一行没变，`proxy/upstream` 删掉；这之后机器上就是迁之前的样子，查清原因后再跑同一条命令。`core-blue` 的容器：只建出来、从没启动过的（状态 `created`，没有日志）脚本顺手删掉；启动过的留着、停着，`COMPOSE_PROFILES=blue $C logs core-blue` 里是它起不来的原因，它不会自己再起来，下一次跑脚本时被重建，不用手工删。这条路上没有东西在听的时间是“停旧的”加上“把它再起起来”，被代理按住的请求会被断开。**只有连这一步也不成时**脚本才以 `NOTHING SERVES` 结束，这时照下面“退回单容器的布局”手工做。
- `deploy/layout-before.yml` 只给脚本的这一条退路用，平时的命令不带它。
- **迁过来之后改三件事。** (1) 定时备份的命令：`run --rm --no-deps app node dist/backup.mjs` 改成 `run --rm --no-deps core node dist/backup.mjs`（`app` 现在是代理，它的镜像里没有 Node）。(2) 不再用 `--profile tunnel`：`COMPOSE_PROFILES` 里已经有 `tunnel`，带着这个参数反而会让 compose 看不见应用。(3) 看应用的日志、进应用的容器，服务名是 `$LIVE`，不是 `app`。

**退回单容器的布局**（新布局本身出了问题时；只是镜像不对的话用上一节的 `--stop-first`，不用退布局）。同样有几秒到十几秒中断：

```sh
$C rm -sf app core-blue core-green                        # 停掉并删掉代理和两个颜色。中断从这里开始；cloudflared 不动
git checkout --detach <旧提交>
sed -i "s/^KE_TAG=.*/KE_TAG=<旧标签>/; /^COMPOSE_PROFILES=/d" deploy/.env
C="docker compose -f deploy/docker-compose.yml --env-file deploy/.env"
$C up -d app                                              # 旧的 compose 文件：app 是应用。中断到它应答为止
```

之后回到旧布局的命令（隧道要带 `--profile tunnel`）。

## 看日志、进容器、停和起

```sh
LIVE=$(deploy/upgrade.sh --live)   # 正在服务的那个：core-blue 或 core-green
$C logs -f --tail 100 $LIVE        # 应用的日志，跟着看
$C logs --since 1h $LIVE           # 最近一小时
$C logs --tail 50 app              # 代理自己的话（连不上应用、重新加载配置都在这里）；每个请求一行的访问日志不在这里，
                                   # 在 KE_PROXY_LOG_DIR 里，要 sudo 才读得到：见“代理的访问日志”
$C ps                              # 状态和健康：app、正在服务的颜色、开着的话还有 cloudflared
$C ps -a                           # 连同上次升级停下来的那个颜色（Exited）
$C exec $LIVE sh                   # 进正在跑的应用容器（非 root，根文件系统只读）
$C stop $LIVE                      # 只停应用：代理还在，请求被按住，最多 90 秒
$C start $LIVE                     # 再起；被按住的请求放行
$C stop                            # 全停（代理、应用、隧道），容器留着；机器重启后也不会自己起来
$C start                           # 再起
$C down                            # 停并删掉这些容器。数据在宿主机目录里，不受影响
$C up -d                           # 建容器并启动：代理、COMPOSE_PROFILES 里的那个颜色、隧道
deploy/upgrade.sh                  # 改了 deploy/app.env 之后：重读设置，不停机
deploy/web.sh use <tag>            # 换网页的版本（或退回上一个）：同样不停机，见“网页”
```

- 改了 `deploy/app.env` 之后用 `deploy/upgrade.sh`（不带参数）。`$C up -d` 也会重读（compose 发现设置变了，把正在服务的那个容器原地重建），但那是先停后起：代理把这几秒的请求按住，不报错，只是多等。`restart` 不重读 env 文件。
- 改了 `deploy/.env` 里的上限、目录之后同样：`deploy/upgrade.sh`。网页的目录（`KE_WEB_DIR`）不手改，由 `deploy/web.sh use` 经 `upgrade.sh --web` 写。
- **不要 `$C restart app`、不要单独停代理**，除非就是要断开：代理一停，正在处理的请求全断，新的连不上。改了 `proxy/Caddyfile`（跟着代码来的）不用重启它，下一次 `deploy/upgrade.sh` 会让它重新加载。
- 只停应用再起（`$C stop $LIVE`、`$C start $LIVE`、`$C restart $LIVE`）时避开整点前后一两分钟：整点那一刻没有应用在跑，这一小时的清理任务就跳过、不补，下一个整点会跑。`deploy/upgrade.sh` 的重叠切换没有这个问题。

## 代理的访问日志

代理（`app`）把每个应答过的请求记一行，写在宿主机的一个目录里：`deploy/.env` 的 `KE_PROXY_LOG_DIR`（下面写作 `/srv/keepessence/proxy-logs`），容器里是 `/var/log/caddy`。配置都在 `proxy/Caddyfile` 的两行标记之间（`# The access log: from here` 到 `# The access log: to here`）。

**一行里有六样，没有别的。** 下面这一行是编的请求留下的：

```
{"ts":"2026-12-17T23:23:00.774Z","status":200,"peer":"192.168.148.4","cf_connecting_ip":"203.0.113.77","user_agent":"ke-proxy-log-check/1 (made up)","path":"/v1/items"}
```

| 字段 | 是什么 |
|---|---|
| `ts` | 应答的时刻，UTC，到毫秒 |
| `status` | 应答的状态码。应用连不上、代理自己答的 502 也是这样一行 |
| `path` | 请求的路径。**规整的照送来的原样写**，一个字节不差；**不规整的整条写成固定的 `[not-plain]`**；**路径里带凭据的**写路由自己的那几个字，后面换成固定的 `[cred]`（都见下）。**没有查询串**：`?` 和它后面的都不写 |
| `user_agent` | `User-Agent` 头 |
| `cf_connecting_ip` | `Cf-Connecting-IP` 头的值：Cloudflare 告诉隧道的调用方地址。请求没带这个头时是空串 |
| `peer` | 这条连接的对端地址：隧道的容器在 compose 网络里的地址；从宿主机的 `127.0.0.1:8801` 来的请求，是宿主机在这个网络上的那一头 |

- **不记**：查询串、请求体、`Authorization`、`Cookie`、`Referer` 和其余所有请求头、应答头（`Set-Cookie`）、方法、主机名、大小、耗时。做法不是把不要的一样一样挑出去：Caddy 自己那一份请求记录（`request`，地址连查询串、全部请求头都在里面）整个删掉，上面六样是点名加进去的（`log_append`）。
- **来源看 `cf_connecting_ip`，不是隧道的地址**；隧道的地址另记在 `peer` 里。**这个头可信，只因为对外的入口只有隧道**：Cloudflare 那一头总是把它写成自己看到的调用方地址，调用方自己带来的不算数。不经隧道的请求（宿主机上打 `127.0.0.1:8801`，compose 网络里别的容器）带什么代理就记什么，没带就是空串；这样的行认得出来：`peer` 不是隧道那个容器的地址（`docker inspect` 看 `cloudflared` 的地址）。同一个头来了两个时，两个值用逗号连着记。
- **代理自己的健康检查不记**（每 30 秒一次，一天 2,880 行）。跳过的只有“从容器自己的 `127.0.0.1` 来的 `/v1/meta`”：健康检查，和 `upgrade.sh` 经代理问的那一句。别人连不到那个地址；从别处来的 `/v1/meta`（宿主机上的 `curl`、隧道来的）照记。
- **路径只有两种写法：送来的原样，或者一个固定的词。中间没有别的。**
  - **规整的路径照原样写。** 规整是指：以 `/` 开头；两个斜杠之间只有字母、数字和 `.` `_` `~` `-`；没有空的段，没有全是点的段（`.`、`..`）；最末可以有一个 `/`。也就是没有 `%`、没有 `\`、没有 `//`、没有 `.` 和 `..` 段、没有别的字符。看的是请求行里的原文（还什么都没解码的时候），`?` 和它后面的不看。`/.well-known/…`、`/.env` 这样以点开头的段是规整的：它不全是点。
  - **不规整的，整条写成 `[not-plain]`，原文一个字符都不写。** 带 `%` 编码的、带 `\` 的、有空段或点段的、有别的字符的、请求行里给了整个地址的（`GET http://…`），都是。
  - **为什么这样分。** 代理和应用读路径的办法不一样：Caddy 给匹配器的路径是先解码、再去掉 `.` 和 `..` 段、连着的斜杠并成一个；应用是先去掉 `.` 和 `..` 段，`%2F` 不解码，空段留着。`/a%2Fb/../c/{secret}.svg` 在 Caddy 眼里是 `/a/c/…`，在应用眼里是 `/c/…`，应用照样答出图片；`/c//../{secret}.svg` 一个 `%` 都没有，也是一样。不规整的路径两边可以读得不一样，代理这边就没有哪条规则说得准应用会把它当成什么。规整的路径只有一种读法：没有可解码的，没有可去掉的段，没有可合并的斜杠，两边读到的都是它本身，代理也一个字节不改地转给应用。所以“应用认、代理认不出”的写法不是靠一种一种列出来堵的：那样的写法必定不规整，不规整的不写。
  - **代价（cto 在 core#189 上定的）**：日志里看不到怪路径长什么样，只看得到来过一个不规整的请求（时刻、状态码、来源、`User-Agent` 都在）。契约里的路径、网页的路由、静态文件的名字都是规整的，正常的客户端落不到这个词上。会带编码的正当路径只有一种：手工输入、中间带空格或分隔符的设备短码（`/v1/device-codes/ABC%20DEF`），它在下面第二类里，本来就写成 `/v1/device-codes/[cred]`。
- **路径里带凭据的，凭据不写。** 有三类地址，路径本身就带着凭据。这样的路径，日志里只有路由自己的那几个字，凭据的位置和它后面的全部换成固定的 `[cred]`：写下的是 `Caddyfile` 里的一个常量，不是从请求里取出来再变的（不截短、不哈希），所以送来的东西一个字符都不落盘，写得对不对都一样。规则是 cto 在 core#189 上定的（评论 c7825210806）：路径里带凭据的段一律遮。

  | 路径 | 路径里是什么 | 多久失效 | 单凭它能做什么 | 日志里写成 |
  |---|---|---|---|---|
  | `/c/{secret}.svg` | 日历图片地址里的那一段（32 个随机字符） | 没有期限：用户换地址、关掉图片，或账户停用，才失效 | 不用登录就看得到这个用户的日历图（哪天存了多少） | `/c/[cred]` |
  | `/v1/device-codes/{code}`，以及它后面的 `/request`、`/approve`、`/deny` | 接入新设备时的短码（6 个字符） | 10 分钟（快捷指令申请“只存入”的是 60 分钟）；批准、拒绝只能各一次 | 什么都做不了：查结果还要请求头里的另一个密钥，看、批准、拒绝要一台已登录的管理设备 | `/v1/device-codes/[cred]` |
  | `/v1/oauth/requests/{request_id}`，以及 `/decision` | 一次授权申请的编号（`req_` 加 32 个随机字符） | 10 分钟；决定只能一次 | 什么都做不了：要一台已登录的管理设备 | `/v1/oauth/requests/[cred]` |

  - **按开头认，不按样子认**：路径的开头是这三处之一，后面跟的不管是什么，整段换掉。没有 `.svg` 的、后面多一段的、特别长的、大小写不对的，一样换；所以后面是 `/approve` 还是 `/deny`，日志里看不出来。
  - **认的是 Caddy 给匹配器的那个路径**（解码一次，`.` 和 `..` 段去掉，连着的斜杠并成一个），再加上不分大小写、`\` 当 `/`。规整的路径上这就是路径本身，应用读到的也是它：应用当成这三类之一的规整路径，开头必定是这几个字，写成 `[cred]`。不规整的路径上，这三条只是把一个固定的词换成另一个（`/x/../c/…`、`/%63/…`、`//c/…` 写成 `/c/[cred]`，不是 `[not-plain]`），写下的仍然是常量。
  - **送来的东西只经一行落盘**：`route` 里的第二行，只有规整、又不是从这三处开头的路径走得到；其余写下的全是 `Caddyfile` 里的常量。路径里写着 Caddy 占位词的（`{http.request.header.Authorization}`）不规整，写成 `[not-plain]`，不会被换成它指的东西。
  - **其余规整的路径照原样写**，包括开头像而不带凭据的：`/v1/device-codes`（申请一个短码）、`/c`、`/calendar/2026-12`。带 id 的路径（条目、笔记、文件、设备、助手；`/admin/users/{id}` 里的账户 id）都是随机的编号，每一条还要凭据，路径里没有邮箱。上传、下载地址（`/v1/uploads/{id}`、`/v1/downloads/{id}`）的签名在查询串里；OAuth 的 `code`、`state`、`client_secret` 在查询串和请求体里；网页上批准设备、授权的两个页面（`/approve?code=…`、`/authorize?request=…`）的码也在查询串里：都不进日志。
  - **拦不住的只有一种**：凭据被写在规整的路径里、又不在这三处开头后面的地方：`/x/{secret}.svg`、`/{secret}.svg`、`/v1/devices/{code}`。这不是应用认的地址：应用答的是网页的壳或 404，不是那个凭据开得到的东西（本机对着真的应用试过）；只有已经拿着凭据的人才发得出来，日志照原样写。同一个道理，`User-Agent` 里写什么就记什么。
  - **再多一类这样的地址时**：`Caddyfile` 里多一个匹配器、`route` 里多一行，`proxy-log-check.sh` 里多一组编的请求，这张表多一行。`test-node/deploy.test.ts` 有一条用例对着契约查：路径参数的名字是凭据的（`secret`、`code`、`token`、`key`、`request_id` 之类），没有规则管着就红。
- **文件和权限**：目录 700，属主 `KE_UID:KE_GID`（10001:10001）；`access.log` 和每一个轮转出来的文件都是 600、属主 10001。读得到的只有跑代理的那个用户和 root，在宿主机上看要 `sudo`。
- **按天轮转**：每天 00:00 UTC 换一个新文件（容器里的钟是 UTC；悉尼夏令时的 11:00，冬令时的 10:00），这一天有没有请求都换；当天的文件满 100 MiB 时也换。换下来的文件名里是换的时刻和原因：`access-2026-12-18T00-00-00.000-time.log`（到点），`…-size.log`（满了），里面是它换下来之前那一天的请求。不压缩。**到点的那一下，代理得在跑，并且这次起来之后已经写过至少一行**（到点换的定时器是写第一行的时候才起的，健康检查不写行）：不然那一天不换，过后也不补，那天的行和下一天的在同一个文件里。本机两种都量过。
- **任何一行不留过 14 天，靠两层。**
  - **第一层，代理自己：每天都换的时候，一行留 11 到 13 天。** Caddy 不看行的时刻，删的是整个文件，按文件名里的时刻（它换下来的那一刻，比它最后一行晚）：每次轮转时，以及代理起来之后写第一行时，名字里的时刻超过 11 天的文件被删掉（`roll_keep_for 11d`）。本机量过：看的是名字，不是文件的修改时间；差一分钟不到 11 天的留着，过了一分钟的删；不轮转、不写行的时候什么都不删。算下来：文件里最老的一行比文件名早一天；名字刚好 11 天的那一次轮转可能差几毫秒没删它，要等下一天的轮转：11 + 1 + 1 = 最多 13 天（外加定时器的几毫秒），离 14 天还有一天。`12d` 会是 14 天上下差定时器的几毫秒，守不死，所以是 `11d`。
  - **这一层有三种情况守不住**，因为代理只在自己轮转、写行的时候删文件：
    1. **有一天没换成**（上面那两种原因）。那个文件里就不止一天的行，名字却是后来换下来的那一刻：同一个文件每少换一次，里面最老的一行多留一天。连着少换两次，15 天。所以不要在 00:00 UTC（悉尼 11:00，冬令时 10:00）前后重建或重启代理；重建、重启之后发一个请求（`curl -sI -o /dev/null http://127.0.0.1:8801/`），定时器就起来了。
    2. **代理停着的那段时间**。换下来的文件和 `access.log` 原样留着，停几天就多留几天。
    3. **访问日志关掉之后**（“关掉”一节），或者代理退回到没有访问日志的提交之后。不再轮转，也就不再删。
  - **第二层，宿主机上的定时清理：每小时一次，超过 13×24 小时的行去掉，按每一行自己的 `ts`。** 它不靠代理，上面三种情况都由它兜住（cto 在 core#189 上定的：评论 c7826397048、c7826535623）。装、拆、它做什么，见“宿主机上的定时清理”。每小时的第 17 分跑（按 UTC，和宿主机的时区、夏令时无关），不在整点：00:00 UTC 是代理到点换文件的那一刻，错开它。最坏是 13 天加 1 小时（两次运行之间），再加 systemd 允许自己晚的至多 1 分钟和一次运行的几秒：离 14×24 小时还有将近 23 小时。只有一种先后再多 1 小时：按大小换文件（满 100 MiB）正好落在一次清理列完换下来的文件、到打开 `access.log` 之间的那几秒里，刚换下来的那一份这一次不在名单里，要多等一小时，最坏是 13 天加 2 小时，离 14×24 小时还有将近 22 小时（到点换文件在整点，清理在第 17 分，碰不上这几秒）。
  - **还会留过 14 天的，只有这一层没在跑、又赶上第一层守不住的时候**：
    1. **宿主机本身停机**超过大约 22 小时。停机的时候清不了；开机后定时器先补跑一次（`Persistent=true`），不等下一个第 17 分。
    2. **定时器被拆掉、被停用，或者每一次运行都失败**，持续超过大约 22 小时。怎么看见：见“宿主机上的定时清理”里的“看它在不在跑”。
- **最多占多少盘**：换下来的文件最多留 30 个，再多就先删最旧的，不满 11 天也删：最多 31 个 100 MiB 的文件，约 3 GiB，来多少请求都是这个数。一行 200 到 300 字节：一天 10 万个请求约 25 MB，12 天约 300 MB。12 天里的请求要多到装满 30 个文件（一千两百万个上下），最旧的才会不满 11 天就没了。
- **盘满了，代理照常应答**：写不进去的行就丢了，请求不受影响。每丢一行，代理自己的输出（`$C logs app`）里有一行 `write error: write /var/log/caddy/access.log: no space left on device`，里面没有请求的内容。
- **只在这台机器上。** 不发到任何地方；不在备份里：备份命令只拷 `core.sqlite` 和 `files/`，写进 `KE_BACKUP_DIR`，日志目录不在这两个目录里，备份用的容器也没有挂它。**日志目录不要放进 `KE_DATA_DIR`、`KE_BACKUP_DIR` 或检出目录**；宿主机上另有整盘的、或整个 `/srv/keepessence` 的拷贝或同步时，把它排除掉。
- **docker 留的那一份容器输出里没有访问日志的行**（`$C logs app`；`json-file`，10m × 5）。那里是代理自己的话：启动、重新加载、出了什么错。代理自己答 502 时（应用连不上）在那里写的那一行错误，原先带着整个请求（地址连查询串、请求头，来源地址也在里面）；现在不带了（`Caddyfile` 开头的 `log default`），那个请求在访问日志里有它的一行，同一秒，状态码 502。
- **改 `output file` 里的数（几点换、多大换、留几天、留几个），重新加载不生效**，要重启代理（`$C restart app`，或重建）：Caddy 对同一个输出文件的设置只在打开它的时候读一次。重启有中断，见下。

### 在已经在跑的部署上打开（只做一次）

新的挂载只有重建代理的容器才有，**重建有一下中断**；别的步骤都不碰正在跑的东西。

```sh
cd /srv/keepessence/app
# 1 日志目录：在数据目录、备份目录、检出目录之外；属于容器的 uid，700
sudo install -d -o 10001 -g 10001 -m 700 /srv/keepessence/proxy-logs
# 2 deploy/.env 加一行（以这个文件属主的身份；文件末尾原来要有换行）。**在换到带这项改动的提交之前加**：旧的
#   compose 文件不读它，不碍事；换过去之后还没有这一行的话，$C up、$C run、$C config 都停在
#   “required variable KE_PROXY_LOG_DIR is missing a value”，定时备份（$C run … backup.mjs）也在其中
printf 'KE_PROXY_LOG_DIR=/srv/keepessence/proxy-logs\n' >> deploy/.env
# 3 换到带这项改动的提交（宿主机上没有 git 的，先定义“宿主机上没有 git 时”的那个函数）。应用的镜像这时不用动
git fetch origin
git checkout --detach <提交>
# 4 先核对，三条都不碰正在跑的容器
$C config -q && echo ok                                   # compose 文件和 .env 读得通
sudo stat -c '%a %u:%g %n' "$(sed -n 's/^KE_PROXY_LOG_DIR=//p' deploy/.env | tail -n 1)"
                                                          # .env 里写的那个目录：必须是 700 10001:10001 /srv/keepessence/proxy-logs
deploy/proxy-log-check.sh                                 # 编的请求走一遍，最后一行 all hold（半分钟到三分多钟，看机器，见下）
# 5 重建代理。**中断就是这一下**，挑没人用的时候
$C up -d --no-deps app
$C ps app                                                 # (healthy)
# 6 装上每小时的清理（见“宿主机上的定时清理”）。不碰容器，没有中断
sudo deploy/proxy-log-clean-install.sh /srv/keepessence/proxy-logs
```

- **只上这一项、应用不换的，到第 6 步为止。** 连应用一起升级的，第 6 步之后照“升级到某个提交”接着做（构建、`deploy/upgrade.sh $TAG`）。
- **第 5 步的中断**：旧的代理容器停下、新的起来之间，`app:8801` 没有东西在听。本机量了三次（每秒 50 个请求，各用各的连接）：0.26 到 0.28 秒，各有 11 到 13 个请求没连上（连接被拒，或 `app` 这个名字查不到），没有 5xx，其余的都答了。服务器上没量过；隧道那一侧也没量过：这段时间里隧道连不上代理，调用方看到的应当是 Cloudflare 自己的 502 页。旧的代理收到停止信号后把手上的请求答完才退，compose 最多给它 10 秒，到点强杀：那时还没答完的（大的上传、长连接）被断开，这一种没有量过。重建之后 docker 留的旧容器输出也跟着没了。
- **第 4 步的 `stat` 不能省。** `.env` 里写的目录不存在时，第 5 步被 docker 拒绝（`bind source path does not exist`），原来的代理没被动过，照旧服务，改对那一行再来。**目录在、但不属于 10001 时（比如只 `sudo mkdir` 了）第 5 步会成功，而新的代理起不来**：它打不开日志文件（`$C logs app` 里是 `open /var/log/caddy/access.log: permission denied`），容器反复重启，这期间什么都不通。处理：`sudo chown 10001:10001 /srv/keepessence/proxy-logs && sudo chmod 700 /srv/keepessence/proxy-logs`，容器下一次重启就起来了（本机 5 秒之内），不用别的命令。
- **跳过第 5 步直接 `deploy/upgrade.sh`**：新颜色起来之后代理不肯重新加载（它的容器没有挂日志目录），脚本把新颜色停掉、以 `nothing was changed` 结束，旧的一直在服务。见“升级到某个提交”里“代理不肯切”那一条。
- 第一次部署、另起一套演练实例时，目录和 `.env` 的这一行已经在各自的步骤里。第一次部署启动之后做这里的第 6 步；演练实例不装（定时清理只管线上的那一个目录，演练的日志目录在演练结束时整个删掉）。

### 宿主机上的定时清理

每小时一次，把访问日志目录里超过 13×24 小时的行去掉，按每一行自己的 `ts`。它**和代理是两回事**：代理在跑、停着、访问日志关掉了、代理退回到没有访问日志的提交，它都照样清；关掉访问日志、回退代理都不会停掉它。**要拆它是单独的一步**（下面）。不另起宿主机上的 cron。

**装上**（宿主机上，在检出目录里；日志目录已经有了之后）：

```sh
cd /srv/keepessence/app
# 1 先看一眼，只数不改：打印一行数，退出码 0（脚本从标准输入读，所以检出目录不用让 10001 读得到）
sudo setpriv --reuid=10001 --regid=10001 --clear-groups sh -s -- --dry-run /srv/keepessence/proxy-logs < deploy/proxy-log-clean.sh
# 2 装上，当场跑一次，打开定时器（现在起，以及每次开机）。这一次跑拒绝或失败的话：说出来，退出码 1，定时器不开
#   （三个文件留着：改对之后重跑这一步，或者 --remove）
sudo deploy/proxy-log-clean-install.sh /srv/keepessence/proxy-logs
# 3 看
systemctl list-timers keepessence-proxy-log-clean.timer --no-pager              # NEXT 是下一个第 17 分（按 UTC；…:17:00）
sudo journalctl -u keepessence-proxy-log-clean.service -n 3 --no-pager          # 刚才那一次的一行数
```

- 第 2 步写三个文件，别的不动：`/usr/local/lib/keepessence/proxy-log-clean.sh`（脚本的一份拷贝）、`/etc/systemd/system/keepessence-proxy-log-clean.service`（目录、目录属主的 uid 和 gid 写死在里面）、`/etc/systemd/system/keepessence-proxy-log-clean.timer`。装好之后**不读检出目录，也不读 `deploy/.env`**：脚本、服务文件（`deploy/proxy-log-clean.service`）、定时文件（`deploy/proxy-log-clean.timer`）或目录改了，重跑一次第 2 步（跑几次结果都一样）。
- 它拒绝的目录：不是绝对路径的、不存在的、是链接的、属于 root 的（日志目录属于代理的用户，清理也以那个用户跑）、名字里有字母数字和 `. _ - /` 之外的字符的。

**拆掉**：

```sh
sudo deploy/proxy-log-clean-install.sh --remove           # 停用定时器，删掉那三个文件；日志目录原样不动
systemctl list-unit-files 'keepessence*' --no-pager       # 0 unit files listed
```

拆掉之后没有东西再按行清理：“任何一行不留过 14 天”只剩代理自己的那一层，和它守不住的三种情况。

**看它在不在跑**（部署之后看一次；觉得不对的时候再看）：

```sh
systemctl is-enabled keepessence-proxy-log-clean.timer    # enabled
systemctl is-active keepessence-proxy-log-clean.timer     # active
systemctl list-timers keepessence-proxy-log-clean.timer --no-pager              # LAST 在一小时之内，NEXT 是下一个第 17 分
systemctl is-failed keepessence-proxy-log-clean.service   # 不是 failed（上一次运行拒绝或失败了，这里是 failed）
sudo journalctl -u keepessence-proxy-log-clean.service --since -3h --no-pager   # 每小时一行数；拒绝、失败时是原因
# 整个目录里最老一行的时刻（只打印这一个时刻）：不早于 13 天加 2 小时之前
sudo sh -c 'cat /srv/keepessence/proxy-logs/access*.log | grep -o "^ *{\"ts\":\"[0-9T:.-]*Z" | tr -d " " | cut -c8- | sort | head -n 1'
```

- 每次运行在 journal 里留一行，只有数，没有日志里的任何一行：

  ```
  proxy-log-clean: /srv/keepessence/proxy-logs: lines older than 312 h: this run has removed 5 from 14 rolled-off files (0 deleted whole, 2 written anew) and blanked 40 in access.log; not blanked: 0 that were not as read; 1196 lines kept, 0 blank lines skipped, 0 other names left alone
  ```

  312 小时就是 13×24。`not blanked` 后面的数是这一次没盖成、留给下一个小时的行（盖之前再读，和判的时候不一样了）：连着几个小时都不是 0 才需要看。
- **一次运行拒绝（退出码 2，什么都没改）或没做完（退出码 1），这个服务就是 `failed`**，`systemctl --failed` 列得出它，journal 里有原因。定时器不受影响，下一个第 17 分照样再跑。拒绝的原因都是环境不对：目录不在了、不属于它跑的那个用户了、缺工具。
- **宿主机停机的时候清不了**，开机后先补跑一次。这是已知的边界：停机超过大约 22 小时，停机之前已经满 13 天的行会过 14 天，到开机后的那一次补跑为止。

**它做什么。**

- **只碰那一个目录里代理自己的文件名**：`access.log`，换下来的 `access-<时刻>-time.log`、`access-<时刻>-size.log`（同一毫秒有两个时带 `_1`、`_2`），和它自己的临时文件 `.proxy-log-clean.*`。别的名字不读不写，链接不跟，子目录不进。日志目录里别留拷贝（`.bak`、`.gz` 等），清理脚本不碰，要留就挪出目录、用完删（cto 在 core#189 上定的：评论 c7831555635）。
- **换下来的文件**（代理不会再写它）：所有行都超龄，删整个文件；只有一部分超龄，把留下的行写进同一个目录里的临时文件，再改名换掉原来的。
- **`access.log` 一律当作代理正在写。** 它不问 docker，也不看别的进程（有意的：它只够得着那一个目录），所以分不清代理在不在跑；分不清就按在写处理，判断错了也不出事。超龄的行在原地用等长的空格盖掉，行尾留着：文件的长度不变，后面每个字节都不挪位置，代理的下一行落在它本来要落的地方。盖之前把那几行再读一遍，和判超龄时读到的不是同一些字节就不盖，留给下一个小时。文件只打开一次，读和写都走这一个描述符：这期间代理把它换下来了，写的仍然是读的那个文件，新的 `access.log` 不碰。
- **为什么不截短、不改名**（本机量的）：代理对启动时已经在的文件带 `O_APPEND` 打开，对它自己在轮转时新建的文件不带。不带的时候，从外面截短文件，代理的下一行前面会是一段 NUL；从外面追加的行会被代理的下一行盖掉。原地等长盖掉在两种状态下都不丢行、不留洞（各在代理写着 600 个请求的时候量过）。
- **空白行不算一行**（只有空格的、空的）：跳过，不计数，不连带别的行；换下来的文件重写时去掉。行前面的空格也不算行的一部分。
- **读不出时刻的行**（写了一半的、乱的）跟它前面那条有时刻的行走；在文件里第一条有时刻的行之前的，跟那一条走；整个文件没有一行读得出时刻的，按文件自己的修改时间。
- **`access.log` 的最后一行没有写完**（代理被打断在一行中间）：和别的行一样判。超龄就盖掉它现有的字节，不补行尾；盖之前从它开头读到文件末尾，文件长了或变了就不盖。代理接着写的那一行跟在这些空格后面、在同一行上，按它自己的时刻算。
- **带 NUL 的行**（文件被从外面截短过、宿主机掉过电，可能留下）：`access.log` 里跟所在的行一起判、一起盖；换下来的文件重写时把 NUL 去掉。
- **一次运行被打断在一行中间**（被杀、掉电），留下的是前面一段空格、后面那一行的尾巴。以空格开头、空格后面又不是一条有时刻的行的，就是这种：下一次运行当超龄的去掉。正在盖行的时候它不理会 `HUP`、`INT`、`TERM`：服务被停的时候，盖完手上的再退（systemd 等它，默认最多 90 秒，到点强杀；真被杀在一行中间的，就是前面说的那种，下一次运行收拾）。
- **以日志属主的身份跑（10001），不是 root**；以 root 跑它拒绝。服务里整个文件系统对它只读，只有那一个目录可写；没有网络，没有设备，`/tmp` 是它自己的。服务用 `setpriv` 按编号换成那个用户（代理的用户在宿主机的用户库里没有条目，systemd 自己的 `User=` 要有条目才行），换完之后脚本手里没有任何特权。
- **它还拒绝**（退出码 2）：目录是 `/` 或紧挨着 `/` 的、是系统目录的（`/etc`、`/usr`、`/var/log` 之类）、路径写法不规整的（`//`、`/./`、`/../`、末尾有 `/`）。
- **需要的东西**：POSIX 的 `sh`，`awk`（要有 `fflush`），`tr`、`dd`、`tail`、`head`、`cksum`、`wc`、`find`、`ls`、`id`、`date`、`rm`、`mv`，Linux 的 `/proc/self/fd`；宿主机上还要 systemd 和 `/usr/bin/setpriv`（util-linux 里的）。没有只有 GNU 才有的写法。核对用的是 dash 0.5.12 和 mawk 1.3.4（2020、2024、2025 三个打包日期），另有 gawk 5.2.1 和 busybox 1.37（它的 ash 和 awk，代理镜像里的那一套）；macOS 的 `sh` 和 `awk` 只核对了换下来的文件那一半（那里没有 `/proc/self/fd`）。

### 确认它在工作

**日志的内容不要贴到任何工单、聊天里。** 下面几条只打印数：

```sh
sudo ls -ln /srv/keepessence/proxy-logs                   # access.log 是 -rw------- 10001 10001；轮转出来的也是
sudo stat -c '%a %u:%g' /srv/keepessence/proxy-logs       # 700 10001:10001
sudo wc -l < /srv/keepessence/proxy-logs/access.log       # 行数（清理盖掉的行是空白行，也数在里面）；过一会儿再看，在涨
# 不是“恰好那六样”的行有几行：应当是 0。空白行不算行，行前面的空格不算行的一部分
sudo grep -v '^ *$' /srv/keepessence/proxy-logs/access.log | sed 's/^ *//' | grep -c -v -E '^\{"ts":"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z","status":[0-9]{3},"peer":"[0-9a-f.:]+","cf_connecting_ip":"[0-9a-f.:,]*","user_agent":"([^"\\]|\\.)*","path":"([^"\\]|\\.)*"\}$'
$C logs app 2>&1 | grep -c '"path":'                      # docker 留的容器输出里的访问日志行：0
sudo grep -c -F '[cred]"}' /srv/keepessence/proxy-logs/access.log        # 带凭据的路径、写成了占位的行数（有人用日历图片、接设备、授权时才有）
sudo grep -c -F '"path":"[not-plain]"}' /srv/keepessence/proxy-logs/access.log    # 不规整的路径有几个（正常的客户端发不出来；扫描的会有）
# 开头是那三处、后面却不是占位的行：应当是 0
sudo grep -c -i -E '"path":"/+(c|v1/+device-codes|v1/+oauth/+requests)/+[^"[]' /srv/keepessence/proxy-logs/access.log
```

### 一行留过了头的时候

只在定时清理没在跑的时候才会有（宿主机停过一天上下；定时器被拆了、停用了，或者一直失败）。先看每个文件里第一条有时刻的行。下面这一条只打印文件名和那个时刻，行里别的不打印：

```sh
sudo sh -c 'for f in /srv/keepessence/proxy-logs/access*.log; do echo "$f $(grep -m 1 -o "^ *{\"ts\":\"[0-9T:.-]*Z" "$f" | tr -d " " | cut -c8-)"; done'
```

- 有哪个文件的那个时刻早于 13 天加 2 小时之前：清理没在跑。照“宿主机上的定时清理”里“看它在不在跑”找原因；定时器在而服务 `failed` 的，journal 里有那一行原因，改对之后 `sudo systemctl start keepessence-proxy-log-clean.service` 当场跑一次，再看一遍。
- 定时器被拆掉了的：重装（“装上”的第 2 步，它当场跑一次）。
- 一时装不回去的：手工跑一次同一个脚本，`sudo setpriv --reuid=10001 --regid=10001 --clear-groups sh -s -- /srv/keepessence/proxy-logs < deploy/proxy-log-clean.sh`；或者整个不留，用“关掉”里的 `find … -delete`。

### 关掉

**只关日志，不动容器**（一次重新加载，没有重建的那种中断）：把 `proxy/Caddyfile` 里两行标记之间的都删掉，让代理重读。

```sh
cd /srv/keepessence/app
sed -i '/# The access log: from here/,/# The access log: to here/d' deploy/proxy/Caddyfile
$C exec -T app caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile     # Valid configuration
$C exec -T app caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
sudo wc -l < /srv/keepessence/proxy-logs/access.log       # 之后不再涨
sudo find /srv/keepessence/proxy-logs -name 'access*.log' -delete                   # 已经写下的不留时。留着的话见下面第一条
```

- **关掉之后代理不再轮转，也不再删文件；宿主机上的定时清理照旧每小时按行清**（它不看代理）：已经写下的行各自满 13×24 小时后被去掉，换下来的文件清空了就删，`access.log` 最后剩下的是一个只有空白行的文件。不留就用上面最后一条当场删。**关掉访问日志不会拆掉定时清理**；要拆是另一步（“宿主机上的定时清理”里的“拆掉”），访问日志只是关着、目录还在的时候不用拆。
- 重新加载会关掉调用方连到代理的空闲连接（“容器是怎么跑的”里说的那一种，一次约一个请求被断开）。
- 这样关掉之后，检出目录里 `deploy/proxy/Caddyfile` 有一处本地改动：下一次 `git checkout` 到别的提交之前先 `git checkout -- deploy/proxy/Caddyfile`（这会把日志带回来，下一次 `deploy/upgrade.sh` 的重新加载就又开始写）。**要一直关着，另出一个提交把这一段拿掉**，上面只是马上停的办法。
- 再打开：`git checkout -- deploy/proxy/Caddyfile`，同一条 `caddy reload`。
- **连挂载一起退掉**：换回没有这项改动的提交（`git checkout --detach <上一个提交>`），`$C up -d --no-deps app` 重建代理（又一次同样的中断）。`.env` 里的 `KE_PROXY_LOG_DIR` 一行留着不碍事。**定时清理和代理的提交无关，退回之后它还在**，目录里已经写下的行照旧每小时按行清。整个都不要了的，按这个顺序：先拆定时清理（`sudo deploy/proxy-log-clean-install.sh --remove`；检出目录里已经没有这个脚本的话，先从带它的提交里取出来，或者照它做的三件事手工做：`sudo systemctl disable --now keepessence-proxy-log-clean.timer`，删掉“装上”里列的三个文件，`sudo systemctl daemon-reload`），再 `sudo rm -rf /srv/keepessence/proxy-logs`。先删目录、不拆定时器的话，服务每小时拒绝一次（目录不在），一直是 `failed`。docker 留的容器输出里，`log default` 那一段也跟着退回去了（502 的那一行又带着整个请求）。

### 本机核对：`deploy/proxy-log-check.sh` 和 `deploy/proxy-log-clean-check.sh`

```sh
deploy/proxy-log-check.sh            # 每查一样打印一行 ok / FAIL；全过时最后一行 proxy-log-check: all hold，退出码 0。用时看机器，量到的在下面
deploy/proxy-log-check.sh --show     # 同上，并把编的请求留下的那些行、轮转之后剩下的文件和里面最老一行的天数打印出来
deploy/proxy-log-clean-check.sh      # 清理脚本自己的核对，不用 docker；全过时最后一行 proxy-log-clean-check: all hold，几秒
```

- `proxy-log-check.sh` 照 `docker-compose.yml` 起一个代理（同一个镜像、同一个用户、只读的根文件系统、同样的挂载），用的是 `proxy/Caddyfile` 的一份拷贝，后面的“应用”是另一个 Caddy，什么都答 200。拷贝里有三处不一样：应用连不上时代理把请求按住 2 秒，不是 90 秒，免得“代理自己答 502”的那几个请求各等一分半；日志满 1 MiB 就换，不是 100 MiB，写 1 MiB 就有一次轮转；每天到点换文件的那一分钟（`roll_at`）不是 00:00，是起跑之后 12 小时的那一分钟（UTC；正好和 `Caddyfile` 里写的是同一分钟时，再往后一分钟），脚本跑的这段时间里代理不会到点换文件。留几天（`roll_keep_for`）是原样的。**什么时候跑都一样，跨过 00:00 UTC（悉尼夏令时 11:00）也一样**：以前拷贝里的 `roll_at` 是原样的 00:00，一趟跑正好跨过那一刻时，代理把 `access.log` 换成一个新的空文件，脚本后面数的是新文件，就红（到点落在哪一步，红一行到二十行不等），清理脚本并没有错（core#240；CI 上红过一次）。到点换文件这件事不由这个脚本核，是手工改 `roll_at` 看的（“核对过和没核对过的”）。清理用的是 `deploy/proxy-log-clean.sh` 本身，以 10001 的身份、在代理的镜像里（busybox）跑。
- **`proxy-log-check.sh` 用多久，各在哪台机器上量的**（整个脚本，从起到最后一行）：开发机 ms（macOS 上的 Docker，linux/arm64）33 到 36 秒，量了四次；CI（GitHub 的 `ubuntu-latest`）42 秒、43 秒，取自运行 50218006480 和 50218012426 里这一条用例的用时；复核用的 imac 189 秒、191 秒，是 Ke 复核在 core#189 评论 c7831519182 里的读数，不是这里量的。CI 和 imac 的数量在“重新起替身应用之后，先等它经代理答 200 再发请求”这一段加进去之前；ms 的四次里两次在加了之后（都是 33 秒，其中一次是这一条用例在 vitest 里的用时；之前的两次是 35、36 秒，看不出差别）。等的时候每试一次至多 2 秒、歇 1 秒，最多试 30 次。`test-node/deploy.test.ts` 给这个脚本的上限是 420 秒：比量到的最慢的一次（191 秒）的两倍多一点。
- **每行有什么**：发编的请求：带查询串的；带 `Authorization`、`Cookie`、`Referer` 和一个自己起名的头的；带表单体的 `POST /oauth/token`；不带 `Cf-Connecting-IP` 的；健康检查的那一句；应用停掉之后代理自己答 502 的。这些请求的查询串、请求头、请求体里都带着以 `MADEUP-` 开头的词。查：恰好一个请求一行，健康检查没有；每一行恰好是那六样；`Cf-Connecting-IP` 有值时记的是它，没有时是空串。
- **路径**：三类带凭据的地址各发一组，凭据是编的（`MADEUP-CALENDAR-SECRET-…` 之类），每组十八到二十九种写法，都是 Caddy 认得出开头的：原样的、带查询串的、`HEAD`、`POST`、请求行里是整个地址的、没有结尾的、后面多一段的、大小写不对的、两个斜杠的、各处用 `%` 编码的（编一次的、编两次的）、带 `.` 和 `..` 的、`\` 的、后面再接 4000 个字符的；应用停掉之后各再发一个（502）。查：每一个都写成了那一类的 `[cred]`。再发 62 个不规整的，每一个该写成什么是一个一个写在脚本里的：从三处开头再用 `..` 退出去的；复核在 core#189 上指出的那九种（`/a%2Fb/../c/{secret}.svg` 一类，应用读成凭据的地址而 Caddy 读不成）；空段加 `..` 的那一族（`/c//../{secret}.svg`、`/v1/device-codes//../{code}`、`/v1//../device-codes/{code}` 等，一个 `%` 都没有）；从 6000 个生成的目标里取的 24 个应用读成凭据地址的；带 `\` 的；两个路径里写着 Caddy 占位词的。查：58 个写成 `[not-plain]`，4 个写成 `[cred]`，没有一个把送来的东西写下来。规整的路径照原样（其中一个把编的凭据放在别处，`/x/{secret}.svg`，照原样写下：这是上面说的拦不住的那一种）。日志里出现过的路径就是该有的那十四种，没有别的。
- **代理自己留多久**：往日志目录里放编的“往日的文件”，16 天，一天一个，每个文件里的行带着那一天的时刻；再写 1 MiB 的请求，让日志轮转一次。然后把剩下的每个文件的每一行都读一遍，取它的时刻：名字超过 11 天的都删了，差一分钟不到 11 天的还在；一天一个的文件里剩下的行没有超过 13×24 小时的。把 `roll_keep_for` 改回 `14d`，这一条就红。
- **代理守不住的，清理之后都是 0 行超龄**。清理之前先摆出来：一个装了三天的文件（连着两天没换成）按名字留着，12 行里 4 行超过 13×24 小时；一行 20 天前的、停机之前就在 `access.log` 里的，换下来之后跟着新名字留着；合起来 5 行。然后：
  1. **代理在写的时候清**，文件是代理在轮转时新建的（读它的打开方式：不带 `O_APPEND`）。把 `access.log` 里 40 行的时刻原地改成 20 天前，一边发 600 个请求一边清三次：换下来的文件里去掉 5 行，`access.log` 里盖掉 40 行；清完整个目录 0 行超龄，三天的那个文件剩 8 行，600 个请求各有一行、各一次，没有 NUL。
  2. **重启代理之后再来一遍**（这时它带 `O_APPEND` 打开已有的文件）：又 40 行，同样 600 个请求，同样的结果。
  3. **代理停了 20 天**：停掉代理，`access.log` 的每一行都改成 20 天前，最后再接半行没写完的；另放三个名字 21 到 23 天前的文件。清：三个文件删掉，`access.log` 每一行（连那半行）盖掉，0 行超龄。再把代理起来发 20 个请求：20 行都在，第一行跟在那半行的空格后面，按它自己的时刻读得出；再清一次，什么都不动。
  4. **访问日志关掉了**（照“关掉”里的 `sed` 和 `caddy reload`；对日志目录来说，和代理退回到没有访问日志的提交是一回事）：代理照常答 200、不再写行。放 11 行超龄的（一个文件 4 行全超、一个文件里 2 行、`access.log` 里 5 行）：清完 0 行超龄，没超龄的 5 行都在。
- **三处都没有送来的东西**：最后在访问日志、换下来的文件、代理容器自己的输出（docker 留的那一份）三处，分别数每一类编的凭据出现几次：都是 0；换下来的文件里，那一类的占位是该有的行数。`MADEUP` 在整个日志目录和容器输出里一次都没有。容器自己的输出里没有访问日志的行。目录 700，日志和换下来的文件 600，属主 10001。
- 全过时是 64 行 `ok`。故意改坏十二种，每一种都红（本机各试过）：清理脚本什么都不做（等于定时器没装）；清理的阈值改成 14×24；`Caddyfile` 换回上一版的遮盖规则；`route` 的第一行写 Caddy 读出来的路径而不是固定的词；让 `%` 算规整；让全是点的段算规整；让空段算规整；三条 `[cred]` 规则各去掉一条；去掉不分大小写；`roll_keep_for` 改成 `14d`。
- `proxy-log-clean-check.sh` 不起代理：在临时目录里摆编的日志文件，跑清理脚本，把剩下的东西逐字节和该有的比。哪一行超龄它用另一种办法说（行里的字），不靠脚本自己的算法。49 行 `ok`：换下来的文件 18 样（全超龄的删、部分超龄的重写、空白行、读不出时刻的行跟谁走、没有时刻的文件按修改时间、NUL、别的时区、被打断的运行留下的半行、不是代理的名字和链接不碰、`--dry-run` 什么都不改）；`access.log` 19 样（原地等长盖掉、文件长度和 inode 不变、带 NUL 的行、没写完的最后一行、代理接着写的那一行、6000 行里隔一行盖一行、在忽略 `SIGPIPE` 的情况下启动（systemd 默认这样起服务）也只打印那一行数、盖之前再读发现变了就不盖、读和写之间文件被换下来、被 `TERM` 时盖完手上的、链接不跟）；拒绝的 12 样。`access.log` 那 19 样要 Linux 的 `/proc/self/fd`：macOS 上只跑另外 30 样，最后一行说明少了哪些。`AWK=gawk`、`SH=dash` 可以指定用哪个 awk、哪个 shell。
- `test-node/deploy.test.ts` 里有用例就是跑这两个脚本：`proxy-log-check.sh` 在有 docker 的机器上（CI 在内）每次都跑，没有 docker 的地方跳过；`proxy-log-clean-check.sh` 每次都跑。
- **它们起的东西都是自己的**：另一个 compose 项目名，临时目录里的拷贝，编的 `.env`，docker 挑的宿主机端口，一个卷当日志目录。不读也不写 `deploy/.env`、`deploy/proxy/upstream` 和线上的日志目录，不碰正在跑的容器；结束时（不管怎么结束）把起的都删掉。里面没有真的地址、账号和凭据（`203.0.113.77` 是留给文档用的地址段）。
- **换代理镜像的版本、改 `log` 那一段、改遮盖规则、改清理脚本之后都要重跑。** “每行只有那六样”靠的是把 Caddy 自己写的字段删掉；新版本要是多写了一个字段，这里会红。

## 在同一个镜像里跑一次性的命令

迁移、备份、恢复都是镜像里 `dist/` 下的命令，用 `$C run --rm --no-deps core …` 起一个一次性的容器来跑：和正在服务的应用同一个镜像（`KE_TAG`）、同一个用户、同样的挂载和环境变量，不发布端口，跑完即删。服务名是 `core`，不分颜色；**不是 `app`**，那是代理。额外要用的宿主机目录用 `-v` 挂进去。

### 备份（服务照常运行）

```sh
$C run --rm --no-deps core node dist/backup.mjs
```

- 写到 `KE_BACKUP_DIR` 下一个以 UTC 时间命名的新目录（容器里 `BACKUP_DIR=/backups` 已经设好）。成功时退出码 0，并打印表数、行数、文件数和完整性检查结果；失败时退出码 1，不留半截的备份。
- 库是某一时刻的一致快照：用的是 SQLite 自己的在线备份，不是拷库文件。备份容器和服务容器在同一台机器上开同一个库文件，SQLite 的锁和 WAL 的共享内存在两个容器之间照常起作用。
- **数据目录里有 `.restore-…` 时不备份。** 那是恢复正在跑、或者中途断了（见下面“恢复”）：库和 `files/` 可能一新一旧，备份出来的东西不能信。这时命令在写任何东西之前就停下，退出码 1，一行 `backup failed: /data/.restore-… is there: a restore into that directory is still running, or stopped half way, … No backup was taken. …`，`KE_BACKUP_DIR` 里什么都不多。定时备份遇到它会失败，这是要的结果：先把同一条恢复命令（带 `--force`）跑完，再备份。
- 这条命令只写本机目录：定时、往别处同步、清理旧备份由部署一侧安排（比如宿主机的定时器调这一条命令）。
- 细节见仓库 README 的“备份和恢复”。

### 恢复

```sh
# 恢复到一个新的空目录（属主同样是 10001，0700），再让服务用它
sudo install -d -o 10001 -g 10001 -m 700 /srv/keepessence/data-restored
$C run --rm --no-deps -v /srv/keepessence/data-restored:/restore core \
  node dist/restore.mjs /backups/<备份目录名> --to /restore
$C down                                                   # 代理和应用都停：这几秒里连不上
sed -i "s#^KE_DATA_DIR=.*#KE_DATA_DIR=/srv/keepessence/data-restored#" deploy/.env
$C up -d                                                  # 代理，和 COMPOSE_PROFILES 里那个颜色，在恢复出的目录上起来
```

- 目标目录里已经有东西时拒绝，什么都不改。要原地覆盖现在的数据目录：先 `$C stop $LIVE`（只停应用；代理留着，把请求按住，最多 90 秒，恢复要更久就连代理一起 `$C stop`），再 `$C run --rm --no-deps core node dist/restore.mjs /backups/<备份目录名> --to /data --force`，然后 `$C start $LIVE`（或 `$C start`）。服务没停时带 `--force` 也拒绝。
- **“拒绝、什么都没改”是字面意思。** 备份和清单对不上、文件内容和文件名对不上、服务还开着库：这几种拒绝之后，数据目录里的条目和拒绝之前一样，旧库和它旁边的 `-wal` 逐字节没变（恢复用过的 `.restore-…` 已经删掉）。“库是不是还被别的进程开着”是在备份核对通过之后、动手替换之前才问的：问这一下要打开旧库，没有别人开着它时会把旧库的日志并进库文件，所以不在核对之前做。代价是服务没停时，要等备份拷完、核对完才被拒，不是一开始就拒。
- 恢复前除了对清单，还会把每个文件的内容算一遍 SHA-256 和文件名对上，对不上就不动目标目录。带 `--force` 的恢复中途被杀掉（数据目录里留着 `.restore-…`）：**把同一条命令再跑一遍**，它会做完并清理；**不带 `--force`、恢复到新的空目录的那种（上面的例子）中途被杀掉**：目录里留着 `.restore-…`，已经不是空目录，原样重跑会被拒（`… is not empty (1 entries): nothing was changed. To replace its database and files, say --force`）。这时**给同一条命令加上 `--force` 再跑**（它做完并清掉上一次留下的；这个目录本来就是新的，没有要保住的旧数据），或者把目录清空（`sudo find /srv/keepessence/data-restored -mindepth 1 -delete`）后原样重跑，两样结果相同。命令自己因为出错停下时，报错的最后一句写着该怎么办；被杀掉时它来不及说。任何时刻 `/data/core.sqlite` 都是一个完整的库（旧的或新的），旧数据在新的就位之前不会被删。
- **数据目录里有 `.restore-…` 时服务拒绝启动。** 恢复从开始到做完，目标目录里一直有一个 `.restore-<时间>-<随机>` 目录，最后一步才删；所以它在，就是恢复正在跑、或者中途断了（库和 `files/` 可能一新一旧；恢复到空目录的那种，库还没放进来）。这时 `$C start` 或 `$C up -d`，服务在打开库、建任何东西之前就退出（退出码 1），`$C logs $LIVE` 里是一行 `not starting: /data/.restore-… is there. …`；因为 `restart: unless-stopped`，容器会反复重启、每次打这一行，`$C ps` 里是 `Restarting`。处理：`$C stop $LIVE`，确认没有恢复在跑，把同一条恢复命令（带 `--force`）再跑一遍，跑完 `.restore-…` 没了，再 `$C start $LIVE`。这期间备份命令也拒绝（见上面“备份”）。不要手工删 `.restore-…` 来让服务起来：断在换库之后、换文件之前时，新库对应的文件还在它里面。恢复到新目录的那种做法（上面的例子）同样适用：`data-restored` 里留着 `.restore-…` 时，把 `KE_DATA_DIR` 指过去服务也不会起来。
- `SIGNING_KEY` 等设置不在备份里，在 `deploy/app.env` 里；这个文件要另外保管一份。

### 数据迁移和文件迁移（从 V1 导出的文件导入）

两条命令的说明在仓库 README 的迁移一节（`dist/import-d1.mjs`、`dist/import-files.mjs`）。输入拷到宿主机的一个目录，只读挂进去；输出写进数据目录。导入时服务不能开着目标库，所以先停。第一次带着 V1 的数据启动时的完整顺序（导入、核对、启动）在上面“带着 V1 的数据启动”。

**导出文件含全部用户内容和明文的取页服务凭据（还有登录验证码），按密钥对待，用完删除。**

```sh
$C stop $LIVE
# 库：wrangler d1 export 写出的 SQL 文件，或者一个目录（每张表一个 <表名>.json，是
#     wrangler d1 execute --json --command "SELECT * FROM <表>" 的输出）→ /data/core.sqlite
#     （已经有库时拒绝，--overwrite 才替换）
$C run --rm --no-deps -v /srv/keepessence/import:/import:ro core \
  node dist/import-d1.mjs /import/<导出文件>.sql /data/core.sqlite
# 文件：从 R2 拷下来的目录（每个对象在它的 key 这个相对路径上）→ /data/files；先 --dry-run 看一遍
$C run --rm --no-deps -v /srv/keepessence/import:/import:ro core \
  node dist/import-files.mjs /import/<桶的拷贝> /data/files --db /data/core.sqlite --dry-run
$C run --rm --no-deps -v /srv/keepessence/import:/import:ro core \
  node dist/import-files.mjs /import/<桶的拷贝> /data/files --db /data/core.sqlite
$C start $LIVE
```

- 迁移文件在镜像的 `/app/migrations`，命令在 `/app` 下执行，`--migrations` 不用写。
- 整库导出（`--compatibility sqlite3_cli_only`）不用点名。D1 自己的格式要逐张表点名，目录形式要每张表一个文件，名单都由工具给出，在镜像里也能跑：`$C run --rm --no-deps core node dist/import-d1.mjs --print-tables`（`wrangler d1 export` 的 `--table` 参数）、`--print-names`（一行一个表名）。`d1_migrations` 在两份名单里，不能漏。
- `import-d1` 写出的库文件是 0600，属于 `KE_UID`。
- `import-files` 的退出码：0 全部就位；3 做完了但有清单要看；1 失败；2 没开始。
- 导入出来的文件归容器的用户所有，也就是 `KE_UID`，服务直接能用。

### 量这块盘上一次提交要多久

```sh
$C run --rm --no-deps core node dist/bench-commit.mjs            # 可加 --n 5000（缺省 1000）、--sync full|normal|both（缺省 both）、--dir <目录>
```

```
directory: /data/bench-commit-FjNcF0 (removed at the end)
1000 commits each; milliseconds for one commit
                                  p50      p95      p99      max     mean
fsync of 4 KB alone            11.470   15.329   24.775   81.845   12.156
synchronous = FULL (2)         11.363   13.492   23.768   36.712   11.669
synchronous = NORMAL (1)        0.119    0.174   26.861   30.865    0.580
```

- 做的事：在数据目录（容器里的 `/data`，也就是 `KE_DATA_DIR` 那块盘）下新建一个 `bench-commit-…` 目录，里面建一个跑过全部迁移的新库，用服务开库的同一段代码打开，连续做 N 次“存入一段 2 KB 文字”那样的提交（一个事务：条目、来源标签、当天计数、幂等键的答复），逐次计时，`FULL`（服务用的）和 `NORMAL` 各在一个新库上做一遍；最前面一行是同样次数的“写 4 KB 再 fsync”，量的是盘本身。做完把那个目录删掉，不碰 `core.sqlite` 和 `files/`，不改任何设置。
- **量的是 `--dir` 所在的那块盘。** 缺省是 `DATA_DIR`；没有 `DATA_DIR` 时是系统的临时目录，那常常在内存里（tmpfs），落盘不花时间，数字没有意义。
- 在演练实例里跑（“在同一台机器上另起一套演练实例”）：和线上同一块盘，又不和线上的服务抢写。服务器上 1000 次是一两秒的事。
- 上面的数字是开发机的（btrfs，落盘一次约 12 毫秒），只说明输出的样子。一次完整的存入请求不止这一次提交：限流计数、占住幂等键各是之前的一次提交（`src/services/guard.ts`），`FULL` 下每次提交落一次盘。
- 它不在启动路径上：镜像的 `CMD` 和 `upgrade.sh` 都不调它。
- **被强杀之后要手动删。** 正常结束（包括出错退出）会删掉自己的目录；被 `kill -9`、容器被删、断电时删不了，`bench-commit-…` 留在数据目录里。下一次跑时每个留下的目录打印一行 `found /data/bench-commit-…: left by an earlier run that was killed, or by one still running. Not removed; remove it by hand`，不自动删（它分不清是留下的还是另一次正在跑的）。确认没有别的量测在跑，手动删：`$C run --rm --no-deps core sh -c 'rm -rf /data/bench-commit-*'`。
- **`FULL` 之下写入的上限和两个进程并排时的等锁**（复核 `b4f3d5c` 时量的，不是这个脚本的输出）：一个库同一时刻只有一个提交在写，`FULL` 下每次提交落一次盘，所以写入上限大约是“1 除以落盘一次的时间”：开发机（落盘一次约 12 毫秒）约 80 次提交每秒，服务器按 0.5 毫秒算约 2,000 次。升级时两个进程并排、两边都不停地写（`FULL` 对 `FULL`）时，一边会等满 5 秒的 `busy_timeout`，出 1 到 2 次 `SQLITE_BUSY`；每边约 30 次提交每秒时最长等 115 毫秒，0 次。线上的写入量远低于这个。

### 在镜像的构建段里跑测试（arm64 上的 `npm run test:node`）

```sh
docker build -f deploy/Dockerfile --target build -t keepessence-core:test .
docker run --rm keepessence-core:test npm run test:node
docker image rm keepessence-core:test
```

这个镜像里没有 `curl`，所以 `test-node/deploy.test.ts` 里要真的下载一个包的 8 条（名字以 `fetch:` 开头的）在这里被跳过，测不到；`deploy/web.sh fetch` 本来也是在宿主机上跑的，这 8 条在有 `curl` 的机器上跑（开发机、CI）。不为它往镜像里装 `curl`。

这里的测试是以 root 跑的，所以定时清理的三条（把三个文件装到 `--root` 下面、`systemd-analyze`、跑 `deploy/proxy-log-clean-check.sh`）也被跳过：清理脚本拒绝以 root 跑。它们在开发机和 CI 上跑（都不是 root）。

## 正式切换：打开隧道

隧道是在 Cloudflare 一侧管理的那种（只有一个令牌，这里没有配置文件）。在 Cloudflare 的隧道设置里把公开主机名指到服务 `http://app:8801`。

```sh
cp deploy/cloudflared.env.example deploy/cloudflared.env && chmod 600 deploy/cloudflared.env    # 填 TUNNEL_TOKEN
# deploy/app.env：TRUSTED_PROXY=1，ALLOW_HTTP=0，APP_ORIGIN 改回正式地址（见“测试地址”），该发的出口的密钥填上；
# 改完 deploy/upgrade.sh 一次，让应用重读
sed -i 's/^COMPOSE_PROFILES=.*/&,tunnel/' deploy/.env     # 比如 blue 变成 blue,tunnel。只加这一次
$C up -d                                                  # app（代理）健康之后 cloudflared 才启动；应用不受影响
$C ps
$C logs --tail 50 cloudflared
$C stop cloudflared                                       # 关掉对外的入口，应用和代理不受影响（回退到 V1 时用）
```

`COMPOSE_PROFILES` 里有了 `tunnel`，`$C up -d`、`$C ps`、`$C down` 就都带着 `cloudflared`；`deploy/upgrade.sh` 换颜色时保留它。**不要用 `--profile tunnel`**（见最上面）。

## 在同一台机器上另起一套演练实例

要在服务器上先把一次升级走一遍（比如“从单容器的布局迁过来”），又不碰线上那一套时用。两套之间**共用的只有镜像**（`keepessence-core:<标签>`、代理和隧道的镜像）；别的各是各的：

| | 线上 | 演练 |
|---|---|---|
| 检出目录（`deploy/.env`、`deploy/app.env`、`proxy/upstream`、升级的锁都在它里面） | `/srv/keepessence/app` | `/srv/keepessence-drill/app` |
| compose 项目名（容器名和网络名的前缀） | `keepessence`（compose 文件里的 `name:`） | `keepessence-drill`（演练的 `deploy/.env` 里的 `COMPOSE_PROJECT_NAME`） |
| 三个目录 | `/srv/keepessence/{data,web,backups}` | `/srv/keepessence-drill/{data,web,backups}` |
| 代理的访问日志 | `/srv/keepessence/proxy-logs` | `/srv/keepessence-drill/proxy-logs` |
| 网页的版本目录 | `/srv/keepessence/web-releases` | `/srv/keepessence-drill/web-releases` |
| 宿主机端口 | `127.0.0.1:8801` | `127.0.0.1:8811`（演练的 `deploy/.env` 里的 `KE_PORT`） |
| 隧道 | 线上的隧道和主机名 | 另建的一条隧道、它自己的令牌、测试主机名 |

**演练和线上各用各的 `web-releases`。** `deploy/web.sh` 缺省用 `KE_DATA_DIR` 旁边的那个，两套的数据目录不同，自然就分开了；不要用 `KE_WEB_RELEASES` 把演练指到线上的那个目录上。`prune` 只读它自己那份 `deploy/.env`：两套共用一个目录时，从一边 `prune`，另一边 `.env` 里记着、但这会儿没有容器挂着的那个版本（它的 `KE_WEB_DIR_BEFORE`，回退要用的）可能被删掉。

**项目名是要害。** compose 靠项目名认哪些容器是自己的，而 compose 文件里写死了 `name: keepessence`。第二个检出目录不改项目名的话，在它里面 `$C ps -a` 列出来的就是线上的容器，`$C up -d` 或 `deploy/upgrade.sh` 会按演练目录的设置把线上的容器重建一遍。`deploy/.env` 里的 `COMPOSE_PROJECT_NAME` 盖过 compose 文件里的 `name:`（`baf1e5c` 那一版的 compose 文件同样），`$C` 和 `deploy/upgrade.sh` 读的都是这个文件，所以写这一行就够，不用改命令。**第 3 步的核对不过，不要往下做。**

`$C` 里是相对路径，`deploy/upgrade.sh` 也按它自己所在的目录找文件：**在哪个检出目录里执行，管的就是哪一套。** 每条命令之前看一眼 `pwd`；演练期间不要用绝对路径调另一套的 `upgrade.sh`。

```sh
# 1 演练自己的三个目录和它自己的代理日志目录；网页拷线上现在服务的那一份（deploy/.env 的 KE_WEB_DIR 指的目录；-a 连属主一起带过来）
sudo mkdir -p /srv/keepessence-drill/{data,web,backups,proxy-logs}
sudo chown 10001:10001 /srv/keepessence-drill/{data,web,backups,proxy-logs}
sudo chmod 700 /srv/keepessence-drill/{data,web,backups,proxy-logs}
sudo cp -a "$(sed -n 's/^KE_WEB_DIR=//p' /srv/keepessence/app/deploy/.env)/." /srv/keepessence-drill/web/

# 2 演练自己的检出目录，停在演练起步的那个提交上（要演练迁布局，就是线上现在跑的那个提交）
sudo install -d -o "$(id -u)" -g "$(id -g)" /srv/keepessence-drill/app
cd /srv/keepessence-drill/app                             # 没有 git 的宿主机：cd 之后先定义“宿主机上没有 git 时”的那个函数
git clone https://github.com/KeepEssenceApp/core.git .
git checkout --detach <起步的提交>

# 3 env 文件：不要拷线上的，从样例重新填
cp deploy/compose.env.example deploy/.env
#   KE_TAG=<起步的标签>                         这个镜像本机已经有（docker images keepessence-core），不用再构建
#   KE_DATA_DIR=/srv/keepessence-drill/data     三个目录都是演练的
#   KE_WEB_DIR=/srv/keepessence-drill/web
#   KE_BACKUP_DIR=/srv/keepessence-drill/backups
#   KE_PROXY_LOG_DIR=/srv/keepessence-drill/proxy-logs   演练的代理写它自己的日志，不写线上的那个目录
#   KE_PORT=8811
#   COMPOSE_PROJECT_NAME=keepessence-drill      样例里没有这一行，加上
cp deploy/app.env.example deploy/app.env && chmod 600 deploy/app.env       # 怎么填见下
C="docker compose -f deploy/docker-compose.yml --env-file deploy/.env"
$C config | grep -E '^name:|published:|source: /'     # 必须是 name: keepessence-drill、8811、四个 /srv/keepessence-drill/… 目录
$C ps -a                                              # 必须是空的。列出了线上的容器：项目名没生效，停手

# 4 数据。空库：什么都不用做（见“从空库起步”）。要线上数据的一份拷贝：
(cd /srv/keepessence/app && $C run --rm --no-deps core node dist/backup.mjs)      # 线上平时的备份命令；单容器的布局上服务名不是 core，是 `app`
sudo ls /srv/keepessence/backups                                                   # 刚写出的那个目录名
$C run --rm --no-deps -v /srv/keepessence/backups:/from:ro core \
  node dist/restore.mjs /from/<备份目录名> --to /data                              # 在演练的检出目录里；单容器的布局上同样是 `app`

# 5 启动，核对
deploy/upgrade.sh                                     # 单容器的布局（baf1e5c 和之前）上是：$C up -d
$C ps
curl -s -o /dev/null -w '%{http_code}\n' -H 'x-forwarded-proto: https' http://127.0.0.1:8811/v1/meta      # 200
docker compose ls                                     # keepessence 和 keepessence-drill 两行
```

第 4 步对线上只做了两件事：跑一次平时的备份，把线上的备份目录**只读**挂进演练的一次性容器。演练的容器从不挂线上的数据目录。

演练的 `deploy/app.env`：

- **`SIGNING_KEY`、`ADMIN_SECRET` 新生成，不用线上的。** 这样演练签出的上传、下载地址在线上无效，线上的管理密钥也调不了演练的 `/admin/*`。登录用 `POST /admin/login-codes` 取验证码（带演练自己的 `ADMIN_SECRET`）。
- **往外发的密钥都不填**：`LLM_API_KEY`、`RESEND_API_KEY`、`VAPID_PUBLIC_KEY` 和 `VAPID_PRIVATE_KEY`、`FEEDBACK_GITHUB_TOKEN`。演练实例有自己的定时任务，每分钟照常跑；库是线上的拷贝时，填了哪个密钥，它就会替线上的真实账户调模型、发邮件、发推送。
- **库是线上的拷贝时，先带 `CRON=0` 起。** 读网页用的服务地址和凭据不在 env 文件里，在库里（`core_state` 表 `fetch.settings` 这一行），跟着拷贝过来了：定时任务开着，演练实例就会拿线上的凭据去读拷贝来的库里排着队的链接。`CRON=0` 把每分钟和每小时的定时任务都关掉，接口照常。要验定时任务（比如认领）时，先把这一行清掉或改成假地址，再去掉 `CRON=0`、`deploy/upgrade.sh` 一次让应用重读：

  ```sh
  $C exec -T $(deploy/upgrade.sh --live) node -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("/data/core.sqlite");console.log(d.prepare("DELETE FROM core_state WHERE key = ?").run("fetch.settings").changes)'      # 1；单容器的布局上服务名是 app
  ```

  清掉之后读网页回到没有配置读取服务时的样子（应用自己直接去取页面），所以队列里的链接它仍然会去取，只是不再用线上的凭据；一个请求都不想发出去，就一直留着 `CRON=0`。
- `APP_ORIGIN=https://<测试主机名>`，`TRUSTED_PROXY=1`，`ALLOW_HTTP=0`（见“测试地址”）。其余照线上的填。

**演练的隧道**（要经 Cloudflare 走一遍时）：在 Cloudflare 里**另建一条隧道**，公开主机名填测试主机名，服务同样是 `http://app:8801`（`app` 在演练自己的网络里解析到演练的代理，两套的网络互不相通）。新隧道的令牌填进演练的 `deploy/cloudflared.env`，然后照“正式切换：打开隧道”往演练的 `COMPOSE_PROFILES` 里加 `tunnel`、`$C up -d`。**绝不能拷线上的 `deploy/cloudflared.env`**：同一个令牌起两个 `cloudflared`，在 Cloudflare 看来是同一条隧道的两个副本，线上主机名的请求会有一部分被送进演练实例。

之后演练什么，就在这个目录里照对应的那一节做（“从单容器的布局迁过来”“升级到某个提交”“回退到上一个镜像”），命令一字不改。注意：

- **镜像是两套共用的。** 标签就是提交号，同一个标签两边是同一份代码。演练要用的标签本机已经有就不要再 `build`（重新构建会让这个标签指向一个新造的镜像；线上正在跑的容器不受影响，但它下一次重建用的就是新造的那个）。演练一个线上还没有的提交时照常 `KE_TAG=$TAG $C build core`，之后线上升到这个提交可以直接用它。
- **内存。** 两套各有各的上限：平时多一个应用（2g）和一个代理（256m），演练里重叠切换的那几秒再多一个应用。
- 线上的定时备份、`$C` 命令照常，互不影响。
- **迁到带代理的布局之后，先查一次名字解析。** 在代理的容器里查一个没有容器的名字，应当立刻返回（查不到，退出码 2）：

  ```sh
  $C exec -T app sh -c 'time getent hosts core-nothing'
  ```

  要等上 10 秒左右才返回，就是宿主机的解析器不应答 Docker 转过去的查询。这时 `--stop-first` 遇到新镜像反复重启，被按住的请求在脚本换回原来的镜像之后还要多等十来秒（见“核对过和没核对过的”）；先把宿主机的解析器弄好再往下演练。

**演练做完，拆掉：**

```sh
cd /srv/keepessence-drill/app
COMPOSE_PROFILES=blue,green,tunnel $C down            # 光 $C down 会留下上次升级停着的那个颜色（Exited）
docker ps -a --filter label=com.docker.compose.project=keepessence-drill      # 空的
sudo rm -rf /srv/keepessence-drill                    # 演练的数据、备份、检出目录和三个 env 文件
```

再到 Cloudflare 里删掉演练的那条隧道。镜像留着，线上要用。

这一节在开发机上走过一遍（项目目录的 `r1-report/drill-instance-walk.sh`、`drill-instance-walk.txt`）：一套用 compose 文件里的项目名、停在 `baf1e5c` 的单容器布局上充当线上；旁边按上面的步骤起演练的一套，恢复进线上的备份，启动，迁到带代理的布局，再重叠升级一次，最后拆掉。每一步之后线上那一套的容器 ID、启动时间、重启次数、网络和库里的行都没变，一直答 200；在演练里存的条目线上查不到（404），线上的管理密钥在演练上是 401。没写 `COMPOSE_PROJECT_NAME` 时第 3 步的 `$C ps -a` 列出的确实是线上的容器。隧道那一段没有走（开发机上没有令牌）。

## 核对过和没核对过的

在 x86_64 的开发机上实际走过（记录在项目目录的 `m6a-report/docker-walk.txt` 和 `docker-walk-2.txt`）：构建；以一个哪里都没有账号的 uid（12345）运行；登录、存入、上传、下载；网页和接口同一个端口；`down` 再 `up` 后数据还在；停和起；健康检查在两种设置下的结果；服务运行中备份、恢复到新目录、服务在恢复出的目录上启动。

合进 `v2` 之后，在 Node 26.14.0 的镜像上又整个走了一遍（`m6a-report/integration-walk.sh`、`integration-walk.txt`）：容器以 `10001:10001` 运行，三个目录属于它；`app.env` 照样例写（20 个普通设置、`TRUSTED_PROXY=1`、`ALLOW_HTTP=0`，请求带 `x-forwarded-proto: https`）；从空库起步；登录、存入、上传、下载；服务运行中备份、恢复到新目录、`--force` 原地恢复；`down` 再 `up`；带着 V1 的数据启动，用的就是那一节里的命令：`import-d1` 做出库文件、`import-files` 放进一个文件、启动后那条核对命令，然后原有的账户登录，全文检索查得到带过来的笔记，新写的笔记也查得到；备选的那条（Node 自带的 SQLite 直接执行）也做了一遍并在它上面起了服务。`npm run test:node` 在镜像的构建段里通过；部署用的 env 文件放在 `deploy/` 里构建，镜像里没有它们。

从空库起步另外走了一遍（`m6a-report/emptydb-walk.sh`、`emptydb-walk.txt`）：空的数据目录（故意设成 0755）上第一次启动，10 个迁移文件全部跑过并记进 `d1_migrations`，各表行数为 0，`integrity_check` 是 ok，`/admin/overview` 全是 0；启动后目录 0700，`core.sqlite`、`-wal`、`-shm` 都是 0600；没被邀请的地址申请验证码不生成验证码；加邀请、取验证码、登录之后 `users.total` 是 1；再启动一次不跑迁移。“怎么确认是一个干净的新库”里的命令就是这次用的。

不停机升级这一套（代理、两个颜色、`upgrade.sh`、定时任务认领）在 `cda1f80` 上另外走了一遍（项目目录的 `r1-report/zero-downtime-walk.sh`、`zero-downtime-walk.txt`、`load.mjs`）：一个检出目录，先在 `baf1e5c`（单容器的布局）上起服务、登录、存入，然后全程由 6 个调用方不停地发请求（轮流 `GET /v1/meta`、`GET /v1/items/…`、`POST /v1/items`，每秒两三百个），每一步之后数 5xx、数没得到应答的、并把答了 201 的条数和库里的条数对一遍：

| 步骤 | 请求 | 5xx | 没得到应答 | 最慢的一个 | 201 的条数 = 库里的条数 |
|---|---|---|---|---|---|
| 从单容器的布局迁过来（`upgrade.sh <新标签>`） | 1880 | 0 | 477（连不上的 1.3 秒里） | 4.2 秒（被按住） | 是 |
| 重叠切换（`upgrade.sh <标签>`），同时有一个 3 MB、限速 300 kB/s、持续 9 秒的上传跨过切换 | 4472 | 0 | 0 | 49 毫秒 | 是；上传 204，下载回来逐字节相同 |
| 先停旧再起新（`--stop-first`） | 1493 | 0 | 0 | 4.0 秒（被按住） | 是 |
| 同一个镜像再起一遍（改了 `app.env` 里的一项，新容器里读到了新值） | 3068 | 0 | 0 | 53 毫秒 | 是 |
| 新镜像起不来，两种各一次（`KE_UPGRADE_WAIT=12`）：重叠的那次旧的照常服务；`--stop-first` 的那次原来的镜像在新颜色上接手 | 6517 | 0 | 0 | 20.3 秒（被按住） | 是；两次退出码都是 1，`KE_TAG` 没变 |
| 重叠 25 秒、跨过一分钟的开头（`KE_UPGRADE_DRAIN=25`） | 10414 | 0 | 0 | 204 毫秒 | 是；`cron.minute_claimed` 是这一分钟，认领只占一行 |
| 退回单容器的布局（上面那几条命令） | 1865 | 0 | 521（连不上的 1.4 秒里） | 1.1 秒 | 是 |

另外核对了：应用的两个容器没有发布任何宿主机端口，宿主机上只有代理的 `127.0.0.1:<端口>`；经代理的响应头和应用自己的一样（没有多出 `Via`）；不带 `x-forwarded-proto: https` 时照旧是 308；`$C run --rm --no-deps core node dist/backup.mjs` 用的是现成的镜像、不重新构建；`$C stop $LIVE` 之后发的请求被按住，`$C start $LIVE` 后 200（等了 6.8 秒）；`$C down` 再 `$C up -d` 回到同一个颜色，数据都在，之后还能接着升级。代理什么时候把请求发第二遍是单独验的（`r1-report/proxy-resend-check/`）：一个收下请求就断开连接的后端，每种请求之前先发一个正常应答的请求，让代理手上有一条用过的连接。不带请求体的 `GET` 到了两次；不带请求体、带 `Idempotency-Key` 的 `POST` 和 `DELETE` 各到了两次；不带请求体也不带这个头的 `POST`、`PATCH`、`PUT`、`DELETE`，以及带请求体的 `POST`、`PATCH`（带不带这个头）各只到一次；调用方得到的都是 502。定时任务认领的测试在 `test-node/cron-claim.test.ts`：同一个库上两个连接、两个真的进程，每一分钟、每一小时恰好跑一遍，认领的行数不随时间增长。

复核之后改的几处在 `4031d06` 上又走了一遍（`r1-report/review-fixes-walk.sh`；同样 6 个调用方不停地发）。走完的记录是 `review-fixes-walk-steps-0-to-3.txt` 和 `review-fixes-walk-steps-4-to-9.txt`；之前有两遍停在走查自己过严的检查上（`…-run1-stopped-at-step-3.txt`、`…-run2-stopped-at-step-6.txt`），它们走完的前几步也算在下面头四行的次数里：

| 步骤 | 结果 |
|---|---|
| 从单容器的布局迁过来，旧应用按原来的 40 秒停（`KE_UPGRADE_LEGACY_STOP=40`），三遍共 12 次 | 10 次连不上的一段 1.2 到 1.4 秒；2 次旧应用停不下来、40 秒时被强杀，连不上 41.3 秒和 41.6 秒（各约 12,190 个请求没得到应答）。没有 5xx |
| 同上，按现在的 10 秒停，三遍共 18 次 | 15 次 1.2 到 1.4 秒；3 次旧应用停不下来，10 秒时被强杀，连不上 11.2 到 11.4 秒。没有 5xx |
| 代理后面 `$C stop $LIVE`，复核时的镜像（`ddf2cbc`），三遍共 22 次 | 20 次 0.4 到 0.7 秒退出、退出码 0；2 次 40 秒后被强杀（退出码 137）。三个 502 |
| 同上，现在的镜像，两遍共 20 次 | 20 次都是 0.4 秒退出、退出码 0。一个 502（见“应用怎么停”）。复核时另起一套实例停 10 次，共 4 个 502，都是写入、都没有进库 |
| 重叠切换、`--stop-first` 各一次 | 没有 5xx；重新加载那一瞬间各断了 2 个、3 个请求；201 的条数 = 库里的条数 |
| `--stop-first`，新镜像一启动就退出（容器反复重启），不设 `KE_UPGRADE_WAIT` | 5 秒后原来的镜像在新颜色上应答，退出码 1，`KE_TAG` 没变。797 个请求，没有 5xx，没有没应答的，最慢的一个 16.3 秒（脚本 5 秒就换回去了，多等的 11 秒是名字解析，见表后的说明；改之前同一情形下 `KE_UPGRADE_WAIT=12` 时是 20.3 秒） |
| `--stop-first`，新镜像起来了但一直不应答，不设 `KE_UPGRADE_WAIT` | 代理开始按住请求 62 秒后原来的镜像应答，退出码 1。798 个请求，没有 5xx，最慢的一个 64.8 秒 |
| 重叠切换，同样两个起不来的镜像 | 反复重启的 3.6 秒后放弃，不应答的等满 `KE_UPGRADE_WAIT=15` 后放弃；旧的一直在服务，7878 个请求全部应答，最慢 0.25 秒 |
| 升级被打断（结束脚本所在的整个进程组，相当于 Ctrl-C），再跑同一条命令 | 重叠切换在“代理切过去”那一步被打断、`--stop-first` 在旧的停下之后被打断：带同一个标签重跑都把升级做完，没有 5xx，201 的条数 = 库里的条数。打断后不带参数重跑：回到 `deploy/.env` 里的旧标签 |

**上表里多等的那 11 秒**（复核时复现了，四次都是 16.3 秒）是名字解析。容器在两次重启之间没有地址；Docker 内置的 DNS 把自己查不到的名字转给宿主机的解析器，那台机器上宿主机的解析器不应答，于是在代理的容器里查一个没有容器的名字要 10 秒才失败。代理底下的库对同一个名字只发一次查询、所有请求共用它，负载下这次卡住的查询不会被放弃：代理的调试日志里是 85 次 `lookup core-green: i/o timeout`，16.5 秒时 `server misbehaving`，16.7 秒开始应答。宿主机的解析器正常的机器上应当没有这一段，演练时查一下（见“在同一台机器上另起一套演练实例”里的那条 `getent`）。最坏的情况是 60 秒加 3 秒再加约 15 秒，仍在 90 秒之内。

按版本目录换网页这一套（`web.sh`、`upgrade.sh --web`）在 `0692a36` 上走了一遍（项目目录的 `web-release-report/web-release-walk.sh`、`web-release-walk.txt`、`load.mjs`）：从“有版本目录之前”的一个网页目录起步，全程 6 个调用方不停地发请求（轮流取首页、首页引用的 `/assets/` 文件、`/v1/meta`，再存一条），每一步之后数 5xx、数没得到应答的、看每个首页应答来自哪个版本、把答了 201 的条数和库里的条数对一遍。web 仓库的 Release 还没有带附件的版本，走查用的是本机按同样打包方式做的替身（首页写着自己的版本、一个带哈希名的文件、`version.json`），从本机目录“下载”（`KE_WEB_DOWNLOAD=file://…`）；`web.sh` 以普通用户运行，没有用 `sudo`，这个用户自己进不了 `web-releases`。

| 步骤 | 请求 | 5xx | 没得到应答 | 首页来自哪个版本（按发出的先后） | 201 的条数 = 库里的条数 |
|---|---|---|---|---|---|
| 备料（`web.sh fetch`） | 12,676 | 0 | 0 | 全是原来的；容器还是那几个，没有重启，`deploy/.env` 没变 | 是 |
| 切换（`web.sh use v1.12.15`） | 23,539 | 0 | 4 | 原来的 3,530 个，然后 1.12.15 的 2,354 个，只换了一次 | 是 |
| 下一个版本（`fetch` 加 `use v1.12.16`） | 38,020 | 0 | 3 | 1.12.15 → 1.12.16，一次 | 是 |
| 坏目录：没有 `index.html`、应用的用户读不了、不存在，各一次 `upgrade.sh --web`；外加 `--stop-first --web`、相对路径、没备过的版本 | 35,608 | 0 | 0 | 全是 1.12.16：原来的颜色一直在服务 | 是；每次退出码 1，`deploy/.env` 逐字节没变 |
| 回退（`web.sh use v1.12.15`） | 15,476 | 0 | 1 | 1.12.16 → 1.12.15，一次 | 是 |
| 退到版本目录之外的那一份（`web.sh use <绝对路径>`） | 12,196 | 0 | 2 | 1.12.15 → 原来的，一次 | 是 |
| 不带 `--web` 再起一遍（`upgrade.sh`） | 12,388 | 0 | 6 | 没变；`KE_WEB_DIR` 没动 | 是 |

没得到应答的都是代理重新加载那一瞬间被关掉的连接（调用方看到连接被关，不是 5xx），和“容器是怎么跑的”里写的一样。切换的那一刻，拿到旧首页、紧接着去取它引用的文件、而这时已经切过去的请求，七步里一共 2 个，拿到的是首页（单页回退），浏览器里就是重新载入一次。另外核对了：`fetch` 对同一个 tag 第二次、sha256 不对、顶层有 `_headers`、有符号链接、没有 `index.html`、`version.json` 的版本不是这个 tag、没有这个 Release 这七种情况都拒绝，退出码 1，`web-releases` 里和临时目录里什么都没留下；版本目录是 `10001:10001`、目录 500、文件 400，10001 自己也写不进去；切换之后新容器的挂载源就是版本目录，启动日志那一行、`/version.json`（`application/json`）和 `/admin/overview` 的 `config.web_version` 都是新版本；`prune` 留下了 `.env` 指着的、上一个、容器挂着的和其余里最新的两个，升级正在跑时拒绝执行，清理之后备份用的一次性容器照常起得来。

web#100 合并之后（web `main` `8146f43a`）又核对了一遍格式：用 web 仓库自己的打包脚本（`dev/release-tarball.mjs`）在那个提交上做出 `keepessence-web-v1.12.16.tar.gz` 和它的 `.sha256`（18 个文件；`sha256sum -c` 通过），`web.sh fetch v1.12.16 <那个数>` 用真的 docker 把它放进了 `web-releases/v1.12.16`（`10001:10001`，目录 500、文件 400，`version.json` 的三项原样）。“宿主机上没有 git 时”的那个函数在本机（x86_64）对着公开的核心仓库走了一遍 `clone`、`checkout --detach`、`fetch`、`diff --stat … -- migrations/`、`rev-parse --short`：结果和宿主机的 git 读同一个目录得到的一样，文件属主是目录的属主。

复核之后改的几处（`prune --keep`、`.env` 一次写完、符号链接、`version.json` 按 JSON 解析、两个上限和临时目录）由 `test-node/deploy.test.ts` 守着：两个脚本在一份临时拷贝里真的跑，`docker` 换成一个记下每次调用的替身，容器里跑的那几段脚本和 node 的检查在本机原样执行。另外用真的 docker 和一个已有的应用镜像（x86_64）看过：包里带一个权限 000 的目录时 `fetch` 照常放进 `web-releases/<tag>`（目录 500、文件 400），临时目录没有留下；`version.json` 只是含那几个词的文字时回 `version.json is not JSON`、退出码 1；`prune --keep 99999999999999999999 --dry-run` 被拒绝、退出码 1；`web-releases` 里指向另一个版本目录的符号链接被 `prune` 删掉之后，那个版本目录的内容和权限没变。带着这些改动的七步走查没有重跑。

没有在这次走查里核对的：从 GitHub 真的下载一个 Release 附件（web 仓库还没有带附件的版本；`fetch` 的下载那一行只在 `file://` 上跑过）；arm64；经过隧道；容器里的 git 在服务器上（那里检出目录的属主、能不能拉到 `alpine/git:v2.54.1` 没有看过）。

docker 不肯建、不肯起新容器时的退路在 `fe345e7` 上走了一遍（项目目录的 `stopfirst-report/stopfirst-walk.sh`、`stopfirst-walk.txt`；同样 6 个调用方不停地发，每一步之后把答了 201 的条数和库里的条数对一遍，都相等）。“docker 在启动时拒绝”有两种做法：一个真的镜像（挂网页目录的位置上是个文件，docker 建得出容器、启动时报错）；要它在两个镜像上都拒绝时，在真的 docker 前面放一个替身，只拒绝指定的那一条 `up`，其余原样交给 docker。

| 步骤 | 结果 |
|---|---|
| 迁布局，停任何东西之前就查出来的三种：要的镜像不在；代理的镜像不在本机也拉不下来；`KE_WEB_DIR` 指着不存在的目录 | 三次都是退出码 1，`app` 一直在服务：没有 5xx，没有没应答的，最长 23 毫秒没有应答；`deploy/.env` 没变 |
| 迁布局，`app` 停了之后代理起不来 | 应用重新起在 `app` 上，退出码 1，`deploy/.env` 没变。没有 5xx；1187 个请求没得到应答（连接被拒），最长 4.6 秒没有应答 |
| 迁布局，`core-blue` 在两个镜像上 docker 都不肯启动 | 同上，退回单容器。没有 5xx；1679 个请求没得到应答，最长 6.6 秒没有应答 |
| 迁布局，新镜像 docker 不肯启动 | 原来的镜像在代理后面的 `core-blue` 上接手，退出码 1，`KE_TAG` 没变。没有 5xx（没应答的是“停旧的”到“代理起来”之间那一段，这一次旧应用 10 秒时被强杀） |
| `--stop-first`，`KE_WEB_DIR` 指着不存在的目录；不改，再跑一遍 | 两次都是 0.5 秒左右结束，退出码 1，什么都没停：没有 5xx，没有没应答的，最长 30 毫秒没有应答；`deploy/.env` 没变，结尾说的是“core-blue (…) serves” |
| `--stop-first`，新镜像 docker 不肯启动 | 原来的镜像在新颜色上应答，退出码 1，`KE_TAG` 没变。1193 个请求，没有 5xx，没有没应答的；最慢的一个 16.3 秒（代理开始按住请求 5 秒后原来的镜像就应答了，多出来的还是上面说的名字解析） |
| `--stop-first`，新颜色在两个镜像上 docker 都不肯启动；不改，再跑一遍 | 代理切回旧颜色，旧颜色原样起回来，退出码 1，`deploy/.env` 没变。两次各有 **6 个 502**（6 个调用方各有一个正被按住的请求，代理切回去的那一下答了它们 502），没有没应答的，最长 2.0 秒没有应答；再跑时开头说的是“core-green serves”，它确实在服务 |
| 代理指着一个没在跑的颜色（改之前的脚本留下的样子），再跑 `--stop-first` | 开头说“the proxy is on core-green, which is not running (exited): nothing serves now”，然后把升级做完 |
| `--stop-first` 正常的一次 | 没有 5xx，没有没应答的，最慢 4.1 秒（被按住） |

停止流程的测试在 `test-node/stop.test.ts`：6 个调用方在各自的连接上不停地发，同时发 SIGTERM，进程不等到 `STOP_REQUESTS_MS` 的切断就自己退出（输出里没有切断时打的那两种行；计时只作兜底，信号后 8 秒内）、退出码 0、答了 201 的条数等于库里的条数（三遍）；一个发了一半就不动的请求在 `STOP_REQUESTS_MS` 到点时被断开，退出码仍是 0；信号到的时候还在收的请求照常答完，响应带 `Connection: close`。core#159 之后多了两组：一个 `end()` 过、字节还没写完的响应不会被停止截短（`WEB_DIR` 里 64 MB 的文件，调用方读到响应头就停，信号后一秒多再接着读，收齐、退出码 0；一直不读的等到 `STOP_REQUESTS_MS` 被断开，有切断那一行；3 100 000 字节的下载信号后慢读，收齐），被告知结束的连接要等对方读完、关掉才算没了（对方不关的等满，另有一行），告知之后才发来的请求不处理，请求头到了一半的请求照常答完，停止开始之后才开始答的响应（带 `Connection: close`）同样等对方读完（64 MB 的收齐；不再读的到 `STOP_REQUESTS_MS` 被断开，响应没写完和写完了的各打各的那一行）；最后一组是两条纯 Node 的用例，看着 `close()` 还是通过 server 实例上的 `closeIdleConnections` 来关空闲连接、带 `Connection: close` 的响应写完之后还是通过连接的 `destroySoon` 来关连接。这些在改之前的代码上哪几条红、红在哪，见 `docs/pitfalls.md`「停服务不截短还没写完的响应」。最前面的这三条在改之前的代码（`ddf2cbc`）上实测 16 遍（macOS，Node 26.14.0）：第一条每遍跑三次、共 48 次，红 14 次（进程一直不退，到用例 20 秒的超时；另外 34 次进程自己退了，整条用例 0.2 到 3.4 秒跑完，8 秒的兜底不拦它们，16 遍里有 6 遍三次全绿）；第二条 16 遍都红（没有切断，进程不退，到超时）；第三条 16 遍都红（响应不带 `Connection: close`）。带着任务停的测试在 `test-node/job-runner-process.test.ts`：处理函数挂住不动时，进程在信号之后 5 秒出头退出、退出码 0，那个任务的租约被放回、失败次数没变。

代理的访问日志（“代理的访问日志”）在本机核对过（macOS 上的 Docker，linux/arm64，`caddy:2.11.9-alpine`，compose 文件和 `proxy/Caddyfile` 原样，另起项目名，请求都是编的）：

- `deploy/proxy-log-check.sh` 全过，那一节里列的每一样（64 行 `ok`）。`deploy/proxy-log-clean-check.sh` 全过（49 行 `ok`）：dash 加 mawk 1.3.4（2020、2024、2025 三个打包日期各一遍）、dash 加 gawk 5.2.1、busybox 1.37 的 ash 和 awk；以 root 跑时它只查“拒绝”这一样；macOS 的 `sh` 和 `awk` 上 30 行，`access.log` 的 19 样没有跑。
- 轮转：把 `roll_at` 改成两分钟之后的一个时刻，到点（没有请求）`access.log` 换成 `access-…-time.log` 和一个新的空文件，都是 600、属主 10001；把 `roll_size` 改成 1 MiB，写满时换出 `…-size.log`，换的前后一行不少。到点的时候代理停着、过了点才起来的：不补换，停之前的行和起来之后的行在同一个 `access.log` 里。起来之后一行都没写过的代理，到点也不换（留着起来之前的那一行，到点之后的请求接着写在同一个文件里）；对照的那一个起来之后写过一行，到点、没有请求，换了。
- 到期：`roll_keep_for 11d` 原样，日志目录里放五个编的文件：名字是 11 天差 90 秒之前的、11 天过 90 秒之前的、12 天之前的、20 天之前的（修改时间是现在），和一个名字 5 天之前、修改时间 30 天之前的。代理起来、还没有请求的 4 秒里一个都没删；第一个请求写下之后，11 天过 90 秒的、12 天的、20 天的没了，11 天差 90 秒的和名字 5 天的那个还在：按名字，不按修改时间；起来之后写第一行时就删，不用等轮转。个数（头一版的配置上量的，`roll_keep 30` 没有变）：放 35 个都不满两天的，轮转之后留下 30 个，最旧的先没。
- 路径，两种读法的对照。本机起真的应用（从带着 core#190 的树上构建出来的服务，临时的数据目录，一个编的账户，应用自己发的日历图片密钥和设备短码，一个编的授权申请编号，一个编的网页目录），把 6000 个不同的请求目标按原样（裸的套接字）经代理发出去：原样的 3 个，点名的 14 个，带点开头的段的 16 个，凭据放在别处的 9 个，从原样的一步一步变出来的 4158 个，拿路径的零件随机拼的 1800 个。代理后面先放一个只做“应用怎么读地址”这一件事的读取器（用的就是应用自己的那几段代码），再放真的应用。一次运行的数：320 个规整，5680 个不规整；70 个在进到任何处理之前就被答了 400（坏的 `%`），没有行。写下的路径不是固定词的有 216 行：全部规整，和送来的逐字节相同，应用读到的也是同一个串，没有一个是那三类开头的。应用读成那三类开头的有 1568 个：1251 个写成 `[cred]`，317 个写成 `[not-plain]`，没有别的写法，没有一行带着凭据。真的应用当成凭据的路由处理了的有 957 个（答出图片的 290 个，短码那条路由的 278 个，授权申请那条的 389 个）：写下的全部是固定的词。照原样写下、里面有凭据的 211 行都是“凭据放在别处的规整路径”，应用答的是网页的壳（166）、404（44）、405（1），没有一个被当成凭据的路由。同样的目标发给上一版的规则：应用读成那三类、行里却带着凭据的有 207 个，都在新规则写成 `[not-plain]` 的那 317 个里。复核在 core#189 上指出的那些写法和空段加 `..` 的那一族，真的应用都答了（图片，或那条路由自己的 200、401），上一版的规则把凭据写了下来，现在都是 `[not-plain]`。
- core#190（路径里有以点开头的段，答 404，不答网页的壳）和访问日志没有关系，量过：带着它的应用和它之前的应用，各用同一份数据的一份拷贝（认同样的凭据），在同一个 `Caddyfile` 后面收同一批 6000 个目标。答得不一样的有 113 个，全部是从网页的壳变成 404，全部是应用读出来带点开头的段的；没有一个被哪一版当成凭据的路由（两版都是 957 个，逐个相同）；两边的日志逐行相同。规整而带点开头的段的目标 47 个：43 个照原样写，4 个在那三处开头的后面、写成 `[cred]`。“规整”不用为点开头的段另加一句：`.env` 这样的段不全是点，两边读到的都是它本身。
- 定时清理为什么是原地盖掉，量出来的：代理对启动时已经在的 `access.log` 带 `O_APPEND` 打开，对它在轮转时自己新建的不带。不带的时候，从外面追加的一行被代理的下一行盖掉了（之后找不到）；从外面把文件截短，代理的下一行前面是一段 NUL（那一次是 946,068 个字节）。原地等长盖掉，两种状态下各在代理写着 1500 个请求的时候做：一行不少，没有 NUL。
- 定时清理的服务和定时器，在以 systemd 为 PID 1 的容器里装过、跑过（systemd 257 和 262；日志目录属于一个在用户库里没有条目的 uid，文件都是编的）。安装脚本装上三个文件，当场的那一次运行在 journal 里留下那一行数，目录里超龄的行是 0，没超龄的逐字节还在；跑着的进程是那个 uid，没有附加组，没有任何 capability，那一个目录和它自己的 `/tmp` 之外哪里都写不了（它旁边的目录、`/home`、`/etc`、`/var/lib`、`/run`、`/dev/shm` 各试过），没有网络。目录改给 root 之后的那一次运行拒绝，服务是 `failed`，`systemctl --failed` 列得出，定时器照旧开着。第一次运行失败的安装不开定时器，原来开着的也停掉。把 systemd 记下的上次运行时刻往回拨两小时再启动定时器，服务当场跑了一次（`Persistent`）。`--remove` 之后三个文件和记下的那个时刻都没了，日志目录逐字节没变；正在盖 1000 段行的时候 `--remove`，它盖完才退，没有一行停在中间。`systemd-analyze verify` 对装出来的两个文件没有话说（255、257、262；对照：多写一个它不认识的键，它说得出来）。量出来之后改了的两处：`User=` 给的是编号、用户库里又没有条目时，服务起不来（217/USER），所以用 `setpriv`；systemd 默认让服务忽略 `SIGPIPE`，脚本里读够就走的管道会往 journal 里写 `Broken pipe`，所以服务里有 `IgnoreSIGPIPE=no`，脚本自己也不让它出声。
- 盘满：日志目录是一个 64 KiB 的内存盘，写满之后的请求照样 200（60 个里 60 个），多出来的行没有写下，容器的输出里是 `write error … no space left on device`。
- 重建代理（“在已经在跑的部署上打开”的第 5 步）的中断量了三次，数在那一节里。`.env` 里的目录不存在时重建被 docker 拒绝，原来的代理照旧服务；目录属于 root 时新的代理反复重启、什么都不通，把目录改给 10001 之后它自己起来。只靠重新加载关掉再打开：关掉之后行数不再变，打开之后接着写。代理的容器没有挂日志目录时，重新加载被拒（`mkdir /var/log/caddy: read-only file system`），照旧服务。改了 `roll_size` 之后重新加载，文件照旧长过了新的上限；重启容器之后才按新的数换。
- docker 留的容器输出：`main` 的配置上，代理自己答的 502 那一行带着请求的地址连查询串和请求头（编的请求）；现在的配置上同样的请求，那一行里没有 `request`，访问日志里有它的一行。

没有核对过的：

- **代理的访问日志在服务器上的样子。** 本机的 `Cf-Connecting-IP` 是请求自己带的，没有经过隧道：经隧道来的请求这个头是不是每个都有、`peer` 里隧道容器的地址是什么样，要在服务器上看。Linux 上从宿主机 `127.0.0.1:8801` 来的请求 `peer` 是什么（本机是 compose 网络的网关地址）没有看过。没有真的跨过一次 00:00 UTC，也没有真的等过 11 天、14 天（上面是改了时刻、用名字里带着旧时刻的文件看的）。重建代理的那一下，隧道一侧的调用方看到什么、`cloudflared` 多久连上新的容器，没有量过。
- **定时清理在服务器上的样子。** 没有在真的宿主机上装过。定时器到点自己触发、重启之后先补跑一次（`Persistent`），都只在容器里看过（以 systemd 为 PID 1 的容器；补跑是把 systemd 记下的上次运行时刻往回拨、再启动定时器看的，重启的是容器，不是一台机器）。服务器上要有的东西没有在服务器上核对：POSIX 的 `sh`（核对用的是 dash）、有 `fflush` 的 `awk`（核对用的是 mawk 1.3.4）、`/usr/bin/setpriv`、`/proc/self/fd`、认得服务文件里那些选项的 systemd、日志目录属于代理的用户而不是 root。部署时装上之后看一次定时器的状态，再读一次日志里最老一行的时刻（“看它在不在跑”）。
- **不停机升级在服务器上的样子。** 上面是在 x86_64 的开发机上、没有隧道的情况下走的。没有核对：`caddy:2.11.9-alpine` 在 arm64 上跑（镜像有 arm64 版本）；`cloudflared` 连着的时候把 `app` 换成代理，它是不是下一次连接就连到代理、中间会不会被 compose 连带重启（脚本用的是 `--no-deps`，按文档不会）；`upgrade.sh` 发现隧道的容器在、往 `COMPOSE_PROFILES` 里加 `tunnel` 的那一步；隧道发来的 `cf-connecting-ip` 经代理后原样到达应用（代理不改请求头，本机只验了 `x-forwarded-proto`）。第一次在服务器上做之前，先 `$C config -q` 看配置能解析，做完按“看日志、进容器、停和起”里的命令看一遍。
- **跨过整点的重叠切换**（整点的认领）只在测试里验过，没有在容器里等到一个真的整点。
- **带着真的迁移的升级。** 走的几次新旧镜像的迁移文件相同。重叠切换时新进程跑新增的迁移、旧进程同时在写，以及 `--stop-first` 时迁移跑得久、请求被按住接近 90 秒，都没有实际跑过。
- linux/arm64 上的构建和运行（基础镜像有 arm64 版本；`npm run test:node` 要在 arm64 上跑一次）。
- `cloudflared` 没有启动过（没有令牌，也不该从开发机连 Cloudflare）：只核对了 compose 配置能解析、`cloudflare/cloudflared:2026.12.0` 有 arm64 版本。隧道发给 `app` 的请求是否带 `x-forwarded-proto: https` 和 `cf-connecting-ip`，要在经过正式反向代理的那次登录回跳里验。
- 数据迁移和文件迁移的两条命令在这个镜像里是对着仓库里的测试数据跑的（见上一段）；用线上的真实导出和桶的拷贝在容器里跑一遍，是迁移演练的事。
- “带着 V1 的数据启动”在本机用的是仓库里的 `test-node/fixtures/sqlite3-dump.sql`（本机 V1 测试库的 `sqlite3 .dump`），不是线上的导出：线上导出里有 `_cf_METADATA`，这份里没有。对线上试导出跑 `import-d1` 是 V1 那边做的，不在这台开发机上。
- 这一版没有对外调用的总开关（`OUTBOUND`）：今晚切换的这一版不带，切换之后需要时再加。
