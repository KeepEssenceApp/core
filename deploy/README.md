# 在一台机器上安装和升级 KeepEssence core（V2）

目标机器：Ubuntu 26.04，arm64。应用只监听 `127.0.0.1`，对外的入口是 Cloudflare 的隧道（隧道本身不在这份说明里）。

这里只有步骤，不含任何密钥。每一步都要用 root（`sudo`）；应用自己以专用的系统用户 `keepessence` 运行。

## 摆放

| 路径 | 是什么 | 属主和权限 |
| --- | --- | --- |
| `/opt/node/v26.x.y/`、`/opt/node/current` | Node 的官方二进制包，`current` 是指向在用版本的符号链接 | root，只读 |
| `/opt/keepessence/core/releases/<版本>/` | 一个发布包解开的内容：`dist/`、`migrations/`、`node_modules/`、`deploy/` | root，只读 |
| `/opt/keepessence/core/current` | 指向在用的那个发布的符号链接 | root |
| `/opt/keepessence/web/releases/<版本>/`、`/opt/keepessence/web/current` | 网页应用构建出的 `dist`，同样的摆法 | root，只读 |
| `/etc/keepessence/<实例>.env` | 这个实例的设置和密钥 | `root:keepessence`，`0640` |
| `/var/lib/keepessence/<实例>/` | 数据目录：`core.sqlite`（数据库）和 `files/`（文件） | `keepessence:keepessence`，`0700` |
| `/etc/systemd/system/keepessence-core@.service` | 服务的单元文件（模板，一份文件，每个实例一个服务） | root |

实例有两个：`prod`（正式，端口 8801）和 `test`（测试，端口 8802，`OUTBOUND=off`）。下面的命令里用 `I=prod` 或 `I=test` 指明是哪一个。

发布目录和数据目录分开：升级和回退只换 `current` 指向哪里，数据目录不动。发布目录应用自己写不了（单元文件里 `ProtectSystem=strict`，只有数据目录可写）。

## 第一次安装

### 1 装 Node 26

用 nodejs.org 的官方二进制包，装在 `/opt/node` 下，不走系统的包管理：版本由我们自己定死，换版本和回退都只是改一个符号链接。版本取 26 这条长期支持线上、CI 跑过的那一个（`.github/workflows/ci.yml` 用的是 26 的最新版）。

```sh
NODE_VERSION=26.14.0        # 26 的长期支持线；以 CI 通过的版本为准
cd /tmp
curl -fsSLO https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-arm64.tar.xz
curl -fsSLO https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt
grep " node-v$NODE_VERSION-linux-arm64.tar.xz\$" SHASUMS256.txt | sha256sum -c -      # 必须显示 OK
mkdir -p /opt/node
tar -xJf node-v$NODE_VERSION-linux-arm64.tar.xz -C /opt/node
mv /opt/node/node-v$NODE_VERSION-linux-arm64 /opt/node/v$NODE_VERSION
ln -sfn v$NODE_VERSION /opt/node/current
/opt/node/current/bin/node --version                                                  # v26.x.y
```

### 2 建用户和目录

```sh
useradd --system --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin keepessence
install -d -o root -g root -m 0755 /opt/keepessence /opt/keepessence/core /opt/keepessence/core/releases \
                                   /opt/keepessence/web /opt/keepessence/web/releases
install -d -o root -g keepessence -m 0750 /etc/keepessence
```

数据目录 `/var/lib/keepessence/<实例>/` 不用手工建：服务第一次启动时 systemd 按单元文件里的 `StateDirectory=` 建好，属主是 `keepessence`，权限 `0700`。要在启动前先把迁移过来的数据放进去（见第 6 步）时，手工建，权限要一样：

```sh
install -d -o keepessence -g keepessence -m 0700 /var/lib/keepessence /var/lib/keepessence/$I
```

文件目录（`files/`）由服务自己建，目录 `0700`、文件 `0600`；服务启动时如果发现文件目录不是自己的，会直接启动失败。数据目录要放在区分大小写的文件系统上（账户 ID 区分大小写）。

### 3 放代码

发布包在构建的机器上做（不在服务器上构建）：在要发布的那个提交的干净检出里跑 `deploy/pack.sh <输出目录>`，得到 `keepessence-core-<提交号>.tar.gz` 和它的 `.sha256`。包里是 `dist/`（打好包的服务和两个迁移工具）、`migrations/`、`package.json`、`package-lock.json`、`deploy/`，没有源码。把这两个文件拷到服务器上，然后：

