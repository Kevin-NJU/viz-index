# viz-index 独立复核报告（只读审查）

审查范围：`server/*.mjs` 全部 7 个文件（2700 行）+ `catalog.json` / `jobs/state.json` / `index.html` / `pages/*` / `thumbs/*`。
本轮只读：未修改任何被审文件；实证检查用到的临时目录与临时服务均在系统临时目录内，已全部清理、无长驻进程。

下文「已验证」= 我实际跑出来的结果；未标注处为代码走读结论。

---

## 高

### H1. `server/build-index.mjs:389,422,476` — 标题原样写进内联 `<script>`，可标签注入（存储型 XSS）

**问题**：`titles[it.id] = it.title`（:389）取的是 catalog 原始标题，`JSON.stringify(titles)`（:422）只转义引号与反斜杠，**不转义 `<` `>` `/`**，随后整段塞进 `<script>${js}</script>`（:476）。`</script>` 一出现，HTML 解析器立刻结束脚本块，后面的内容变成标签。

**已验证**：用 `buildHtml()` 传入 `title = '</script><img src=x onerror=alert(1)>'`，产物里 `</script>` 出现 **2 次**（应为 1 次），`var TITLES={"08-x":"</script><img src=x onerror=alert(1)>"};` 原样落在脚本块里。同一份数据在正文属性里是正确转义的（`data-title="&lt;/script&gt;"`），只有脚本块这一处漏了。

**触发条件**：`ingest.mjs:370` 在页面没有 `<title>`/`<h1>` 时用 `topic` 当标题兜底，而 `topic` 来自 `POST /api/jobs`（`server.mjs:230`），完全由请求方控制；另一条路径是调研产物 HTML 的 `<title>` 被网页内容污染。配合 H2 可以被任意外部网页远程触发。

**最小修法**：:422 改成先转义再序列化，或在写入前把 `titles` 的每个值做 `</` → `<\/` 与 `<!--` → `<\!--` 替换（`JSON.stringify(titles).replace(/</g,'\\u003c')` 即可，改动最小且不影响 JS 语义）。

### H2. `server/server.mjs:228-241,261-262,332-341,378-381` — 全部写接口无来源校验，本机服务可被任意外部网页 CSRF

**问题**：`readJsonBody`（:91-104）只解析 JSON，**不检查 `Content-Type`，也没有任何 `Origin`/`Referer` 校验**；`/api/zip` 是 GET。服务虽然只监听 127.0.0.1，但浏览器允许任何站点向 127.0.0.1 发简单请求。

**已验证**：对临时实例发 `POST /api/jobs`，`Content-Type: text/plain`，body 是 JSON → **200**，任务被真实写入队列（`id: 20261219-102326-csrf-topic-test`）。`text/plain` 属简单请求，不触发预检，跨站可直接发出。

**为什么是问题**：入队的任务会由 `worker.mjs:336-343` 以 `qodercn -p <prompt> --permission-mode bypass_permissions` 拉起——即攻击者选定的 topic 进入一个**关闭权限确认的自主代理**；同时 `POST /api/thumbs/refresh {"all":true}` 会把全部页面重截一遍（每页多次调 playwright-cli，单次超时 180 秒），`GET /api/zip` 每次把整目录读进内存重新打包（本次约 0.96 MB），二者都无频率限制，可被外部页面反复触发做本机资源耗尽。

**最小修法**：在 `handler()` 里对所有 `/api/` 请求校验 `req.headers.origin`，非 `http://127.0.0.1:<port>` 一律 403；并要求 `content-type` 以 `application/json` 开头才接受 body。

---

## 中

### M1. `server/worker.mjs:173-175,197-210` — `shell:true` 兜底分支不转义 `%`，topic 会被 cmd.exe 做变量展开

**问题**：`quoteForShell` 只把换行换成空格、把 `"` 换成 `'`，**没有处理 `%`**。一旦落到 `shell:true`（:198 或 :206），Node 会拼成 `cmd.exe /d /s /c "..."`，`%VAR%` 在双引号内照样展开。

