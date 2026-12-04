# QQ 管理员模式

1. 源码部署时生成至少 16 个字符的随机令牌，例如执行 `python -c "import secrets; print(secrets.token_urlsafe(32))"`。把同一个值填入 Bot 的 `.env` 中的 `ONEBOT_EVENT_TOKEN` 和 OneBot 11 **HTTP POST 事件上报**的签名密钥。消息格式选择数组。上报地址使用 Bot 本机的回调端口，设置 `ONEBOT_EVENT_PORT=3002` 时为 `http://127.0.0.1:3002/onebot/event`。保存后重启 Bot。全部 QQ 事件都经过签名验证。Docker Compose 自动配置密钥和内部回调端口。
2. 在 WebUI 的「监听对象 → 设置 → 管理员模式」开启模式，填写至少一个管理员 QQ 号。账号用逗号或换行分隔，最多 20 个。加入名单即允许该账号从本群查询整个 Bot 的日志和请求重启。旧配置若有多个监听对象使用同一个群号，请先为它们设置独立的群号。
3. 在对应的 QQ 群用名单中的账号 @ 机器人，然后发送指令，例如 `@机器人 /help`。

| 指令 | Bot 回复 |
| --- | --- |
| `/show log` | 私发近 24 小时的 Notification、Warning、Error 日志，从最近的一页开始。 |
| `/show error` | 私发近 24 小时的 Warning、Error 日志，从最近的一页开始。 |
| `/reboot` | 通知群内发令者，重启 Bot 并重新加载配置。重启期间，所有监听对象的服务会短暂中断。 |
| `/status` | 在群内返回 Bot 版本、运行时长、本群监听对象的轮询状态和功能开关。 |
| `/help` | 在群内返回管理员指令列表。 |

日志可以用 `/show log 2` 或 `/show error 2` 指定页码。同一次查询在 5 分钟内翻页会沿用第一页的截止时间。Bot 需要能给发令账号发私聊消息。日志从升级后开始记录，以北京时间显示，重启后仍可查询。每小时为 Notification 保留最多 256 KiB，为 Warning 和 Error 各保留最多 128 KiB。日志目录位于 Bot 数据目录下的 `admin/log`，落盘前会隐藏已知凭据和链接。

「默认设置 → 运行参数」可集中关闭所有 QQ 管理员指令，或单独关闭 `/reboot`。两个全局开关均默认允许。每个监听对象的管理员模式单独开启，旧配置默认关闭。管理员账号由 QQ 号名单决定。

如果某个监听对象的管理员只需维护本群，可关闭该对象的「允许查询整个 Bot 的日志」。日志包含 Bot 的全局运行记录和其他群的处理记录，应向可以访问这些内容的账号开放。

登录 Bot 后台后才能管理 QQ 管理员设置。通过 API 批量保存 `rooms` 时，如果现有对象已配置管理员名单，或者请求会提交管理员设置，请先读取 `GET /api/config`，提交时带回对应的 `adminConfigRevision`。移除已配置管理员的对象同样需要当前版本号。如果其他会话先修改了相关配置，批量保存会返回 HTTP 409。

通过 API 修改单个对象的管理员设置或删除已配置管理员的对象时，请提交 `expectedRoom`，包含当前 `uid`、`roomId`、`groupId`、`name`、`adminModeEnabled`、`adminLogsEnabled` 和 `adminQQs`。后面三个值来自该对象的 `settings`，缺省值依次为 `false`、`true` 和空字符串。

通过 API 单独保存全局开关时，请在 `expectedAdminSettings` 内提交读取时的 `adminCommandsEnabled` 和 `adminRebootEnabled`。

使用 `npm start` 时，启动器会在原 Bot 退出后启动替换进程，原终端仍可用 `Ctrl+C` 停止 Bot。Python 更新管理器和 Docker Compose 也会自动拉起 Bot。直接运行 `node src/index.js` 时，Windows 上的替换进程会独立运行。短时间内重复送达的重启请求会被合并。

RadishBot 使用原始请求体计算 HMAC-SHA1，校验事件上报的 `X-Signature: sha1=<十六进制摘要>`。 [OneBot 11 HTTP 上报规范](https://github.com/botuniverse/onebot-11/blob/master/communication/http-post.md)