```sh
V=<提交号>                                   # 发布包名字里的那一段
cd /tmp && sha256sum -c keepessence-core-$V.tar.gz.sha256                             # 必须显示 OK
tar -xzf keepessence-core-$V.tar.gz -C /opt/keepessence/core/releases
mv /opt/keepessence/core/releases/keepessence-core-$V /opt/keepessence/core/releases/$V
cd /opt/keepessence/core/releases/$V
PATH=/opt/node/current/bin:$PATH npm ci --omit=dev --ignore-scripts --no-audit --no-fund
ln -sfn releases/$V /opt/keepessence/core/current
```

`npm ci --omit=dev` 只装运行要的四个包（`hono`、`@hono/node-server`、`html-rewriter-wasm`、`mime`），都是纯 JavaScript 或 WebAssembly，不编译任何东西，所以带 `--ignore-scripts`。

网页应用同样的摆法：把 web 仓库构建出的 `dist` 目录放成 `/opt/keepessence/web/releases/<版本>/`，再 `ln -sfn releases/<版本> /opt/keepessence/web/current`。目录里要有 `index.html`，不能有 `_headers`、`_redirects`（有的话服务拒绝启动，原因见仓库 README 的“同一个域名下的网页和接口”）。

### 4 写设置

```sh
install -o root -g keepessence -m 0640 /opt/keepessence/core/current/deploy/core.env.example /etc/keepessence/prod.env
install -o root -g keepessence -m 0640 /opt/keepessence/core/current/deploy/test.env.example /etc/keepessence/test.env
```

然后编辑这两个文件，填上密钥。每个名字的意思写在 `core.env.example` 里。几条要紧的：

- `HOST=127.0.0.1` 不要改。
- 前面是隧道时 `TRUSTED_PROXY=1`。
- 正式实例的 `SIGNING_KEY`、`VAPID_PRIVATE_KEY`、`VAPID_PUBLIC_KEY` 必须是 V1 在用的那一套，否则切换前发出去的下载地址和浏览器的推送订阅会失效。
- 测试实例 `OUTBOUND=off`，并且用自己的一套密钥。
- 密钥只写在这两个文件里，不进聊天、日志和仓库。

### 5 装服务

```sh
install -o root -g root -m 0644 "/opt/keepessence/core/current/deploy/keepessence-core@.service" /etc/systemd/system/
systemd-analyze verify /etc/systemd/system/keepessence-core@.service     # 不应有输出
systemctl daemon-reload
```

### 6 （切换时）先放迁移过来的数据

服务没启动时做。两个工具在发布包里，说明见仓库 README 的“从 V1 迁数据库”“从 V1 迁文件”。用服务的用户跑，这样写出的文件属主就是对的：

```sh
cd /opt/keepessence/core/current
sudo -u keepessence /opt/node/current/bin/node dist/import-d1.mjs /path/to/export.sql /var/lib/keepessence/$I/core.sqlite
sudo -u keepessence /opt/node/current/bin/node dist/import-files.mjs /path/to/r2-copy /var/lib/keepessence/$I/files \
     --db /var/lib/keepessence/$I/core.sqlite
```

### 7 起、停、看日志

```sh
systemctl enable --now keepessence-core@$I      # 开机自启并现在启动
systemctl status keepessence-core@$I
systemctl stop keepessence-core@$I               # 停：等在途的请求和后台工作做完再退出，最多等 60 秒
systemctl restart keepessence-core@$I

journalctl -u keepessence-core@$I -f             # 跟着看
journalctl -u keepessence-core@$I -b --no-pager  # 这次开机以来的全部
journalctl -u keepessence-core@$I --since "10 min ago"
```

启动后日志开头应当有这几行（按顺序）：

```
migrations applied: …                                       只在这次启动跑了新迁移时才有
web app: N files, N bytes, read from /opt/keepessence/web/releases/…     设了 WEB_DIR 时
outbound: on                                                测试实例是 outbound: off. …
keepessence core listening on http://127.0.0.1:8801 (data in /var/lib/keepessence/prod)
```

再核对三件事：

