# 踩过的坑

写核心第一批代码时碰到的。每条写：现象、原因、现在怎么做。验证方式都是本机（macOS，Node 22）跑的自动测试或 `wrangler dev`，没有在线上验过。

## 工具链

**`npm install` 报 `Cannot read properties of null (reading 'edgesOut')`**
`@cloudflare/vitest-pool-workers` 0.23 要求 vitest 4.1，而 `npm install vitest` 缺省装的是 5.x；npm 10 在解这组依赖时自己崩了。现在的做法：`package.json` 里把 `vitest`、`@vitest/runner`、`@vitest/snapshot` 钉在 4.1.12，仓库里放了 `.npmrc`（`legacy-peer-deps=true`）。

**`@cloudflare/vitest-pool-workers` 已经改名**
跑测试时会打印一段提示：这个包改名为 `@cloudflare/vitest-plugin`，旧包不再更新。规格点名要用旧包，所以先用着。以后换：`npx @cloudflare/codemods vitest:pool-workers-to-vitest-plugin`。

**`compatibility_date` 不能写得比测试里的运行时新**
写 `2026-11-01` 时测试直接起不来：`This Worker requires compatibility date "2026-11-01", but the newest date supported by this server binary is "2026-08-22"`。测试包自带的运行时比 wrangler 的旧。现在写 `2026-08-01`。换了新的测试包之后可以往后调。

**本机的 `cp`、`rm` 是带确认的别名**
脚本里 `cp` 覆盖文件时停下来问 y/n，没覆盖成也不报错。同步契约时要用 `/bin/cp -f`。

**提交前的密钥扫描（gitleaks）会误报**
解读的「关键事实」字段名里带 key，把它直接写成「字段名、冒号、另一个带 key 的表达式」时被当成「通用 API key」拦下（连这份文档里照抄那一行也会被拦）。没有绕过检查，改成先赋给一个变量再用。字段名里带 key 的地方留意。

## 测试环境

**测试会读到本地的 `.dev.vars`**
本地建了 `.dev.vars`（里面有 `ALLOW_HTTP=1`）之后，「只走 HTTPS」和 CORS 两条测试挂了；更糟的是如果里面有真的 `LLM_API_KEY`，测试可能去调真的模型。现在 `test/helpers.ts` 的 `makeEnv()` 把这些值全部写死，并且缺省把所有对外请求换成一个直接失败的假函数：没被替换的对外请求在测试里一律到不了网络。

**每条测试之间要清库**
新版测试包没有「每条测试自动回滚」了，用 `reset()` 清空所有绑定，再重新跑迁移（`test/setup.ts`）。

**拨了时钟以后，凭据也会过期**
这是对的行为，但写测试时容易忘：助手的访问凭据 1 小时过期，设备 90 天不用就失效。测试里跨过这些时间要先续期（`refresh()`），或者一边拨时钟一边让设备有请求（`leap()`）。

**测试里的请求没有 `Content-Length`**
在测试里直接构造的 `Request` 不带 `Content-Length`，真实的 HTTP 请求有。上传接口两条路都处理了：有这个头就先比大小（超过 3 MB 回 413）；没有就边收边数，超出申请的大小就断开。

**上传被拒时测试输出里有 `Can't read from request stream because client disconnected`**
上传的大小不对时核心会中途停止读取，测试运行时就打印这一行。不影响结果，没找到办法让它不打印。

## 每日摘要的数字

**总结里的条数不能让模型数。** 一份摘要的页眉数（`counts.saved`）和列表来自快照（`entries`，交回那一刻的 `coveredItems`），总结却是模型写的字。线上有一份：页眉 16、列表 16 个不同的条目，总结说 15（core#3、internal-qa #27）。两个来源：模型数错；以及模型写的时候又有一条解读落进来了（21:00 以后到午夜前解读还会进这一天），交回时的集合比模型看到的多一条。现在：`services/digestcheck.ts` 找出总结里「当作总数说的数字」（数字、英文数词、中文数字到 99，`存入了 15 条`、`saved fifteen items`、`共 16 条`、`15 items were saved` 一类），和交回时的条数比。内置助手：给模型的输入带 `total`，不一致就带着更正再问一次（最多两次），还不一致就由核心自己写一句（`这份每日摘要汇总了 16 条解读。` / `This daily digest covers 16 analyses.`），模型的睡前一问和值得深挖照用；别的助手：`invalid_result`，原因里写着正确的数目，什么都不存。没有当作总数说的数字（「其中 3 条是讲茶的」）不算数，也不拦。这是个守卫不是证明：写成别的样子的总数它认不出来。

**「总数」要认窄：别的数量、子集、话题都不算。** 第一版把 `a total of 5 minutes`、`其中共3条讲茶`、`茶叶合计50克` 都当成了「这份摘要的条数」，一份说对了 16 的总结被拒（外部助手 `invalid_result`，摘要卡在待写）或白白多问模型一次、丢掉好好的总结（QA 在 c9b9fea 上复现）。现在 `digestcheck.ts` 要三样：数的是条目（条目词或条目量词，`分钟`、`克`、`个小时`、`元` 不算）；不是子集（前面同一句里有 `其中`、`of these`、`including` 一类，或者数字后面紧跟话题 `about tea` / `讲茶`、来源 `from videos`）；光写「共 / 合计 / a total of」这种裸的总数词时，只在第一句或者旁边有「今天」「这份摘要」「across the day」才算。写了「存入了 / saved」这类动词的不用这最后一条。代价写在这里：`茶叶共3条。` 如果是摘要的第一句，会被当成总数；`今天共3条值得细读` 也会（旁边有「今天」）。这是守卫，不是证明；宁可漏掉一个写错的总数，也不要拒掉一份对的总结。

**但摘要自己做主语时，数字后面的话不让它变成子集。** 收窄之后漏了另一边（QA 在 a3c855e 上复现）：`This digest covers 15 items, which span tea and coffee.`、`这份每日摘要汇总了15条关于茶的解读。` 明明是在说这份摘要涵盖多少条，却因为数字后面的 `which` / `关于` 被当成「话题」，写错的 15 就这样放行了。现在要两样一起有才绕过「后面是话题」这条：数字前面有摘要本身（`digest`、`summary`、`这份`、`摘要`），而且动词是「涵盖」一类的范围动词（`covers`、`汇总了`、`涵盖了`、`包含了`）。`saved 3 items about tea`、`这份摘要里共3条讲茶`、`The digest has 3 items saved from videos` 仍然是部分，因为「存入了」「共」可以只说一部分。同一句里先有 `其中` / `of these`，还是子集。

**两次回答是这一份摘要的总预算，不是每一次 Cron 的。** 内置助手第一次回答读不出来时，把认领放回去、返回，下一分钟的 Cron 又从头问；`DIGEST_ASKS = 2` 只管一次调用，用量也没记（QA 在 6f28c34 上看到 3 次 Cron 3 次调用，`usage_records` 是空的）。现在读不出来的回答也记一条用量（`recordUnusedUsage`，挂在那次认领上，不收任何条目），每次认领先用 `digestCallsSpent` 数这一天这份摘要已经被回答了几次（认领的 `refs` 是这一天，只数核心自己测的 `self_reported = 0`），总共两次，用完当天不再问，摘要保持待写，不编问题也不编值得深挖的列表。没有回答（模型挂了、超时）不记、不占预算，所以一小段故障不会让一天的摘要写不出来。第二天是新的一天、新的预算。没有新的迁移：预算就是用量记录本身，记账和限额是同一份数据。

