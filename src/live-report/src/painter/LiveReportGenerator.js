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
 * 直播报告生成器
 * 与 Python 版 starbot/painter/LiveReportGenerator.py 功能一致的 Node.js 实现
 *
 * 数据来源契约与 Python 版 Up.generate_live_report_param() 的返回值一致，详见 README
 */
import fs from "node:fs";
import path from "node:path";
import { Jieba } from "@node-rs/jieba";
import { dict } from "@node-rs/jieba/dict.js";
import { createCanvas } from "@napi-rs/canvas";

import { PicGenerator } from "./PicGenerator.js";
import { RankingGenerator } from "./RankingGenerator.js";
import { Color } from "./Color.js";
import { LiveReport } from "../core/model.js";
import * as config from "../utils/config.js";
import { logger } from "../utils/logger.js";
import { splitList, limitStrLength, maskRound, timestampFormat, bisectLeft, linspace,
         loadImage, toCanvas, resizeTo, getBBox } from "../utils/utils.js";
import { getLineDiagram } from "../charts/LineDiagram.js";
import { createSpline } from "../charts/spline.js";
import { WordCloud, countWords, readStopWords } from "../wordcloud/WordCloud.js";

const jieba = Jieba.withDict(dict);
let customDictLoaded = false;

/** 快照查询失败或数据无效时，不能把未知值当作零或已知的变化量。 */
function drawSnapshotChange(pic, label, beforeValue, afterValue) {
    const [before, after] = [beforeValue, afterValue].map(value => {
        if ((typeof value !== "number" && typeof value !== "string") ||
            (typeof value === "string" && !value.trim())) return null;
        const count = Number(value);
        return Number.isSafeInteger(count) && count >= 0 ? count : null;
    });
    const prefix = `${label}: ${before ?? "?"} → ${after ?? "?"} `;
    if (before === null || after === null) {
        pic.drawText([prefix, "（变动未知）"], [Color.BLACK, Color.GRAY]);
        return;
    }
    const diff = after - before;
    const change = diff >= 0 ? `(+${diff})` : `(${diff})`;
    const color = diff > 0 ? Color.RED : diff < 0 ? Color.GREEN : Color.GRAY;
    pic.drawText([prefix, change], [Color.BLACK, color]);
}

