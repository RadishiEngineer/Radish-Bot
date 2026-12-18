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
 * 基于 @napi-rs/canvas 的链式绘图器
 * 与 Python 版 starbot/painter/PicGenerator.py（基于 Pillow）接口一致
 */
import fs from "node:fs";
import { createCanvas, GlobalFonts } from "@napi-rs/canvas";
import * as config from "../utils/config.js";
import { logger } from "../utils/logger.js";
import { cropTo } from "../utils/utils.js";
import { Color, cssColor } from "./Color.js";

let fontsRegistered = false;

/**
 * 注册绘图器字体（普通体 / 粗体，全局仅注册一次）
 */
function ensureFonts() {
    if (fontsRegistered) {
        return;
    }
    for (const [file, family] of [
        [config.get("PAINTER_NORMAL_FONT"), "StarBotNormal"],
        [config.get("PAINTER_BOLD_FONT"), "StarBotBold"]
    ]) {
        try {
            GlobalFonts.registerFromPath(config.resourcePath(file), family);
        } catch (ex) {
            logger.error(`注册绘图器字体 ${file} 失败: ${ex.message}, 请检查配置的字体文件是否存在`);
        }
    }
    fontsRegistered = true;
}

/**
 * 在画布上下文上构建圆角矩形路径
 */
function roundRectPath(ctx, x, y, width, height, radius) {
    const r = Math.max(0, Math.min(radius, width / 2, height / 2));
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + width, y, x + width, y + height, r);
    ctx.arcTo(x + width, y + height, x, y + height, r);
    ctx.arcTo(x, y + height, x, y, r);
    ctx.arcTo(x, y, x + width, y, r);
    ctx.closePath();
}

export class PicGenerator {
    /**
     * 初始化绘图器
     *
     * @param {number} width 画布宽度
     * @param {number} height 画布高度
     * @param {string} normalFont 普通字体文件名。默认：config.get("PAINTER_NORMAL_FONT") = "normal.ttf"
     * @param {string} boldFont 粗体字体文件名。默认：config.get("PAINTER_BOLD_FONT") = "bold.ttf"
     */
    constructor(width, height, normalFont = config.get("PAINTER_NORMAL_FONT"),
                boldFont = config.get("PAINTER_BOLD_FONT")) {
        ensureFonts();
        this.__width = width;
        this.__height = height;
        this.__canvas = createCanvas(width, height);
        this.__ctx = this.__createContext();

        this.__chapterFont = { family: "StarBotBold", size: 50 };
        this.__sectionFont = { family: "StarBotBold", size: 40 };
        this.__tipFont = { family: "StarBotNormal", size: 25 };
        this.__textFont = { family: "StarBotNormal", size: 30 };

        this.__xy = [0, 0];
        this.__ROW_SPACE = 25;

        this.__bottomPic = null;
        this.__extendColor = null;
    }

    __createContext() {
        const ctx = this.__canvas.getContext("2d");
        ctx.textBaseline = "top";
        return ctx;
    }

    get width() { return this.__width; }

    get height() { return this.__height; }

    get x() { return this.__xy[0]; }

    get y() { return this.__xy[1]; }

    get xy() { return this.__xy; }

    get rowSpace() { return this.__ROW_SPACE; }

    get img() { return this.__canvas; }

    /**
     * 设置默认行距
     *
     * @param {number} rowSpace 行距
     */
    setRowSpace(rowSpace) {
        this.__ROW_SPACE = rowSpace;
        return this;
    }

    /**
     * 设置绘图坐标
     *
     * @param {number} [x] X 坐标
     * @param {number} [y] Y 坐标
     */
    setPos(x = null, y = null) {
        this.__xy = [x ?? this.x, y ?? this.y];
        return this;
    }

    /**
     * 移动绘图坐标
     *
     * @param {number} x X 偏移量
     * @param {number} y Y 偏移量
     */
    movePos(x, y) {
        this.__xy = [this.x + x, this.y + y];
        return this;
    }

    /**
     * 拷贝指定高度的画布底部图片
     * 与 cropAndPasteBottom() 函数配合
     * 高度未知时可指定背景色，随内容扩展画布，绘制结束后粘贴底部图片。
     *
     * @param {number} height 拷贝高度，从图片底部计算
     */
    copyBottom(height, extendColor = null) {
        this.__bottomPic = cropTo(this.__canvas, 0, this.__height - height, this.__width, height);
        this.__extendColor = extendColor;
        return this;
    }