**旧的错摘要原样留着。** 这次改动只管之后新写的摘要。已经存下来的那份（总结 15、页眉 16）核心不改、不补、不迁移：用户的历史内容不动，QA 也不改。要不要更正它是另一件事，要有人批准；如果批准，办法是运营者对那一天单独处理，不是一个批量重写。核心里没有这个入口，也没有加。

**数目对了，说的却不是这份摘要的数：「收录」和「存入」不是一回事（core#24、internal-qa #27）。** 线上 11-28 那份：快照 3 条，总结写「Three items were saved on 2026-11-28.」，数目等于快照，检查放行；日历显示当天存入 4 条，第四条在摘要写成之后才存。快照只能证明「这份收了 3 条」，证明不了「当天存了 3 条」。原因在内置提示词，它写着「如果总结说了存入或涵盖多少条，就说这个数」，等于让模型拿收录数去说存入数；检查器只比数字，看不见这个数在数什么。现在：提示词只许把条数说成「这份摘要涵盖 N 条」，不许说成存入数，否则不写数；`digestcheck.ts` 新增 `wrongScope`：`statedTotals` 已经认得的整份的数里，被写成「存入 / 存了 / 保存 / 收藏 / 收集 / 记录」或 `saved / collected / captured / added / came in` 的，数目等于快照也算范围错；内置助手由 `builtinCorrection` 带着更正再问一次，第二次还是这样就用兜底句，两次上限和逐次记账没变。边界写在这里：只管内置助手，别的助手仍只用 `wrongTotal`（契约只拒「写了别的数」，要收紧是规格的事）；`covers / 汇总了 / 涵盖了` 这类范围动词说的数是收录数，`This digest covers 3 items saved on 2026-11-28.` 放行，范围动词说了算；只在 `statedTotals` 已经认得的写法里找，没新增写法，所以「共 3 条」「a total of 3 items」「解读了 3 条」没说存入、仍只比数字，`Items saved: 3` 这类认不出的照旧认不出。写测试时留意：模型的「好答案」不能再写 `You saved N items today`，`test/helpers.ts` 里默认的假模型现在说 `This digest covers N things.`，不改的话所有走摘要的测试都会多问一次。11-28 那份历史摘要不改。验证载体：自动测试（假模型、编造的内容）；线上还没验，等 #27 出现一份当天存入数和收录数不相等的自然摘要。

**「存入」写在匹配到的字之外，第一版就漏了；改成读整句又读多了（QA 先后在 174faf3、f5c92ac 上指出）。** 第一版的 `saved` 只在 pattern 匹配到的那几个字里找动词。`You saved a grand total of three items today.` 由「total of three items」那条 pattern 认出数目，动词 `saved` 在匹配之外；`今天存入的内容共3条。` 由「共 3 条」认出，`存入` 也在匹配之外。数目认得出、说的是存入，却被当成「裸的总数」放行，一次调用、原样存下。第二版（f5c92ac）对这类「只靠总数词认出来」的 pattern（`total of`、`in total / altogether`、`共 / 合计 / 总共`，代码里的 `total: true`）读整句，句子里有存入词就算，结果把「描述条目日期的 saved」也算进去了：`这份摘要共3条，其中有一条是11月27日存入的。`、`A total of 3 items, all saved on 2026-11-28, are in this digest.`、`今天共3条记录。`（记录是名词）都被追问一次，数目是摘要自己的收录数，存入词说的是条目的日期或根本不是存入。现在 `savedFramesTotal(before, rest)` 要求存入词**挂在这个数上**，而不是句子里某处有这个词：数字前面，最后一个存入词到数字之间不能隔着从句标点（`, ; : 、 — ( )`）、也不能是「之一 / 其中 / one of / part of / among」，只有「存入的东西，共 N 条」这种紧跟逗号的总数同位语放行（`Today you saved articles and videos, a total of 3 items.`）；数字后面，只许名词、`in total / altogether`、助动词（`were / have been / all`、`已 / 已经 / 被 / 都`）再接存入词（`Three items in total were saved on 2026-11-28.`、`今天共3条内容已存入。`）；数字后面隔着逗号再说的 `all saved on 2026-11-28`、`都是11月28日存入的`、`including a tea guide you saved on …`、`其中有一条是…存入的` 说的是条目的日期，不是存入数，不触发；下一句里的存入词当然也不算（句子本来就是各读各的）。后面的存入词里 `记录` 必须带 `已 / 已经 / 被`，光秃秃的「3条记录」是名词。保留的边界没变：句子里没有存入词的总数（`A total of 3 items, none urgent.`、`今天的内容共3条。`）仍是裸的总数；数字前面同一句里有 `covers / covered / 汇总 / 涵盖 / 包含`（`This digest covers the items you saved today, a total of 3 items.`）算摘要的收录数；`其中 / of these` 的子集、数字后面的话题、别的量（`5 minutes`、`50克`）照旧不算；自己带着动词的 pattern（`analysed`、`解读了`）不读，`今天共解读了3条你收藏的内容` 说的是解读数。范围动词只救「靠旁边的字认成存入」的数，不救自己的字就写了 `saved` 的（`This digest, covering tea, shows you saved 3 items today.` 仍是范围错）。没有新增认得的数词或写法。代价写在这里：存入词紧挨着数、说的却是别的事（`This digest has a total of 3 items saved on 2026-11-28.`：`has` 不是范围动词，和已有的 `has 3 items saved` 一样）会多问一次，第二次还不对就用兜底句，不会存下错话。另外已有的老毛病没动：`a total of 3 items about tea` 的 `about tea` 在 pattern 的向前看之外，不会当成话题。

**「涵盖」在句子前面，不等于后面整句的存入数都算收录数（QA 在 f5c92ac、d8fbd1e 上指出，Project 裁定 core#24 7244142418）。** `This digest covers tea, and you saved a grand total of three items today.`、`本期摘要涵盖茶艺，你今天存入的内容共3条。`：第一个分句说话题，第二个分句有自己的主语，数的是你今天存了多少。旧代码里 `sentenceCovers` 只要数字前面同一句里出现 `covers / 涵盖 / 汇总 / 包含` 就把存入数当成收录数，这两句一次调用、原样存下（`d8fbd1e` 还修了另一头的误问，这个没动）。同一句里有两个数也一样：`This digest covers 3 items, and you saved a grand total of three items today.` 前一个是收录数，后一个是存入数，两个数各算各的。现在 `scopeTakesSaving(before, from)`：存入词要在范围动词的**宾语里**才算收录，也就是范围动词词尾到存入词开头之间不能有从句标点（`, ， ; ； : ： 、 — – ( )`、前后带空格的连字符），也不能有另起一个分句或另一个宾语的连词（`and / but / while / whereas / although / though / because / so / yet / then / also / plus`，`而 / 且 / 并 / 但 / 还 / 又 / 和 / 与 / 跟 / 以及 / 同时 / 另外 / 不过 / 然而 / 所以 / 因为`）。`This digest covers the items you saved today, a total of 3 items.`、`本期摘要涵盖你今天存入的内容，共3条。`：范围动词后面直接是带存入词的宾语，仍是收录数，一次调用。存入词写在数字后面的（`今天共3条内容已存入`），看范围动词到数字之间有没有断开。范围动词夹在存入词和数字之间（`…the items you saved today and covers a grand total of 3 items`），它管的是这个数，只看它到数字之间。有几个范围动词就取离存入词最近的那个；别的句子里的范围动词不算（每句各读各的，分号也断句）。代价写在这里，Project 的裁定是「拿不准就问」：宾语里并列的东西（`covers the tea and coffee you saved today, a total of 3 items`、`涵盖你今天在手机和电脑上存入的内容`）也会被当成断开，多问一次，第二次还不对就用兜底句，不会存下错话。连词表是代码里定的（`SCOPE_BREAK_EN / SCOPE_BREAK_ZH`），不是规格，也没有新增认得的数字写法；`wrongTotal` 和外部助手那条路没动。验证载体：自动测试（假模型、编造的内容）；线上还没验，等 #27 的自然摘要。

