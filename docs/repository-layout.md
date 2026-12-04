# 服务器部署仓库文件说明

当前仓库用于服务器上的 Bot 源码部署和 Docker Compose 部署。2026-11-24 整理时，测试脚本与 Windows ASR 原型已从当前工作树移除，并在仓库外的本地归档中保留原文件、完整整理前快照与逐文件 SHA-256 清单。Git 历史保持完整。

## 已归档移除

| 类别 | 文件数 | 原路径 | 原因 |
| --- | ---: | --- | --- |
| Bot 自动化测试及模拟夹具 | 53 | `test/` | 用于开发验证，服务器运行不需要 |
| Docker 回归测试 | 3 | `deploy/docker/docker/test_*.py` | 用于部署源码验证，启动和健康检查不依赖 |
| Windows ASR 原型与说明 | 11 | `asr/`、`scripts/setup-local-asr.ps1`、`docs/local-asr-windows.md`、`docs/live-audio-stt.md` | 未接入 Bot，服务器版不使用 |
| 编辑器、空白服务器配置和未启用构建检查模板 | 3 | `.zcodeignore`、`.htaccess`、`deploy/docker/docker/publish-image.yml.example` | 不参与 Bot 运行，示例模板引用了已归档测试 |

对应的 npm 测试和 ASR 命令已移除；GitHub Actions 只负责构建源码包、Docker 包和校验清单。两种压缩包均不包含上述归档内容或 CI 工作流。

## 保留的文件及用途

| 范围 | 用途 |
| --- | --- |
| `src/`、`public/` | Bot 运行逻辑、WebUI 与静态资源 |
| `scripts/start-bot.js` | 正常启动与重启入口，不能随测试一起删除 |
| `scripts/update-manager.py`、`scripts/apply-incremental-update.py` | 服务器更新托管、校验与回滚 |
| `scripts/check-ocr.js`、`scripts/setup-ocr.*` | 图片审核所需 OCR 安装与诊断 |
| `ocr/`、`resources/starbot/` | OCR 模型、报告字体与图片，以及相应许可证 |
| `deploy/docker/` | Dockerfile、Compose、初始化、监督进程、健康检查与镜像更新 |
| `scripts/build-*.py` | 发布和增量更新包构建工具；日常启动不用，但维护发布需要 |
| `package.json`、`package-lock.json`、`.env.example` | 依赖定义、锁定版本与无真实凭据的配置模板 |
| `README.md`、`SHARE_README.md`、`docs/`、许可证 | 安装、功能、更新和资源授权说明 |
| `.github/workflows/ci.yml` | 在 GitHub 构建源码及 Docker 下载包，仅仓库保留 |

## 本地私有内容

真实 `.env`、`data/`、数据库及其 sidecar、OneBot 服务的 QQ 登录数据、依赖目录、虚拟环境、日志、缓存、更新备份和本地归档不上传、不打包。当前本地已有的这些文件继续原地保存；不能通过清理源码删除真实运行数据。

`.gitignore` 额外排除测试、ASR、独立凭据文件、签名密钥和本地归档。白名单构建器与 Docker 上下文规则也排除已归档脚本，防止它们被复制回来后意外进入新包。发布时使用构建结果，不能整体压缩本地目录。
