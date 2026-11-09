# 历史 2026-10-06 增量包说明

此文件保留历史发布记录。该批包使用旧 manifest v1 与逐文件覆盖流程，不满足 1.1.0 的管理员权限、互斥锁、启动验证和自动回滚要求；不要继续使用旧 `--force` 或旧 `apply-update.py` 操作生产目录。

当前更新流程请阅读 [安全更新与源码发布](update-safety.md)。从精确解压基线重新运行 `scripts/build-incremental-update.py`，生成有 `fromVersion`、`toVersion`、逐文件旧/新 SHA-256、写入/删除操作的 manifest v2 包。多个历史 `1.0.0` 副本必须以旧文件哈希确认身份，版本不符或本地修改会拒绝更新；跳版本必须重新构建对应起点的直达包。

本地 OCR 的安装与平台依赖见 [本地 OCR](local-ocr.md)。真实 `.env`、`data/`、数据库及更新备份均不得进入发布包。
