# Windows 本地音频采集与转写

这是 Windows CPU 本地试验版，先验证内存和处理速度。采集、解码、VAD 与语音转文字均在本机完成；识别进程通过本机管道通信，不提供网络服务。当前提供命令行预览和性能测试，尚未将语音内容接入直播间 AI 上下文、自动回复或 WebUI。Linux / Docker 暂未实现部署与验证。

## 安装

需要 Windows x64、64 位 Python 3.10 或更新版本；本次测试为 Python 3.10.11。进入项目 `stream-robot` 目录，在 PowerShell 执行：

```powershell
npm run asr:setup
npm run asr:sample
```

安装脚本只创建项目内的 `.venv-asr`，不安装全局 Python 包。依赖版本固定在 `asr/requirements-windows.txt`；PyAV 通过 wheel 提供解码库，无需另外安装系统 FFmpeg。首次安装需要联网下载依赖和公开模型，测试样本通过单独命令下载。模型在 `.cache/asr-models/faster-whisper-tiny`，样本在 `.cache/asr-fixtures/zh-public-test.wav`。

如需指定 Python：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/setup-local-asr.ps1 -Python 'D:\Program Files\Python310\python.exe'
```

可选的 base 模型通过以下命令单独准备；每次只启动一个模型：

```powershell
npm run asr:prepare -- --model base
```

模型下载固定到仓库 revision，下载后生成 `local-model.json`，记录文件大小和 SHA256。运行识别时只接受现有本地模型目录，启用离线设置，不会根据模型名下载权重，也不读取机器人 `.env` 或 AI API 配置。

## 本地预览

固定测试样本：

```powershell
npm run asr:preview -- --model-dir .cache/asr-models/faster-whisper-tiny --audio .cache/asr-fixtures/zh-public-test.wav --seconds 6 --chunk-seconds 3 --threads 2 --report-dir .cache/asr-reports/sample --timeout 60
```

指定房间 `9308312`，每 10 秒处理一块，共采集最多 60 秒：

```powershell
npm run asr:preview -- --model-dir .cache/asr-models/faster-whisper-tiny --room 9308312 --seconds 60 --chunk-seconds 10 --threads 2 --report-dir .cache/asr-reports/room-9308312 --timeout 180
```

默认终端和 `report.json` 只包含字符数、分块数、时长、耗时和内存，`memory-samples.csv` 记录进程树采样。需要查看转写时追加 `--show-text`；需要持久保存到本机报告时追加 `--save-transcript`。二者都是显式选项。原始音频仅写入预览过程的临时分块，每块识别后删除，结束或超时后由外层监督进程清理。程序或操作系统被强制终止时，需手动检查报告目录下残留的 `.preview-audio-*` 临时目录。

这里的“本地处理”指音频与转写不上传到 ASR 或聊天服务。直播测试仍需向 B站获取公开音视频流；Streamlink 只使用明确传入的房间号，不读取账号 Cookie。当前插件通常取得音视频混合流，虽然只解码音频，网络下载仍可能包含视频。限制为每次最多 120 秒、每块 1–30 秒、最多下载 128 MiB，默认缓冲 2 MiB，并有网络读取超时和整个进程的绝对超时。未开播、轮播、需要权限或平台限制时可能无法取得公共流，不会切换到其他房间。

## 固定样本内存基准

```powershell
npm run asr:benchmark -- --model-dir .cache/asr-models/faster-whisper-tiny --audio .cache/asr-fixtures/zh-public-test.wav --threads 2 --repeat 5 --output-dir .cache/asr-reports/tiny-benchmark
```

用 `--repeat 30` 可观察多轮趋势，用 base 目录可做模型对照。基准要求 30 秒以内的本地 PCM WAV；`--include-transcript` 为本地报告保存文本的显式选项，默认不保存。每次启动一个新的 ASR 工作进程，在同一进程内重复处理相同样本，不清空 Windows 文件缓存。

转写默认使用 2 个推理线程，NumPy / BLAS 辅助线程固定为 1，避免 Windows 默认多线程工作区造成额外提交内存。设置只影响本次子进程，不修改系统环境。

报告区分两种内存：RSS 为当前驻留物理内存，Windows private commit 为该进程树的私有提交内存，后者可能由 RAM 或分页文件支持。内存紧张时 RSS 会受到换页影响，不能仅凭较低 RSS 判断部署只需同等内存。采样间隔 0.1 秒，可能遗漏短峰值；进程 RSS 求和也可能重复计算共享页。基准只包含 ASR 工作进程树，一体化预览包含采集与 ASR 工作进程树，均排除监督程序、Node 机器人和其他应用。

实测数值与测试限制见本次更新目录中的 `verification/RESULTS.md`。短测试仅证明当前输入与环境可运行，不能代表长时间直播的识别质量、噪声环境表现或内存上限。

## 后续接入弹幕时的边界

本版不把转写内容发给现有弹幕模型。将来接入外部聊天 API 时，传给模型的语音转写文本也会离开本机，需要先明确是否允许；若要求音频及其内容都留在本机，应使用本地聊天模型。届时还需要加入语音片段时效、静音和重复识别过滤、与弹幕时间线对齐、回复冷却，并保持来源为“直播音频、说话人未知”，不能仅凭音色认定主播身份。

固定时长切块可能截断词句；当前验证的是本地采集与资源使用，尚未实现跨块语义合并、说话人分离或长期任务恢复。Linux 版应在 Windows 资源结果确认后单独测试，不能直接套用 Windows 的 private commit 数据。

## 公开来源

- [faster-whisper 官方项目](https://github.com/SYSTRAN/faster-whisper)：CPU INT8 推理接口。
- [tiny 模型](https://huggingface.co/Systran/faster-whisper-tiny/tree/d90ca5fe260221311c53c58e660288d3deb8d356) 与 [base 模型](https://huggingface.co/Systran/faster-whisper-base/tree/ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66)：本次固定 revision。
- [FunASR 官方公开中文样例用法](https://github.com/modelscope/FunASR/blob/main/README.md)：测试时下载公开样本，SHA256 为 `a1bd32dc78493c123f9625a66deee562aed2895f53fbc39f2cca3be7e6f4f20f`，时长 5.5466875 秒。样本与模型缓存不放入源码包；未对该样本另行声明许可证。
