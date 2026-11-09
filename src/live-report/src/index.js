/**
 * StarBot 直播报告生成器（Node.js 移植版）
 *
 * 本文件是 StarBot（https://github.com/Starlwr/StarBot，采用 AGPL-3.0 许可）
 * Python 版直播报告绘制部分的 Node.js 移植，为其衍生作品。
 * Copyright (C) 2022-2026 Starlwr 及 StarBot 贡献者（原始 Python 实现）。
 *
 * 本程序为自由软件：你可以在自由软件基金会发布的 GNU Affero 通用公共许可证
 * 第 3 版（且仅限第 3 版）的条款下重新发布和/或修改它。本程序按“现状”提供，
 * 不附带任何担保。完整许可证文本见仓库根目录的 LICENSE 文件。
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * StarBot 直播报告生成器 Node.js 版入口
 */
export { LiveReportGenerator } from "./painter/LiveReportGenerator.js";
export { PicGenerator } from "./painter/PicGenerator.js";
export { RankingGenerator } from "./painter/RankingGenerator.js";
export { Color, cssColor, rgbTuple } from "./painter/Color.js";
export { LiveReport } from "./core/model.js";
export { WordCloud, countWords, readStopWords } from "./wordcloud/WordCloud.js";
export { getLineDiagram } from "./charts/LineDiagram.js";
export { createSpline } from "./charts/spline.js";
export * as config from "./utils/config.js";
export { loadImage, maskRound, resizeTo, cropTo, timestampFormat, splitList,
         limitStrLength, bisectLeft, linspace } from "./utils/utils.js";
export { logger } from "./utils/logger.js";