**已验证**：
- `resolveSpawn('qodercn', …)` 在本机走的是安全路径：`note=shim->node (qodercn.CMD)`、`shell=false`、**参数数组 7 个元素**，prompt 作为一个 argv 元素传入，引号/换行/`` ` ``/`$( )`/`&` 都不会被 shell 解释。
- 强制走兜底分支时：topic 里的 `%COMPUTERNAME%` 被展开成 `MYVIVOBOOK`；当环境变量的值含 `" & … & "` 时，**确实多执行了一条命令**（`PWNED_VAR` 被打印、`"B"` 报 not recognized）。topic 里的 `&`、`|`、`>` 在双引号内是安全的，`"` 也已被替换，所以单靠 topic 无法逃逸——**必须有一个值里带 `&` 的环境变量**才构成命令执行。

**触发条件**：`readShimTarget` 返回 null 就落到兜底。已验证 `C:\Users\28960\.qoder-cn\entry\qodercn.cmd`（在 PATH 上）通篇没有 `.js/.cjs/.mjs` 引用，对它 `resolveSpawn` 直接返回 `shell-fallback`；现在只是因为 npm 那个 shim 在 PATH 更靠前才没踩到。shim 换形态、`VIZ_QODER_CMD` 指向 PATH 上找不到的名字、或服务由计划任务等不同 PATH 环境拉起，都会切到这条分支。

**最小修法**：把 :197-210 的两个兜底改成 `shell:false` + `cmd: resolved`（`.cmd` 由 Node 直接 spawn，不经 cmd 字符串拼接）；实在要保留兜底，就对每个参数做 `%` → `%%`? 无效（cmd 无 `%%` 转义），应改为用 `spawn('cmd.exe', ['/d','/s','/c', resolved, ...cliArgs])` 的数组形式让 Node 负责引号。

### M2. `server/worker.mjs:62-68`、`server/ingest.mjs:62-67` — Windows 下 rename 会被占用句柄打断，且无重试；失败后任务永久卡在 `running`

**问题**：两处原子写都是「写 tmp + `fsp.rename`」，**没有重试**（`ingest.mjs:66` 的注释「Windows 下 rename 会覆盖同名文件」只在无占用时成立）。`build-index.mjs:494-503` 反而写了 3 次重试。

**已验证**：目标文件被任意句柄打开时，`fs.rename` 覆盖 **EPERM**，连试 5 次（间隔 120 ms）**全部 EPERM**；无占用时基线正常。占用方可以是本服务自己的 `/api/jobs`（前端每 5 秒轮询）、`/api/health`，也可以是编辑器、杀软、Windows 索引服务。

**为什么是问题**：`runJob` 的失败收尾里 `await finishJob(...)`（`worker.mjs:474`）抛出后，会被 `tick` 的内层 catch 接住（:507-514），而那里的补救 `finishJob` 又带 `.catch(() => {})`——两次写状态都失败就**静默吞掉**，任务在 `state.json` 里永远停在 `running`，队列却继续往下跑（`busy` 已在 finally 复位）。只有重启才会被标成 failed。`enqueueJob` 同样会直接把 EPERM 抛成 500。catalog 侧则是页面已复制、目录写失败，产出孤儿 `pages/*.html` 且 `index.html` 不更新。

**最小修法**：把 `writeState` / `writeJsonAtomic` 的 rename 包成与 `writeIndex` 相同的 3~5 次重试（每次 100~150 ms）；并在 `tick` 的兜底 `finishJob` 失败时 `console.error` 出来，别静默。

### M3. `server/worker.mjs:51-60`、`server/ingest.mjs:50-60` — 读失败一律吞掉并返回空对象，下一次写入即清空历史

**问题**：两个 `read*` 都是 `try { … } catch { return {…空…} }`，把「文件不存在」和「读失败/解析失败」当成同一件事。调用方紧接着就在 `mutateState` / `withCatalogLock` 里写回。