**页眉第二个数是读的时候现算的：「处理过」不能只看条目现在还在不在队列里（internal-qa #128）。** `getDigest` 每次读都拿快照里的 worth 行，对照条目现在的样子重新分两组，原来只认两样：条目上有标记，或者条目在深读队列里。可是存一条带 `item_id` 的笔记时，`createNote` 顺手把这一条移出队列（`leaveQueueStatements`）。结果：已经入队的一条本来在「其余的」，深挖交回笔记后反而跳回「值得深挖的」，用户什么也没做，第二个数加了 1；没入队、直接开始深挖再交回笔记的，一直算着。现在多认一样：这个用户有 `item_id` 是这一条的笔记（助手交回和用户贴回都走 `createNote`，一样算）。只开始深挖、助手只来取过内容都不算，核心只知道他去了，不知道有没有结果。要记住的几处：

- 笔记是读的时候查的，条目上什么也不写：`signal` 还是 null，`in_queue` 还是 false。只因为笔记才在「其余的」的那一行 `can_restore` 是 false；又有标记（或又入了队）又有笔记的也是 false，因为撤掉标记它还是留在「其余的」，给一个点了不动的挽回没有意义。
- 条目状态和笔记放在同一个 `batch` 里读（一批 80 个，两条语句各 81 个参数，D1 一条语句最多 100 个）。分开读，存笔记正好落在两次读之间时，可能读到「笔记还没有、队列行已经没了」。
- 没有加索引，也没有迁移：`SELECT DISTINCT item_id FROM notes WHERE user_id = ? AND item_id IN (…)` 走已有的 `notes_user (user_id, created_at)`，每批读这个用户的全部笔记行。笔记是用户说了「存」才有的，一个人的量很小；哪天这里慢了，再加 `(user_id, item_id)` 的索引，那是一条要先问过的远程迁移。
- 笔记比条目活得久：条目删了或到期了，笔记还带着 `item_id`，这一行就留在「其余的」（`available: false`），不回来再算一次。没有笔记的照旧：条目没了，有 worth 行的那一条回到「值得深挖的」、打不开、仍然算数。带着标记的当时也一样，后来 internal-qa #130 改了，见下一条。
- 现在没有删单条笔记的入口。以后如果有，删掉以后这一条会回到「值得深挖的」重新算，因为判断只看笔记表。

验证载体：自动测试（`test/qa-128.test.ts`，假助手、编造的内容）；线上还没验。

**条目没了以后，「处理过」得有地方记（internal-qa #130）。** `getDigest` 读条目状态时只看还在的条目（`archived_at IS NULL`）。条目被用户删了（缺省整行删掉）或者到期归档了，标记和队列行就读不到，标过「看过了」或入了队的 worth 行回到「值得深挖的」、打不开、重新算数：两条都标了是 2/0，删一条变 2/1，另一条到期变 2/2，到期那一次用户什么也没做。现在：条目离开的那一刻，如果它是某份摘要的 worth 行、当时有标记或在队列里，就在那份摘要的快照 `entries` 里它自己那一项上记一笔 `handled: { signal }`（只在队列里的记 `null`）。读的时候条目不在了就看这一笔：这一行留在「其余的」，`available: false`、`in_queue: false`、`can_restore: false`，`signal` 是离开前的标记。要记住的几处：

- 就一条语句（`keepHandledLines`，`services/digests.ts`），放在删除或归档的同一个 `batch` 的最前面：用户删除的两条路（整行删掉的在 `purgeItemStatements` 里，只归档的在 `deleteItem` 里）、到期（`expireItems`）、归档清理（也走 `purgeItemStatements`）。放最前面，是因为它要读条目当时的标记和队列行，后面的语句会把它们删掉；放同一个 batch，是因为分开做的话，用户在两步之间撤了标记，记下的就是假的。以后新加一条删除或归档条目的路，记得带上它。
- 只在「离开时处理过」才记，从不抹掉。离开前撤了标记或移出了队列的不记，这一行照契约留在「值得深挖的」、打不开、算数；从没处理过的也一样（这一条本单没动，要改是规格的事）。队列里 7 天没人动、被 `cleanQueue` 移出的，和用户自己移出一样，之后到期也不记。
- 只管 worth 行。本来就不是 worth 行的，条目没了以后 `signal` 还是 `null`，和原来一样：写的时候不记，读的时候也不看。
- 归档的行自己还带着标记（到期和「只归档」的删除都不清 `signal`），所以读的时候也认归档行上的标记。这样，这次改动之前就已经到期的行，摘要里没有那一笔，也会回到「其余的」；以后它被清理时，`purgeItemStatements` 里的同一条语句先把这一笔补上。整行早就删掉的（缺省配置下用户删的、已经清理掉的）找不回来，照旧在「值得深挖的」。
- 没有迁移。`entries` 本来就是 JSON 列，用 D1 支持的 `json_each` / `json_set` / `json_group_array` 在 SQL 里改；这是核心第一处在 SQL 里改 JSON。整列是重写的，所以里面用带 `ORDER BY e.key` 的子查询保住顺序（`getDigest` 的行序就是 `entries` 的顺序）。实测重写后的文字和 `JSON.stringify` 的结果逐字节相同，中文、引号、反斜杠、表情都在。存的 JSON 读不出来的摘要跳过不动（`json_valid`），不然一份坏数据会让每小时的到期整步失败。导出和按词查找只取自己要的字段，`handled` 不会出现在任何接口里。
- 代价：到期那一步每小时多扫一遍还在、没有保留的条目，和归档那条 `UPDATE` 扫的是同一批（查询计划 `SCAN i USING INDEX items_expiry`）；每次删除多一条语句，`digests` 和 `items` 都走主键。

验证载体：自动测试（`test/qa-130.test.ts`，假助手、编造的内容，时钟按条目自己的 `expires_at` / `hard_expires_at` 拨）；本地真实 Core 和线上还没验。

## 读取页面

**短链也是小红书，要在跳转之前就认出来。** `xhslink.cn` / `xhslink.com` 一开始没进「小红书」那份域名表（只有 `xhslink.com`），统计里记成 `other`，没有优先交给 runner，也没有先用手机身份。现在表只有一份，`pagerules.ts` 的 `XIAOHONGSHU`，用户代理顺序、短帖、核心的平台分类、runner 的平台分类都读它；新加一个域名只改这一处。

**视频号的分享链接在不带子域的 `weixin.qq.com` 上（`weixin.qq.com/sph/…`），原来不算微信。** `fetchers.ts` 的 `platformOf` 只认 `mp.weixin.qq.com` 和 `*.weixin.qq.com`，这类链接记成 `other`：runner 开着也不排到最前，直接读先拿到一个只有脚本的外壳，标题是「视频号」。作者的话不到 60 字时 runner 的结果也算没取到，而「都没取到就留第一个有标题的外壳」留下的是直接读那一个，runner 给的标题（作者那句原话）被丢掉，条目的标题成了「视频号」。现在主机名正好是 `weixin.qq.com`、路径以 `/sph/` 开头才算 `wechat`，这个主机名下的其他路径还是 `other`；`fetch_stats` 里这类链接从 `other` 改记到 `wechat`。两处没有改，是有意的：runner 关着时没有人读得到作者的话，标题仍是「视频号」；「留第一个外壳」是所有站共用的，别的站如果直接读排在前面、读取服务只给了标题，留下的仍是直接读的标题。还有一处跟着变了：runner 排第一以后，留下的页面是 runner 的，它不报站点名，条目的站点就是存入时的主机名，不再用外壳页面里的站点名。测试在 `test/qa-104.test.ts`（internal-qa#104）。

