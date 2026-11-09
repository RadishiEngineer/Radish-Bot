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
 * 排行榜图片生成器（对应 Python 版 starbot/painter/RankingGenerator.py）
 */
import { createCanvas } from "@napi-rs/canvas";
import { Color, rgbTuple } from "./Color.js";
import { PicGenerator } from "./PicGenerator.js";
import { maskRound, resizeTo } from "../utils/utils.js";

export class RankingGenerator {
    /**
     * 生成排行榜中排行条图片
     *
     * @param {number} width 排行条长度
     * @param {number} height 排行条宽度
     * @param {Object|Array<number>} [startColor] 排行条渐变起始颜色。默认：深蓝色
     * @param {Object|Array<number>} [endColor] 排行条渐变终止颜色。默认：浅蓝色
     * @param {boolean} [reverse] 是否生成反向排行条，用于双向排行榜的负数排行条。默认：false
     * @returns {Canvas} 排行条画布
     */
    static __getRankBarPic(width, height,
                           startColor = Color.DEEPBLUE,
                           endColor = Color.LIGHTBLUE,
                           reverse = false) {
        let start = rgbTuple(startColor);
        let end = rgbTuple(endColor);
        if (reverse) {
            [start, end] = [end, start];
        }

        const rStep = (end[0] - start[0]) / width;
        const gStep = (end[1] - start[1]) / width;
        const bStep = (end[2] - start[2]) / width;

        const bar = createCanvas(width, 1);
        const bctx = bar.getContext("2d");
        const imageData = bctx.createImageData(width, 1);
        const data = imageData.data;

        let r = start[0], g = start[1], b = start[2];
        for (let i = 0; i < width; i++) {
            const o = i * 4;
            data[o] = Math.max(0, Math.min(255, Math.trunc(r)));
            data[o + 1] = Math.max(0, Math.min(255, Math.trunc(g)));
            data[o + 2] = Math.max(0, Math.min(255, Math.trunc(b)));
            data[o + 3] = 255;
            r += rStep;
            g += gStep;
            b += bStep;
        }
        bctx.putImageData(imageData, 0, 0);

        const result = createCanvas(width, height);
        const ctx = result.getContext("2d");
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(bar, 0, 0, width, 1, 0, 0, width, height);

        // 通过挖空三角形切出排行条端部的斜切角（对应 PIL mask polygon）
        ctx.globalCompositeOperation = "destination-out";
        ctx.beginPath();
        if (!reverse) {
            ctx.moveTo(width - height, height);
            ctx.lineTo(width, 0);
            ctx.lineTo(width, height);
        } else {
            ctx.moveTo(0, 0);
            ctx.lineTo(0, height);
            ctx.lineTo(height, height);
        }
        ctx.closePath();
        ctx.fill();

        return result;
    }

    /**
     * 绘制排行榜
     *
     * @param {number} rowSpace 行间距
     * @param {Array<Canvas|CanvasImage>} faces 头像图片列表，按照数量列表降序排序
     * @param {Array<string>} unames 昵称列表，按照数量列表降序排序
     * @param {Array<number>} counts 数量列表，降序排序
     * @param {number} width 排行榜图片宽度
     * @param {number|null} [topCount] 第一名数量，后续排行条长度会基于此数量计算长度。默认：自动取数量列表中第一名
     * @param {Object|Array<number>} [startColor] 排行条渐变起始颜色。默认：深蓝色
     * @param {Object|Array<number>} [endColor] 排行条渐变终止颜色。默认：浅蓝色
     * @returns {Canvas} 排行榜画布
     */
    static getRanking(rowSpace, faces, unames, counts, width,
                      topCount = null,
                      startColor = Color.DEEPBLUE,
                      endColor = Color.LIGHTBLUE) {
        const count = counts.length;
        if (count === 0 || faces.length !== unames.length || unames.length !== counts.length) {
            throw new Error("绘制排行榜错误, 头像昵称列表与数量列表长度不匹配");
        }

        const faceSize = 100;
        const offset = 10;
        const barHeight = 30;

        const barX = faceSize - offset;
        const topBarWidth = width - faceSize + offset;
        if (topCount == null) {
            topCount = counts[0];
        }

        const chart = new PicGenerator(width, faceSize * count + rowSpace * (count - 1));
        chart.setRowSpace(rowSpace);
        for (let i = 0; i < count; i++) {
            const barWidth = Math.trunc(counts[i] / topCount * topBarWidth);
            if (barWidth !== 0) {
                const bar = this.__getRankBarPic(barWidth, barHeight, startColor, endColor);
                chart.drawImgAlpha(bar, [barX, chart.y + Math.trunc((faceSize - barHeight) / 2)]);
            }
            chart.drawTip(unames[i], Color.BLACK, [barX + offset * 2, chart.y]);
            const countPos = [Math.max(chart.x + barWidth, barX + offset * 3 + chart.getTipLength(unames[i])), chart.y];
            chart.drawTip(String(counts[i]), undefined, countPos);
            chart.drawImgAlpha(maskRound(resizeTo(faces[i], faceSize, faceSize)));
        }

        return chart.img;
    }

