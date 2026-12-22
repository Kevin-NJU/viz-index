# 图标改动复核（只找bug，不改代码）

本轮改动范围（对照审查，不要扩散到无关模块）：
1. assets/favicon.svg 改为蓝底白柱几何图标；新增 server/build-icon.mjs 用无头浏览器截图生成 favicon-32.png、favicon-180.png、icon.ico（ICO内嵌PNG，16/32/48/256）。
2. server/build-index.mjs 入口页 head 增加两条 icon 链接（带 ?v=2 缓存破坏）。
3. server/server.mjs：
   - /favicon.ico 与 /favicon 改为返回 assets/icon.ico（读不到时回落204）；
   - scanHtml 增加 headClose 位置；新增 injectFavicon，在 servePageWithNav 里给 pages/ 页面 head 注入 id="viz-fav" 的 icon 链接（绝对地址 http://127.0.0.1:4320）。

审查要点：
- ICO 二进制结构是否正确（ICONDIR/ICONDIRENTRY、偏移、PNG内嵌合法性），可用 node 读 assets/icon.ico 校验。
- injectFavicon 的注入位置在各种畸形 HTML（无 head、无 body、head 里有注释/脚本含假 </head>、template 嵌套）下是否安全、幂等（id="viz-fav" 判重）。
- /favicon.ico 路由的方法处理、HEAD 无_body_、读文件失败回落是否合理；是否绕过静态白名单安全模型（它直接读 rootDir/assets/icon.ico，评估路径是否可被请求影响）。
- build-icon.mjs：截图尺寸校验、临时目录清理、spawn 参数注入面（尺寸来自常量数组）、浏览器回落。
- 入口页与子页面 icon 链接在 file:// 双击场景是否破坏探针跳转（可无头 Chrome --dump-dom 验证）。
- 快捷方式 IconLocation 指向 icon.ico 是否有效（只读检查 .lnk）。

输出：把发现写进 review-codex-icon.md，按 高/中/低 分级，附文件与行号；无问题就写「无高/中问题」。不要修改任何代码文件。