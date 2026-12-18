# RadishBot

RadishBot 是一个通过 OneBot 11 协议框架接入 QQ 的哔哩哔哩直播提醒与群管理机器人。它按主播 UID 或直播间房间号监控直播状态，并把开播、下播、动态、上舰和直播报告发送到指定 QQ 群。监听对象、消息模板和功能开关可在 WebUI 中管理。

## 启动前准备

- 源码部署需要 Node.js 22～24，建议使用 Node.js 24 LTS 和随附的 npm。更新管理器、发布打包和可选的本地 OCR 需要 Python 3.10～3.13。 [Node.js 下载](https://nodejs.org/en/download)
- 从有权限访问的远端克隆源码，或解压 `radishbot-source-<版本>.zip`。后续命令在包含 `package.json` 的目录执行。

  ```bash
  git clone https://github.com/RadishiEngineer/Stream-Bot-Private.git RadishBot
  cd RadishBot
  ```

- 准备支持 OneBot 11 HTTP API 的协议框架，启动后登录用于发通知的 QQ 账号，并把该账号加入目标群。选择与 QQ 接入环境兼容的部署位置。源码部署建议将 OneBot 服务和 RadishBot 放在同一主机。

## 配置 OneBot 11

1. 在 OneBot 协议框架中启用 **HTTP API**，同机部署时可监听 `127.0.0.1:3000`。设置至少 16 个字符的访问令牌 `access_token`，并将 API 基础地址和相同令牌分别填入 RadishBot 的 `ONEBOT_HTTP_URL`、`ONEBOT_ACCESS_TOKEN`。RadishBot 通过 Bearer 鉴权调用 `get_login_info`、`get_group_list` 和 `send_group_msg` 等接口。 [OneBot 11 HTTP API](https://github.com/botuniverse/onebot-11/blob/master/communication/http.md)
2. 如需 AI 托管、自动群管理或 QQ 管理员指令，再启用 **HTTP POST 事件上报**，消息格式选择数组。默认上报地址为 `http://127.0.0.1:3001/onebot/event`。如果设置 `ONEBOT_EVENT_PORT=3002`，则改为 `http://127.0.0.1:3002/onebot/event`。设置另一个至少 16 个字符的签名密钥，并将相同值填入 `ONEBOT_EVENT_TOKEN`。RadishBot 验证原始 JSON 请求体的 `X-Signature`，格式为 `sha1=<HMAC-SHA1 十六进制摘要>`。 [OneBot 11 HTTP 上报](https://github.com/botuniverse/onebot-11/blob/master/communication/http-post.md)

每个访问令牌、签名密钥和后台口令均可分别用以下命令生成一次：

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

## Windows、Linux 和 macOS 启动

以下流程适用于源码或源码发布包。已有 `.env` 会在复制步骤保留。安装依赖时请在目标系统运行 `npm ci`，让 npm 安装匹配当前系统和 CPU 架构的原生模块。

### Windows（PowerShell）

安装 Node.js 后重新打开 PowerShell，进入项目目录并执行：

```powershell
node --version
npm.cmd ci
if (-not (Test-Path -LiteralPath .env)) { Copy-Item -LiteralPath .env.example -Destination .env }
notepad.exe .env
```

按照[配置表](#配置项)保存文件，启动 OneBot 服务并确认 QQ 已登录，然后执行：

```powershell
npm.cmd start
```

### Linux（Bash）

在终端进入项目目录，确认已安装项目支持的 Node.js 版本，然后执行：

```bash
node --version
npm ci
[ -e .env ] || cp .env.example .env
${EDITOR:-vi} .env
```

按照[配置表](#配置项)保存文件，启动 OneBot 服务并确认 QQ 已登录，然后执行：

```bash
npm start
```

源码服务器需要在线更新时，可用 `python3 scripts/update-manager.py .` 托管 RadishBot。凭据、备份和回滚流程见 [安全更新与源码发布](docs/update-safety.md)。

### macOS（终端）

根据 Mac 的 CPU 架构安装 Node.js，Apple 芯片使用 arm64，Intel 芯片使用 x64。进入项目目录并执行：

```zsh
node --version
node -p 'process.arch'
npm ci
[ -e .env ] || cp .env.example .env
open -t .env
```

按照[配置表](#配置项)保存纯文本文件，启动 OneBot 服务并确认 QQ 已登录，然后执行：

```zsh
npm start
```

三种系统都可在原终端按 `Ctrl+C` 停止服务。`.env` 修改后请重启 RadishBot。容器部署请见 [Docker Compose 部署说明](deploy/docker/README.md)。

### 配置项

| `.env` 变量 | 示例或默认值 | 用途 |
| --- | --- | --- |
| `ONEBOT_HTTP_URL` | `http://127.0.0.1:3000` | OneBot HTTP API 的基础地址 |
| `ONEBOT_ACCESS_TOKEN` | 自行生成，至少 16 个字符 | 与 OneBot HTTP API 的访问令牌一致，启动必填 |
| `ONEBOT_EVENT_TOKEN` | 自行生成，至少 16 个字符 | 与 HTTP POST 事件签名密钥一致，使用 QQ 事件功能时必填 |
| `ONEBOT_EVENT_PORT` | 留空，或填 `3002` | 留空时使用 WebUI 端口。填写不同的端口可独立接收 `/onebot/event` |
| `WEB_HOST` / `WEB_PORT` | `127.0.0.1` / `3001` | WebUI 地址。远程管理请通过受控的 HTTPS 反向代理访问本机回环地址 |
| `STREAM_ROBOT_WEBUI_PASSWORD` | 自行生成，至少 24 个字符 | WebUI 用户名为 `admin`。启用登录后才可测试、手动发送或操作发信暂停 |
| `CHECK_INTERVAL` | `30000` | 默认直播轮询间隔，单位毫秒。WebUI 保存的设置优先 |
| `QQ_TEST_GROUPS` | 留空，或填写用逗号分隔的群号 | 允许发送测试消息的额外 QQ 群。已添加的监听群自动允许测试 |

旧安装可以沿用已有 `.env` 和数据。若迁移到新变量名，请从 `.env.example` 补充所需配置并保留已生成的凭据。事件与管理端口建议留在本机或容器私有网络。

## 首次使用 WebUI

1. 打开 `http://127.0.0.1:3001`，使用 `admin` 和已配置的后台口令登录，确认概览显示「OneBot 已连接」。
2. 打开「监听管理」，添加主播 UID 或直播间房间号，填写接收消息的 QQ 群号。一个群只关联一个监听对象。同一主播可配置到多个群。
3. 在监听对象的设置中启用「授权 QQ 主动通知」。可用「预览」查看模板效果，再在目标群执行一次测试发送验证投递。
4. 在「设置」中编辑全局模板和默认开关，也可在各监听对象的设置单独覆盖。需要动态转发或直播间 AI 回复时，按 [B 站登录说明](docs/bilibili-login.md) 配置登录。

开播模板支持 `{{title}}`（标题）、`{{url}}`（直播间地址）、`{{roomId}}`（房间号）、`{{name}}` / `{{roomName}}`（主播名）与 `{{cover:image}}`（封面）。发送 @全体成员需要 QQ 账号在目标群拥有相应权限。

## 查询与直播报告

- 多个群同时查询同一直播间时共用正在进行的查询，各群使用自己的模板。管理台可复用 30 秒内的成功结果。群指令和新一轮轮询会重新取数，手动检查与定时检查重叠时只计一轮。
- 总览会标出查询失败的监听对象数量。全部查询失败时，如果监听列表未变，页面会保留上次结果并标明时间。
- 自动报告和预览依次绘制。相同预览合并生成，已有两份不同的预览在处理时，新预览会提示稍后重试。远程头像加载失败时使用默认头像。

## QQ 发信控制

- 改绑群或更换主播、房间号后，原绑定下仍在排队的指令会失效。只修改备注不会中断排队。

- 「暂停所有 QQ 发信」会清空待发队列，直播监控与预览继续运行。已经发往 OneBot 服务的请求可能完成。可用 `QQ_SEND_PAUSED=1` 强制暂停，移除后重启再从后台恢复。
- 开播、下播、动态、直播报告、上舰、粉丝和生日通知需要监听对象授权。每分钟每个账号最多发送 10 条，每个会话最多 3 条。队列最多等待 24 条。
- 投递记录保存在 `data/qq-outbox.json`。账号或会话明确拒绝后会限制对应发送，结果未知的记录保留七天供核对。

## 常见问题

| 现象 | 检查方式 |
| --- | --- |
| OneBot 未连接，或 API 返回 HTML | 核对 `ONEBOT_HTTP_URL` 指向 OneBot HTTP API 端口，确认服务已经监听、QQ 已登录，且 `get_login_info` 返回含 QQ 号的 JSON |
| API 鉴权失败 | 核对 HTTP API 的访问令牌与 `ONEBOT_ACCESS_TOKEN` 是否一致，修改后重启 RadishBot |
| 能发送通知，收不到 QQ 指令 | 核对上报 URL、事件端口、数组消息格式和独立的 `ONEBOT_EVENT_TOKEN`，然后检查监听对象是否启用对应功能 |
| 测试发送按钮不可用 | 使用后台管理员登录，确认目标群已配置，并检查是否暂停发信 |
| 更新或迁移后找不到设置 | 核对是否使用原 `.env` 和 `data/`。源码部署的监听对象保存在 `data/config.json`，Docker 部署的 Bot 数据在 `data/bot/` |

## 功能与维护文档

| 功能 | 说明 |
| --- | --- |
| 直播提醒 | 支持开播、下播提醒、直播时长、封面、消息预览和手动发送。开播与下播可分别配置 @全体成员 |
| 上舰监控与直播报告 | 共用一条 B 站弹幕连接。上舰通知支持舰长、提督和总督，以及带用户名、主播名和身份的消息模板。下播后生成包含弹幕、礼物、盲盒、SC、大航海、互动曲线与词云的图片，可按对象选择报告内容 |
| 动态与粉丝统计 | 转发已登录 B 站账号能够读取的最新动态，支持手动转发。可按新增粉丝数量或自定义里程碑发送提醒，粉丝动态板每周汇总变化 |
| QQ AI 托管 | 可通过 @ 或引用机器人触发，多轮对话按群和成员隔离。每个监听对象可使用独立模型与 API。戳一戳和主播免 @ 回复可按群启用 |
| 直播间 AI 回复 | 使用已登录的 B 站账号参与弹幕聊天，支持房间级上下文、冷却和独立模型设置，默认关闭 |
| 群管理 | 可用屏蔽词库审核普通消息，图片优先使用本地 OCR，可配置视觉模型兜底。启用撤回操作需要目标群的相应权限 |
| 群内工具 | 成员可通过指令询问今日三餐或饮品，机器人从本地菜单随机推荐并绘制配图。授权的管理员可查询状态、领取日志或重启 RadishBot |

功能配置见 [AI 托管](docs/ai-hosting.md)、[直播间 AI 回复](docs/danmu-ai.md)、[群管理](docs/group-moderation.md)、[QQ 管理员模式](docs/admin-commands.md)和[本地 OCR](docs/local-ocr.md)。

部署迁移前请备份 `.env` 和 `data/`。发布使用白名单打包脚本，输出源码包、Docker 包和 SHA-256 校验文件。 [安全更新与源码发布](docs/update-safety.md) · [仓库文件说明](docs/repository-layout.md) · [源码分享指南](SHARE_README.md)

## 许可证与项目致谢

RadishBot 以 AGPL-3.0-only 发布。直播报告生成器及配套字体与图标基于 StarBot 的 Node.js 移植版本修正集成，保留原源码版权声明和报告署名。上舰监控参考 bili-guard-monitor 的弹幕协议逻辑。 [完整许可证](LICENSE) · [StarBot](https://github.com/Starlwr/StarBot) · [OCR 第三方声明](ocr/THIRD_PARTY_NOTICES.md)