    /**
     * 绘制双向排行榜
     *
     * @param {number} rowSpace 行间距
     * @param {Array<Canvas|CanvasImage>} faces 头像图片列表，按照数量列表降序排序
     * @param {Array<string>} unames 昵称列表，按照数量列表降序排序
     * @param {Array<number>} counts 数量列表，降序排序（可为负数）
     * @param {number} width 排行榜图片宽度
     * @param {number|null} [topCount] 第一名数量。默认：自动取数量列表中绝对值最大者
     * @param {Object|Array<number>} [startColor] 正向排行条渐变起始颜色，数量为正时使用。默认：深红色
     * @param {Object|Array<number>} [endColor] 正向排行条渐变终止颜色，数量为正时使用。默认：浅红色
     * @param {Object|Array<number>} [reverseStartColor] 反向排行条渐变起始颜色，数量为负时使用。默认：深绿色
     * @param {Object|Array<number>} [reverseEndColor] 反向排行条渐变终止颜色，数量为负时使用。默认：浅绿色
     * @returns {Canvas} 排行榜画布
     */
    static getDoubleRanking(rowSpace, faces, unames, counts, width,
                            topCount = null,
                            startColor = Color.DEEPRED,
                            endColor = Color.LIGHTRED,
                            reverseStartColor = Color.DEEPGREEN,
                            reverseEndColor = Color.LIGHTGREEN) {
        const count = counts.length;
        if (count === 0 || faces.length !== unames.length || unames.length !== counts.length) {
            throw new Error("绘制排行榜错误, 头像昵称列表与数量列表长度不匹配");
        }

        const faceSize = 100;
        const offset = 10;
        const barHeight = 30;

        const faceX = Math.trunc((width - faceSize) / 2);
        const barX = faceX + faceSize - offset;
        const reverseBarX = faceX + offset;
        const topBarWidth = (width - faceSize) / 2 + offset;
        if (topCount == null) {
            topCount = Math.max(Math.max(...counts), Math.abs(Math.min(...counts)));
        }

        const chart = new PicGenerator(width, faceSize * count + rowSpace * (count - 1));
        chart.setRowSpace(rowSpace);
        for (let i = 0; i < count; i++) {
            const barWidth = topCount !== 0 ? Math.trunc(Math.abs(counts[i]) / topCount * topBarWidth) : 0.1;
            if (barWidth !== 0) {
                if (counts[i] > 0) {
                    const bar = this.__getRankBarPic(barWidth, barHeight, startColor, endColor);
                    chart.drawImgAlpha(bar, [barX, chart.y + Math.trunc((faceSize - barHeight) / 2)]);
                } else if (counts[i] < 0) {
                    const bar = this.__getRankBarPic(barWidth, barHeight, reverseStartColor, reverseEndColor, true);
                    chart.drawImgAlpha(bar, [reverseBarX - barWidth, chart.y + Math.trunc((faceSize - barHeight) / 2)]);
                }
            }
            if (counts[i] >= 0) {
                chart.drawTip(unames[i], Color.BLACK, [barX + offset * 2, chart.y]);
                const countPos = [Math.max(faceX + barWidth, barX + offset * 3 + chart.getTipLength(unames[i])), chart.y];
                chart.drawTip(String(counts[i]), undefined, countPos);
            } else {
                const unameLength = chart.getTipLength(unames[i]);
                const countLength = chart.getTipLength(String(counts[i]));
                chart.drawTip(unames[i], Color.BLACK, [reverseBarX - offset * 2 - unameLength, chart.y]);
                const countPos = [Math.min(faceX + faceSize - barWidth - countLength,
                                          reverseBarX - offset * 3 - unameLength - countLength), chart.y];
                chart.drawTip(String(counts[i]), undefined, countPos);
            }
            chart.setPos(faceX).drawImgAlpha(maskRound(resizeTo(faces[i], faceSize, faceSize)));
            chart.setPos(0);
        }

        return chart.img;
    }
}
