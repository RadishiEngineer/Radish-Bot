# RadishBot 源码分享指南

从 RadishBot 项目根目录运行以下命令生成源码 ZIP。将示例版本替换为 `package.json` 中的版本。Windows PowerShell 使用 `python`，Linux 或 macOS 通常使用 `python3`。

```bash
python3 scripts/build-source-release.py ../radishbot-source-1.2.3.zip
```

脚本按白名单收集源码、依赖锁文件、配置模板和资源，并生成 SHA-256 校验文件。分享生成的 ZIP 和校验文件即可。真实 `.env`、`data/`、QQ 登录数据、日志和更新备份应保存在部署机器上。

接收方解压后，在包含 `package.json` 的目录按对应操作系统的步骤安装依赖、设置 `.env` 并启动。OneBot 11 协议框架须在部署环境中另行准备。HTTP API 用于发送消息，已签名的 HTTP POST 上报用于群管理、AI 托管和 QQ 管理员指令。 [启动与配置](README.md#启动前准备)

如需同时发布 Docker Compose 包和源码包，可在项目根目录执行：

```bash
python3 scripts/build-release-pair.py --version 1.2.3 --output releases/v1.2.3
```

完整部署、升级和数据备份流程见 [安全更新与源码发布](docs/update-safety.md)。
