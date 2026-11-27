# 分享源码包说明

当前工作目录可能包含真实数据库、配置和更新备份，**不要直接压缩整个目录**。请只分享白名单构建器生成的源码包：

```bash
cd stream-robot
python3 scripts/build-source-release.py ../updates/stream-robot-source-1.2.2.zip
```

Windows 使用 `python`。输出 ZIP、SHA-256 校验文件和逐文件 manifest。测试脚本与 Windows ASR 原型仅保存在本地归档，不进入仓库当前版本、源码包或 Docker 包；发布前应核对清单与压缩包内容。

源码包包含程序与界面、锁定依赖定义、说明和部署脚本、必要字体/图标、本地 OCR 固定模型，以及没有真实凭据的 `.env.example`。真实 `.env`、全部 `data/`（包括 AI 对话与直播报告）、`guild1.db` 及其他数据库和 sidecar、更新备份/inbox/control、依赖与虚拟环境、审计截图、日志和缓存均被排除；代码目录里误放的同类文件也会被排除。请对照 ZIP 内的 `SOURCE_MANIFEST.json` 审查发布内容。

NapCat 需要单独安装，源码包不含其安装脚本或安装包。请按 [NapCat 官方文档](https://napneko.github.io/guide/napcat) 安装，并在启动 Bot 前登录 QQ。

收到源码后：

1. 安装 Node.js 22.x～24.x；管理器和可选 OCR 需要 Python 3.10～3.13。
2. 在解压的项目目录执行 `npm ci`，按需安装和验证 [本地 OCR](docs/local-ocr.md)。
3. 将 `.env.example` 复制成自己的 `.env`，填写 NapCat HTTP 地址和至少 16 字符的 Token。NapCat 需先启动 HTTP **服务器**适配器；AI 事件通过 HTTP **客户端**上报 `http://127.0.0.1:3001/onebot/event`。
4. 使用普通 `npm start`，或配置独立管理员更新凭据后用 `python3 scripts/update-manager.py /你的/bot目录` 托管。普通启动不支持应用内更新。
5. 访问 `http://127.0.0.1:3001` 添加自己的直播间、QQ群和需要的 B站 Cookie。远程管理必须经过受控 HTTPS 反向代理和站点登录。
6. 使用 QQ 管理员指令时，配置 NapCat 事件签名并为对应监听对象填写管理员 QQ。配置步骤见 [QQ 管理员模式](docs/admin-commands.md)。

源码更新仅允许管理员使用本机放置的受信任包，且严格匹配版本和旧文件哈希。Docker 使用镜像更新并单独重建 Bot 服务。首次迁移、回滚与数据保护见 [安全更新说明](docs/update-safety.md)。
