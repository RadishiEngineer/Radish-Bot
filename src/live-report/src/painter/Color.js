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
 * 常用颜色 RGB 枚举（对应 PicGenerator.py 中的 Color 枚举）
 * 颜色值以 { r, g, b } 对象表示，与自定义 [r, g, b] 数组可互换使用
 */
export const Color = Object.freeze({
    BLACK: { r: 0, g: 0, b: 0 },
    WHITE: { r: 255, g: 255, b: 255 },
    GRAY: { r: 169, g: 169, b: 169 },
    LIGHTGRAY: { r: 244, g: 244, b: 244 },
    RED: { r: 150, g: 0, b: 0 },
    GREEN: { r: 0, g: 150, b: 0 },
    DEEPBLUE: { r: 55, g: 187, b: 248 },
    LIGHTBLUE: { r: 175, g: 238, b: 238 },
    DEEPRED: { r: 240, g: 128, b: 128 },
    LIGHTRED: { r: 255, g: 220, b: 220 },
    DEEPGREEN: { r: 0, g: 255, b: 0 },
    LIGHTGREEN: { r: 184, g: 255, b: 184 },
    CRIMSON: { r: 220, g: 20, b: 60 },
    FUCHSIA: { r: 255, g: 0, b: 255 },
    DEEPSKYBLUE: { r: 0, g: 191, b: 255 },
    LINK: { r: 23, g: 139, b: 207 },
    PINK: { r: 251, g: 114, b: 153 }
});

/**
 * 将颜色（Color 枚举、[r, g, b] 数组或 CSS 字符串）转换为 CSS 颜色字符串
 *
 * @param {Object|Array<number>|string} color 颜色
 * @returns {string} CSS 颜色字符串
 */
export function cssColor(color) {
    if (typeof color === "string") {
        return color;
    }
    if (Array.isArray(color)) {
        return `rgb(${clamp255(color[0])},${clamp255(color[1])},${clamp255(color[2])})`;
    }
    return `rgb(${clamp255(color.r)},${clamp255(color.g)},${clamp255(color.b)})`;
}

/**
 * 将颜色转换为 [r, g, b] 数组（用于逐像素计算）
 *
 * @param {Object|Array<number>} color 颜色
 * @returns {Array<number>} [r, g, b] 数组
 */
export function rgbTuple(color) {
    if (Array.isArray(color)) {
        return color;
    }
    return [color.r, color.g, color.b];
}

function clamp255(v) {
    return Math.max(0, Math.min(255, Math.round(v)));
}
