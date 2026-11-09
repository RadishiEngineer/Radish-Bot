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
 * 简易日志模块（对应 Python 版 loguru 的常用用法）
 */
function format(args) {
    return args.map(a => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
}

export const logger = {
    info: (...args) => console.log(`[${new Date().toISOString()}] INFO | ${format(args)}`),
    warning: (...args) => console.warn(`[${new Date().toISOString()}] WARNING | ${format(args)}`),
    error: (...args) => console.error(`[${new Date().toISOString()}] ERROR | ${format(args)}`),
    debug: (...args) => {
        if (process.env.STARBOT_DEBUG) {
            console.debug(`[${new Date().toISOString()}] DEBUG | ${format(args)}`);
        }
    }
};
