# 服务器本地 OCR

本功能使用 RapidOCR 3.9.2 + ONNX Runtime 1.23.2 CPU 版，固定中文 PP-OCRv4 mobile 检测与识别模型。Python 进程由 Node.js Bot 懒加载管理，模型只加载一次，通过标准输入输出通信，不监听网络端口，不使用 OneBot 的 `ocr_image` 接口。启动后单张图片识别无需联网或 GPU。

## Linux 服务器安装

需要 Python 3.10～3.13，以及项目已有的 Node.js 环境。以下为 Ubuntu / Debian 的系统依赖示例；其他发行版安装对应的 Python venv、OpenCV 动态库即可。

```bash
sudo apt-get update
sudo apt-get install -y python3 python3-venv libgl1 libglib2.0-0
cd /你的/bot目录
npm ci
bash scripts/setup-ocr.sh
npm run ocr:check
```

`setup-ocr.sh` 创建项目内 `.venv-ocr`，安装固定版本的 OCR 包，并检查 `ocr/models` 中的模型。增量更新包已附带三个模型，正常安装无需再次下载；缺少模型时，安装阶段从 RapidOCR 官方配置的模型源下载并校验。Python 包安装需要联网。

若系统默认 Python 版本不符合要求，可使用 `LOCAL_OCR_SETUP_PYTHON=python3.11 bash scripts/setup-ocr.sh`。不必替换系统默认 Python，也不要把 Windows 的 `.venv-ocr` 拷贝到 Linux。

## Windows 安装

在项目目录的 PowerShell 中运行：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup-ocr.ps1
npm run ocr:check
```

同样需要 Python 3.10～3.13。指定解释器可先设置 `$env:LOCAL_OCR_SETUP_PYTHON = 'C:\Python311\python.exe'`。安装时任何步骤失败都会停止，不会继续报告安装成功。

安装脚本通过 `PIP_NO_CACHE_DIR=1` 环境变量禁用 pip 下载缓存，并设置网络超时。变量会传给源码依赖的构建安装子进程，避免它们仍使用默认缓存目录、因临时文件写入异常而持续占用 CPU。仅在主命令中加 `--no-cache-dir` 无法覆盖这些子进程。手动安装时，先在 PowerShell 设置 `$env:PIP_NO_CACHE_DIR = '1'`，再运行 pip；已卡住的命令先按 Ctrl+C 中止。该配置不会关闭 HTTPS 证书验证，也不会删除已有缓存。

## 启用与处理规则

安装验证成功后重启 Bot，在 WebUI 自动群管理中启用图片检测并填写词库。QQ 账号仍须具有撤回权限。默认置信度阈值为 `0.8`，可全局设置，也可在监听对象的群设置中覆盖。

1. 普通文字消息命中词库：立即撤回并警告，无须等待 OCR。
2. 图片中达到阈值的文字命中词库：立即撤回并警告，无须调用 AI。
3. 本地识别各行均可信且未命中：放行，不调用 AI。
4. 无可信文字、部分行低于阈值、格式异常、进程不可用或超时：若已启用 AI 兜底，使用该群 AI 托管配置的模型与固定提示词提取文字和画面描述，再匹配词库。
5. OCR 与 AI 都失败，或关闭 AI 兜底后 OCR 无可靠结果：记录脱敏日志，跳过图片；不会仅凭失败撤回。

阈值越高，调用 AI 的机会越多。它是各行识别结果的置信度，并不能证明图片完全没有漏字。无文字图片也会触发 AI 兜底，因此仍可能产生模型调用费用。GIF 只识别首帧。

## 图片获取、负载与超时

图片数据仍来自 QQ 接入层：优先读取OneBot `get_image` 返回的原图缓存并校验 MD5，无法读取时从经过验证的 QQ 图片 CDN 下载。该接口用于获取原图。

RadishBot 和 OneBot 服务分容器运行时，如 QQ CDN 不允许下载，需把 OneBot 服务的 QQ 图片缓存以只读方式挂载到 Bot 容器，并保持 `get_image` 返回的绝对路径在 Bot 中可访问；仅在 OneBot 容器内有缓存，Bot 无法直接读取。

图片上限 8MB，像素上限 1600 万，推理前最长边缩放到 2048。OCR 同时推理 1 张图片、使用 1 个推理线程；群管理最多同时执行 2 个图片任务（含图片获取和 AI），最多等待 40 个任务，满队列会跳过并记录日志。文字管理不进入图片队列。

本地 OCR 还会合计正在推理和等待推理的图片数据，包含 Base64 编码与图片类型前缀。加入新图片后若超过 33,554,432 个字符，该次识别会返回队列已满。这个上限在模型启动期间也生效。

默认 OCR 初始化超时 30 秒、单张推理超时 20 秒。推理超时会终止进程，故障后冷却 30 秒，随后有新图片时重新启动。模型始终使用本地显式路径；缺少模型会报错并进入 AI 兜底，不会在处理群消息时自动下载。

`.env` 可选配置（已有文件无需覆盖）：

```dotenv
# 通常留空；自动使用项目 .venv-ocr。自定义时填写可执行文件路径，不附加参数。
LOCAL_OCR_PYTHON=
# 范围 1000～120000 毫秒，仅计算本地推理，不含图片下载。
LOCAL_OCR_TIMEOUT_MS=20000
```

`npm run ocr:check` 会在本地生成测试图片，验证中文、英文、透明图、空图、错误图片及进程复用，不连接 QQ 或调用 AI。若启动失败，先运行 `.venv-ocr/bin/python ocr/worker.py --prepare`（Windows 使用 `.venv-ocr/Scripts/python.exe`）查看依赖或模型错误；运行日志不会记录图片文字和原图地址。

参考：[RapidOCR 使用文档](https://rapidai.github.io/RapidOCRDocs/main/install_usage/rapidocr/usage/)。模型来源及许可见 [第三方说明](../ocr/THIRD_PARTY_NOTICES.md)。