export class LiveReportGenerator {
    /**
     * 根据传入直播报告参数生成直播报告图片
     *
     * @param {Object} param 直播报告参数（与 Python 版 generate_live_report_param 输出结构一致）
     * @param {LiveReport} model 直播报告配置实例
     * @returns {Promise<string>} 直播报告图片的 Base64 字符串
     */
    static async generate(param, model) {
        const width = 1000;
        const height = 4096;
        const topBlank = 75;
        const margin = 50;
        // 同一份报告共用头像加载期限，单张头像失效时仍能生成整份报告。
        const deadline = AbortSignal.timeout(8000);
        let fallback;
        const loadFace = async src => {
            try { return await loadImage(src, deadline); }
            catch { return fallback ??= loadImage(config.resourcePath("face.png")); }
        };

        const generator = new PicGenerator(width, height);
        const pic = generator.setPos(margin, topBlank + margin)
            .drawRoundedRectangle(0, topBlank, width, height - topBlank, 35, Color.WHITE)
            .copyBottom(35, Color.WHITE);

        // 标题
        pic.drawChapter("直播报告");

        // 防止后续绘图覆盖主播立绘
        let logoLimit = [0, 0];

        // 主播立绘
        if (model.logo || model.logoBase64) {
            const logo = await this.__getLogo(model);

            const baseLeft = 650;
            pic.drawImgAlpha(logo, [baseLeft, 0]);

            logoLimit = [baseLeft, logo.height];
        }

        // 主播信息
        const uname = param.uname ?? "";
        const roomId = param.room_id ?? 0;
        pic.drawTip(`${uname} (${roomId})`);

        // 直播时长
        if (model.time) {
            const startTime = param.start_time ?? "";
            const endTime = param.end_time ?? "";
            const hour = param.hour ?? 0;
            const minute = param.minute ?? 0;
            const second = param.second ?? 0;
            let liveTimeStr = "";
            if (hour !== 0) {
                liveTimeStr += `${hour} 时 `;
            }
            if (minute !== 0) {
                liveTimeStr += `${minute} 分 `;
            }
            if (second !== 0) {
                liveTimeStr += `${second} 秒`;
            }
            if (liveTimeStr === "") {
                liveTimeStr = "0 秒";
            }
            pic.drawTip(`${startTime} ~ ${endTime} (${liveTimeStr.trim()})`);
        }

        // 基础数据
        if (model.fansChange || model.fansMedalChange || model.guardChange) {
            pic.drawSection("基础数据");

            if (model.fansChange) {
                drawSnapshotChange(pic, "粉丝", param.fans_before, param.fans_after);
            }

            if (model.fansMedalChange) {
                drawSnapshotChange(pic, "粉丝团", param.fans_medal_before, param.fans_medal_after);
            }

            if (model.guardChange) {
                drawSnapshotChange(pic, "大航海", param.guard_before, param.guard_after);
            }
        }

        // 直播数据
        if (model.danmu || model.box || model.gift || model.sc || model.guard) {
            // 弹幕相关
            const danmuCount = param.danmu_count ?? 0;
            const danmuPersonCount = param.danmu_person_count ?? 0;
            // 盲盒相关
            const boxCount = param.box_count ?? 0;
            const boxPersonCount = param.box_person_count ?? 0;
            const boxProfit = param.box_profit ?? 0.0;
            // 礼物相关
            const giftProfit = param.gift_profit ?? 0.0;
            const giftPersonCount = param.gift_person_count ?? 0;
            // SC（醒目留言）相关
            const scProfit = param.sc_profit ?? 0;
            const scPersonCount = param.sc_person_count ?? 0;
            // 大航海相关
            const captainCount = param.captain_count ?? 0;
            const commanderCount = param.commander_count ?? 0;
            const governorCount = param.governor_count ?? 0;

            if ([danmuCount, boxCount, giftProfit, scProfit, captainCount, commanderCount, governorCount]
                .some(v => v > 0)) {
                pic.drawSection("直播数据");

                if (model.danmu && danmuCount > 0) {
                    pic.drawText(`弹幕: ${danmuCount} 条 (${danmuPersonCount} 人)`);
                }

                if (model.box && boxCount > 0) {
                    pic.drawText(`盲盒: ${boxCount} 个 (${boxPersonCount} 人)`);
                    if (boxProfit > 0) {
                        pic.drawText(["盲盒赚了: ", `${boxProfit}`, " 元"],
                                     [Color.BLACK, Color.RED, Color.BLACK]);
                    } else if (boxProfit < 0) {
                        pic.drawText(["盲盒亏了: ", `${Math.abs(boxProfit)}`, " 元"],
                                     [Color.BLACK, Color.GREEN, Color.BLACK]);
                    } else {
                        pic.drawText("盲盒不赚不亏", Color.GRAY);
                    }
                }

                if (model.gift && giftProfit > 0) {
                    pic.drawText(`礼物: ${giftProfit} 元 (${giftPersonCount} 人)`);
                }

                if (model.sc && scProfit > 0) {
                    pic.drawText(`SC (醒目留言): ${scProfit} 元 (${scPersonCount} 人)`);
                }

                if (model.guard && [captainCount, commanderCount, governorCount].some(v => v > 0)) {
                    const texts = ["大航海: "];
                    const colors = [Color.BLACK];
                    if (captainCount > 0) {
                        texts.push(`舰长 × ${captainCount} `);
                        colors.push(Color.DEEPSKYBLUE);
                    }
                    if (commanderCount > 0) {
                        texts.push(`提督 × ${commanderCount} `);
                        colors.push(Color.FUCHSIA);
                    }
                    if (governorCount > 0) {
                        texts.push(`总督 × ${governorCount} `);
                        colors.push(Color.CRIMSON);
                    }
                    pic.drawText(texts, colors);
                }
            }
        }

        // 弹幕排行
        if (model.danmuRanking) {
            const faces = await Promise.all((param.danmu_ranking_faces ?? []).map(loadFace));
            const unames = param.danmu_ranking_unames ?? [];
            const counts = param.danmu_ranking_counts ?? [];

            if (counts.length) {
                pic.drawSection(`弹幕排行 (Top ${counts.length})`);

                const rankingImg = RankingGenerator.getRanking(
                    pic.rowSpace, faces, unames, counts, pic.width - margin * 2
                );
                pic.drawImgAlpha(pic.autoSizeImgByLimit(rankingImg, logoLimit));
            }
        }

        // 盲盒数量排行
        if (model.boxRanking) {
            const faces = await Promise.all((param.box_ranking_faces ?? []).map(loadFace));
            const unames = param.box_ranking_unames ?? [];
            const counts = param.box_ranking_counts ?? [];

            if (counts.length) {
                pic.drawSection(`盲盒数量排行 (Top ${counts.length})`);

                const rankingImg = RankingGenerator.getRanking(
                    pic.rowSpace, faces, unames, counts, pic.width - margin * 2
                );
                pic.drawImgAlpha(pic.autoSizeImgByLimit(rankingImg, logoLimit));
            }
        }

        // 盲盒盈亏排行
        if (model.boxProfitRanking) {
            const faces = await Promise.all((param.box_profit_ranking_faces ?? []).map(loadFace));
            const unames = param.box_profit_ranking_unames ?? [];
            const counts = param.box_profit_ranking_counts ?? [];

            if (counts.length) {
                pic.drawSection(`盲盒盈亏排行 (Top ${counts.length})`);

                const rankingImg = RankingGenerator.getDoubleRanking(
                    pic.rowSpace, faces, unames, counts, pic.width - margin * 2
                );
                pic.drawImgAlpha(pic.autoSizeImgByLimit(rankingImg, logoLimit));
            }
        }

        // 礼物排行
        if (model.giftRanking) {
            const faces = await Promise.all((param.gift_ranking_faces ?? []).map(loadFace));
            const unames = param.gift_ranking_unames ?? [];
            const counts = param.gift_ranking_counts ?? [];

            if (counts.length) {
                pic.drawSection(`礼物排行 (Top ${counts.length})`);

                const rankingImg = RankingGenerator.getRanking(
                    pic.rowSpace, faces, unames, counts, pic.width - margin * 2
                );
                pic.drawImgAlpha(pic.autoSizeImgByLimit(rankingImg, logoLimit));
            }
        }

        // SC（醒目留言）排行
        if (model.scRanking) {
            const faces = await Promise.all((param.sc_ranking_faces ?? []).map(loadFace));
            const unames = param.sc_ranking_unames ?? [];
            const counts = param.sc_ranking_counts ?? [];

            if (counts.length) {
                pic.drawSection(`SC(醒目留言)排行 (Top ${counts.length})`);

                const rankingImg = RankingGenerator.getRanking(
                    pic.rowSpace, faces, unames, counts, pic.width - margin * 2
                );
                pic.drawImgAlpha(pic.autoSizeImgByLimit(rankingImg, logoLimit));
            }
        }

        // 开通大航海观众列表
        if (model.guardList) {
            const captainInfos = param.captain_infos ?? [];
            const commanderInfos = param.commander_infos ?? [];
            const governorInfos = param.governor_infos ?? [];

            if (captainInfos.length || commanderInfos.length || governorInfos.length) {
                pic.drawSection("本场开通大航海观众");

                const guardListImg = await this.__getGuardList(
                    pic, captainInfos, commanderInfos, governorInfos, pic.width - margin * 2, loadFace
                );
                pic.drawImgAlpha(pic.autoSizeImgByLimit(guardListImg, logoLimit));
            }
        }

        // 盲盒盈亏折线图
        if (model.boxProfitDiagram) {
            const profits = [...(param.box_profit_diagram ?? [])];
            if (profits.length) {
                profits.unshift(0.0);

                pic.drawSection("盲盒盈亏折线图");

                const diagram = this.__getBoxProfitDiagram(profits, pic.width - margin * 2);
                pic.drawImgAlpha(pic.autoSizeImgByLimit(diagram, logoLimit));
            }
        }

        // 弹幕互动曲线图
        if (model.danmuDiagram) {
            const start = param.start_timestamp ?? 0;
            const end = param.end_timestamp ?? 0;

            const times = param.danmu_diagram ?? [];

            if (end - start >= 100 && times.length) {
                pic.drawSection("弹幕互动曲线图");
                pic.drawTip("收获弹幕数量在本场直播中的分布情况");

                const diagram = this.__getInteractionDiagram(times, start, end, pic.width - margin * 2);
                pic.drawImgAlpha(pic.autoSizeImgByLimit(diagram, logoLimit));
            }
        }

        // 盲盒互动曲线图
        if (model.boxDiagram) {
            const start = param.start_timestamp ?? 0;
            const end = param.end_timestamp ?? 0;

            const times = param.box_diagram ?? [];

            if (end - start >= 100 && times.length) {
                pic.drawSection("盲盒互动曲线图");
                pic.drawTip("收获盲盒数量在本场直播中的分布情况");

                const diagram = this.__getInteractionDiagram(times, start, end, pic.width - margin * 2);
                pic.drawImgAlpha(pic.autoSizeImgByLimit(diagram, logoLimit));
            }
        }

        // 礼物互动曲线图
        if (model.giftDiagram) {
            const start = param.start_timestamp ?? 0;
            const end = param.end_timestamp ?? 0;

            const times = param.gift_diagram ?? [];

            if (end - start >= 100 && times.length) {
                pic.drawSection("礼物互动曲线图");
                pic.drawTip("收获礼物价值在本场直播中的分布情况");

                const diagram = this.__getInteractionDiagram(times, start, end, pic.width - margin * 2);
                pic.drawImgAlpha(pic.autoSizeImgByLimit(diagram, logoLimit));
            }
        }

        // SC（醒目留言）互动曲线图
        if (model.scDiagram) {
            const start = param.start_timestamp ?? 0;
            const end = param.end_timestamp ?? 0;

            const times = param.sc_diagram ?? [];

            if (end - start >= 100 && times.length) {
                pic.drawSection("SC(醒目留言)互动曲线图");
                pic.drawTip("收获SC(醒目留言)价值在本场直播中的分布情况");

                const diagram = this.__getInteractionDiagram(times, start, end, pic.width - margin * 2);
                pic.drawImgAlpha(pic.autoSizeImgByLimit(diagram, logoLimit));
            }
        }

        // 开通大航海互动曲线图
        if (model.guardDiagram) {
            const start = param.start_timestamp ?? 0;
            const end = param.end_timestamp ?? 0;

            const times = param.guard_diagram ?? [];

            if (end - start >= 100 && times.length) {
                pic.drawSection("开通大航海互动曲线图");
                pic.drawTip("收获大航海开通时长在本场直播中的分布情况");

                const diagram = this.__getInteractionDiagram(times, start, end, pic.width - margin * 2);
                pic.drawImgAlpha(pic.autoSizeImgByLimit(diagram, logoLimit));
            }
        }

        // 弹幕词云
        if (model.danmuCloud) {
            const allDanmu = param.all_danmu ?? [];

            if (config.get("DANMU_CLOUD_DICT")) {
                try {
                    if (!customDictLoaded) {
                        jieba.loadDict(fs.readFileSync(config.get("DANMU_CLOUD_DICT")));
                        customDictLoaded = true;
                    }
                } catch (ex) {
                    logger.error("载入弹幕词云自定义词典失败, 请检查配置的词典路径是否正确");
                }
            }

            const allDanmuStr = allDanmu.join(" ");
            const words = jieba.tag(allDanmuStr, true);
            const counts = countWords(words);

            if (config.get("DANMU_CLOUD_STOP_WORDS")) {
                try {
                    const stopWords = readStopWords(config.get("DANMU_CLOUD_STOP_WORDS"));
                    for (const sw of stopWords) {
                        delete counts[sw];
                    }
                } catch (ex) {
                    logger.error("载入弹幕词云停用词失败, 请检查配置的停用词路径是否正确");
                }
            }

            if (Object.keys(counts).length > 0) {
                pic.drawSection("弹幕词云");

                const fontBasePath = config.get("RESOURCE_DIR");
                const wordCloud = new WordCloud({
                    width: 900,
                    height: 450,
                    fontPath: `${fontBasePath}/${config.get("DANMU_CLOUD_FONT")}`,
                    backgroundColor: config.get("DANMU_CLOUD_BACKGROUND_COLOR"),
                    maxFontSize: config.get("DANMU_CLOUD_MAX_FONT_SIZE"),
                    maxWords: config.get("DANMU_CLOUD_MAX_WORDS")
                });
                const img = pic.autoSizeImgByLimit(wordCloud.generateFromFrequencies(counts), logoLimit);
                pic.drawImgWithBorder(img);
            }
        }

        // 底部版权信息，请务必保留此处
        // AGPL-3.0 要求保留原始作品署名与来源链接；第三行注明本项目基于上述项目修正集成
        pic.setRowSpace(10);
        pic.drawTextRight(50, "Designed By StarBot", Color.GRAY, logoLimit);
        pic.drawTextRight(50, "原项目：https://github.com/Starlwr/StarBot (AGPL-3.0)", Color.LINK, logoLimit);
        pic.drawTextRight(50, "本报告由 RadishBot 基于 StarBot 修正集成生成", Color.GRAY, logoLimit);
        pic.cropAndPasteBottom();

        if (config.get("SAVE_LIVE_REPORT_IMAGE")) {
            const reportDir = path.join(process.cwd(), "report");
            if (!fs.existsSync(reportDir)) {
                fs.mkdirSync(reportDir, { recursive: true });
            }

            const now = new Date();
            const pad = (n) => String(n).padStart(2, "0");
            const fileName = `${uname}_${roomId}_${now.getFullYear()}-${pad(now.getMonth() + 1)}-`
                + `${pad(now.getDate())}-${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}.png`;

            return pic.saveAndGetBase64(path.join(reportDir, fileName));
        } else {
            return pic.base64();
        }
    }

