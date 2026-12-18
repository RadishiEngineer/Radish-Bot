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
 * 通用工具库（对应 Python 版 starbot/utils/utils.py 中绘图相关函数）
 */
import fs from "node:fs";
import { createCanvas, Image as CanvasImage, Canvas } from "@napi-rs/canvas";

/**
 * 判断传入值是否为可绘制的图片对象（Canvas 或已加载的 Image）
 *
 * @param {any} img 待判断的值
 * @returns {boolean} 是否为图片对象
 */
export function isDrawableImage(img) {
    return img instanceof Canvas || img instanceof CanvasImage;
}

/**
 * 将各类图片来源统一加载为可绘制的 Image
 * 支持：Image/Canvas 实例、Buffer（PNG/JPEG 等原始字节）、
 * { base64: "..." } 对象、本地文件路径、http(s) 链接
 * 注意：纯 base64 字符串请包装为 { base64: ... } 或传入 Buffer，以与文件路径区分
 *
 * @param {any} src 图片来源
 * @returns {Promise<CanvasImage>} 加载后的图片
 */
export async function loadImage(src, signal) {
    if (src == null) {
        throw new Error("图片来源为空");
    }
    if (isDrawableImage(src)) {
        return src;
    }
    const { loadImage: nativeLoadImage } = await import("@napi-rs/canvas");
    if (Buffer.isBuffer(src) || src instanceof Uint8Array) {
        return nativeLoadImage(src);
    }
    if (typeof src === "object" && typeof src.base64 === "string") {
        return nativeLoadImage(Buffer.from(src.base64, "base64"));
    }
    if (typeof src === "string") {
        if (src.startsWith("data:")) {
            return nativeLoadImage(Buffer.from(src.slice(src.indexOf(",") + 1), "base64"));
        }
        if (src.startsWith("http://") || src.startsWith("https://")) {
            const response = await fetch(src, { signal: signal ?? AbortSignal.timeout(8000) });
            const limit = 5 * 1024 * 1024;
            if (!response.ok || !response.body || Number(response.headers.get("content-length")) > limit) {
                await response.body?.cancel();
                throw new Error("读取网络图片失败或超出大小限制");
            }
            const chunks = [];
            let size = 0;
            for await (const chunk of response.body) {
                size += chunk.length;
                if (size > limit) throw new Error("网络图片超出大小限制");
                chunks.push(chunk);
            }
            return nativeLoadImage(Buffer.concat(chunks, size));
        }
        return nativeLoadImage(fs.readFileSync(src));
    }
    throw new Error(`不支持的图片来源类型: ${typeof src}`);
}

/**
 * 将图片复制为新的 Canvas
 *
 * @param {Canvas|CanvasImage} img 源图片
 * @param {number} [width] 目标宽度，默认源宽度
 * @param {number} [height] 目标高度，默认源高度
 * @returns {Canvas} 复制出的画布
 */
export function toCanvas(img, width = img.width, height = img.height) {
    const canvas = createCanvas(Math.max(1, Math.round(width)), Math.max(1, Math.round(height)));
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas;
}

/**
 * 等比缩放图片到指定尺寸
 *
 * @param {Canvas|CanvasImage} img 源图片
 * @param {number} width 目标宽度
 * @param {number} height 目标高度
 * @returns {Canvas} 缩放后的画布
 */
export function resizeTo(img, width, height) {
    const canvas = createCanvas(Math.max(1, Math.round(width)), Math.max(1, Math.round(height)));
    canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas;
}

/**
 * 裁剪画布指定区域并返回新画布
 *
 * @param {Canvas|CanvasImage} img 源图片
 * @param {number} x 裁剪左上角 x 坐标
 * @param {number} y 裁剪左上角 y 坐标
 * @param {number} width 裁剪宽度
 * @param {number} height 裁剪高度
 * @returns {Canvas} 裁剪出的画布
 */
export function cropTo(img, x, y, width, height) {
    const w = Math.max(0, Math.round(width));
    const h = Math.max(0, Math.round(height));
    const canvas = createCanvas(Math.max(1, w), Math.max(1, h));
    const ctx = canvas.getContext("2d");
    if (w > 0 && h > 0) {
        ctx.drawImage(img, x, y, w, h, 0, 0, w, h);
    }
    return canvas;
}

