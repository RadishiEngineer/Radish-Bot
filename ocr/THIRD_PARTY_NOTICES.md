# OCR 第三方组件与模型

- RapidOCR 3.9.2：https://github.com/RapidAI/RapidOCR ，Copyright (c) 2021 RapidOCR Authors，Apache-2.0，许可全文见 `LICENSE-RapidOCR.txt`。
- PP-OCRv4 中文 mobile 模型来自 PaddleOCR，并通过 RapidOCR 官方模型源提供 ONNX 文件：https://github.com/PaddlePaddle/PaddleOCR ，Apache-2.0，许可全文见 `LICENSE-PaddleOCR.txt`。
- 随包附带 `models/det.onnx`、`models/cls.onnx`、`models/rec.onnx`，原始字节未经修改，仅将文件名简化；原始文件名、下载源和 SHA-256 见 `models/manifest.json`。
- ONNX Runtime 及其余 Python 依赖由安装脚本安装，不随更新包分发虚拟环境。依赖各自的许可随其安装包提供。

Bot 本身保留项目现有 AGPL-3.0-only 许可。
