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
 * 词云生成器
 * 对齐 Python 版使用的 wordcloud 库的默认视觉行为：
 * - 词按词频降序取前 maxWords 个，字号按名次从 maxFontSize 线性递减至 minFontSize(4)
 * - 90% 横向、10% 纵向（wordcloud 默认 prefer_horizontal=0.9）
 * - 从画布中心沿阿基米德螺旋寻找不碰撞的放置位置，放不下的词跳过
 * - 词颜色为随机 HSL（wordcloud 默认 random_color_func 风格），背景色可配置
 */
import fs from "node:fs";
import { createCanvas, GlobalFonts } from "@napi-rs/canvas";
import * as config from "../utils/config.js";
import { logger } from "../utils/logger.js";

let cloudFontRegistered = false;

function ensureCloudFont() {
    if (cloudFontRegistered) {
        return true;
    }
    try {
        GlobalFonts.registerFromPath(config.resourcePath(config.get("DANMU_CLOUD_FONT")), "StarBotCloud");
        cloudFontRegistered = true;
    } catch (ex) {
        logger.error(`载入词云字体 ${config.get("DANMU_CLOUD_FONT")} 失败, 请检查配置的字体文件是否存在`);
    }
    return cloudFontRegistered;
}

const MARGIN = 2;
const MIN_FONT_SIZE = 4;
const PREFER_HORIZONTAL = 0.9;

export class WordCloud {
    /**
     * 初始化词云
     *
     * @param {Object} opts 词云参数
     * @param {number} [opts.width=900] 画布宽度
     * @param {number} [opts.height=450] 画布高度
     * @param {string} [opts.fontPath] 字体路径。默认：资源文件夹中的 DANMU_CLOUD_FONT
     * @param {string} [opts.backgroundColor="white"] 背景色
     * @param {number|null} [opts.maxFontSize] 最大字号。默认：config.get("DANMU_CLOUD_MAX_FONT_SIZE") = 200
     * @param {number} [opts.maxWords] 最多词数。默认：config.get("DANMU_CLOUD_MAX_WORDS") = 80
     */
    constructor({ width = 900, height = 450, fontPath = null,
                  backgroundColor = "white",
                  maxFontSize = null, maxWords = null } = {}) {
        this.width = width;
        this.height = height;
        this.backgroundColor = backgroundColor;
        this.fontPath = fontPath ?? config.resourcePath(config.get("DANMU_CLOUD_FONT"));
        this.maxFontSize = maxFontSize ?? config.get("DANMU_CLOUD_MAX_FONT_SIZE");
        this.maxWords = maxWords ?? config.get("DANMU_CLOUD_MAX_WORDS");
    }

    /**
     * 根据词频生成词云图片
     *
     * @param {Object<string, number>} frequencies 词频字典
     * @returns {Canvas} 词云画布
     */
    generateFromFrequencies(frequencies) {
        ensureCloudFont();
        let entries = Object.entries(frequencies).filter(([, count]) => count > 0);
        entries.sort((a, b) => b[1] - a[1]);
        entries = entries.slice(0, this.maxWords);
        if (entries.length === 0) {
            throw new Error("需要至少一个词才能绘制词云");
        }

        const canvas = createCanvas(this.width, this.height);
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = this.backgroundColor;
        ctx.fillRect(0, 0, this.width, this.height);

        // 占用网格，用于矩形碰撞检测
        const occupied = new Uint8Array(this.width * this.height);

        const n = entries.length;
        for (let i = 0; i < n; i++) {
            const [word] = entries[i];
            const fontSize = n === 1
                ? this.maxFontSize
                : Math.max(MIN_FONT_SIZE,
                           Math.round(this.maxFontSize - (this.maxFontSize - MIN_FONT_SIZE) * i / (n - 1)));
            const vertical = Math.random() > PREFER_HORIZONTAL;

            const sprite = this.__renderWordSprite(word, fontSize, vertical);
            if (sprite === null) {
                continue;
            }

            const pos = this.__findPlacement(sprite, occupied);
            if (pos === null) {
                continue;
            }

            this.__markOccupied(occupied, pos[0], pos[1], sprite.width, sprite.height);
            ctx.drawImage(sprite, pos[0], pos[1]);
        }
        return canvas;
    }

    /**
     * 将单词渲染为独立小图（含碰撞边距），横向或纵向
     */
    __renderWordSprite(word, fontSize, vertical) {
        const probe = createCanvas(4, 4);
        const pctx = probe.getContext("2d");
        pctx.font = `${fontSize}px StarBotCloud`;
        const metrics = pctx.measureText(word);
        const textWidth = Math.max(1, Math.ceil(metrics.width));
        const textHeight = Math.max(1,
            Math.ceil((metrics.actualBoundingBoxAscent ?? fontSize) + (metrics.actualBoundingBoxDescent ?? fontSize * 0.3)));
        if (textWidth > this.width || textHeight > this.height) {
            return null;
        }

        let sprite;
        if (vertical) {
            sprite = createCanvas(textHeight + MARGIN * 2, textWidth + MARGIN * 2);
            const ctx = sprite.getContext("2d");
            ctx.fillStyle = this.__randomColor();
            ctx.textBaseline = "top";
            ctx.font = `${fontSize}px StarBotCloud`;
            ctx.translate(MARGIN, MARGIN + textWidth);
            ctx.rotate(-Math.PI / 2);
            ctx.fillText(word, 0, 0);
        } else {
            sprite = createCanvas(textWidth + MARGIN * 2, textHeight + MARGIN * 2);
            const ctx = sprite.getContext("2d");
            ctx.fillStyle = this.__randomColor();
            ctx.textBaseline = "top";
            ctx.font = `${fontSize}px StarBotCloud`;
            ctx.fillText(word, MARGIN, MARGIN);
        }
        return sprite;
    }