/**
 * 计算图片中非全零像素的包围盒（对应 PIL Image.getbbox）
 *
 * @param {Canvas|CanvasImage} img 源图片
 * @returns {Array<number>|null} [x, y, x1, y1] 包围盒，图片全透明时返回 null
 */
export function getBBox(img) {
    const canvas = img instanceof Canvas ? img : toCanvas(img);
    const { width, height } = canvas;
    const data = canvas.getContext("2d").getImageData(0, 0, width, height).data;
    let minX = width, minY = height, maxX = -1, maxY = -1;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const o = (y * width + x) * 4;
            if (data[o] !== 0 || data[o + 1] !== 0 || data[o + 2] !== 0 || data[o + 3] !== 0) {
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
            }
        }
    }
    if (maxX < 0) {
        return null;
    }
    return [minX, minY, maxX + 1, maxY + 1];
}

/**
 * 将图片转换为圆形（对应 mask_round，返回新画布）
 *
 * @param {Canvas|CanvasImage} img 原图片
 * @returns {Canvas} 圆形图片
 */
export function maskRound(img) {
    const { width, height } = img;
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0);
    ctx.globalCompositeOperation = "destination-in";
    ctx.beginPath();
    ctx.ellipse(width / 2, height / 2, width / 2, height / 2, 0, 0, Math.PI * 2);
    ctx.closePath();
    ctx.fill();
    return canvas;
}

/**
 * 时间戳格式化，支持 %Y %m %d %H %M %S 占位符（对应 timestamp_format，使用本地时区）
 *
 * @param {number} timestamp 秒级时间戳
 * @param {string} formatStr 格式化字符串
 * @returns {string} 格式化后的字符串
 */
export function timestampFormat(timestamp, formatStr) {
    const d = new Date(timestamp * 1000);
    const pad = (n) => String(n).padStart(2, "0");
    return formatStr
        .replace(/%Y/g, String(d.getFullYear()))
        .replace(/%m/g, pad(d.getMonth() + 1))
        .replace(/%d/g, pad(d.getDate()))
        .replace(/%H/g, pad(d.getHours()))
        .replace(/%M/g, pad(d.getMinutes()))
        .replace(/%S/g, pad(d.getSeconds()));
}

/**
 * 将传入列表划分为若干子列表，每个子列表包含 n 个元素（对应 split_list）
 *
 * @param {Array} lst 要划分的列表
 * @param {number} n 每个子列表包含的元素数量
 * @returns {Array<Array>} 划分后的若干子列表组成的列表
 */
export function splitList(lst, n) {
    const subLists = [];
    for (let i = 0; i < lst.length; i += n) {
        subLists.push(lst.slice(i, i + n));
    }
    return subLists;
}

/**
 * 限制字符串最大长度，将超出长度的部分截去，并添加 "..."（对应 limit_str_length）
 * 与 Python 一致按 Unicode 码点计数
 *
 * @param {string} originStr 原字符串
 * @param {number} limit 要限制的最大长度
 * @returns {string} 处理后的字符串
 */
export function limitStrLength(originStr, limit) {
    const chars = Array.from(originStr);
    return chars.length > limit ? `${chars.slice(0, limit).join("")}...` : originStr;
}

/**
 * Python 风格取模（结果与除数同号），用于复现 Python 中负数取模的行为
 *
 * @param {number} a 被取模数
 * @param {number} b 模
 * @returns {number} 结果
 */
export function pythonMod(a, b) {
    return ((a % b) + b) % b;
}

/**
 * 二分查找，返回第一个大于等于 x 的元素下标（对应 bisect.bisect_left）
 *
 * @param {Array<number>} arr 有序数组
 * @param {number} x 查找值
 * @returns {number} 下标
 */
export function bisectLeft(arr, x) {
    let lo = 0, hi = arr.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (arr[mid] < x) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    return lo;
}

/**
 * 等差数列，包含首尾（对应 numpy.linspace）
 *
 * @param {number} start 起始值
 * @param {number} end 结束值
 * @param {number} num 点数
 * @returns {Array<number>} 等差数列
 */
export function linspace(start, end, num) {
    if (num === 1) {
        return [start];
    }
    const step = (end - start) / (num - 1);
    return Array.from({ length: num }, (_, i) => start + step * i);
}
