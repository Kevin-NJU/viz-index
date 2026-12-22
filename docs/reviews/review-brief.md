# 独立复核任务书（只读审查）

你是独立复核方，本轮只做代码审查与只读检查。**只允许创建你被指定的报告文件，不要创建或修改任何其它文件。**

## 被审对象
本机「调研可视化总入口」系统，Node 内置模块实现，无第三方依赖，根目录即本文件所在目录：

- `server/server.mjs`：HTTP 服务（127.0.0.1:4320），静态文件 + `/api/health`、`/api/catalog`、`/api/jobs`、`POST /api/jobs`、`POST /api/thumbs/refresh`、`GET /api/zip`；启动时拉起 worker。
- `server/worker.mjs`：队列（并发固定 1），spawn 无头 Qoder CLI（`qodercn -p <prompt> --permission-mode bypass_permissions -w <runDir>`）跑 `web-research-viz` 技能，日志写 `jobs/<id>.log`，完成后调 `ingestRun`。
- `server/ingest.mjs`：把 `runDir` 下的 HTML 产物复制进 `pages/`、截缩略图、抽关键词、写 `catalog.json`（原子写 + 锁）、重建 `index.html`。
- `server/shot.mjs`：自起临时静态服务 + 无头 playwright 截图。
- `server/keywords.mjs`：页面关键词抽取。
- `server/build-index.mjs`：`catalog.json` + `jobs/state.json` → 静态 `index.html`（零外链、预渲染；搜索与筛选是 JS 增强）。
- `server/zip.mjs`：手写最小 ZIP。
- `catalog.json`、`jobs/state.json`、`index.html` 是数据与产物。

## 必须逐条判断的硬要求（每条给出 通过/不通过 + 证据 文件:行号）
1. **命令注入与参数安全**：用户提交的 topic 会进入 spawn 的参数与 prompt 文本。确认走参数数组而非字符串拼接 shell；确认 topic 里的引号、换行、反引号、`$( )`、`&` 不会导致额外命令执行；确认 topic 长度有上限。
2. **队列与状态**：并发固定为 1；状态文件每次变更原子写；服务重启后残留 running 被标记 failed 且不会自动重跑；子进程异常退出、找不到产物、ingest 抛错都会落到 failed 并带原因；worker 异常不会让 HTTP 服务崩溃。
3. **ingest 正确性**：id 序号计算不会与已有项冲突；slug 只含 `[a-z0-9-]`；catalog 读-改-写串行且原子；复制后文件大小一致；缩略图扩展名与实际产物一致并回写 catalog；title/desc 提取有兜底，不会把「渲染自检」之类的假标题当标题；needsJs 判定与页面实际一致。
4. **HTTP 边界**：请求体 JSON 解析失败、超大请求体、缺字段都有明确处理；目录穿越（含 `%2e%2e`、`..%2f`、绝对路径、盘符路径）被拒；端口占用有中文提示并退出；只监听 127.0.0.1；`/api/thumbs/refresh` 对不存在的 id 返回 404。
5. **前端安全与可用性**：catalog 的 title/desc/tags/keywords 写入 HTML 与 `data-*` 属性时是否正确转义（引号、`<`、`>`、`&`），是否存在属性逃逸或标签注入；生成的页面无任何外链；删掉全部 `<script>` 后所有卡片、标签、任务快照仍可见；多词搜索是 AND；无结果有提示；服务不可用时有降级提示而不是整页报错。
6. **zip**：中文文件名按 UTF-8 写入且设置通用位标志 bit 11；默认排除 `runs/`、`jobs/`、`server/`、`verify/`、`node_modules/`；空目录与大文件不会写坏结构。
7. **shot**：临时端口与临时文件会被清理；playwright 浏览器进程不会泄漏；截图失败会抛错而不是返回假路径。
8. **Windows 特有**：路径分隔符与大小写、`.cmd`/`.cjs` 调用方式、rename 覆盖已存在文件、文件被占用时的重试。

## 输出格式
按「高 / 中 / 低」分组列出真实问题，每条写：文件:行号、问题、为什么是问题（触发条件）、最小修法。没有问题的条目请明确写「通过」并给一句依据。不要写通用建议、不要写风格意见、不要复述代码。最后给一行总结：高危 N 条、中危 N 条、低危 N 条。