**一条失效的短链会跳到小红书首页，首页的字被当成内容存下来。** 真跑一条不存在的 `xhslink.cn/o/…`：Chromium 回 200，最后落在 `https://www.xiaohongshu.com/`，页面是「热门笔记」的信息流（264 字），够长，进了条目。现在小红书的链接如果被要求的不是首页、最后落在首页或 `/explore`（信息流），直接算读不到（直接读在跳转那一步就不再取；runner 回 502）。别的站没有这条：没见过证据，也有短链指向首页本来就是用户要的。

**登录页没被当成拦截页，它的字成了条目的标题。** 小红书对不认识的访客把笔记跳到 `rednote.com/login?redirectPath=…`；页面标题（`登录 - rednote …`）不能用，条目就退到「正文第一句」当标题，而登录页的字够长，被当成内容存了下来，解读还把它描述成「一个登录页」。现在：地址是登录地址（路径第一段是 `login` / `signin`，或主机是 `passport.`）就不再去取；登录页的字样（`使用手机号或扫码登录`、`Continue with Google` 等）算拦截，但只在标题、描述，和文字很短的页面开头里算：一篇讲怎么做「Continue with Google」按钮的长文还是文章。笔记自己的数据（`__INITIAL_STATE__`）有的，runner 只判笔记自己的字，不判它周围的页面（笔记上盖着的登录框不是笔记）。

**拦截页的字样不能在整页源码里找。** 旧项目对页面前 2 万字符的源码找「验证墙」的字样；直接搬过来，一篇长文章的脚本或菜单里出现一句「完成验证」就会被当成被拦。现在标题、描述、正文开头一直算，源码开头只在页面本身很短（不到 400 个字）时才算。`<noscript>` 里的「Enable JavaScript and cookies」不在正文里（正文抽取跳过 noscript），所以单独收一段。

**短帖的正文最少 15 字就放行，这条没有搬。** 旧项目靠 trafilatura 抽出干净的正文，所以 15 字够了；这里用 HTMLRewriter 抽，页面自己的菜单字（`Explore`、`Notifications`）也会凑够 15 字，把壳当成了内容（这条测试 `a page that is only a shell keeps its title` 会挂）。只留「描述有 40 字就是帖子本身」，并且存进去的正文换成描述，不是壳里的字。

**标题的「像错误页」要整句匹配。** 旧正则 `error\b` 开头匹配，「Error handling in Rust」会被丢；`\W` 在 JS 里不认中文，「我的登录页设计」会被当成登录页。现在只在整个标题就是那个词、或者词后面跟分隔符（`登录 - 知乎`）时才算，字母和数字用 `\p{L}\p{N}` 判。

**页面自己不报标题时，正文第一句可能是页眉（core#33、internal-qa #134）。** RFC 编辑站的 HTML 页（`rfc-editor.org/rfc/rfcNNNN.html`）从第一个字节起就是一个 `<pre>`，没有 `<html>`、`<head>`、`<title>`，也没有 og:title；正式标题在第 7 行的 `<span class="h1">` 里，前面是工作组、编号和作者行。`fetchPage` 只读 og:title 和 `<title>`，两样都空时条目退到「正文第一句」，而正文开头是页眉，在作者缩写 `D.` 后面断句：条目、文稿第一行、下载的文件名都成了 `Network Working Group D.`。现在直接读取时顺手记下正文里的正式标题（`Page.heading`）：第一个有字的 `<h1>`，没有就取第一个 class 是 `h1` 的元素。只有 og:title 和 `<title>` 都空时才交给条目，排在「正文第一句」之前，并且和页面标题走同一套规矩（`pageTitle`：不能是地址、错误页或登录页的字样、站名；只是条目已有标题的一小段时不替换）。要记住的几处：

- 顺序没变，只多了一步：客户端送来的标题 → og:title → `<title>` →（新）正文里的正式标题 → 正文第一句 → 条目已有的标题。`<title>` 有字但不能用（只是站名、`404 Not Found`、`Untitled`）的页面照旧退到正文第一句，不看标题元素：Project 的裁定是「两者都为空才补」。
- `<h1>` 排在 class `h1` 前面，不管谁在页面里靠前；同一种里取第一个有字的。菜单、页脚、侧栏、表单、脚本里的字本来就不读（`skip`），所以那里的标题元素等于没字，标题元素里夹着的这些部分也不算进标题。class 要整个词是 `h1`（`h10`、`h1-wide` 不算）。class `title` 没有收：菜单、卡片、站名也用它，也没有见过需要它的页面。
- **给 class 选择器挂 `onEndTag` 要包 try。** `.h1` 可以落在没有结束标签的元素上（`<img class="h1">`、`<br class="h1">`、`<input class="h1">`），这时 `el.onEndTag` 直接抛错，整次读取跟着失败，条目变成「内容没取到」。按标签名挂的（`p`、`h1`、`script`）碰不到这种元素。`test/qa-134.test.ts` 有一条专门测，去掉 try 就挂。
- **先看有没有字，再挑用哪一个（QA 在 `dec979c8` 上的退修，core#35）。** 旧写法 `decode((ogTitle || title).replace(/\s+/g, " ").trim())` 是拿原样的字符串挑，挑完才去空白：`og:title` 只有三个空格也算「有」，它盖住了后面有字的 `<title>`，去完空白变成空，页面被当成「没有标题」，于是 `<h1>` 成了标题（core#33 之前是正文第一句，`<title>` 一样丢了）。现在三处都先过 `wordsOf`（先读实体，再把空白并成一个空格、去掉两头；剩下的全是看不见的字符，比如零宽空格、BOM，也算空）再挑：`og:title`、`<title>`、标题元素。连带改掉的几处：空白的 `og:title` 后面还有一个有字的 `og:title` 时取有字的那个；`&nbsp;` 也算空白（以前先去空白后读实体，`&nbsp;` 读出来是一个空格，算「有标题」）；只有 `&nbsp;` 的 `<h1>` 不再算「第一个有字的」；全是零宽字符的 `og:title` 以前会原样存成一个看不见的条目标题。墙和登录页的判断（`wallHint`）看的是同一个标题，空白 `og:title` 以前也把 `<title>` 里的登录字样挡住了；现在带空白 `og:title` 的页面和去掉这个 `og:title` 的同一页结果一样。有字的标题一个字不变（零宽字符夹在字中间的照原样留着）。**没动的**：`og:site_name` 和描述仍是「先出现的那个」，空白的 `og:description` 还会挡住后面的 `description`（不是标题，没有裁定）；数字实体 `decode` 一直不读，`&#160;`、`&#32;` 写成的空白不算空白，`Don&#8217;t` 这样的标题原样存下（main 上就是这样，要改得另开单）。
- 只有直接读取给 `heading`。读取服务（jina、firecrawl、runner）回来的页面没有标题时照旧用正文第一句；`text/plain`（比如同一份 RFC 的 `.txt`）也照旧，没有标记可读。只是个外壳的页面（字太少）不交标题元素，条目保留原来的标题。
- **只管新存的**：已经存成 `Network Working Group D.` 的条目不改（改线上数据要另外请示）。

