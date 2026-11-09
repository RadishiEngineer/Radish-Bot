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
 * 直播报告配置模型（对应 Python 版 starbot/core/model.py 中的 LiveReport）
 * 直播报告会在下播推送后发出，下播推送是否开启不会影响直播报告的推送
 * 可使用构造方法传入部分配置，或使用 LiveReport.default() 获取功能全部开启的默认配置
 */
export class LiveReport {
    /**
     * @param {Object} [opts] 配置项，支持 snake_case 与 camelCase 两种键名
     */
    constructor(opts = {}) {
        /** 是否启用直播报告。默认：false */
        this.enabled = opts.enabled ?? false;
        /** 主播立绘的路径，会绘制在直播报告右上角合适位置。默认：null */
        this.logo = opts.logo ?? null;
        /** 主播立绘的 Base64 字符串，立绘路径不为空时优先使用路径。默认：null */
        this.logoBase64 = opts.logo_base64 ?? opts.logoBase64 ?? null;
        /** 是否展示本场直播直播时间段和直播时长。默认：false */
        this.time = opts.time ?? false;
        /** 是否展示本场直播粉丝变动。默认：false */
        this.fansChange = opts.fans_change ?? opts.fansChange ?? false;
        /** 是否展示本场直播粉丝团（粉丝勋章数）变动。默认：false */
        this.fansMedalChange = opts.fans_medal_change ?? opts.fansMedalChange ?? false;
        /** 是否展示本场直播大航海变动。默认：false */
        this.guardChange = opts.guard_change ?? opts.guardChange ?? false;
        /** 是否展示本场直播收到弹幕数、发送弹幕人数。默认：false */
        this.danmu = opts.danmu ?? false;
        /** 是否展示本场直播收到盲盒数、送出盲盒人数、盲盒盈亏。默认：false */
        this.box = opts.box ?? false;
        /** 是否展示本场直播礼物收益、送礼物人数。默认：false */
        this.gift = opts.gift ?? false;
        /** 是否展示本场直播 SC（醒目留言）收益、发送人数。默认：false */
        this.sc = opts.sc ?? false;
        /** 是否展示本场直播开通大航海数。默认：false */
        this.guard = opts.guard ?? false;
        /** 展示弹幕排行榜的前多少名，0 为不展示。默认：0 */
        this.danmuRanking = opts.danmu_ranking ?? opts.danmuRanking ?? 0;
        /** 展示盲盒数量排行榜的前多少名，0 为不展示。默认：0 */
        this.boxRanking = opts.box_ranking ?? opts.boxRanking ?? 0;
        /** 展示盲盒盈亏排行榜的前多少名，0 为不展示。默认：0 */
        this.boxProfitRanking = opts.box_profit_ranking ?? opts.boxProfitRanking ?? 0;
        /** 展示礼物排行榜的前多少名，0 为不展示。默认：0 */
        this.giftRanking = opts.gift_ranking ?? opts.giftRanking ?? 0;
        /** 展示 SC 排行榜的前多少名，0 为不展示。默认：0 */
        this.scRanking = opts.sc_ranking ?? opts.scRanking ?? 0;
        /** 是否展示本场直播开通大航海观众列表。默认：false */
        this.guardList = opts.guard_list ?? opts.guardList ?? false;
        /** 是否展示本场直播的盲盒盈亏曲线图。默认：false */
        this.boxProfitDiagram = opts.box_profit_diagram ?? opts.boxProfitDiagram ?? false;
        /** 是否展示本场直播的弹幕互动曲线图。默认：false */
        this.danmuDiagram = opts.danmu_diagram ?? opts.danmuDiagram ?? false;
        /** 是否展示本场直播的盲盒互动曲线图。默认：false */
        this.boxDiagram = opts.box_diagram ?? opts.boxDiagram ?? false;
        /** 是否展示本场直播的礼物互动曲线图。默认：false */
        this.giftDiagram = opts.gift_diagram ?? opts.giftDiagram ?? false;
        /** 是否展示本场直播的 SC 互动曲线图。默认：false */
        this.scDiagram = opts.sc_diagram ?? opts.scDiagram ?? false;
        /** 是否展示本场直播的开通大航海互动曲线图。默认：false */
        this.guardDiagram = opts.guard_diagram ?? opts.guardDiagram ?? false;
        /** 是否生成本场直播弹幕词云。默认：false */
        this.danmuCloud = opts.danmu_cloud ?? opts.danmuCloud ?? false;
    }

    /**
     * 获取功能全部开启的默认 LiveReport 实例
     */
    static default() {
        return new LiveReport({
            enabled: true, logo: null, logo_base64: null,
            time: true, fans_change: true, fans_medal_change: true, guard_change: true,
            danmu: true, box: true, gift: true, sc: true, guard: true,
            danmu_ranking: 3, box_ranking: 3, box_profit_ranking: 3, gift_ranking: 3, sc_ranking: 3,
            guard_list: true, box_profit_diagram: true,
            danmu_diagram: true, box_diagram: true, gift_diagram: true, sc_diagram: true, guard_diagram: true,
            danmu_cloud: true
        });
    }

    toString() {
        return `启用: ${this.enabled}\n直播时长数据: ${this.time}\n粉丝变动数据: ${this.fansChange}\n`
            + `粉丝团变动数据: ${this.fansMedalChange}\n大航海变动数据: ${this.guardChange}\n`
            + `弹幕相关数据: ${this.danmu}\n盲盒相关数据: ${this.box}\n礼物相关数据: ${this.gift}\n`
            + `SC 相关数据: ${this.sc}\n大航海相关数据: ${this.guard}\n`
            + `弹幕排行榜: ${this.danmuRanking ? `前 ${this.danmuRanking} 名` : "false"}\n`
            + `盲盒数量排行榜: ${this.boxRanking ? `前 ${this.boxRanking} 名` : "false"}\n`
            + `盲盒盈亏排行榜: ${this.boxProfitRanking ? `前 ${this.boxProfitRanking} 名` : "false"}\n`
            + `礼物排行榜: ${this.giftRanking ? `前 ${this.giftRanking} 名` : "false"}\n`
            + `SC 排行榜: ${this.scRanking ? `前 ${this.scRanking} 名` : "false"}\n`
            + `开通大航海观众列表: ${this.guardList}\n盲盒盈亏曲线图: ${this.boxProfitDiagram}\n`
            + `弹幕互动曲线图: ${this.danmuDiagram}\n盲盒互动曲线图: ${this.boxDiagram}\n`
            + `礼物互动曲线图: ${this.giftDiagram}\nSC 互动曲线图: ${this.scDiagram}\n`
            + `开通大航海互动曲线图: ${this.guardDiagram}\n`
            + `生成弹幕词云: ${this.danmuCloud}`;
    }
}
