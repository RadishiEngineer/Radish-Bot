# Windows 本地语音原型

在项目根目录执行 `npm run asr:setup` 安装独立的 `.venv-asr` 环境和 tiny 模型。首次安装联网下载依赖及公开模型，识别阶段只使用本地模型和 CPU INT8。

完整操作说明与 Windows 实测结果见 [本地语音说明](../docs/local-asr-windows.md)。

| 入口 | 用途 |
| --- | --- |
| `prepare.py` | 显式下载固定 revision 的公开模型，并生成逐文件 SHA256 清单 |
| `download-test-sample.py` | 下载 FunASR 官方公开中文测试样本，不上传本地文件 |
| `capture.py` | 本地媒体或指定公共直播间，分块解码成 16 kHz 单声道 PCM |
| `worker.py` | 常驻 CPU INT8 转写进程，stdin/stdout JSONL，禁止自动下载模型 |
| `preview.py` | 采集与转写一体化预览、整个工作进程树内存采样、绝对超时及清理 |
| `benchmark.py` | 固定本地 PCM WAV 重复识别，分别测加载、首次与后续内存 |

预览默认只记录字符数、耗时和内存。`--show-text` 才在本机终端显示文本，`--save-transcript` 才把文本写入本地报告。工具不调用聊天 API、不将音频转写交给弹幕模型、不发送弹幕。

本版只在 Windows 验证；每次预览最多 120 秒，每块最多 30 秒。模型、依赖、音频、转写报告均应保存在本地缓存或其他专用目录，不加入源码包。
