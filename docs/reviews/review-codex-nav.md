# 子页面导航与启动器独立复核

## 核验表

| 项目 | 结论 | 文件与证据 |
| --- | --- | --- |
| 1. 注入范围和去重 | **不通过** | `server/server.mjs:394–406`使用`/\.html?$/i`，临时`pages/old.htm`收到导航。并行读取确认根`index.html`、`assets/a.html`、`thumbs/a.html`和`pages/a.md`响应原样返回。`server/server.mjs:218,283–287`命中精确的`data-viz-nav="1"`字串即跳过注入，临时标记页字节一致。 |
| 2. 禁用JS后导航 | **不通过** | `server/server.mjs:239–250,263–264,394–402`输出普通锚点。无头Chrome禁用JS后，单层测试页可点「上一级」到catalog指定的父页，再点「主页」到根首页。嵌套测试页`/pages/nested/a.html`的两个兜底链接均解析成`/pages/index.html`。含外部`<base href>`的测试页也会把静态链接解析到站外。 |
| 3. 上一级增强及直开兜底 | **不通过** | `server/server.mjs:266–270`从`window.name`读出旧路径，通过单层`/pages/*.html`检查后直接改写锚点。无头Chrome中，新标签页直开走catalog父链，但在同一标签页打开A后直接打开B，即使B的`document.referrer`为空，B仍把A设为上一级。实际点链接从A到B再返回A，A的上一级又被改成B。常规测试路径没有生成`about:blank`。站外目标见第5项。 |
| 4. 主页重置 | **通过** | `server/build-index.mjs:865–867`在`</body>`之前覆盖`window.name`，现有产物也已包含该脚本（`index.html:387–388`）。无头Chrome实测`/`和`/index.html`分别写入`vizprev=/`和`vizprev=/index.html`，访问首页后再进子页会恢复catalog静态父链。 |
| 5. 结构、安全、CSP与异常 | **不通过** | `server/server.mjs:246–250,263–270`生成站内形式的路径，Chrome却把带外部`<base href>`的测试页中两个锚点都解析到外域，连脚本设置的`/pages/a.html`也一样。`server/server.mjs:286–287`的正则还会误认注释或在带引号属性中的`>`处截断。普通页在`server/server.mjs:295–296`的CSP下可点击导航，脚本由`try/catch`包裹，本轮启用JS的样例未捕获到页面异常。 |
| 6. catalog失败与并发 | **通过** | `server/server.mjs:222–235,239–250,283–285`在读取或解析抛错时返回空列表，父链回退`../index.html`。临时目录验证了删除catalog和写入无效JSON两种情况。同一份正常catalog下，并发发起80次请求，两个页面各自返回预期的父链接，无串链。 |
| 7. VBS与端口冲突 | **不通过（双击验收未完成）** | `start-server.vbs:1–10`逐字节确认纯ASCII，注释均为英文。第6–10行创建Shell、切换到脚本目录，再以窗口样式`0`异步运行Node。尝试用临时副本和无界面的`cscript.exe`验证，Windows Script Host在初始化阶段返回「拒绝访问」，所以无窗口双击行为仅有源码证据。另在隔离的临时占用端口实跑`server.mjs`，进程以退出码1退出，未进入worker启动（`server/server.mjs:878–892`）。 |

## 发现的问题

### 高

无。已复现的影响是导航误跳或页面渲染异常。普通页面仍带沙箱响应头，本轮未观察到权限提升。

### 中

- **两个按钮可指向站外。**子页现有的`<base href>`会改变相对链接与以单个斜杠开头的链接的解析来源。Chrome在隔离样例中确认两枚锚点的实际目标主机均为外域，禁用JS后静态链接仍受影响。相关代码在`server/server.mjs:263–269,295–296`。
- **旧页面会冒充本次来路。**A打开后，在同一标签页直开有独立catalog父页的B，B把「上一级」改成A。A→B→点上一级回A之后，再点会回B，两个页面循环。相关代码在`server/server.mjs:266–269`。
- **注入点可破坏合法HTML。**临时页的`<body data-original="a > b">`被插进引号内，Chrome中原属性值改变且导航消失。头部注释含`<body>`时，原注释尾巴`-->`会显示成正文。省略显式`<body>`的页面则把导航插在doctype之前，Chrome进入怪异模式。相关代码在`server/server.mjs:286–287`。

### 低

- **扩展名和嵌套路径的处理与范围不一致。**`.htm`也会注入。服务器对嵌套HTML执行注入，但固定的`../index.html`会指错目录，父链只取basename也无法保留父页面的目录，增强逻辑同样只识别单层路径。正常入库固定生成单层文件，当前目录的8个HTML也都是单层。相关代码在`server/server.mjs:239–250,263–269,394–402`及`server/ingest.mjs:676–682`。
- **去重按字串判断。**注释或脚本字符串中出现`data-viz-nav="1"`就能让正常页跳过导航，等价的单引号属性则不会命中。相关代码在`server/server.mjs:218,283–287`。

验证使用临时目录、原静态处理函数与无头Chrome拦截响应。站外目标仅检查解析后的地址。端口冲突使用临时端口，4320服务未操作，未调用Qoder。

**结论：7项中2项通过、4项有可复现问题，VBS剩余双击验收。**