验证载体：自动测试（`test/qa-134.test.ts`，页面是照公开 RFC 页的结构编的：标题和第一行页眉里的缩写照报告里的写，所以修复前后正好是报告里那一对；作者、编号、日期和句子是替身）。另外在本机把公开的 RFC 2606 原页（9,569 字节）原样过了一遍同一条存入路径：修复前 `Network Working Group D.`，修复后 `Reserved Top Level DNS Names`；这一条没有进仓库。本地真实 Core 和线上还没验。

## 解读的语言

**小红书的页面标题末尾带站名，要去掉。** 页面标题是「一个家最好的状态 - rednote」，站名不是笔记的名字（`withoutSiteTag`，`pagerules.ts`）。只对小红书的地址（`XIAOHONGSHU`，含 `xhslink` 短链）、只去结尾的「空格 + 横线（或竖线）+ rednote」，一次；别的站的标题照旧（一篇博客可以就叫「Why I left - rednote」），「登录 - rednote - share, connect, love」不是以它结尾，仍交给 `usableTitle` 当登录页挡掉，「rednote 的使用心得 - 小红书」不动。读到的页面标题（`pageTitle`）和浏览器随存入送来的标题（`clientTitle`）都过这一道，所以扩展送来的 `document.title` 也干净；客户端送来的仍是「客户端的」标题，页面不会再换掉它。**只管新存的**：已经存下的条目标题不改（改线上数据要另外请示）。

**写成什么语言是按条目算的，`Target`（`builtin.ts`）。** 缺省跟着条目自己的字（标题、正文、识别出来的文字）：看字形，汉字为主就写简体中文，拉丁字母为主就「条目自己的语言」（核心分不出英文和法文，只叫模型别翻成别的）；少于五个字母、假名、谚文、西里尔等判断不了的，用账户的语言。账户里「总用我的语言」（`always_my_language`，缺省关）打开时一律用账户的语言（Cheney 2026-11-26，选 2）。**只管新写的**，改开关不重写已有的解读。每日摘要按当天多数解读（`digestTarget`），一样多用账户的语言。别的助手经 `get_rules` 拿到 `lang` 和 `always_my_language`，自己照规格写。**摘要两次对不上数、由核心自己写的那一句，语言也走同一个 `Target`（`targetOf(ctx).check`），不是账户的**：第一版写死 `user.lang`，开关关着、当天多数解读是中文的英文账户，提示要求中文，兜底句却是英文（QA、Project 认定为本 PR 的契约偏差）。凡是「摘要用什么语言」的地方只认 `digestTarget` 这一个出口，别在旁边再读一次 `user.lang`。

**模型照着条目的语言写，不照系统提示里的语言。** 英文账户存一条中文笔记，系统提示写着「Write in English」，解读却是中文（QA #18、core#2）；反过来也一样。提示在最前面，条目的标题、正文、用户的规则都是另一种语言，模型就跟着它们走。所以要写成账户语言时（开关开着，或条目语言判断不了）三处一起管：系统提示最后一句明说「不管条目是什么语言，都译成账户的语言」；事实 JSON 里放 `write_in`，紧挨着数据；回来的字段**逐个**按文字的字核对，不对就带着 `correction` 再问一次。跟着条目写时，提示反过来说「不要翻成别的语言」，核对的是「有没有写成另一类文字」。

**语言检查是按文字判断的启发式，不是语言识别。** 英文：汉字、假名、谚文、西里尔等非拉丁字母占字母的比例不到三成；中文：汉字占三成以上，且假名等非汉字、非拉丁的字母不到两成（日文过不了）。数字、符号、网址、邮箱、引号里的话不算；少于五个字母的字段（`PDF，3 页`、人名）不判。**别把几个字段拼在一起判**：一段长长的英文摘要会把另一个字段里整句的中文稀释到三成以下，漏掉（QA 在 core#5 上给的例子）。

**再问一次是尽力而为，不是保证。** 第二次只有比第一次好才换：交得上去的答复（有内容概述和三选一的判定）好过交不上去的，同样交得上去的，毛病少的好；一样就留第一次的，第二次不是 JSON、说「读不出来」或缺判定也一样：条目不会因为语言或要点被判成读不出来，也不会丢掉本来能交的第一份（QA 在 core#5 上给的例子：第二次语言对了、有要点，却没有判定）。一个条目的所有模型请求共用一份预算（`ANALYSIS_BUDGET_MS`，缺省 40 秒；第一次最多 25 秒，修正拿剩下的，剩不到 8 秒就不问；HTTP 请求最多 3 个）。以前每次 `callModel` 各有 25 秒，再加上网关不认 `effort` 字段时的那一次重发，一个条目最多 50 秒、4 个请求；现在一个网关拒绝过 `effort` 之后，修正请求不再带它。**回来的每一个答复都是花了钱的**，不管最后用不用：用量把一个条目所有答复的 token 加起来，一个没交上去的答复（不是 JSON）也记一条 `items = 0` 的用量。拒绝（`stop_reason: refusal`）、没有内容、内容是空的这三种，`callModel` 返回 `null`，但服务方报了 `usage` 就照记（`onUnusedReply`）；没报的不编。测试里的假模型要「照条目的语言写，除非带了 correction」才像真的；默认的假模型照标题写，会被这条检查拦下重问。

## 模型调用的花费

**答案能不能用，和这一次花没花钱，是两件事。** `callModel` 对「没有可用文字」（空答案、`stop_reason: refusal`、没有 `content`）一律回 `null`，调用方只对非 `null` 记次数和 token：一个带着 `usage` 的空答案或拒答，钱花了、账没记，每日摘要「累计最多两次」的预算也没被用掉，下一次 Cron 还能再问（QA 对 `3e751d1` / `316e20d` 的复审）。现在 `askModel` 把两件事分开回：`reply`（能用的答案，或 `null`）和 `cost`（模型自己说的 `usage`；没说就是 `null`，不替它编）。每日摘要按 `cost` 记账、按 `cost` 用预算；`callModel` 是它的一层包装，别的调用（分派、解读）行为不变。

**没有回应就没有花费。** 超时、网络错误、4xx/5xx（不管响应体里写没写 `usage`）、或者 200 但体里根本没有 `usage`（网关自己的报错）：`cost` 都是 `null`，不记次数，不用预算。这也意味着：一个总是回 200 且不带 `usage` 的空答案，预算数不上去，每次 Cron 还会再问；那一类持续故障的次数上限不在这里（要另做：持久的尝试计数或退避）。

**模型名网关不认，是「条目的错」，不是故障（#99）。** 初筛和解读各有自己的模型和强度（`modelFor`：工作自己的变量，没有就用旧的 `LLM_MODEL`，再没有就用缺省）。核心遇到 400 只做一件事：去掉 `output_config.effort` 重发一次。要是 400 的原因其实是模型名（网关上没有这个模型），重发也是 400，这一次失败按「条目的错」记，不属于 5xx/429 那一类，**三次之后条目被标成「读不出来」**，是真的丢了解读。所以换 `LLM_MODEL_*` 之前，先用编造的内容对网关试一次这个模型名，看回来的 `model`、状态和耗时；「去掉 effort 之后被接受」不能证明这个强度生效了，只说明网关没拒绝请求。上线后头几分钟看一眼 `usage_records.model` 有没有 Sonnet 的记录，没有就回退变量。每个请求的 25 秒（`analyseOne`、摘要）没有为 Sonnet/medium 实测过；超时会按「模型那头的故障」算（`no reply within`），次数上限 ×20，不会马上丢解读，但会白花调用。

