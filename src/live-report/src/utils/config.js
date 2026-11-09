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
 * 配置模块（对应 Python 版 starbot/utils/config.py 中绘图与直播报告相关配置项）
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_CONFIG = {
    // 资源文件夹路径（字体、图标等），StreamBot 集成版默认使用项目内 resources/starbot 目录
    // 可通过环境变量 STARBOT_RESOURCE_DIR 覆盖
    "RESOURCE_DIR": process.env.STARBOT_RESOURCE_DIR || path.resolve(__dirname, "../../../../resources/starbot"),

    // 绘图器普通字体文件名，如需自定义，请将字体放入资源文件夹中后，修改配置中的 normal.ttf 为您的字体文件名
    "PAINTER_NORMAL_FONT": "normal.ttf",
    // 绘图器粗体字体文件名
    "PAINTER_BOLD_FONT": "bold.ttf",
    // 绘图器自适应不覆盖已绘制图形的间距，单位：像素
    "PAINTER_AUTO_SIZE_BY_LIMIT_MARGIN": 10,

    // 弹幕词云字体文件名
    "DANMU_CLOUD_FONT": "cloud.ttf",
    // 弹幕词云图片背景色
    "DANMU_CLOUD_BACKGROUND_COLOR": "white",
    // 弹幕词云最大字号
    "DANMU_CLOUD_MAX_FONT_SIZE": 200,
    // 弹幕词云最多词数
    "DANMU_CLOUD_MAX_WORDS": 80,
    // 弹幕词云停用词路径，每行一个停用词，以纯文本方式存储
    "DANMU_CLOUD_STOP_WORDS": "",
    // 弹幕词云自定义词典路径，每行一个词（jieba 词典格式：词 [词频 [词性]]）
    "DANMU_CLOUD_DICT": "",

    // 是否自动保存直播报告图片
    "SAVE_LIVE_REPORT_IMAGE": false
};

const userConfig = {};

/**
 * 使用用户自定义配置，传入部分自定义配置覆盖原有配置
 *
 * @param {Object} cfg 自定义配置字典
 */
export function use(cfg) {
    Object.assign(userConfig, cfg);
}

/**
 * 手动设置配置项
 *
 * @param {string} key 配置项
 * @param {any} value 值
 */
export function set(key, value) {
    userConfig[key] = value;
}

/**
 * 获取配置项的值
 *
 * @param {string} key 配置项
 * @returns {any} 配置项的值
 */
export function get(key) {
    if (key in userConfig) {
        return userConfig[key];
    }
    return DEFAULT_CONFIG[key];
}

/**
 * 获取资源文件夹中指定资源的绝对路径
 *
 * @param {string} name 资源文件名
 * @returns {string} 资源绝对路径
 */
export function resourcePath(name) {
    return path.join(get("RESOURCE_DIR"), name);
}