**已验证**：`jobs/state.json` 写成 `{ this is corrupt json` → `readState` 返回 `{"jobs":[]}`；`catalog.json` 写成 `{ corrupt` → `readCatalog` 返回 `{"generatedAt":null,"port":4320,"items":[]}`。真发生的话，`ingestRun:428-438` 会用「只有新条目」的目录覆盖掉原有 7 条，`enqueueJob` 会清空全部任务历史。

**触发条件**：文件被短暂锁住（EPERM/EACCES）、被外部改坏、或磁盘异常。

**最小修法**：`catch` 里区分 `ENOENT`（返回空）与其它错误（抛出），让 `mutateState`/`withCatalogLock` 直接失败而不是覆盖。

### M4. `server/worker.mjs:384-415` — 子进程无超时，队列会被永久占住

**问题**：`spawn` 之后只等 `close`，没有任何超时或看门狗；`SCAN_INTERVAL_MS` 扫到 `busy` 就直接 return（:484）。

**为什么是问题**：并发固定为 1，`qodercn` 一旦挂死（网络卡住、CLI 自身死锁、被外部挂起），这个槽位就永久不可用，后续所有排队任务再也不会被取走，页面只会一直显示「排队中」。

**最小修法**：给 `spawn` 加超时（如 30~60 分钟）定时器，到点 `proc.kill()` 并按失败收尾；`stop()`（:533-546）已有 kill 逻辑可复用。

### M5. `server/server.mjs:73-89` — 超大请求体把连接掐掉，客户端拿不到 413

**问题**：`readBody` 超限时 `reject` 之后立刻 `req.destroy()`，但 `destroy` 会连带销毁 socket，随后 `handler` 才去写 413 响应，已经发不出去。

**已验证**：向临时实例 POST 2 MB body → 客户端得到 `fetch failed / ECONNRESET`，**没有收到 413**。

**最小修法**：改成 `res.writeHead(413, …)` + `res.end()` 后再 `req.destroy()`（或用 `req.pause()` + `req.resume()` 丢弃剩余数据），保证状态码先落地。

### M6. `server/shot.mjs:164-167,263,271-273` — 失败路径上浏览器会话与临时目录会泄漏

**问题**：`cli` 超时时只 `child.kill()`（:165），杀掉的是 bash/wrapper，**playwright-cli 自己拉起的浏览器会话是另一棵进程树，不受影响**；`finally` 里的 `close`（:272）被 `.catch(() => {})` 吞掉，而且 `cli` 自身超时是 180 秒，close 卡住会让 `finally` 阻塞 180 秒后照样失败。临时目录只重试 5×250 ms（:276-283），浏览器还占着句柄就删不掉，之后静默放弃。

**为什么是问题**：`ingest.mjs:401-409` 与 `server.mjs:294-302` 都会吞掉 `makeThumb` 的异常，所以泄漏不会暴露成任何错误，只会在本机越积越多（每次重截全量都会再泄漏一批）。

**最小修法**：超时分支改成杀进程树（Windows 用 `taskkill /pid <pid> /T /F`，或 spawn 时加 `detached` + `process.kill(-pid)`）；`close` 失败时 `console.warn` 出来而不是静默。

### M7. `server/build-index.mjs:491` — 同进程并发 `writeIndex` 抢同一个临时文件名，入口页静默不更新

**问题**：临时文件名只有 `.index.html.${process.pid}.tmp`，**没有随机后缀**（对比 `writeState` / `writeJsonAtomic` 都带 `Date.now()+random`）。同进程里两个 `writeIndex` 会写同一个 tmp，第一个 rename 成功后第二个必然 ENOENT。

**已验证**：同进程并发调 3 次 `writeIndex` → `['fulfilled', 'rejected:ENOENT', 'rejected:ENOENT']`。

**为什么是问题**：`ingest.mjs:444-449`（标注「不算入库失败」）与 `server.mjs:252-259` 都把异常吞成 warning。并发点真实存在：`/api/thumbs/refresh` 连点两次、或刷新期间正好有任务入库。结果是目录已写、页面已复制，但 `index.html` 停留在旧版本，新页面不显示。