## 抓取 runner（`runner/`）

**浏览器自己走网络，只经过 `runner/src/proxy.ts`。** 一开始让 Node 替浏览器发所有请求（`route.fulfill`），结果 Cloudflare 对 `example.com` 回 403：Node 的 HTTP/1.1 和 TLS 指纹不是 Chrome 的，`curl` 同一台机器却是 200。现在 Chromium 用自己的网络栈（指纹是 Chrome 的），代理只管「能连到哪」：主机是公开的、端口是 80/443、名字解析出的**每个**地址都是公开的，再连到查过的那个地址。`route` 只留下拦图片/音视频/字体和网址检查。

**`http.request({ createConnection })` 不够：没有自己的 agent 时它还是自己解析名字。** 代理转发 `http://` 地址时一开始这么写，测试里一个不在任何 DNS 里的名字报 `ENOTFOUND`，才发现 Node 绕过了我们查过的地址（放到线上就是 SSRF）。要用一个覆盖 `createConnection` 的 `http.Agent` 子类（`PinnedAgent`），`proxy.test.ts` 里有回归测试。

**Chromium 对回环地址默认不走代理。** 要给每个 context 的代理写 `bypass: "<-loopback>"`，并且启动时 `proxy: { server: "per-context" }`；否则页面请求 `localhost` 会直接连到本机。测试里用一个只计数的 canary 服务验证（含 WebSocket）。

**代理把 `http://` 地址拒掉时，浏览器当成站点自己的 403。** 所以拒绝的应答带 `x-runner-refused` 头，`render.ts` 看到就当错误，不当成「站点拒绝，换 UA 再试」。

**无头 Chromium 的 `--accept-lang=` 照写进 `navigator.languages`。** 写成 `zh-CN,zh;q=0.9` 会让它变成三项乱码；只写 `zh-CN,zh,en`，请求头由 Chrome 自己写（完整 Chromium 是 `zh-CN,zh;q=0.9`，headless shell 不带权重）。

**Node 直接跑 `.ts` 不认构造函数的参数属性（`constructor(private x)`）。** 只擦类型，不转换语法。`runner/tsconfig.json` 开了 `erasableSyntaxOnly`，写错时 `typecheck` 就报。导入要带 `.ts` 后缀；`src/services/pagerules.ts` 和 `publicurl.ts` 因此不能有别的导入。

**不能靠 yt-dlp 叫起来的 ffmpeg 自己守规矩。** 某些 HLS/DASH 流 yt-dlp 可以交给 ffmpeg 去下，那条连接走不走 `--proxy` 要看 yt-dlp 的版本，这里没有去验证，也不依赖它。所以下载参数里写 `--downloader "dash,m3u8:native"`（用它自己的下载器，走 `--proxy`），子进程环境里也写上代理；`ffmpeg` 抽音频时只开 `-protocol_whitelist file`，下载回来的文件就算是一份指向别处的播放列表也打不开任何地址。`runner/test/media.test.ts` 有参数列表的测试，和一条用真 yt-dlp + ffmpeg 穿过真代理的冒烟测试（没装就跳过）。

**yt-dlp 和 ffmpeg 的参数里有代理密码。** 每次读取的代理账号和密码在参数列表里（`ps` 看得到，和环境一样只在本机、读完即失效）。所以 `exec.ts` 的报错只有固定的几个词，不带参数也不带程序的输出；日志里没有地址、任务号、正文。收到「取消」要杀整个进程组（`detached` + `kill(-pid)`），yt-dlp 起的 ffmpeg 才会一起停。

**视频任务的 20 分钟期限从开始跑算，不从排队算。** 排 4 个、一个约十几分钟，排队就要近一小时（core 等 60 分钟）；期限算排队的话后面的任务会在开始前就过期。

**小红书视频笔记的字段是照单子里写的路径取的，没拿真页面验过。** `noteData.type === "video"`、`video.capa.duration` 或 `video.media.video.duration`（按秒）、`video.media.stream.h264[].masterUrl`。测试里的页面是照这些路径做的；真站点改了字段，视频笔记会变成「没取到媒体地址」（`unavailable`），作者自己的话照旧返回。腾讯视频不在 core 的「短帖站点」名单里（`pagerules.ts` 的 `SHORT_FORM`），它页面的描述不当作者的话，作者的话为空。

**`vitest` 不会去跑 `runner/test`。** core 的 `vitest.config.ts` 只收 `test/**/*.test.ts`；runner 的测试用 `node:test`，在 `runner/` 里 `npm test`，CI 里是单独一项。

## 转写 worker（`transcriber/`）

下面几条都是写这个 worker 和它的测试时碰到的，在本机（macOS，Python 3.9 到 3.14）和一个 Linux 容器（Python 3.11、断网）里跑自动测试验过。MLX 没有装，真正的引擎没有跑过。

**没读完请求体就答，连接会被重置，答案到不了客户端。**
401、busy 的 503 这类早早就拒绝的情况，一开始答完就关连接；请求体（测试里约 1 MB）还留在套接字里，关的时候系统发 RST，客户端报连接错误，看不到 401 或 503。现在答完以后把剩下的请求体读掉丢掉（busy 最多读到 40 MiB，别的拒绝最多读 1 MiB，总共不超过 10 秒）。把这一步去掉，`test_a_refused_upload_is_still_answered_when_the_body_is_large` 和 busy 那条测试就挂。

**「答完了」之前，引擎要先放开、临时文件要先删掉。**
第一版是先把答案写给客户端，再在 `finally` 里放锁、删文件。调用方拿到答案立刻发下一条，可能撞上还没放开的锁，得到 busy；检查临时目录的人也可能还看得到文件。现在处理的结果先算出来，放锁、删文件，最后才写答案。注意：连发 30 条请求的测试**抓不到**这个错（窗口太小，改回旧顺序它照样过）。能抓到的是在写日志的那一刻（就在写答案之前）看锁和临时目录，`test_the_engine_is_free_and_the_file_gone_before_the_answer_goes_out`。

**`serve_forever()` 的轮询间隔让每条测试多等半秒。**
`shutdown()` 要等循环醒来，默认 0.5 秒，一百多条测试跑了 20 秒。测试里用 `serve_forever(0.01)`，现在 2 秒。

**做变异检查（临时改源码再还原）时，还原也要用 `/bin/cp -f`。**
脚本里的 `cp` 又是带确认的别名，停在「overwrite? (y/n)」，源码留在改坏的状态，要手工还原。先把原文件另存一份，还原后用 `diff` 确认。
**长度不明的请求体（分块上传）被拒后不能立刻关连接。** `test_a_body_without_a_length_is_411` 在 CI 上偶尔挂在 `BrokenPipeError`（本机循环 400 次约 7 次）。原因在服务端，不在测试：回 411 时分块的请求体还在路上，`_drain` 只会按 `Content-Length` 读，分块的长度不明，读 0 字节就关了连接，随后到的数据让内核回一个 RST，客户端写第二下就 `EPIPE`，答复也可能随 RST 丢掉。现在这种连接答完先 `shutdown(SHUT_WR)`，再把还在来的数据读掉扔掉（最多 `DRAIN_LIMIT`、`LINGER_SECONDS` 没动静就停，客户端关了就停），再关。`test_the_411_does_not_cut_off_a_chunked_body_that_is_still_on_its_way` 把请求体放在答复读完之后才发，旧写法每次都挂在同一处（`0\r\n\r\n` 那一下）。客户端真的断了（`OSError`）还是照旧当作断了，没有吞别的异常。

