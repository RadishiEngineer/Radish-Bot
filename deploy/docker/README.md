# Stream-Robot · Docker 独立服务部署副本

此副本使用 **NapCat/QQ 与 Bot/OCR 两个独立服务**，Bot 停止、异常退出或更新镜像时 QQ 保持运行。当前版本 `1.2.1`。Bot 后台使用独立生成的登录口令。

## 快速启动

需要 Docker Engine / Docker Desktop（Linux 容器模式）和 Docker Compose v2；使用仓库镜像覆盖文件时需要 Compose 2.24.4+。发布构建目标为 Linux amd64；arm64 需要另行验证上游 NapCat、QQ 和原生依赖。Windows 可通过 Docker Desktop 使用。

从旧单容器部署迁移时，先使用旧 Compose 执行 `docker compose down` 并备份 `data/`，再替换源码、运行下面命令。这次迁移会重启 QQ；数据目录沿用原路径，避免新旧 QQ 进程同时操作会话。

从 Release 下载并解压 `stream-robot-docker-1.2.1.zip`。在包含 `compose.yaml`、`package.json`、`src/` 和 `ocr/` 的解压目录执行以下命令。

```bash
docker compose up -d --build
docker compose logs -f --tail=100 stream-robot
```

默认不需要创建 `.env`，也不需要分别安装 Node.js、Python、QQ 或 NapCat。首次构建需要联网下载基础镜像、npm 和 Python 依赖；OCR 模型和字体已随源码提供。

打开 **http://127.0.0.1:3001** 进入 Bot 后台。登录用户名为 `admin`，密码保存在 `data/bot/webui-auth.json`。在部署机器上可用下面的命令查看。QQ 尚未登录时后台仍可使用，状态会显示 NapCat 尚未连接。

```bash
docker compose exec stream-robot python3 -c "import json; print(json.load(open('/opt/stream-robot/data/webui-auth.json'))['password'])"
```

首次登录 QQ 时，进入 Bot 后台的「OneBot 管理」，使用手机 QQ 扫描页面中的二维码并确认登录。该页也可以测试 OneBot 连接、查看 Compose 托管的默认适配器，以及新增或编辑自定义 HTTP 适配器。

如果希望由页面启动 NapCat，在 Docker 部署目录的 `.env` 中设为 `NAPCAT_START_MODE=manual`，再运行 `docker compose up -d --build`。NapCat 容器进入等待后，在「OneBot 管理」点「启动 NapCat」。首次启动请求保存在 `data/napcat-control/`，后续容器重启时会自动拉起 NapCat 进程。容器启停使用 Compose。

也可以使用 NapCat 自身面板登录：

1. 打开 http://127.0.0.1:6099/webui 。
2. 用下面的命令查看自动生成的 **NapCat 面板登录口令**，在该面板登录并扫码：

```bash
docker compose exec napcat python3 -c "import json; print(json.load(open('/app/napcat/config/webui.json'))['token'])"
```

Bot 后台登录与 NapCat 面板登录分别使用各自的口令。NapCat 和 Bot 会自动使用共享事件令牌。QQ 管理员指令要求事件签名有效。完成 QQ 登录后无需手动配置 OneBot 适配器。使用管理员指令前，请在监听对象的个性化设置中开启管理员模式并填写管理员 QQ。详见 [QQ 管理员模式](docs/admin-commands.md)。

## 容器结构与端口

```text
napcat 服务：tini + Python 监督器
├─ NapCat / QQ / Xvfb
├─ OneBot HTTP：napcat:3000，仅 Compose 网络
└─ NapCat 管理面板：0.0.0.0:6099

stream-robot 服务：tini + Python 监督器
├─ Bot：0.0.0.0:3001
└─ RapidOCR CPU 工作进程，按需启动
```

Bot 调用 `http://napcat:3000`，NapCat 回调 `http://stream-robot:3002/onebot/event`。Bot 只读挂载 NapCat 配置与 QQ 图片缓存。由 1.2.0 升级时，请使用新 Compose 文件同时重建 NapCat 与 Bot，使两个服务切换到相同的回调端口。