    /**
     * 从直播报告实例中读取主播立绘图片
     *
     * @param {LiveReport} model 直播报告配置实例
     * @returns {Promise<Canvas>} 主播立绘图片
     */
    static async __getLogo(model) {
        let logo;
        if (model.logo) {
            try {
                logo = await loadImage(model.logo);
            } catch (ex) {
                logger.error(`直播报告图片 ${model.logo} 不存在`);
                return createCanvas(1, 1);
            }
        } else {
            logo = await loadImage({ base64: model.logoBase64 });
        }

        logo = toCanvas(logo);
        const bbox = getBBox(logo);
        if (bbox) {
            logo = cropCanvas(logo, bbox);
        }

        const logoWidth = 300;
        const logoHeight = Math.trunc(logo.height * (logoWidth / logo.width));
        return resizeTo(logo, logoWidth, logoHeight);
    }

    /**
     * 生成大航海列表中每行图片
     */
    static async __getGuardLinePic(pic, width, faceSize, faces, unames, counts, icon, color) {
        let count = counts.length;
        if (count === 0 || faces.length !== unames.length || unames.length !== counts.length) {
            throw new Error("大航海列表数据长度不匹配");
        }

        const textSize = 30;
        const iconSize = Math.trunc(faceSize * 1.5);
        const facePadding = Math.trunc((iconSize - faceSize) / 2);
        const lineMargin = Math.trunc((width - iconSize * count) / (count + 1));
        const xs = Array.from({ length: count }, (_, i) => lineMargin + i * (iconSize + lineMargin));

        const line = new PicGenerator(width, iconSize + Math.trunc(pic.rowSpace * 2.5) + textSize * 2);
        line.setRowSpace(pic.rowSpace);

        icon = resizeTo(icon, iconSize, iconSize);
        for (let i = 0; i < count; i++) {
            line.drawImgAlpha(
                maskRound(resizeTo(faces[i], faceSize, faceSize)), [xs[i] + facePadding, facePadding]
            );
            if (i !== count - 1) {
                line.drawImgAlpha(icon, [xs[i], 0]);
            } else {
                line.setPos(xs[i]).drawImgAlpha(icon).setPos(0);
            }
        }

        // 最后一次 drawImgAlpha 无坐标调用会将 y 推进到图标行下方，作为文字行起始
        for (let i = 0; i < count; i++) {
            const uname = limitStrLength(unames[i], 8);
            const unameLength = line.getTextLength(uname);
            const unameXOffset = Math.trunc((iconSize - unameLength) / 2);
            const countText = `${counts[i]} 月`;
            const countLength = line.getTextLength(countText);
            const countXOffset = Math.trunc((iconSize - countLength) / 2);

            line.drawText(uname, color, [xs[i] + unameXOffset, line.y]);
            line.drawText(countText, Color.BLACK, [xs[i] + countXOffset, line.y + textSize + Math.trunc(line.rowSpace / 2)]);
        }

        return line.img;
    }