    /**
     * 从画布中心沿阿基米德螺旋寻找第一个不与已放置内容重叠的位置
     * 螺旋超出画布可及范围时放弃该词
     */
    __findPlacement(sprite, occupied) {
        const sw = sprite.width, sh = sprite.height;
        const cx = this.width / 2, cy = this.height / 2;
        const maxR = Math.hypot(this.width / 2, this.height / 2) + Math.hypot(sw / 2, sh / 2);
        const step = 0.05;
        let theta = 0;
        while (true) {
            const r = 1.8 * theta;
            if (r > maxR) {
                return null;
            }
            const x = Math.round(cx + r * Math.cos(theta) - sw / 2);
            const y = Math.round(cy + r * Math.sin(theta) - sh / 2);
            if (x >= 0 && y >= 0 && x + sw <= this.width && y + sh <= this.height
                && !this.__overlaps(occupied, x, y, sw, sh)) {
                return [x, y];
            }
            theta += step;
        }
    }

    __overlaps(occupied, x, y, w, h) {
        for (let row = y; row < y + h; row++) {
            const base = row * this.width;
            for (let col = x; col < x + w; col++) {
                if (occupied[base + col]) {
                    return true;
                }
            }
        }
        return false;
    }

    __markOccupied(occupied, x, y, w, h) {
        for (let row = y; row < y + h; row++) {
            const base = row * this.width;
            for (let col = x; col < x + w; col++) {
                occupied[base + col] = 1;
            }
        }
    }

    /**
     * 随机词颜色（wordcloud 默认 random_color_func 风格的随机 HSL）
     */
    __randomColor() {
        const h = Math.floor(Math.random() * 256);
        const s = 42 + Math.floor(Math.random() * 58);
        const l = 26 + Math.floor(Math.random() * 37);
        return `hsl(${h}, ${s}%, ${l}%)`;
    }
}

// 即使未配置外部停用词文件，也过滤常见代词、虚词和口语填充词。
const DEFAULT_STOP_WORDS = new Set((
    "我 你 您 他 她 它 我们 咱 咱们 俺 俺们 你们 您们 他们 她们 它们 自己 自己的 " +
    "这 那 这个 那个 这些 那些 这里 那里 这儿 那儿 这样 那样 什么 谁 哪 哪个 哪些 哪里 哪儿 怎么 为什么 " +
    "的 地 得 了 着 过 啊 呀 吧 呢 吗 嘛 啦 哦 噢 嗯 呃 额 唉 哎 诶 欸 嘞 " +
    "是 不是 就是 有 没 没有 在 和 与 跟 及 或 或者 但是 但 而 而且 因为 所以 如果 然后 虽然 可是 " +
    "被 把 对 从 到 于 为 给 以 也 都 很 太 更 最 就 才 还 又 再 一直 已经 正在 还是 只是 其实 " +
    "可能 应该 可以 能 会 要 不 别 一个 一些 一点 这种 那种 觉得 知道 " +
    "a an the i me my we us our you your he him his she her it its they them their " +
    "is am are was were be been being and or but of to in on at for with this that these those"
).split(/\s+/));

/**
 * 统计弹幕关键词词频：接受 jieba 词性标注或普通分词结果。
 *
 * @param {Array<string|{word: string, tag: string}>} words 分词结果列表
 * @param {Set<string>} stopWords 额外停用词
 * @returns {Object<string, number>} 词频字典
 */
export function countWords(words, stopWords = new Set()) {
    const counts = {};
    for (const item of words) {
        const rawWord = typeof item === "string" ? item : item?.word;
        if (typeof rawWord !== "string") continue;
        const word = rawWord.normalize("NFKC").trim().toLowerCase();
        // 代词、介词、连词、助词、叹词、语气词不作为主题关键词。
        if (typeof item === "object" && /^(r|p|c|u|e|y)/.test(item.tag || "")) continue;
        if (!word || DEFAULT_STOP_WORDS.has(word) || stopWords.has(word)) continue;
        // 过滤空白、标点、表情符号；保留汉字、字母与常用弹幕数字梗。
        if (!/[\p{L}]/u.test(word) && !/^(?:6{3,}|8{3,}|9{3,}|23{2,})$/.test(word)) continue;
        const oldCount = Object.prototype.hasOwnProperty.call(counts, word) ? counts[word] : 0;
        Object.defineProperty(counts, word, { value: oldCount + 1, enumerable: true, configurable: true, writable: true });
    }
    return counts;
}

/**
 * 读取停用词文件（每行一个停用词）
 *
 * @param {string} path 停用词文件路径
 * @returns {Set<string>} 停用词集合
 */
export function readStopWords(path) {
    return new Set(
        fs.readFileSync(path, "utf-8")
            .split(/\r?\n/)
            .map(line => line.replace(/^\uFEFF/, "").normalize("NFKC").trim().toLowerCase())
            .filter(line => line !== "")
    );
}