    __ensureHeight(bottom) {
        if (this.__extendColor === null) return;
        const required = Math.ceil(bottom) + this.__bottomPic.height;
        if (required <= this.__height) return;
        if (required > 100000) throw new RangeError("直播报告超过画布高度上限");
        const previous = this.__canvas;
        const filledHeight = this.__height - this.__bottomPic.height;
        this.__height = Math.min(100000, Math.max(required, Math.ceil(this.__height * 1.5)));
        this.__canvas = createCanvas(this.__width, this.__height);
        this.__ctx = this.__createContext();
        this.__ctx.drawImage(previous, 0, 0);
        // 覆盖旧画布的圆角底部，最终裁切时再贴回保存的圆角。
        this.drawRectangle(0, filledHeight, this.__width, this.__height - filledHeight, this.__extendColor);
    }

    /**
     * 内容绘图结束后，根据当前绘图坐标剪裁多余的底部区域，并将事先拷贝的底部图片粘贴回底部
     */
    cropAndPasteBottom() {
        this.__ensureHeight(this.y);
        this.__extendColor = null;
        if (this.__bottomPic === null) {
            this.__canvas = cropTo(this.__canvas, 0, 0, this.__width, this.y);
            this.__height = this.__canvas.height;
            this.__ctx = this.__createContext();
            return this;
        }

        this.__canvas = cropTo(this.__canvas, 0, 0, this.__width, this.y + this.__bottomPic.height);
        this.__height = this.__canvas.height;
        this.__ctx = this.__createContext();
        this.drawImg(this.__bottomPic, [0, this.y]);
        return this;
    }

    /**
     * 绘制一个矩形，此方法不会移动绘图坐标
     */
    drawRectangle(x, y, width, height, color) {
        this.__ctx.fillStyle = cssColor(color);
        this.__ctx.fillRect(x, y, width, height);
        return this;
    }

    /**
     * 绘制一个圆角矩形，此方法不会移动绘图坐标
     */
    drawRoundedRectangle(x, y, width, height, radius, color) {
        this.__ctx.fillStyle = cssColor(color);
        roundRectPath(this.__ctx, x, y, width, height, radius);
        this.__ctx.fill();
        return this;
    }

    /**
     * 将指定的图片限制为不可覆盖指定的点，若其将要覆盖指定的点，会自适应缩小图片至不会覆盖指定的点
     */
    autoSizeImgByLimit(img, xyLimit, xy = null) {
        xy = xy ?? [this.x, this.y];
        return PicGenerator.autoSizeImgByLimitCls(img, xyLimit, xy);
    }

    /**
     * 将指定的图片限制为不可覆盖指定的点，若其将要覆盖指定的点，会自适应缩小图片至不会覆盖指定的点（静态版本）
     */
    static autoSizeImgByLimitCls(img, xyLimit, xy) {
        const coverMargin = config.get("PAINTER_AUTO_SIZE_BY_LIMIT_MARGIN");
        const limit = [xyLimit[0] - coverMargin, xyLimit[1] + coverMargin];

        const xCover = xy[0] + img.width - limit[0];

        if (xy[1] >= limit[1] || xCover <= 0) {
            return img;
        }

        const width = img.width - xCover;
        const height = Math.trunc(img.height * (width / img.width));
        return this.__resizeImg(img, width, height);
    }

    static __resizeImg(img, width, height) {
        const canvas = createCanvas(Math.max(1, width), Math.max(1, height));
        canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
        return canvas;
    }

    /**
     * 在当前绘图坐标绘制一张图片（完全覆盖式粘贴，对应 PIL paste），会自动移动绘图坐标至下次绘图适合位置
     * 也可手动传入绘图坐标，手动传入时不会移动绘图坐标
     *
     * @param {Canvas|CanvasImage} img 画布或图片实例
     * @param {Array<number>} [xy] 绘图坐标。默认：自适应绘图坐标
     */
    drawImg(img, xy = null) {
        if (xy == null) {
            this.__pasteReplace(img, this.x, this.y);
            this.movePos(0, img.height + this.__ROW_SPACE);
        } else {
            this.__pasteReplace(img, xy[0], xy[1]);
        }
        return this;
    }

    /**
     * 在当前绘图坐标绘制一张透明背景图片（透明混合粘贴，对应 PIL paste with alpha mask）
     * 会自动移动绘图坐标至下次绘图适合位置，也可手动传入绘图坐标，手动传入时不会移动绘图坐标
     */
    drawImgAlpha(img, xy = null) {
        this.__ensureHeight((xy?.[1] ?? this.y) + img.height);
        if (xy == null) {
            this.__ctx.drawImage(img, this.x, this.y);
            this.movePos(0, img.height + this.__ROW_SPACE);
        } else {
            this.__ctx.drawImage(img, xy[0], xy[1]);
        }
        return this;
    }