**最小修法**：:491 的文件名加上 `Date.now()` 与随机串即可。

---

## 低

### L1. `server/ingest.mjs:399-409` — 截图失败仍把不存在的缩略图写进 catalog

`wantThumb` 先赋值给 `thumbRel`（:400），`makeThumb` 抛错时只在 :407 打 warning，`thumbRel` 保持不变，随后条目照样入库。结果 catalog 的 `thumb` 指向一个从未生成的文件，入口页出现裂图。修法：失败时把 `thumb` 置空串，`build-index.mjs:73` 已有 `it.thumb || ''` 兜底。

### L2. `server/server.mjs:136-181` — 静态服务把 `runs/`、`jobs/` 全量对外，与 zip 的排除策略不一致

**已验证**：临时实例上 `/runs/r1/research/note.md`、`/jobs/state.json`、`/jobs/x.log` 全部 200。`zip.mjs:11-19` 明确把这两个目录列为默认排除，说明它们被当作私有内容。修法：在 `serveStatic` 里复用 `zip.mjs` 的 `DEFAULT_EXCLUDE` 做前缀拒绝。

### L3. `server/shot.mjs:227-232` — `mkdtempSync` 在 `try` 之外，临时端口会泄漏

`const { port, close } = await startStaticServer(root)` 之后、`try` 之前还有 `mkdtempSync` 与 session 名构造。这两行任一抛错（临时目录不可写、TEMP 满），`close()` 永远不会被调用，临时静态服务在本进程生命周期内一直占着端口。修法：把这两行挪进 `try`，或用 `let close` + 外层 `try/finally` 兜住。

### L4. `server/ingest.mjs:188-197,326` — 中文标题的 slug 恒为空，id 退化成 `NN-topic-N`

**已验证**：`slugify('中文标题') === ''`、`slugify('日本語テスト') === ''`（:191 把所有非 ASCII 替换成空格）。:326 的兜底是 `topic-${seq}`，于是 id 形如 `08-topic-8`，序号出现两次、文件名不再标识内容。id 唯一性不受影响（序号部分仍递增），但可读性与可追溯性丢失。修法：兜底改用 `jobId` 的时间戳段，或给 slugify 加一个拼音/哈希兜底。

### L5. `server/zip.mjs:86-172` — 无 ZIP64，超 4 GiB 直接抛错

单个文件或累计超过 4 GiB 时 `writeUInt32LE` 会抛 `ERR_OUT_OF_RANGE`，`/api/zip` 变成 500 JSON。好处是**不会写出损坏结构**（抛错而非静默截断），所以「不写坏结构」这一条成立；只是失败方式不友好，且整包在内存里 `Buffer.concat`，体积上去后有 OOM 风险。修法：入口先累加 `stat.size`，超阈值直接 413/500 说明原因。

### L6. `server/server.mjs:332-341` — `/api/zip` 每次请求全量重打包且无频率限制

没有 ETag、没有 `If-Modified-Since`、没有并发/频率上限。配合 H2，任意外部页面可以反复触发，把整目录读进内存并 deflate。修法：加 1 秒级的时间窗缓存，或对 `/api/zip` 做最小间隔限流。

---

## 逐条结论（8 条硬要求）

