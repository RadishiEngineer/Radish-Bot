# 安全更新与源码发布（1.1.0）

## 运行环境与两种部署方式

本版本统一使用 Node.js **22.x～24.x**（`>=22 <25`）、Python **3.10～3.13**。安装依赖使用 `npm ci`，不要跨平台复制 `node_modules` 或 `.venv-ocr`。本地 OCR 仍使用项目锁定的 RapidOCR / ONNX Runtime CPU 环境，安装与验证见 [本地 OCR](local-ocr.md)。本次数据格式为 `dataSchemaVersion: 1`，没有自动数据迁移。[Express 5 官方迁移文档](https://expressjs.com/en/guide/migrating-5/) 要求 Node.js 至少 18，原 Node.js 16 说明已不适用；本项目进一步固定支持上述范围，版本信息可查 [Node.js 发布记录](https://nodejs.org/en/about/previous-releases)。

- 宿主机源码部署：用外部 `scripts/update-manager.py` 托管 Bot。管理器持有 Bot 子进程，负责停止、备份、更新、安装依赖、验证启动，以及失败后恢复并重启旧版。
- Docker 部署：设置 `STREAM_ROBOT_UPDATE_MODE=image`，通过重新构建或拉取 Bot 镜像更新；应用内源码更新被禁用。GitHub 源码上传不会自动产生镜像，需显式构建流程或镜像 CI。NapCat 与 Bot 分服务运行，更新 Bot 时只重建 Bot 服务，保持 QQ 登录服务运行。详见 Docker 分发目录的部署说明。

`npm start` / `node src/index.js` 仍可普通运行，但没有外部更新托管；更新接口会拒绝执行。操作系统上的服务管理器还应托管 Python 管理器本身，以在机器重启或管理器异常退出后恢复服务。

## 管理员权限与启动

站点登录、反向代理、限流和 Origin 校验继续保护普通管理界面；替换程序代码的更新接口另需独立管理员凭据。把生成的随机值写入项目真实 `.env`：

```bash
python3 -c "import secrets; print(secrets.token_urlsafe(32))"
```

```dotenv
STREAM_ROBOT_UPDATE_ADMIN_TOKEN=替换成上一步生成的随机值
```

管理器及离线更新要求真实 `.env` 中 `WEB_HOST=127.0.0.1`，使健康验证和端口检查使用同一地址。凭据须至少 32 字节；留空则禁用更新接口。它只应交给能够部署程序的管理员，不能放入网页源码、GitHub 或发布 ZIP。管理器读取目标项目的 `.env`，已有进程环境变量优先。

Linux 启动（路径替换成自己的项目）：

```bash
python3 /srv/stream-robot/scripts/update-manager.py /srv/stream-robot
```

Windows PowerShell：

```powershell
python E:\stream-robot\scripts\update-manager.py E:\stream-robot
```

管理器启动后，Bot 的受保护健康接口用于确认 PID、进程实例和版本。普通端口可连接不能代替启动验证。

## 受信任更新包与管理员 API

管理员先核验来源和 ZIP 的 SHA-256，再解压到目标项目的 `update-inbox/<release>/`。`<release>` 是单个目录名，例如 `stream-robot-update-1.0.0-to-1.1.0`；该目录应直接包含 `manifest.json` 和 `payload/`。只有本机部署管理员应有该目录的写权限。API 不接受上传源码、任意路径或远程下载 URL；SHA-256 用于完整性核验，不代替发布来源认证。

更新状态和执行接口都要求相同的 `Authorization: Bearer <管理员凭据>`。所有 POST 请求（包括命令行调用）还必须带与请求地址一致的同源 `Origin`，满足既有 CSRF 检查；反向代理部署按实际公开站点地址填写。以下为本机 HTTP 请求格式，实际凭据只在管理员自己的终端中填写：

```http
GET /api/update/status
Authorization: Bearer <管理员凭据>

POST /api/update/apply
Authorization: Bearer <管理员凭据>
Origin: http://127.0.0.1:3001
Content-Type: application/json

{"release":"stream-robot-update-1.0.0-to-1.1.0"}
```

更新过程中后台与 Bot 会短暂一起停止。管理器使用互斥锁拒绝并发更新，先完成完整校验和准备再替换代码；依赖安装或启动验证失败会恢复旧代码、依赖及停机后的数据快照，再启动旧 Bot。不要手动删除锁或在事务进行时覆盖文件。若更新了 `update-manager.py` 或 `apply-incremental-update.py`，更新完成后还需由服务管理器受控重启 Python 管理器，使新的托管代码生效。Bot 程序更新立即生效，正在运行的管理器不会自动重新加载 Python 源码。故障断电留下未完成事务时，使用离线恢复流程，不要继续叠加更新。

## 首次从 1.0.0 接入管理器

旧版本没有管理器需要的健康接口，因此先停机，使用新包附带的独立更新程序完成一次离线升级。更新目录放在项目之外；确认使用与目标旧代码完全匹配的包，并保留私人备份。示例：

```bash
python3 /tmp/release/apply-incremental-update.py /srv/stream-robot --package /tmp/release --check
# 停止旧 Bot 及其自动重启服务后执行
python3 /tmp/release/apply-incremental-update.py /srv/stream-robot --package /tmp/release --apply --offline --verify-command '["node","src/index.js"]'
python3 /srv/stream-robot/scripts/update-manager.py /srv/stream-robot
```

PowerShell 将 `python3` 改为 `python`，使用实际 Windows 路径；JSON argv 保持单引号包裹。离线更新会启动新版完成健康验证再停止，随后需要显式启动管理器。离线失败会恢复旧文件并保持停机，便于管理员检查后恢复旧服务。未完成事务的离线恢复命令为：

```bash
python3 /tmp/release/apply-incremental-update.py /srv/stream-robot --recover --offline
```

若目标环境不满足新 Node、原生依赖、OCR 条件，先补齐并验证环境。若 OCR 依赖规格有变化，当前自动更新会拒绝该包；请在新目录解压完整的安全源码包，安装 `npm ci` 和需要的 OCR 环境，停机后迁移真实 `.env`、`data/` 及根目录数据库和其 sidecar，再由管理器启动新目录。保留旧目录和停机备份，验证成功后再切换代理/服务路径。不要直接覆盖运行目录，也不要把本机虚拟环境搬到不同平台。

## 版本、基线与回滚边界

每次发布都使用稳定的 `X.Y.Z` 版本号，并同时增加 `package.json` 与 `package-lock.json` 的版本；构建器与更新器均拒绝 prerelease 标记。1.1.0 起不再以同一个 `1.0.0` 代表不同代码。构建增量包时必须提供明确的解压基线：

```bash
python3 scripts/build-incremental-update.py /srv/baselines/stream-robot-1.0.0 ../updates/stream-robot-1.0.0-to-1.1.0.zip
```

manifest v2 包含 `fromVersion`、`toVersion`、`dataSchemaVersion`、`rollbackCompatible`、运行环境要求，以及每个变化文件的 `operation`、`path`、`previousSha256`、`sha256`、`size`。`write` 替换或新增文件；`delete` 记录待删除旧代码的哈希，且 `size: 0`、`sha256: null`。删除操作也经过路径、旧文件哈希校验及备份。

manifest 的 `baselineFiles` 记录安全源码白名单中全部基线文件的 SHA-256，包括本次没有变化的文件。停机前逐一验证完整基线，版本和全部旧文件 SHA-256 必须同时匹配。历史多个 `1.0.0` 副本用哈希区分；本地改过任何基线源码文件时会拒绝，先审查差异并恢复精确基线。没有 `--force` 绕过路径、版本或哈希检查。需要跳版本时，从真实旧版基线重新构建直达新版的包，或按明确的中间版本顺序逐次升级；不能拿 1.0.0→1.1.0 包套用其他起始版本。旧 schema v1 更新包须重新构建，不能沿用旧逐文件覆盖脚本。

当前只接受数据格式 1 且声明可回滚的包；要求格式迁移或破坏兼容性的发布需要单独的迁移、备份和回退方案，自动更新会拒绝。本次更新不修改真实 `.env`，事务在停止旧进程后备份 `data/` 和根目录数据库及 `-wal`、`-shm`、`-journal` 文件，确保回滚代码时恢复对应数据。备份位于私人运行目录，可能含全部账号、群配置和会话数据，不能对外分发。

AI 短期上下文默认原子保存到 `data/ai-context.json`，仍按群/成员隔离，仅保留最近 6 轮 / 20 分钟；重启不会延长过期时间。设 `STREAM_ROBOT_AI_CONTEXT_PERSIST=0` 可关闭。该文件包含群成员对话，应与配置、直播报告数据一起保护和备份。短暂停机时不能保证收齐所有外部实时事件。

## 构建可安全分享的源码

当前工作目录可能含真实数据库和备份，不能整体压缩发送。使用独立白名单构建器：

```bash
python3 scripts/build-source-release.py ../updates/stream-robot-source-1.1.0.zip --directory ../updates/release-1.1.0/source
python3 test/release-packaging.test.py
```

输出 ZIP、`.zip.sha256` 和 `.manifest.json`；ZIP 内带 `SOURCE_MANIFEST.json`，列出全部发布文件的路径、大小和 SHA-256。构建器只纳入明确的程序类型、指定字体/图标、OCR 脚本与三个固定模型、示例环境和说明，拒绝源码中的软链接/junction。真实 `.env`、配置、`data/`、数据库、`node_modules`、Python 虚拟环境、更新 inbox/control/备份、日志、缓存、审计截图、`.git` 均不打包；嵌套在代码目录中的同类文件也会被排除。新增资源类型必须先审查并调整白名单。构建器同时扫描真实 `.env` 中非空且至少 12 字符的 TOKEN / KEY / COOKIE / SECRET / PASSWORD 值是否出现在发布源码中，忽略明显示例占位；检测到时只报告变量名和相对文件路径，不输出凭据。可以用 `--secret-env /另一目录/.env` 扩展扫描来源。

发布前检查生成清单与 ZIP，而不是依赖 `.gitignore` 是否刚好覆盖全部状态。忽略规则已经补全，但不会自动移除历史已跟踪文件。分享仅使用生成的 ZIP 及核验文件；这些脚本不会上传 GitHub、推送镜像或发布任何文件。