    /**
     * 复现 PIL paste 的完全覆盖语义：先清空目标区域，再原样贴入源图
     */
    __pasteReplace(img, px, py) {
        this.__ensureHeight(py + img.height);
        const x0 = Math.max(0, px);
        const y0 = Math.max(0, py);
        const x1 = Math.min(this.__width, px + img.width);
        const y1 = Math.min(this.__height, py + img.height);
        if (x1 <= x0 || y1 <= y0) {
            return;
        }
        this.__ctx.clearRect(x0, y0, x1 - x0, y1 - y0);
        this.__ctx.drawImage(img, x0 - px, y0 - py, x1 - x0, y1 - y0, x0, y0, x1 - x0, y1 - y0);
    }

    /**
     * 在当前绘图坐标绘制一张图片并附带圆角矩形边框，会自动移动绘图坐标至下次绘图适合位置
     * 也可手动传入绘图坐标，手动传入时不会移动绘图坐标
     */
    drawImgWithBorder(img, xy = null, color = Color.BLACK, radius = 10, width = 1) {
        let drawXy;
        if (xy == null) {
            drawXy = [this.x, this.y];
            this.drawImg(img);
        } else {
            drawXy = xy;
            this.drawImg(img, xy);
        }

        const border = createCanvas(img.width + width * 2, img.height + width * 2);
        const bctx = border.getContext("2d");
        bctx.strokeStyle = cssColor(color);
        bctx.lineWidth = width;
        roundRectPath(bctx, width / 2, width / 2, img.width, img.height, radius);
        bctx.stroke();
        this.drawImgAlpha(border, [drawXy[0] - width, drawXy[1] - width]);
        return this;
    }

    /**
     * 在当前绘图坐标绘制一个章节标题，会自动移动绘图坐标至下次绘图适合位置
     * 也可手动传入绘图坐标，手动传入时不会移动绘图坐标
     */
    drawChapter(chapter, color = Color.BLACK, xy = null) {
        if (xy == null) {
            this.__drawText(chapter, color, this.x, this.y, this.__chapterFont);
            this.movePos(0, this.__chapterFont.size + this.__ROW_SPACE);
        } else {
            this.__drawText(chapter, color, xy[0], xy[1], this.__chapterFont);
        }
        return this;
    }

    /**
     * 获取绘制指定字符串的章节标题所需长度（像素数）
     */
    getChapterLength(s) {
        return Math.trunc(this.__measure(s, this.__chapterFont));
    }

    /**
     * 在当前绘图坐标绘制一个小节标题，会自动移动绘图坐标至下次绘图适合位置
     * 也可手动传入绘图坐标，手动传入时不会移动绘图坐标
     */
    drawSection(section, color = Color.BLACK, xy = null) {
        if (xy == null) {
            this.__drawText(section, color, this.x, this.y, this.__sectionFont);
            this.movePos(0, this.__sectionFont.size + this.__ROW_SPACE);
        } else {
            this.__drawText(section, color, xy[0], xy[1], this.__sectionFont);
        }
        return this;
    }

    /**
     * 获取绘制指定字符串的小节标题所需长度（像素数）
     */
    getSectionLength(s) {
        return Math.trunc(this.__measure(s, this.__sectionFont));
    }

    /**
     * 在当前绘图坐标绘制一个提示，会自动移动绘图坐标至下次绘图适合位置
     * 也可手动传入绘图坐标，手动传入时不会移动绘图坐标
     */
    drawTip(tip, color = Color.GRAY, xy = null) {
        if (xy == null) {
            this.__drawText(tip, color, this.x, this.y, this.__tipFont);
            this.movePos(0, this.__tipFont.size + this.__ROW_SPACE);
        } else {
            this.__drawText(tip, color, xy[0], xy[1], this.__tipFont);
        }
        return this;
    }

    /**
     * 获取绘制指定字符串的提示所需长度（像素数）
     */
    getTipLength(s) {
        return Math.trunc(this.__measure(s, this.__tipFont));
    }

    /**
     * 在当前绘图坐标绘制一行文本，会自动移动绘图坐标至下次绘图适合位置
     * 也可手动传入绘图坐标，手动传入时不会移动绘图坐标
     * 传入文本列表和颜色列表可将一行文本绘制为不同颜色，文本列表和颜色列表需一一对应
     * 颜色列表少于文本列表时将使用默认黑色，颜色列表多于文本列表时将舍弃多余颜色
     */
    drawText(texts, colors = null, xy = null) {
        if (colors == null) {
            colors = [];
        }
        if (typeof texts === "string") {
            texts = [texts];
        }
        if (!Array.isArray(colors)) {
            colors = [colors];
        }

        while (colors.length < texts.length) {
            colors.push(Color.BLACK);
        }

        if (xy == null) {
            const startX = this.x;
            for (let i = 0; i < texts.length; i++) {
                this.__drawText(texts[i], colors[i], this.x, this.y, this.__textFont);
                this.movePos(this.__measure(texts[i], this.__textFont), 0);
            }
            this.movePos(startX - this.x, this.__textFont.size + this.__ROW_SPACE);
        } else {
            let cx = xy[0];
            const cy = xy[1];
            for (let i = 0; i < texts.length; i++) {
                this.__drawText(texts[i], colors[i], cx, cy, this.__textFont);
                cx += this.__measure(texts[i], this.__textFont);
            }
        }
        return this;
    }