Compose 默认仅向宿主机 `127.0.0.1` 映射 3001 和 6099。OneBot API 3000 和回调 3002 用于容器内部通信。Bot 校验后台登录和写操作 Origin，对所有 QQ 事件上报验证 NapCat 签名。QQ 发信暂停和测试群说明见 [源码部署说明](README.source.md#qq-发信控制)。

Bot 退出后监督器只清理其 OCR 子进程并重新启动 Bot，重试间隔从 2 秒增加至最多 30 秒。NapCat 退出时只由其容器的 `restart: unless-stopped` 重启 NapCat/QQ。`docker compose stop stream-robot` 只停止 Bot；`docker compose stop` 则停止两个服务。

两个服务分别检查自身的 Bot API 或 NapCat 面板，等待 QQ 扫码不算故障；QQ 登录状态以 Bot 后台为准。Docker 的 `unhealthy` 状态本身不会触发 Compose 自动重启。首次启动 Bot 会等待 NapCat 面板和通信密钥就绪。

## 修改端口或开放局域网访问

仅在需要改变默认值时复制示例配置：

```bash
cp .env.example .env
```

常用选项：

| 选项 | 默认值 | 用途 |
| --- | --- | --- |
| `BOT_BIND_ADDRESS` | `127.0.0.1` | 宿主机 Bot 端口绑定地址 |
| `BOT_PORT` | `3001` | 宿主机 Bot 端口 |
| `NAPCAT_BIND_ADDRESS` | `127.0.0.1` | 宿主机 NapCat 面板绑定地址 |
| `NAPCAT_WEBUI_PORT` | `6099` | 宿主机 NapCat 面板端口 |
| `ACCOUNT` | 空 | 可选 QQ 号，使用已保存的登录会话 |
| `TZ` | `Asia/Shanghai` | 日志与报告时区 |
| `CHECK_INTERVAL` | `30000` | 初始轮询间隔，毫秒；WebUI 保存值优先 |
| `LOCAL_OCR_TIMEOUT_MS` | `20000` | 单张图片 OCR 推理超时，毫秒 |

远程访问 Bot 后台时，请保留回环端口映射，通过 SSH 隧道或 HTTPS 反向代理连接并登录。

在远程服务器部署也可保持默认绑定，用 SSH 转发访问两个面板：

```bash
ssh -L 3001:127.0.0.1:3001 -L 6099:127.0.0.1:6099 user@server
```

使用反向代理时保留浏览器原始 `Host`（包括非默认端口）与 `Origin`，否则保存操作会被现有跨域校验拒绝。公网部署应由反向代理提供 HTTPS 和访问控制。

宿主机端口可改，容器内部 3000 / 3001 / 3002 / 6099 由此部署固定管理。启动时会自动配置名为 `stream-robot-http` 和 `stream-robot-events` 的两个 NapCat 适配器。

## 持久化与迁移

| 宿主机目录 | 容器目录 | 内容 |
| --- | --- | --- |
| `data/bot/` | `/opt/stream-robot/data/` | 监听对象、设置、Cookie、报告采集进度 |
| `data/napcat/` | `/app/napcat/config/` | NapCat 配置、账号适配器、自动生成的密钥 |
| `data/QQ/` | `/app/.config/QQ/` | QQ 登录会话与缓存 |
| `data/plugins/` | `/app/napcat/plugins/` | NapCat 插件 |

数据目录在首次启动时自动创建。停止容器后备份整个 `data/`；重建镜像、重建容器不会清除此目录。自动通信密钥保存在 `data/napcat/stream-robot-secrets.json`，重启不会随机更换。

迁移已有 Bot 配置时，先停止旧 Bot 与新容器，将旧项目 `data/` 的内容复制到本副本的 `data/bot/`，再启动新容器。不要让旧 Bot 与新 Bot 同时对同一群发通知。QQ 需要在新容器重新完成登录；不要复制 Windows 的 Node/Python 依赖到镜像。

本地源码构建与发布镜像是两个独立流程。上传 GitHub 源码不会自动产生可拉取镜像。源码构建时仅更新 Bot：

```bash
docker compose build --pull stream-robot
docker compose up -d --no-deps stream-robot
```

上述手动源码重建不提供自动数据回滚。生产部署应使用已验证的版本镜像和宿主机更新器：

```bash
python docker/update-image.py --image ghcr.io/OWNER/REPO/stream-robot@sha256:实际的64位镜像摘要
```

更新器检查 NapCat 回调端口、候选镜像的原生模块及 OCR。从旧 Bot 停止前到更新或回滚验收结束，QQ 发信处于暂停状态。候选容器通过健康检查和来自 NapCat 容器的签名事件后，更新器才在 `.env` 固定镜像并恢复发信。失败时恢复旧镜像和更新前数据，保留候选数据以便排查。更新器使用标准 `./data/bot` 和 `./data/napcat` 本地绑定目录。若更新进程被强制终止，先确认 Bot 状态及 `.update-backups/` 中的备份，再处理残留锁和停发标记。

使用发布镜像首次部署时，在 `.env` 将 `STREAM_ROBOT_IMAGE` 与 `NAPCAT_RUNTIME_IMAGE` 都设为已发布的 `image@sha256:...`，再运行：

```bash
docker compose -f compose.yaml -f compose.registry.yaml up -d
```

该覆盖文件移除本地 `build`。之后更新 Bot 仅调整 `STREAM_ROBOT_IMAGE`，保留 NapCat 的固定 digest；只有升级 NapCat/QQ 时才重建 `napcat`。本仓库的 GitHub Actions 只构建下载包，不发布远程镜像；使用镜像仓库前需单独配置构建与发布流程。Docker 官方说明见 [GitHub Actions 构建与镜像发布](https://docs.docker.com/build/ci/github-actions/manage-tags-labels/) 和 [Compose 覆盖文件](https://docs.docker.com/reference/compose-file/merge/)。

可在 `.env` 设置 `NAPCAT_IMAGE` 和 `NODE_IMAGE` 为固定版本标签或 digest，固定构建来源。基础镜像必须提供 Python 3.10～3.13，Node 必须满足 >=22 且 <25；构建会检查运行时、npm 原生依赖和 OCR 环境。Docker 部署禁止在运行容器中应用增量源码包。已存在的 NapCat 面板口令会保留；损坏的配置或占用内部 3000 端口的额外适配器会明确报错，不会静默覆盖。

更新备份包含账号配置、Cookie 和报告，请限制 `.update-backups/` 访问权限并移到受控存储；Git 忽略规则排除数据库、更新锁和备份；Docker 构建上下文采用源码类型和命名资源允许列表，并再次排除嵌套数据、更新收件箱、审计材料和含密钥名称的文件。数据格式变化必须通过兼容性检查，新版未通过启动验证时同时回滚代码和数据。不要在更新期间人工修改配置。AI 对话以 20 分钟 TTL 在持久化数据目录保存，重启只恢复未过期的会话；启动时及运行中每 60 秒清理磁盘过期内容。设置 `STREAM_ROBOT_AI_CONTEXT_PERSIST=0` 可禁用持久化。

## 功能与本地 OCR

监听列表中每个对象都可通过“编辑信息”修改主播 UID、房间号、QQ 群号和备注。只修改 UID 或房间号时会补全对应信息，两项均填时校验主播是否一致；群号保持唯一，原个性化设置和独立 API 配置保留，保存后同步监听连接。


保留原有开播/下播提醒、动态转发、AI 托管、今日三餐/饮品、涨粉提醒、上舰监控、直播报告和群管理功能。所有业务配置仍在 Bot 后台操作。已同步基线的图片加载错误提示：可区分 HTTP 错误、非图片响应、浏览器图片解码/安全策略错误与网络失败。

镜像使用 Node.js 22、Python 3.10～3.13 和 RapidOCR + ONNX Runtime CPU 版，构建时准备 OCR 环境，无需 GPU。需要图片群管理时在后台启用对应选项；QQ 账号仍须具备群管理权限。

- [自动群管理](docs/group-moderation.md)
- [AI 托管](docs/ai-hosting.md)
- [本地 OCR 原理与故障排查](docs/local-ocr.md)（镜像已安装依赖，无需重复执行宿主机安装步骤）

当前本地大模型校验策略保留原样：普通 HTTP 只允许回环地址，远程服务需公网 HTTPS。宿主机或另一容器的模型地址不会因使用 Docker 自动放行。

## 验证与排错


在有 Docker 的机器上构建后，可检查镜像内的 OCR 环境（不挂载生产数据）。开发回归测试已移至本地归档，不再放入镜像：

```bash
docker run --rm --entrypoint bash stream-robot:local -lc 'cd /opt/stream-robot && npm run ocr:check'
```

检查容器状态和日志：

```bash
docker compose ps
docker compose logs --tail=150 stream-robot
```

首次构建失败时查看下载或依赖安装错误。`BootstrapError` 会指出需修复的配置文件或端口冲突；卷权限错误需要保证容器可写入上述四个数据目录。QQ 未登录、掉线或受平台限制时，根据 NapCat 日志重新登录。

## 来源与许可证

本副本基于 Stream Robot，保留 Docker 部署所需的配置和托管器。直播报告生成器与字体资源基于 [StarBot](https://github.com/Starlwr/StarBot) 的 Node.js 移植和集成，保留其源码版权声明与报告署名。项目遵循 **AGPL-3.0-only**，完整文本见 [LICENSE](LICENSE)。OCR 第三方模型及许可见 [ocr/THIRD_PARTY_NOTICES.md](ocr/THIRD_PARTY_NOTICES.md)。

NapCat / QQ 从基础镜像获取，不随此源码压缩包分发。Docker 集成依据 [NapCat 官方安装文档](https://napneko.github.io/guide/boot/Shell) 和 [NapCat-Docker 上游源码](https://github.com/NapNeko/NapCat-Docker)。