    /**
     * 绘制大航海列表
     */
    static async __getGuardList(pic, captains, commanders, governors, width, loadFace) {
        const faceSize = 150;
        const iconSize = Math.trunc(faceSize * 1.5);
        const textSize = 30;
        const lineCount = 3;
        const lineHeight = iconSize + Math.trunc(pic.rowSpace * 2.5) + textSize * 2;

        const resourceBasePath = config.get("RESOURCE_DIR");
        const iconMap = {
            0: `${resourceBasePath}/governor.png`,
            1: `${resourceBasePath}/commander.png`,
            2: `${resourceBasePath}/captain.png`
        };
        const colorMap = {
            0: Color.CRIMSON,
            1: Color.FUCHSIA,
            2: Color.DEEPSKYBLUE
        };

        captains = splitList(captains, lineCount);
        commanders = splitList(commanders, lineCount);
        governors = splitList(governors, lineCount);

        const img = new PicGenerator(width, (governors.length + commanders.length + captains.length) * lineHeight);
        img.setRowSpace(pic.rowSpace);

        const iconCache = {};
        for (const [i, group] of [governors, commanders, captains].entries()) {
            if (!group.length) {
                continue;
            }

            for (const line of group) {
                const faces = await Promise.all(line.map(x => loadFace(x[0])));
                const unames = line.map(x => x[1]);
                const counts = line.map(x => x[2]);
                if (!iconCache[i]) {
                    iconCache[i] = await loadImage(iconMap[i]);
                }
                const icon = iconCache[i];
                img.drawImgAlpha(
                    await this.__getGuardLinePic(pic, width, faceSize, faces, unames, counts, icon, colorMap[i])
                ).movePos(0, -pic.rowSpace);
            }
        }

        return img.img;
    }

