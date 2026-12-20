# 导航、双击打开与应用窗口启动器复核

**结论：不通过。**普通A→B→A的来路已修复，双击在线跳转和离线显示均通过常规场景。HTML扫描仍能吞掉导航，「上一级」仍可沿成环的目录父链往返，双击探针也会把无关脚本当成服务。

## 核验表

| 项目 | 判定 | 文件与证据 |
| --- | --- | --- |
| 1①扫描偏移与真实标签 | **不通过** | `server/server.mjs:297–374`。无头Chrome实测，含`İ`的前置注释、注释内标签、带引号的普通属性和脚本内普通`<body>`、`</head>`均能正确跳过。但`tagNameAt`去掉了闭标签的斜杠，`name === '/head'`永远无法成立。省略显式body的样例将导航插在doctype之后、head之前。title中的`<body>`、template内的标签，以及脚本字符串里的`</script-x><body>`都能让Chrome拿不到导航节点。 |
| 1②重复标签不死循环 | **通过** | `server/server.mjs:335–367`。重复`<body>`、`</head>`的临时HTTP样例正常返回，Chrome找到导航。各分支均越过本轮的`<`或结束扫描。 |
| 1③普通往返与上一级 | **不通过** | `server/server.mjs:248–260,268–293`。Chrome普通A→B→A后，「上一级」确实指向B。点到B后栈只剩B，再点回入口。若catalog中P、Q互为父页，清栈后仍回退到静态父链，Chrome实测连续点击P→Q→P→Q。入口使用`/`时也仍丢失来路，见低风险项。 |
| 1④上一级路径白名单 | **通过** | `server/server.mjs:223,248–260,268–271,290–292`。静态和动态两处均限制为`/index.html`及单层安全文件名的`/pages/*.html`。用原内联脚本验证点开头、嵌套、空格、站外地址、其他扩展名均保留原静态链接，合法路径可写入。 |
| 1⑤两个长记号 | **通过** | `server/server.mjs:218–220,378–389`。临时HTTP验证单独出现任一个仍注入，完整已注入文档字节不变。两串一起出现在惰性正文时仍可误判，见低风险项。 |
| 1⑥按请求扩展名注入 | **通过** | `server/server.mjs:440–451,488–501`。实际分支使用请求解码得到的`rel`，以原文件的同目录`.htm`、`.md`硬链接请求验证响应正文均未注入。同目录符号链接创建返回`EPERM`，其`realpath`分支按代码核对。 |
| 1⑦禁用JS时两按钮可用 | **通过** | `server/server.mjs:268–278`。对成功注入的样例，Chrome禁用JS后实际点击「上一级」到静态父页、点击「主页」到`/index.html`。漏注入的样例见1①。 |
| 1⑧绝对地址与base | **通过** | `server/server.mjs:268–277,290–292`。静态和动态地址均带固定协议、主机及服务端口，Chrome用站外`<base href>`的样例点击两按钮仍到临时服务。 |
| 2①file在线跳转 | **不通过** | `server/build-index.mjs:823–833`。Chrome从临时`file://`入口成功跳到真实临时服务，但同一端口改为返回一份无关的200 JavaScript后也跳转。第830行的`onload=go`绕过了服务回调。 |
| 2②file不可达或超时 | **通过** | `server/build-index.mjs:825–833,847–862`，`index.html:162–174`。空端口和探针延迟2.1秒两种Chrome样例均留在file页，离线条可见，打包、重截和开始调研均禁用。 |
| 2③HTTP下探针无副作用 | **通过** | `server/build-index.mjs:820–835`。Chrome加载HTTP入口时，`window.__vizPing`未定义，请求日志没有新增`/api/ping.js`访问，也没有探针跳转。 |
| 2④探针内容及鉴权 | **通过** | `server/server.mjs:906–920`。临时HTTP实测无鉴权GET返回固定回调脚本，HEAD为200且正文0字节，POST为405。固定脚本不读取或返回目录、任务、配置等业务数据，能观察到的只有探针可达。 |
| 3①命令与路径引号 | **通过** | `start-app.vbs:9–12,17–18,27–32`。源码中浏览器可执行文件与profile路径均有成对双引号，服务命令的相对路径由`CurrentDirectory`定位。只读读取开始菜单快捷方式，目标为`wscript.exe`，参数是带引号的当前项目`start-app.vbs`全路径。 |
| 3②无候选浏览器时回退 | **通过** | `start-app.vbs:27–32,41–49,55–85`。候选和注册表都没命中时，普通模式将HTTP URL交给`WScript.Shell.Run`，由Windows的URL关联处理。此项为源码判定，未实际触发关联。 |
| 3③dryrun/nobrowser不打开浏览器 | **通过** | `start-app.vbs:14–25,34–50`。dryrun在浏览器调用前退出，nobrowser跳过浏览器调用。两模式均先探活，服务未就绪时均可启动Node。 |
| 3④纯ASCII | **通过** | `start-app.vbs:1–122`。逐字节读取，超过127的字节为0。 |
| 3⑤除失败提示外无额外弹窗 | **不通过** | `start-app.vbs:3,34–38`。脚本用`wscript`运行时，dryrun的三次`WScript.Echo`各显示一个消息框，服务已就绪也会显示。正常启动服务的`Run`窗口参数为0（`start-app.vbs:17–22`）。 |
| 3⑥profile与项目目录 | **不通过** | `start-app.vbs:9–18,27–29`。浏览器profile确实指向`%LOCALAPPDATA%\VizIndexApp`。按整个启动流程核对，冷启动会启动worker。worker启动阶段写队列状态并重建入口（`server/server.mjs:999–1005`、`server/worker.mjs:122–128,527–546`、`server/build-index.mjs:890–892,920–924`），所以冷启动可能写入项目目录，dryrun也会触发这一流程。 |
| 4①截图服务不注入 | **通过** | `server/shot.mjs:97,221–248,494–495`。调用真实截图静态服务的短时入口，返回目标HTML与源文件一致。 |
| 4②读取API | **通过** | `server/server.mjs:508–546,923–937,948–950`。临时HTTP实测health、catalog、jobs均为200且结构符合预期，未知API为404。 |
| 4③静态白名单 | **通过** | `server/server.mjs:163–176,407–491`。临时HTTP验证正常公开页可访问，catalog直链、jobs状态文件、私有根文件、pages点文件均为404。 |
| 4④写接口校验 | **通过** | `server/server.mjs:109–152,931–943`。临时HTTP实测jobs POST缺客户端头为403、外部Origin为403、错误媒体类型为415、坏JSON为400，重截POST缺头为403。 |
| 4⑤入口页无JS时正文完整 | **通过** | `server/build-index.mjs:793–803,838–882`，`index.html:155–188`。Chrome禁用JS后仍能读取入口标题、8张卡片、25个标签按钮、任务快照及noscript说明。 |

