# 图标改动复核

## 高

无高危问题。

## 中

- **省略`head`和`body`标签的页面可能被切换到怪异模式。** `server/server.mjs:450–452`在找不到`</head>`和`<body>`时将图标插到第0个字符。用开头为`<!doctype html><title>Example</title><p>Example</p>`的样本验证，输出确实把图标放到了DOCTYPE之前。这会让浏览器忽略原有DOCTYPE，影响整页布局。只有`<body>`、没有显式`head`的样本则把图标插到了正文里。
- **图标别名跳过静态文件的真实路径白名单。** `server/server.mjs:980–988`直接读取固定的`assets/icon.ico`，没有复用`server/server.mjs:519–571`的真实路径检查。请求参数无法改变读取路径，当前工作区的图标也是普通文件。若部署中的`assets`或`icon.ico`经本地符号链接或目录联接指向白名单外，别名路由仍会返回目标文件内容。此项为静态审查结论。

## 低

- **图标判重会漏加或重复添加。** `server/server.mjs:444–449`、`server/server.mjs:468`只搜索整页里的字面串`id="viz-fav"`。已验证注释中出现该字符串会阻止注入，使用单引号的同名图标会产生重复ID，已有普通`rel="icon"`的页面也会被追加入口图标。服务端生成的双引号标记再次进入同一路径时可以阻止重复注入。
- **图标路由接受非读取方法。** `server/server.mjs:980–993`在通用方法判断之前匹配两个别名。用实际处理函数验证，`POST`和`OPTIONS`都返回`200`和完整ICO。`HEAD`返回与`GET`相同的长度且无响应体，读文件失败时回落到空`204`。
- **Chrome存在但截图失败时，脚本不会尝试Edge。** `server/build-icon.mjs:16–29`、`server/build-icon.mjs:66–85`只选择第一个存在的浏览器。启动失败、超时或产物尺寸不符都会中止构建，即使后面的浏览器可用。

## 验证记录

- **ICO及PNG**　Node校验`assets/icon.ico`的ICONDIR、四个ICONDIRENTRY、帧长度和连续偏移，四帧尺寸分别为16、32、48、256，偏移分别为70、700、1878、3783。每帧的PNG块CRC、尺寸和压缩数据均通过检查。独立32像素PNG与ICO对应帧一致，180像素PNG也通过检查。生成逻辑位于`server/build-icon.mjs:32–49`、`server/build-icon.mjs:81–94`。
- **HTML注入**　在内存中运行实际处理函数，确认有`</head>`但没有显式`body`时仍能在`</head>`前插入。普通注释、脚本字符串中的假`</head>`和两层嵌套`template`均通过位置检查。扫描逻辑位于`server/server.mjs:343–432`。
- **构建脚本**　尺寸来自固定数组，`spawnSync`用独立参数数组且未启用shell。截图写盘前校验PNG签名和宽高，常规异常路径由`finally`清理临时目录。见`server/build-icon.mjs:13`、`server/build-icon.mjs:54–95`。本次校验现有产物并检查构建代码，未重新生成图标。
- **`file://`探针**　入口图标使用相对路径，且两条链接均未改动探针使用的地址和回调。由文件直接打开子页时不会经过服务端注入。用Node执行入口页面的实际探针脚本，正确回显只跳转一次，错误回显、脚本出错、超时及HTTP入口均未触发跳转。见`index.html:7–23`、`server/build-index.mjs:823–840`、`server/server.mjs:575–577`。本机无头Chrome尝试以非零状态退出，实际浏览器跳转及图标显示未经端到端验证。
- **快捷方式**　只读检查开始菜单的`Programs/调研可视化入口.lnk`。`IconLocation`指向当前工作区的`assets/icon.ico,0`，目标文件存在，ICO结构校验通过。