    /**
     * 在列表正负变化处添加 0.0 值
     */
    static __insertZeros(lst) {
        const result = [];
        for (let i = 0; i < lst.length; i++) {
            if (i === 0) {
                result.push(lst[i]);
                continue;
            }
            if ((lst[i - 1] < 0 && 0 < lst[i]) || (lst[i] < 0 && 0 < lst[i - 1])) {
                result.push(0.0);
            }
            result.push(lst[i]);
        }
        return result;
    }

    /**
     * 平滑处理折线图数据（对应 __smooth_xy，scipy not-a-knot 三次样条 + 300 采样点）
     */
    static __smoothXY(lx, ly) {
        const spline = createSpline(lx, ly);
        const xSmooth = linspace(0, Math.max(...lx), 300);
        const ySmooth = xSmooth.map(spline);
        return [xSmooth, ySmooth];
    }

    /**
     * 绘制折线图
     */
    static __getLineDiagram(xs, ys, xticks, yticks, xlabels, ylabels, xlimits, ylimits, width) {
        return getLineDiagram({ xs, ys, xticks, yticks, xlabels, ylabels, xlimits, ylimits, width });
    }

    /**
     * 绘制盲盒盈亏曲线图
     */
    static __getBoxProfitDiagram(profits, width) {
        profits = this.__insertZeros(profits);
        const length = profits.length;
        const indexs = Array.from({ length }, (_, i) => i);

        // 全部持平时也保留有效的纵轴范围，避免坐标换算除以 0。
        const absMax = Math.max(1, Math.ceil(Math.max(Math.max(...profits), Math.abs(Math.min(...profits)))));
        const start = -absMax - pythonMod(-absMax, 10);
        const end = absMax + pythonMod(-absMax, 10);
        const step = Math.trunc((end - start) / 10);

        // 直接生成刻度，不按盈亏金额展开逐元数组。
        const yticks = Array.from({ length: Math.ceil((end - start) / step) }, (_, i) => start + i * step);
        yticks.push(end);
        return this.__getLineDiagram(indexs, profits, [], yticks, [], [], [-1, length], [start, end], width);
    }

