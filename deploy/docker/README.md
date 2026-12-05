# RadishBot 的 Docker Compose 部署

当前版本 `1.2.2`。发布包运行两项独立服务。OneBot 11 协议框架负责 QQ 登录、HTTP API 和事件上报，RadishBot 负责哔哩哔哩监控、WebUI 和本地 OCR。重启或更新 RadishBot 时可以保持 QQ 接入服务运行。

## 启动与登录

准备 Docker Engine 或 Docker Desktop 的 Linux 容器环境与 Docker Compose v2。发布构建目标为 Linux amd64。Windows 和 macOS 可通过 Docker Desktop 部署，arm64 环境需要验证基础镜像及原生依赖的兼容性。

解压 `radishbot-docker-1.2.2.zip`，在含有 `compose.yaml` 和 `Dockerfile` 的目录运行：

```bash
docker compose up -d --build
docker compose ps
docker compose logs -f --tail=100
```

使用默认值时可直接启动。修改端口、镜像或运行参数时，再从本目录的 `.env.example` 生成 `.env`。首次构建会从 GHCR 获取按摘要固定的 NapCat 基础镜像，并下载 Node.js 镜像、npm 与 Python 依赖。OCR 模型和直播报告字体随源码包提供。 [NapCat 镜像](https://github.com/NapNeko/NapCatLinuxNodeLoader/pkgs/container/nodenapcat)

1. 打开 `http://127.0.0.1:3001`，以 `admin` 登录 RadishBot。首次启动生成的口令在宿主机的 `data/bot/webui-auth.json`。
2. 打开 `http://127.0.0.1:6099/webui/` 登录 OneBot 账号面板并扫码。口令由部署脚本生成。下面的命令在 RadishBot 容器中读取共享配置，输出面板口令。
3. 回到 RadishBot 概览确认「OneBot 已连接」，到「监听管理」添加主播与接收通知的 QQ 群。 [WebUI 首次使用说明](../../README.md#首次使用-webui)

```bash
docker compose exec -w /opt/stream-robot/docker stream-robot python3 -c "import json; from bootstrap import DEFAULT_CONFIG_DIR; print(json.loads((DEFAULT_CONFIG_DIR / 'webui.json').read_text())['token'])"
```

本部署会自动设置 OneBot HTTP API 与事件签名，两处面板分别登录。使用 QQ 管理员指令前，请在监听对象中启用管理员模式并填写管理员 QQ 号。 [QQ 管理员模式](../../docs/admin-commands.md)

## 端口与运行数据

| 端口 | 默认访问范围 | 用途 |
| --- | --- | --- |
| `3001` | 宿主机 `127.0.0.1` | RadishBot 管理界面 |
| `6099` | 宿主机 `127.0.0.1` | OneBot 账号面板 |
| `3000` | Compose 网络 | OneBot HTTP API |
| `3002` | Compose 网络 | RadishBot 的 `/onebot/event` 签名回调 |

远程管理时可保持默认端口映射，用 SSH 隧道访问两处面板：

```bash
ssh -L 3001:127.0.0.1:3001 -L 6099:127.0.0.1:6099 user@server
```

如使用受控 HTTPS 反向代理，请保留浏览器原始的 `Host` 和 `Origin`。内部 API 与回调留在 Compose 网络。修改宿主机端口时可查阅本目录的 `.env.example`。

数据和账号配置保存在挂载到宿主机的 `data/`。RadishBot 的设置、报告与后台口令在 `data/bot/`，QQ 登录会话与图片缓存位于 `data/QQ/`，协议配置和插件保存在同一数据目录下的独立子目录。迁移前先停止旧部署、备份整个 `data/`，再启动新部署。把已有源码部署的数据迁入容器时，将原项目 `data/` 的内容复制到 `data/bot/`，并在账号面板重新登录 QQ。

```bash
docker compose stop stream-robot
docker compose stop
```

第一条命令只停止 RadishBot，第二条停止两项服务。Compose 中的 `stream-robot` 服务标识用于兼容已有部署。首次等待 QQ 扫码期间，RadishBot 管理界面仍可访问，QQ 连接状态以概览为准。

## 更新与排错

从 1.2.0 升级时，先备份 `data/`，再使用新 Compose 文件同时重建两个服务，使回调端口一致。已使用双服务布局时，可单独通过源码构建 RadishBot 镜像：

```bash
docker compose build --pull stream-robot
docker compose up -d --no-deps stream-robot
```

镜像仓库部署需要 Docker Compose 2.24.4 或以上版本。在 `.env.example` 中查看两项服务的运行镜像变量，分别在 `.env` 填写实际的 `image@sha256:...`，然后执行：

```bash
docker compose -f compose.yaml -f compose.registry.yaml up -d
```

仓库的 GitHub Actions 构建下载包。可拉取的镜像由部署方从已验证的源码构建并发布。已有镜像部署可使用宿主机上的更新器，仅更新 RadishBot：

```bash
python docker/update-image.py --image ghcr.io/OWNER/REPO/radishbot@sha256:实际的64位镜像摘要
```

更新器要求沿用 Compose 的默认数据挂载布局。更新期间会暂停 QQ 发信，候选服务通过健康检查和签名事件验证后再恢复。失败时恢复旧镜像与数据，更新备份位于 `.update-backups/`。 [安全更新与回滚](../../docs/update-safety.md)

- 构建失败时检查基础镜像下载、依赖安装和数据目录权限。
- QQ 未连接时运行 `docker compose logs --tail=150`，检查登录和 OneBot HTTP 服务状态。
- 镜像自带 CPU 版 OCR。需要验证时，运行 `docker compose exec stream-robot npm run ocr:check`。 [本地 OCR](../../docs/local-ocr.md)

RadishBot 遵循 AGPL-3.0-only。直播报告使用基于 StarBot 修正集成的生成器和资源。QQ 接入运行时由基础镜像提供。 [许可证](../../LICENSE) · [OCR 第三方声明](../../ocr/THIRD_PARTY_NOTICES.md)