1. **命令注入与参数安全 — 部分不通过**。默认路径安全（已验证 `shell=false` + 参数数组）；长度上限 2~200（`server.mjs:231-238`）通过；`buildPrompt`（`worker.mjs:220-231`）把换行折叠为空格。**不通过点见 M1**：兜底分支 `shell:true` 且不转义 `%`。
2. **队列与状态 — 部分不通过**。并发固定 1（`worker.mjs:291,484`）通过；重启后 running→failed 且不重跑（`:299-312`）通过；子进程异常退出（`:425-436`）、找不到产物（`:455-463`）、ingest 抛错（`:473-480`）都落 failed 带原因，通过；worker 异常不拖垮 HTTP（`:519-523` + `server.mjs:461-466`）通过。**不通过点见 M2、M3、M4**。
3. **ingest 正确性 — 通过**（L1、L4 为附带缺陷）。**已验证**：多页产物一次入库得到 `08-alpha / 09-beta / 10-alpha`，序号不撞；两个 `ingestRun` 并发得到 `11-alpha / 12-alpha`，catalog 无重复 id、磁盘无覆盖；`slugify` 输出只含 `[a-z0-9-]`（`../../etc/passwd` → `etc-passwd`）；`extractTitle` 对 6 组假标题用例全部正确回落 h1 或兜底；`detectNeedsJs` 对现存 7 页全部判对（`03-agent-usage` 去掉脚本后正文只剩 18 个字符、且用 `innerHTML` 渲染 → `true` 正确；其余 6 页有内联 SVG → `false` 正确）；catalog 读-改-写在 `withCatalogLock` 内串行 + 原子写；`copyFile` 失败即抛错，不会产生半截文件；缩略图扩展名以 `makeThumb` 实际返回的 `outRel` 为准并回写 catalog（`server.mjs:311-326`）。
4. **HTTP 边界 — 部分不通过**。**已验证**：裸 socket 发 `/../X`、`/%2e%2e/X`、`/..%2fX`、`/%2e%2e%2fX`、`/pages/../../X`、`/pages/%2e%2e/%2e%2e/X`、`/C:/Windows/win.ini`、UNC、`//X`、`/....//X`、`/%252e%252e/X` 共 11 种**全部 404**，无穿越；坏 JSON / 缺字段 / 主题过短 / 主题 201 字符 → 400；`/api/thumbs/refresh` 未知 id → **404**、缺 id → 400；错误方法 → 405；`server.listen(port,'127.0.0.1')`（:436）；EADDRINUSE 有中文提示并 `exit(1)`（:427-434）。**不通过点见 M5**（超大请求体拿不到 413）与 H2（无来源校验）。
5. **前端安全与可用性 — 部分不通过**。**已验证**：`esc`（`build-index.mjs:20-24`）覆盖 `& < > "`，全文件属性一律双引号，无单引号属性，**无属性逃逸**（恶意标题在正文里正确渲染成 `data-title="&lt;/script&gt;"`）；`index.html` 无任何外链（外部 http(s) 引用 0 条）；删掉全部 `<script>` 后 7 张卡片、21 个标签、1 条任务快照全部保留；多词搜索是 AND（`:247` `toks.every`）；无结果有 `#empty` 提示；服务不可用有 `#offline` 降级而非整页报错。**不通过点见 H1**（脚本块内注入）。
6. **zip — 通过**。**已验证**：内存打包得到 22 个条目，本地头与中央目录头**全部带 `0x0800`（bit 11）**，无一条遗漏；`runs/ jobs/ server/ verify/ node_modules/` 在包内**一条都没有**；只写文件条目、不写目录条目，空目录是「不出现」而非写坏结构；大文件见 L5（抛错不写坏）。中文文件名按 `Buffer.from(rel,'utf8')` 写入，无乱码。
7. **shot — 部分不通过**。临时端口用 `listen(0)` 取随机口并在 `finally` 里 `close()`（含 `closeAllConnections`）；截图产物不存在或为 0 字节都会抛错（:266-268），不会返回假路径；`safeJoin` 拦截越界。**不通过点见 M6、L3**。
8. **Windows 特有 — 部分不通过**。全仓 `path.sep` / `path.resolve` / `path.relative` 使用正确；`.cmd`→`.cjs` 入口解析正确（已验证解析出 `qodercn-npm-dispatcher.cjs`）；rename 覆盖已存在文件在无占用时成立。**不通过点见 M2**（有占用时 EPERM 且无重试）、M1（兜底仍走 cmd 字符串）、M7（tmp 名无随机串）。

---

## 总结

高危 2 条、中危 7 条、低危 6 条。