    /**
     * 根据互动时间列表计算互动曲线图中 x 轴和 y 轴数据
     */
    static __calcInteractionDiagramXY(times, start, end) {
        const count = 20;
        const step = Math.floor((end - start) / count);

        times = times.map(x => [Math.trunc(x[0]), x[1]]);

        const divisions = Array.from({ length: count }, (_, i) => [start + i * step, start + (i + 1) * step - 1]);
        divisions[count - 1] = [divisions[count - 1][0], end];
        const results = new Array(count).fill(0);

        times.sort((a, b) => a[0] - b[0]);
        for (let i = times.length - 1; i >= 0; i--) {
            if (times[i][0] <= end) {
                times = times.slice(0, i + 1);
                break;
            }
        }

        for (const data of times) {
            const index = bisectLeft(divisions.map(d => d[1]), data[0]);
            results[index] += data[1];
        }

        const xs = divisions.map(d => d[0]);
        xs.push(start + count * step);
        results.push(0);
        return [xs, results];
    }

    /**
     * 绘制互动曲线图
     */
    static __getInteractionDiagram(times, start, end, width) {
        let [xs, ys] = this.__calcInteractionDiagramXY(times, start, end);

        xs = xs.map(x => x - start);
        const maxX = Math.max(...xs);

        [xs, ys] = this.__smoothXY(xs, ys);
        const maxY = Math.ceil(Math.max(...ys));

        const xticks = [1, 2, 3].map(x => Math.trunc(x * maxX / 4));
        xticks.unshift(0);
        xticks.push(maxX);

        const xlabels = [1, 2, 3].map(x => timestampFormat(start + Math.trunc(x * (end - start) / 4), "%H:%M:%S"));
        xlabels.unshift(timestampFormat(start, "%H:%M:%S"));
        xlabels.push(timestampFormat(end, "%H:%M:%S"));

        const ystep = Math.max(Math.trunc(maxY / 10), 1);
        const yticks = maxY > 0
            ? Array.from({ length: Math.ceil(maxY / ystep) }, (_, i) => i * ystep)
            : [0];
        yticks.push(yticks[yticks.length - 1] + ystep);

        return this.__getLineDiagram(xs, ys, xticks, yticks, xlabels, [], [0, maxX], [0, yticks[yticks.length - 1]], width);
    }
}

/**
 * Python 风格取模
 */
function pythonMod(a, b) {
    return ((a % b) + b) % b;
}

/**
 * 裁剪画布指定包围盒
 */
function cropCanvas(img, bbox) {
    const [x, y, x1, y1] = bbox;
    const canvas = createCanvas(Math.max(1, x1 - x), Math.max(1, y1 - y));
    canvas.getContext("2d").drawImage(img, x, y, x1 - x, y1 - y, 0, 0, x1 - x, y1 - y);
    return canvas;
}