## 视频（#103）

**等视频的条目要和「等页面」的一起排除，漏一处就会被解读。** 条目分派、解读的选取在好几处各写了一遍 `fetch_state <> 'pending'`（`work.ts` 的两个 WHERE、`cron.ts` 里内置助手的两条查询）。新增 `video_wait` 以后只改一处，另一处就会把还在等视频的条目拿去解读。现在统一写成 `services/items.ts` 里的 `WAITING_STATES`；把它改回只有 `pending`，`test/video.test.ts` 里四条测试会挂。核心自己的默认初筛（`applyTriageDefaults`、`triageDefaults`）原来对 pending 也不设防，这里对 `video_wait` 单独排除。

**核心默认初筛的 10 分钟要从「不再等」那一刻算，不能还从存入算。** 等了 20 分钟才读好的视频，如果还按存入时间算，读好的那一分钟里核心就先给它默认值，分派助手和用户自己的助手一次机会都没有。所以多了 `video_done_at`，默认初筛用 `COALESCE(video_done_at, created_at)`；把它改回 `created_at`，「用户自己的助手」那条测试会挂。

**测试里先 GET 条目再查通知，通知是空的。** 打开一条解读过的条目就算「看过了」（`viewed_at`），通知里就不再提它。要核对通知的文字，先把 `viewed_at` 清掉，或者先查通知再打开条目。

**B站给手机端的是 `m.bilibili.com/video/BV…?site=OVERSEAS&lang=…`，yt-dlp 在那个地址上什么也读不到。** runner 先用 iPhone 身份读页面（B站在「手机优先」名单里），浏览器就落在了手机站；用落地的地址去问时长，得到 `null`，视频被判成「没取到」（`unavailable`），而不是「太长」或开始读。现在凡是 `bilibili.com` 下 `/video/BV…`、`/video/av…` 的地址，都改成同一个视频在 `www.bilibili.com` 上的页面，只留分 P 的 `p`。是用真视频（一条 20 分钟的央视新闻）在 think 上才发现的；测试里的假页面是 `www` 的，看不出来。

**yt-dlp 的 stderr 一直被丢掉，所以看不到站点回的是 567。** Bilibili 的 CDN 拒绝下载时回 HTTP 567（yt-dlp 写 `HTTP Error 567`），而下载是 HTTPS，代理只看得到一条 CONNECT 隧道，看不见状态码。只能从 yt-dlp 的输出里读：`exec.ts` 的 `watchStatus` 只取 `HTTP Error <三位数>` 这个数字，其余（里面有地址）读完即丢，不进错误、不进日志。冷却按站点名（`bilibili.com`，`b23.tv` 算同一个站）记在内存里，只记名字不记地址；重启就忘，所以重启后第一个视频会再被拒一次，再开始冷却。

## Workers 运行时

**往 R2 流式写入必须知道长度**
`TransformStream` 出来的流没有已知长度，`R2.put` 不收。现在用 `FixedLengthStream`（长度就是申请上传时说的字节数），前面再接一个计数的 `TransformStream`，这样既是流式的，又能把大小锁死。

**请求体只能读一次**
路由层按契约先读了请求体做校验，MCP 端点再读就是空的，回了 `Parse error`。现在 MCP 端点的请求体由它自己读（JSON-RPC 的报错格式也和别的接口不一样）。

**表单请求不要用 `request.text()`**
`application/x-www-form-urlencoded` 的请求用 `.text()` 读，运行时会打印「看起来不是文字」的警告。现在读成字节再解码。

**D1 没有交互式事务**
只有 `batch()`：一组语句要么全做要么全不做，但不能在中间读了再决定。所以：
- 认领是一条带条件的 `UPDATE … WHERE id IN (SELECT … LIMIT n) RETURNING`，两只助手同时来也只会各拿到不同的条目。
- 交回是先把所有检查做完、把要写的语句攒齐，最后一次 `batch()` 写入。格式不对的交回在写之前就整个拒掉。
- 撤销助手、放回它认领的活、把它负责的步骤改回缺省，是同一个 `batch()`。

**`Idempotency-Key` 的答案要和写入放在同一个 `batch()` 里（core#39）**
现象：存入一条之后，记下这把键的答案的那条 `UPDATE idempotency SET status …` 单独失败，核心回 500 并把键放掉，条目却已经写进去了；同一把键再来一次，又写一条。QA 在 `565b46a5` 上用本机自动测试复现：一个文件存出两条，`assets.refs` 是 2。另外三个调用方一样：`pasteNote`、`saveNote` 各写出两篇笔记，`submitResult` 同一次交回记了两条用量。
原因：写入和记答案是两步，中间断了就对不上；D1 又没有交互式事务（见上一条）。
现在怎么做（`services/guard.ts` 的 `idempotent()`）：
- `idempotent()` 把 `answer` 交给调用方，调用方把 `answer(result)` 放进它写入的那一个 `batch()`，再返回同一个结果。写入和答案要么都在，要么都不在。四个调用方都这样做了：`saveItem`、`pasteNote`、`saveNote`、`submitResult`。
- 调用方抛错：只在键里还没有答案时把键放掉，同一把键可以再试。键里已经有答案，说明那个 batch 其实存下了（D1 存了，调用却报错），就按键里的答案回，不再报 500。
- 调用方返回之后，键不再放掉。没进 batch 的结果（没写任何东西，比如重复的链接）由 `idempotent()` 单独记，失败再记一次；两次都失败，键留在「处理中」，再来的请求得到 `conflict`，不会把调用方再跑一遍。
- 新加调用方时：所有写入放进一个 `batch()`，`answer(result)` 也放进去；`batch()` 之后不要再有会抛错的写入。不用 `answer` 也能跑，但那样只有「返回之后不放键」这一层，抛错时已经写了多少，`idempotent()` 不知道。
- 没解决的：请求中途断掉（键还在「处理中」）之后，同一把键 7 天内一直得到 `conflict`，和以前一样。batch 存下了而调用报错时，batch 之后的步骤不会做：链接的页面由 Cron 接着读；笔记不在速查索引里，三个字以上的查找找不到它（索引「尽力而为」本来就有这个缺口）。
验证方式：本机自动测试（`test/save-marker.test.ts`，在 `565b46a5` 上 12 条里 11 条不过）。失败是在测试里对那一条语句注入的；真实 D1 会怎么失败没有测，线上没有验过。

**FTS5 的缺省分词不认中文**
`unicode61` 不切中文，「乌龙茶」搜不到。笔记的索引用 `trigram`，任意三个字都能匹配；不足三个字的查询、或者索引不可用时，退回 `LIKE`。条目的关键词查询（`GET /v1/items/search`）直接用 `LIKE`，没建索引。

**Hono 的路径参数不认 `{secret}.svg`**
`/c/:secret.svg` 会把 `.svg` 当成参数名的一部分。现在注册成 `/c/:secret{[^/]+\.svg}`，处理时再去掉后缀。

## 设计上要记住的

