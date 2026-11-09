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
 * 折线图渲染
 * 对齐 Python 版 __get_line_diagram（matplotlib + axisartist 浮动坐标轴）的视觉样式：
 * - 画布尺寸 width × width*0.75（对应 figsize=(width/100, width/100*0.75), dpi=100）
 * - 默认绘图区占比 [0.125, 0.11, 0.775, 0.77]
 * - 经过数据原点 (0, 0) 的浮动坐标轴，端部带箭头
 * - 红色曲线，相邻数据点与 y=0 之间按符号填充红色/绿色半透明区域
 * - 灰色虚线网格（alpha 0.5，matplotlib 默认 axisbelow=False，网格绘制在填充之上）
 */
import { createCanvas } from "@napi-rs/canvas";

/**
 * 绘制折线图
 *
 * @param {Object} opts 绘图参数
 * @param {Array<number>} opts.xs x 轴数据
 * @param {Array<number>} opts.ys y 轴数据
 * @param {Array<number>} opts.xticks x 轴标签点
 * @param {Array<number>} opts.yticks y 轴标签点
 * @param {Array<string>} opts.xlabels x 轴标签（为空时显示刻度值）
 * @param {Array<string>} opts.ylabels y 轴标签（为空时显示刻度值）
 * @param {Array<number>} opts.xlimits x 轴范围
 * @param {Array<number>} opts.ylimits y 轴范围
 * @param {number} opts.width 折线图图片宽度
 * @returns {Canvas} 折线图画布
 */
export function getLineDiagram({ xs, ys, xticks, yticks, xlabels, ylabels, xlimits, ylimits, width }) {
    const W = Math.round(width);
    const H = Math.round(width * 0.75);
    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext("2d");

    // matplotlib savefig 默认白色背景
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, W, H);

    // 默认子图区域 [left, bottom, width, height] = [0.125, 0.11, 0.775, 0.77]
    const L = 0.125 * W, R = 0.875 * W;
    const T = 0.12 * H, B = 0.89 * H;

    let [xmin, xmax] = xlimits;
    let [ymin, ymax] = ylimits;
    if (xmin === xmax) {
        const padding = Math.max(1, Math.abs(xmin) * 0.05);
        xmin -= padding;
        xmax += padding;
    }
    if (ymin === ymax) {
        const padding = Math.max(1, Math.abs(ymin) * 0.05);
        ymin -= padding;
        ymax += padding;
    }
    const px = (x) => L + (x - xmin) / (xmax - xmin) * (R - L);
    const py = (y) => B - (y - ymin) / (ymax - ymin) * (B - T);
    const zeroY = py(0);
    const zeroX = px(0);

    // 相邻数据点与 y=0 之间的填充区域：两端均 >= 0 填红色，否则填绿色
    for (let i = 0; i < ys.length - 1; i++) {
        ctx.beginPath();
        ctx.moveTo(px(xs[i]), zeroY);
        ctx.lineTo(px(xs[i + 1]), zeroY);
        ctx.lineTo(px(xs[i + 1]), py(ys[i + 1]));
        ctx.lineTo(px(xs[i]), py(ys[i]));
        ctx.closePath();
        ctx.fillStyle = ys[i] >= 0 && ys[i + 1] >= 0 ? "rgba(255,0,0,0.3)" : "rgba(0,128,0,0.3)";
        ctx.fill();
    }

    // 灰色虚线网格（matplotlib grid 默认色 #b0b0b0, '--', alpha 0.5）
    ctx.save();
    ctx.strokeStyle = "rgba(176,176,176,0.5)";
    ctx.lineWidth = 0.8;
    ctx.setLineDash([9, 2.5]);
    ctx.beginPath();
    for (const t of xticks) {
        ctx.moveTo(px(t), T);
        ctx.lineTo(px(t), B);
    }
    for (const t of yticks) {
        ctx.moveTo(L, py(t));
        ctx.lineTo(R, py(t));
    }
    ctx.stroke();
    ctx.restore();

    // 浮动坐标轴：x 轴经过 y=0，y 轴经过 x=0，端部箭头
    ctx.strokeStyle = "black";
    ctx.fillStyle = "black";
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.moveTo(L, zeroY);
    ctx.lineTo(R, zeroY);
    ctx.moveTo(zeroX, B);
    ctx.lineTo(zeroX, T);
    ctx.stroke();
    // x 轴右端箭头
    ctx.beginPath();
    ctx.moveTo(R + 2, zeroY);
    ctx.lineTo(R - 8, zeroY - 4);
    ctx.lineTo(R - 8, zeroY + 4);
    ctx.closePath();
    ctx.fill();
    // y 轴上端箭头
    ctx.beginPath();
    ctx.moveTo(zeroX, T - 2);
    ctx.lineTo(zeroX - 4, T + 8);
    ctx.lineTo(zeroX + 4, T + 8);
    ctx.closePath();
    ctx.fill();

    // 曲线画在坐标轴上方，让持平时的 y=0 红线也能清晰显示。
    ctx.strokeStyle = "red";
    ctx.lineWidth = 2;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.beginPath();
    for (let i = 0; i < xs.length; i++) {
        if (i === 0) {
            ctx.moveTo(px(xs[i]), py(ys[i]));
        } else {
            ctx.lineTo(px(xs[i]), py(ys[i]));
        }
    }
    ctx.stroke();
    ctx.strokeStyle = "black";
    ctx.lineWidth = 1.1;

    // 刻度与刻度标签（axisartist direction: x 轴 'top' 标签在轴线上方，y 轴 'left' 标签在轴线左侧）
    ctx.font = "13px sans-serif";
    ctx.fillStyle = "black";

    ctx.textAlign = "center";
    ctx.textBaseline = "bottom";
    for (let i = 0; i < xticks.length; i++) {
        const tx = px(xticks[i]);
        ctx.beginPath();
        ctx.moveTo(tx, zeroY);
        ctx.lineTo(tx, zeroY - 5);
        ctx.stroke();
        const label = xlabels && xlabels[i] !== undefined ? xlabels[i] : formatTick(xticks[i]);
        ctx.fillText(label, tx, zeroY - 7);
    }

    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (let i = 0; i < yticks.length; i++) {
        const ty = py(yticks[i]);
        ctx.beginPath();
        ctx.moveTo(zeroX, ty);
        ctx.lineTo(zeroX - 5, ty);
        ctx.stroke();
        const label = ylabels && ylabels[i] !== undefined ? ylabels[i] : formatTick(yticks[i]);
        ctx.fillText(label, zeroX - 7, ty);
    }

    return canvas;
}

/**
 * 默认刻度值格式化：整数直接显示，浮点数去除多余的 0
 */
function formatTick(value) {
    if (Number.isInteger(value)) {
        return String(value);
    }
    return String(Math.round(value * 100) / 100);
}
