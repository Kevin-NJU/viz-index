# viz-index

本机调研可视化入口。可按关键词和标签查找报告、下载归档，也能提交新主题。服务调用Qoder并行调研多个主题，把生成的HTML收进目录并更新首页。执行器不设并发上限，同时提交多个主题会占用更多本机资源和CLI并发额度。

## 启动与验证

建议使用Node.js22或更高版本。服务、构建和测试只用Node.js内置模块，无需安装npm依赖。在仓库根目录运行以下命令。

```powershell
npm.cmd start
```

默认地址为`http://127.0.0.1:4320/`，健康检查为`/api/health`。也可直接运行`node server/server.mjs`。同一数据目录只启动一个服务实例，更新服务代码后需重启。

- `npm.cmd run build`根据目录和任务状态重建首页。
- `npm.cmd run check`对全部服务模块执行`node --check`。
- `npm.cmd test`在临时目录运行回归测试，不调用真实调研或截图工具。
- Windows下双击`start-app.vbs`打开应用窗口，`start-server.vbs`使用默认浏览器。传入`nobrowser`只启动服务。用`cscript //nologo start-app.vbs dryrun`只检查服务并打印启动参数。

## 目录

- `catalog.json`记录报告元数据，`index.html`是生成的入口页。
- `pages/`保存报告，`thumbs/`保存缩略图，`assets/`保存公共资源。
- `server/`包含服务、队列、入库及构建脚本。测试位于`tests/`，历史审阅记录位于`docs/reviews/`。
- `jobs/state.json`记录任务状态，`jobs/*.log`保存日志，`runs/<任务ID>/`保存每次调研的工作文件。

## 环境变量

|变量|用途|
|---|---|
|`VIZ_PORT`、`PORT`|前者优先，默认4320。有效范围为1到65535。|
|`VIZ_ROOT`|服务和构建的数据根目录，默认为仓库根目录。构建时可用`--root`覆盖。|
|`VIZ_QODER_CMD`|指定可信CLI路径或命令名。默认先找`qoderclicn`，再尝试`qodercn`。|
|`QODERCN_CLI_BIN`|解析旧命令或转发脚本时优先使用的CLI入口，其次查找PATH中的`qoderclicn`和用户目录下的独立版。|
|`VIZ_JOB_TIMEOUT_MIN`|单个任务的超时分钟数，默认180。|
|`PLAYWRIGHT_CLI_BASH`、`PLAYWRIGHT_CLI_WRAPPER`|可选的Bash程序及Playwright截图脚本路径。|

新调研需要已登录的Qoder CLI和`web-research-viz`技能。生成缩略图还需要Playwright CLI环境，截图失败时仍可入库。

## 使用边界

服务只监听本机回环地址。调研命令使用`shell: false`和独立参数，仅从Windows包装脚本中提取入口。现有任务使用`bypass_permissions`模式，调研工具可直接执行操作。请只提交可信主题，不要将服务转发到公网。下载包中的首页和目录可能包含主题、错误信息及本机路径，分享前请检查。