**接入凭据和每小时的访问凭据放在同一张表里（core#43）**
接入凭据（给自己运行、只能粘贴固定请求头的助手）没有新表、新列，所以不用迁移：助手是 `assistants` 里普通的一行，凭据的哈希放在 `oauth_access` 里。动这两张表时要记住的：
- 「撤销前一直有效」是靠 `expires_at` 写成 9999 年年底做到的（`handlers/settings.ts` 的 `CONNECT_CREDENTIAL_EXPIRES_AT`）。`authAssistant` 的 `expires_at > now` 和每小时清理的 `DELETE FROM oauth_access WHERE expires_at <= ?` 都不会碰到它。以后要是有人给 `oauth_access` 加「最长多久」的清理，或者按「没有刷新凭据」去清，会把它一起清掉。
- 「是不是接入凭据接进来的」没有单独的列，是算出来的：不是内置的（`built_in IS NULL`），也没有 OAuth 客户端（`client_id IS NULL`）。允许页那条路建助手时一定带 `client_id`。以后再加一种不带 `client_id` 的接入方式，`fixed_credential` 就会算错，那时才需要加列，也就要迁移。
- 明文只在 `createConnectCredential` 的 201 回应里出现一次。建助手和写哈希是同一个 `batch()`，不会出现有助手没凭据、或者有凭据没助手。这个处理函数里不要加任何带请求体或回应的日志。
- 它没有刷新凭据，也没有授权码，`/oauth/token` 续不了它。`/oauth/revoke` 收到它，等于用户撤销这只助手（走 `revokeAssistant`）：助手从列表里消失，认领的活放回，它负责的步骤和等它的条目退回去，回应照旧是 200，正文是空对象 `{}`。一条接入凭据对应一只助手，又不能补发，没了凭据的助手留在列表里再也连不上，还会占着步骤。允许页接入的助手交出访问凭据或刷新凭据时不一样：只删凭据，助手留在列表里，因为它能重新走允许页接回来。`/oauth/revoke` 对不认识的值也回 200；`revokeAssistant` 抛出有含义的拒绝时退回只删凭据，仍回 200。
- 每人每天的上限用 `rate_limits`，键是 `connect-credential:<用户 id>`，按 UTC 的一天算，不是按用户的时区。计数之前查到名字已被占用、或者请求不合规矩，直接拒掉，不占名额。计数在签发之前，所以两个同时用同一个新名字的请求里后到的那个 409 也占一次名额，签发那一批写入失败也占一次。这两种都不退，第二天（UTC）恢复。撤销不退名额。
- 账号停用时它和别的助手凭据一样回 401，恢复后原来那条接着能用（`authAssistant` 查的是 `users.suspended_at`，哈希没删）。
验证方式：本机自动测试（`test/connect-credential.test.ts`，19 条）。没有在线上验过；没有用真实的独立客户端接过。

**队列和笔记的两个单项读取：旧核心的回答看上去也像成功（core#45、core#46）**
现象（QA 在 `02838b3` 上用本机 Worker 和隔离 D1 实测）：`GET /v1/notes?item_id=A` 回 200 和这个账号的全部笔记，因为不认识的查询参数被直接忽略；客户端只凭 200 取第一篇，会把条目 A 的入口指到别的条目的笔记上。`GET /v1/deep-read-queue/{item_id}` 回 405，在队和不在队分不出来；队列列表又只返回最新的 200 条、不分页，第 201 条在队里却读不到。
现在怎么做：
- `GET /v1/notes` 认 `item_id`：只在这个账号自己的笔记里按 `notes.item_id` 找，不去查条目，所以别人的条目、不存在的 id、还没有笔记的条目都是空列表，不是 404。和 `q` 一起用时两条都要满足（索引和 `LIKE` 两条路都加了条件）。分页、顺序和不带过滤时一样。
- `NoteSummary` 每一篇都带 `item_id`，没有来源条目时是 `null`，不是省略。客户端要核对返回的 `item_id` 就是自己问的那一条；字段不在，说明对面是还不认 `item_id` 的核心，那份列表不能当作这条条目的笔记用。
- 空的 `item_id=` 回 400，不当成「不过滤」：丢了 id 的客户端不会因此拿到全部笔记。
- 笔记在条目删除之后仍然留着它的 `item_id`（笔记自己立得住，没有任何代码清这一列，过期也一样），所以按已经不在的条目也找得到它的笔记。
- `GET /v1/deep-read-queue/{item_id}` 和列表、`PUT` 的回答用的是同一段 `QUEUE_SQL` 加同一个 `queueView`，状态在读的时候算（认领过期就是等精读）。不在本人队列里一律 404，不分「没加过、移出了、别人的、不存在」。它只读：不要拿 `PUT` 来读，`PUT` 会把不在队列里的条目加进去。
- 列表的 200 条上限没有动，也还不在契约的 `x-limits` 里。
没有迁移：`notes_user (user_id, created_at)` 这个索引够用，按条目过滤是在这个账号的笔记里再筛一遍。一个账号的笔记多到这一遍变慢时，才需要 `(user_id, item_id, created_at)` 的索引，那是远程 D1 迁移，要先问。
验证方式：本机自动测试（`test/notes-of-item.test.ts` 5 条、`test/queue-entry.test.ts` 4 条，在 `02838b3` 上 9 条全不过）。没有在线上验过；网页客户端还没有接这两个读取。

**同一时间的几篇笔记：翻页中途换了读法，会重读一篇、漏读一篇（core#45，QA 在 `3fd30497` 上测到）**
现象：`GET /v1/notes?q=…&limit=1` 逐页翻三篇创建时间相同的笔记，第一页从全文索引读，后两页索引读不了、退到 `LIKE`，三页是 A、B、A，C 没出现，末页游标却是 `null`。两条读法都只按 `created_at DESC` 排，时间并列时谁先谁后由数据库自己定，两条正好相反；游标是 OFFSET，只记「跳过几篇」，不记跳过的是哪几篇。`02838b3` 上带 `q` 的两条本来就这样，不是 `item_id` 带进来的。
现在怎么做：笔记列表的三条读法（不带 `q`、全文索引、`LIKE`）都是 `ORDER BY created_at DESC, id`。以后给这张列表再加读法，或者给别的用 OFFSET 翻页的列表加第二条读法，排序都要一直写到主键，不能只写到时间。契约里也写了这个顺序（`listNotes`：最新在先，同一时间按 id）。
没有解决的：OFFSET 游标在翻页期间有新笔记写入时仍然会错位（新的一篇把后面的都往后推一位，下一页会再给一次上一页的最后一篇）。这是这种游标本来的性质，这次没有动游标格式。
验证方式：本机自动测试（`test/notes-same-moment.test.ts` 2 条：带 `item_id` 和不带各一条，每条四种读法；在 `3fd30497` 上 2 条都不过）。索引读不了是测试里让那一句查询抛错模拟的，数据和索引都留着；线上索引多久会读不了一次没有测过。

**抓网页防不住「域名解析到内网」**
Workers 里查不了 DNS，只能按地址的写法拦：非 http/https、内网和回环和链路本地的 IP（含十进制、十六进制写法和 IPv6）、`localhost`、`.local`、`.internal` 等，每次跳转都重查。一个公网域名解析到内网地址这种情况拦不住；不过 Workers 发出的请求本来也到不了账号的内网。

**通知的批次是先删再发**
到点的批次先从库里删掉再发送，发送失败只在当次重试一回。这样保证一条不会说两遍，代价是推送服务连续失败两次时这一批就丢了。

**时区的 21:00 是算出来的**
没有用数据库的时间函数。用户的本地日期和小时用 `Intl.DateTimeFormat` 算，「本地 21:00 是哪个时刻」用猜一次再修正的办法算（`src/time.ts`）。夏令时切换那一小时没有专门测。

**免费档的限制**
每次调用 CPU 时间很短、数据库查询最多 50 次。每分钟的定时任务里，每多照顾一个用户大约要 10 到 20 次查询，所以缺省每分钟只初筛 2 个用户、解读 1 个用户的活。这个数是估的，没有在线上的免费档实测过。