## 遗留问题

### 高

无。本轮所测的写接口拒绝分支和静态目录限制均有效，探针正文为与数据无关的固定脚本。

### 中

- **扫描仍会把导航插进不可见内容。**`</head>`分支不可达。扫描只把script/style当成整块处理，且`findCloseTag`使用单词边界，误把`</script-x>`当成闭合候选。Chrome已复现title被混入导航源码，以及script、template样例没有导航节点。证据见`server/server.mjs:313–374`。
- **目录父链成环仍会无限往返。**清空来路对普通正文往返有效，但静态父页只排除同页。用两个合法页面配置互为父页即可复现；当前catalog未发现父字段。证据见`server/server.mjs:248–260,282–293`。
- **双击探针可误跳。**即使返回的JavaScript没有调用`__vizPing`，加载成功也会跳到占用该端口的服务，离开本地离线页。启动器的探活同样只看HTTP 200，且未验证响应属于当前项目。证据见`server/build-index.mjs:823–833`和`start-app.vbs:99–121`。

### 低

- **根入口的来路仍丢失。**双击和启动器都打开`/`，入口原样把`/`写进栈。进入有catalog父页的子页后，Chrome实测「上一级」指向catalog父页。证据见`server/build-index.mjs:826,882`、`start-app.vbs:11,29`和`server/server.mjs:285–292`。
- **两个记号可同时出现在正文。**临时HTTP实测，把两串放在同一个`script type="text/plain"`里，响应跳过注入。仅单串出现的用例全部通过。证据见`server/server.mjs:220,386–389`。
- **WSH诊断模式会弹窗，也可能启动服务。**命令使用`wscript`时，即使健康检查通过，dryrun仍有三次Echo；如果服务未就绪，检查分支先启动Node，其冷启动会写状态及入口文件。证据见`start-app.vbs:3,17–25,34–38`、`server/worker.mjs:122–128,527–546`。

验证范围：临时目录、随机回环端口、原请求处理函数、独立截图静态服务、Node VM和无头Chrome。启动器核验基于源码、原始字节及快捷方式属性；临时模拟用的`cscript`在加载设置时被系统拒绝。未操作4320服务，未启动worker、qodercn或可见浏览器。工作目录仅新增本报告。

**总结：普通往返、离线显示和API回归已通过，扫描漏注入、静态父链成环和探针误跳仍挡住验收。**