    /**
     * 在当前绘图坐标绘制一行右对齐文本，会自动保证不会覆盖指定的点，会自动移动绘图坐标至下次绘图适合位置
     * 传入文本列表和颜色列表可将一行文本绘制为不同颜色，文本列表和颜色列表需一一对应
     */
    drawTextRight(marginRight, texts, colors = null, xyLimit = [0, 0]) {
        const xy = [this.x, this.y];

        if (typeof texts === "string") {
            texts = [texts];
        }
        const totalLength = texts.reduce((sum, t) => sum + this.__measure(t, this.__textFont), 0);

        const coverMargin = config.get("PAINTER_AUTO_SIZE_BY_LIMIT_MARGIN");
        const limit = [xyLimit[0] - coverMargin, xyLimit[1] + coverMargin];
        const y = Math.max(xy[1], limit[1]);

        this.drawText(texts, colors, [this.__width - totalLength - marginRight, y]);
        this.setPos(xy[0], y + this.__textFont.size + this.__ROW_SPACE);

        return this;
    }

    /**
     * 获取绘制指定字符串的文本所需长度（像素数）
     */
    getTextLength(s) {
        return Math.trunc(this.__measure(s, this.__textFont));
    }

    /**
     * 在当前绘图坐标绘制多行文本，文本到达边界处会自动换行，绘制结束后会自动移动绘图坐标至下次绘图适合位置
     * 也可手动传入绘图坐标，手动传入时不会移动绘图坐标
     */
    drawTextMultiline(margin, texts, colors = null, xy = null) {
        if (colors == null) {
            colors = [];
        }
        if (typeof texts === "string") {
            texts = [texts];
        }
        if (!Array.isArray(colors)) {
            colors = [colors];
        }

        while (colors.length < texts.length) {
            colors.push(Color.BLACK);
        }

        if (xy == null) {
            const startX = this.x;
            for (let i = 0; i < texts.length; i++) {
                for (const c of texts[i]) {
                    const length = Math.trunc(this.__measure(c, this.__textFont));
                    if (this.x + length > this.__width - margin) {
                        this.movePos(startX - this.x, this.__textFont.size + this.__ROW_SPACE);
                    }
                    this.__drawText(c, colors[i], this.x, this.y, this.__textFont);
                    this.movePos(Math.trunc(this.__measure(c, this.__textFont)), 0);
                }
            }
            this.movePos(startX - this.x, this.__textFont.size + this.__ROW_SPACE);
        } else {
            const startX = xy[0];
            for (let i = 0; i < texts.length; i++) {
                for (const c of texts[i]) {
                    const length = Math.trunc(this.__measure(c, this.__textFont));
                    if (xy[0] + length > this.__width - margin) {
                        xy = [startX, xy[1] + this.__textFont.size + this.__ROW_SPACE];
                    }
                    this.__drawText(c, colors[i], xy[0], xy[1], this.__textFont);
                    xy = [xy[0] + Math.trunc(this.__measure(c, this.__textFont)), xy[1]];
                }
            }
        }
        return this;
    }

    /**
     * 显示图片（Node 环境无窗口，此方法仅打印提示）
     */
    show() {
        logger.warning("Node 环境不支持 show(), 请使用 save() 保存后查看");
        return this;
    }

    /**
     * 保存图片
     *
     * @param {string} savePath 保存路径
     */
    save(savePath) {
        fs.writeFileSync(savePath, this.__canvas.toBuffer("image/png"));
    }

    /**
     * 获取 Base64 字符串
     *
     * @returns {string} Base64 字符串
     */
    base64() {
        return this.__canvas.toBuffer("image/png").toString("base64");
    }

    /**
     * 保存图片并获取 Base64 字符串
     *
     * @param {string} savePath 保存路径
     * @returns {string} Base64 字符串
     */
    saveAndGetBase64(savePath) {
        this.save(savePath);
        return this.base64();
    }

    __setFont(font) {
        this.__ctx.font = `${font.size}px ${font.family}`;
    }

    __drawText(text, color, x, y, font) {
        this.__ensureHeight(y + font.size + this.__ROW_SPACE);
        this.__setFont(font);
        this.__ctx.fillStyle = cssColor(color);
        this.__ctx.fillText(text, x, y);
    }

    __measure(text, font) {
        this.__setFont(font);
        return this.__ctx.measureText(text).width;
    }
}
