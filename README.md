# Agent Bridge for CodexHost

[![CI](https://github.com/hectorqin/codexhost-agent-bridge/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/hectorqin/codexhost-agent-bridge/actions/workflows/ci.yml)

在 CodexHost 的 Agent 列表中选择 Dot、Muse 等云端 Bot，把消息发给订阅方，并在原会话查看进度、AgentDock 工具调用摘要和最终回复。

[下载最新插件包](https://github.com/hectorqin/codexhost-agent-bridge/releases/latest/download/agent-bridge.zip) · [版本记录](https://github.com/hectorqin/codexhost-agent-bridge/releases)

## 安装

1. 准备支持 v2 Host Extension 的 CodexHost。本版本在 Windows 和 CodexHost 0.56.1 上验证。使用 Tailscale Funnel 时需要已登录的 [Tailscale](https://tailscale.com/download)。
2. 在 CodexHost 的「设置 → 插件 → 导入插件」中选择 Release 附件 `agent-bridge.zip`，启用 Agent Bridge。
3. 打开「连接设置」。未安装 AgentDock 时，点击「下载并安装 AgentDock」，插件会下载官方便携版（SHA256 校验）并托管运行；已有独立 AgentDock 会被直接复用。公网通道可选 Tailscale Funnel、Cloudflare 临时隧道或 Cloudflare 固定域名。使用 Funnel 时点击「配置并开启公网 HTTPS」，在 443 端口公开 MCP 和 OAuth 路由，获授权的客户端可以调用本机工具。使用 OAuth 时，将 AgentDock 的 `AGENTDOCK_SERVER_URL` 设置为所选通道的 HTTPS 源地址，例如 `https://your-device.your-tailnet.ts.net`。
4. 从「概览」复制以 `/mcp` 结尾的连接器地址，在云端 Bot 中添加 MCP 并授权。已有连接器可继续使用原地址。Webhook 出站需要代理时，在「连接设置」填写本机 HTTP 代理端口，默认 0 表示直连。
5. 在「管理 Bot」中配置入口，点击「保存并同步」或在概览点击「同步到 Agent 列表」，重启 CodexHost 加载 Harness。打开对应 Bot 的「订阅指令」，交给云端 Bot 执行。刷新状态后即可选择已订阅的 Bot 发消息。

## 消息与工具

自定义 Harness ID 默认使用 Dot 配置，事件的 `bot_id` 与输入一致。兼容旧配置时会去掉 `dot-` 前缀。Muse 使用 `muse` 或 `muse-` 开头的 ID。每个入口的 Harness ID 和事件 bot_id 都需唯一。

| Harness ID | 事件 bot_id | 常用投递方式 |
| --- | --- | --- |
| dot | dot | Webhook |
| mydot | mydot | Webhook |
| dot-work | work | Webhook |
| muse | muse | Poll |
| muse-work | muse-work | Poll 或 Push |

- 订阅事件为 `ch.message.created`。事件目录对 ChatGPT 只声明 `webhook` 投递，符合 MCP Events 草案的 `poll`、`push`、`webhook` 枚举；`push` 使用 `events/stream` 长连接。Dot 的 Webhook 回调和续订由 ChatGPT 平台管理，平台会在 `refreshBefore` 前再次调用 `events/subscribe`，到期时间可在插件概览中查看。[MCP Events 续订说明](https://developers.openai.com/apps-sdk/build/mcp-events/#refresh-a-subscription)
- 使用 Poll 或 Push 时，由监听服务持续接收事件，在 `refreshBefore` 前按原参数续订并保留已处理的 `cursor`。
- 按 `session_id` 区分会话。调用 AgentDock 工具时，将事件的 `request_id` 填入 `ch_request_id`，桥接会把调用摘要同步到原会话。通过 `ch_progress(request_id, text)` 更新进度，最后调用一次 `ch_reply(request_id, text)`。事件还会附带 `host_thread_id`，表示当前会话对应的 CodexHost 线程；委派时将它传给 `codexhost delegate start --parent-thread`，避免子会话落到 `client:local-cli` 下。
- 默认本机端口为 AgentDock 18765、桥接 MCP 18766、内部提交 18767。公网入口只需转发 MCP 和 OAuth 路由。桥接复用 AgentDock 的 OAuth 或 Bearer 鉴权。

## 运行与升级

插件随共享 Host 启停，复用 CodexHost 数据目录下的 `dot-bridge` 配置、订阅和会话。检测到独立桥接时，插件会先复用它，随后在其退出后约 10 秒内接管。桥接重启会丢弃上一进程遗留的待回复事件。

升级时导入新版 Release 附件，再同步 Agent 列表并重启 CodexHost。卸载前可在「管理 Bot」移除全部入口并保存同步，取消生成的 Harness 启用项。本地订阅、历史及已配置的 Funnel 路由独立保留。

## 本地测试和打包

使用 Node.js 24.16+ 和 PowerShell 7，在仓库根目录执行以下命令。事件测试在本机启动模拟 AgentDock 和订阅端，覆盖 Webhook、Poll、Push（`events/stream`）与回复路由。

```powershell
node tests/events.mjs
pwsh -NoProfile -File scripts/package.ps1
```

打包脚本检查 JavaScript 语法，并将插件运行文件写入根目录的 `agent-bridge.zip`。

## 持续集成与发布

推送分支、提交 PR 或在 Actions 中手动运行 CI 时，Windows 会执行事件测试并打包。Linux 会下载同一份 ZIP，在临时目录加载插件入口并重跑事件测试。检查通过后，可在本次运行的 Artifacts 中下载 `agent-bridge.zip`。

发布新版本时，先更新仓库根目录 `manifest.json` 的 `version` 并提交，再为该提交推送对应的 `vX.Y.Z` 标签。例如版本 `1.0.1` 对应 `v1.0.1`。CI 校验标签与版本一致且测试通过后，会创建 GitHub Release，自动生成版本说明并附上已验证的 ZIP。