```sh
ss -ltnp | grep -E ':(8801|8802) '               # 监听地址必须是 127.0.0.1，不是 0.0.0.0 或 *
curl -s http://127.0.0.1:8801/v1/meta -H 'x-forwarded-proto: https' | head -c 200      # 接口在答
ls -ld /var/lib/keepessence/$I /var/lib/keepessence/$I/files                             # drwx------ keepessence
```

（`TRUSTED_PROXY=1` 时，本机直接用明文 http 访问要带上 `x-forwarded-proto: https`，否则会被 308 到 https，这是对的。）

## 升级

每次升级都先留一份数据库。迁移是启动时自动跑的，只有往前、没有往回：新版本带了新迁移的话，回退就得用这份备份。

```sh
V=<新的提交号>
# 1 新版本放好，先不切过去（同“放代码”一步，只是不做最后的 ln）
cd /tmp && sha256sum -c keepessence-core-$V.tar.gz.sha256
tar -xzf keepessence-core-$V.tar.gz -C /opt/keepessence/core/releases
mv /opt/keepessence/core/releases/keepessence-core-$V /opt/keepessence/core/releases/$V
(cd /opt/keepessence/core/releases/$V && PATH=/opt/node/current/bin:$PATH npm ci --omit=dev --ignore-scripts --no-audit --no-fund)

# 2 记下现在是哪一版，停服务，留一份数据库
readlink /opt/keepessence/core/current > /opt/keepessence/core/previous
systemctl stop keepessence-core@$I
sudo -u keepessence cp --preserve=mode,timestamps /var/lib/keepessence/$I/core.sqlite /var/lib/keepessence/$I/core.sqlite.before-$V
ls /var/lib/keepessence/$I/                       # 服务正常停下后只有 core.sqlite 一个库文件，没有 -wal、-shm

# 3 切过去，起服务，看日志
ln -sfn releases/$V /opt/keepessence/core/current
systemctl start keepessence-core@$I
journalctl -u keepessence-core@$I --since "1 min ago" --no-pager
```

两个实例共用同一份代码（同一个 `current`）。要让测试实例先跑新版本，就先只对 `test` 做第 2、3 步里“停、备份、起”的部分；`current` 一切换，`prod` 下次重启也会用新版本，所以正式实例紧接着做。

单元文件或设置文件的样例变了：重新做“装服务”一步（`install` 加 `systemctl daemon-reload`），设置文件对照新的样例手工补上新增的名字。

网页应用升级：新的 `dist` 放成 `/opt/keepessence/web/releases/<版本>/`，`ln -sfn releases/<版本> /opt/keepessence/web/current`，然后 `systemctl restart keepessence-core@$I`。网页的文件是启动时一次读进内存的，不重启不生效。

## 回退到上一版

```sh
systemctl stop keepessence-core@$I
ln -sfn "$(cat /opt/keepessence/core/previous)" /opt/keepessence/core/current
```

接着看升级那次启动的日志里有没有 `migrations applied:` 这一行（`journalctl -u keepessence-core@$I | grep 'migrations applied'`）：

- **没有**：新版本没有动过表结构，数据库照用，直接 `systemctl start keepessence-core@$I`。
- **有**：数据库已经是新结构，旧代码不认得。把升级前留的那一份换回来，再启动。**升级之后写进去的数据会丢**，换之前先把现在的库另存，以后需要时可以从里面捞：

  ```sh
  cd /var/lib/keepessence/$I
  sudo -u keepessence mv core.sqlite core.sqlite.after-$V
  sudo -u keepessence cp --preserve=mode,timestamps core.sqlite.before-$V core.sqlite
  systemctl start keepessence-core@$I
  ```

文件目录不用回退：文件只增不改，旧代码读得了新代码存的文件。

确认新版本没问题之后，删掉 `core.sqlite.before-*` 和不再需要的旧发布目录（留着上一版，方便下次回退）。

换 Node 的版本同理：新版本解到 `/opt/node/v<新版本>/`，`ln -sfn v<新版本> /opt/node/current`，重启；回退就是把链接指回去。仍然只在 26 这条线上换。

## 这份说明没有覆盖的

- Cloudflare 隧道的安装和指向哪个端口。
- 备份（数据库的定时快照、文件目录到 NAS）和落脚点的同步。备份要排除 `files/.tmp/`，并以 `keepessence` 或 root 运行（数据目录是 `0700`）。
- 监控和告警。
- 从 V1 导出数据库、从 R2 拷文件这两步怎么做、谁来做。
