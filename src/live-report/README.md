# StarBot 直播报告生成器（Node.js 版）

Python 版 StarBot 直播报告绘制部分（`starbot/painter/`）的 Node.js 实现，接口、参数与产出与 Python 版保持一致。

- 输入：与 Python 版 `Up.generate_live_report_param()` 输出结构一致的 `param` 字典 + `LiveReport` 配置实例
- 输出：直播报告 PNG 的 Base64 字符串（可选保存到 `report/` 目录）
- 覆盖模块：标题、主播立绘、主播信息、直播时长、基础数据、直播数据、五类排行榜（含盲盒盈亏双向排行）、大航海观众列表、盲盒盈亏曲线图、五类互动曲线图、弹幕词云、底部版权信息

## 安装与运行

```bash
cd starbot-node
npm install
npm run demo   # 使用模拟数据生成一张功能全开的报告，输出到 report/ 目录
```

依赖仅两个：[`@napi-rs/canvas`](https://www.npmjs.com/package/@napi-rs/canvas)（绘图）与 [`@node-rs/jieba`](https://www.npmjs.com/package/@node-rs/jieba)（中文分词，均为预编译原生包，无需系统依赖）。

字体与大航海图标默认复用仓库内 Python 版的 `starbot/resource/` 目录（可用配置项 `RESOURCE_DIR` 或环境变量 `STARBOT_RESOURCE_DIR` 指向其他目录）。

## 使用示例

```js
import { LiveReportGenerator, LiveReport, config } from "./src/index.js";

// 可选：覆盖默认配置（与 Python 版配置项同名）
config.use({ "SAVE_LIVE_REPORT_IMAGE": true });

const param = { /* 与 Python 版 generate_live_report_param() 输出一致，见下文 */ };
const model = LiveReport.default();   // 功能全开；也可 new LiveReport({ danmu: true, ... })

const base64 = await LiveReportGenerator.generate(param, model);
// 直接可发送：Image(base64=base64) 或 {base64pic=<base64>}
```

## 参数契约（param 字段）

与 Python 版 `Up.generate_live_report_param()` 的返回值字段一一对应：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `uname` / `room_id` | `string` / `number` | 主播昵称、直播间号 |
| `start_timestamp` / `end_timestamp` | `number` | 开播/下播秒级时间戳 |
| `start_time` / `end_time` | `string` | 格式化时间字符串（`%m/%d %H:%M:%S`） |
| `hour` / `minute` / `second` | `number` | 直播时长 |
| `fans_before` / `fans_after` | `number` | 粉丝数变动，`-1` 表示未知（显示 `?`） |
| `fans_medal_before` / `fans_medal_after` | `number` | 粉丝团（勋章点亮数）变动 |
| `guard_before` / `guard_after` | `number` | 大航海数变动 |
| `danmu_count` / `danmu_person_count` | `number` | 弹幕数、弹幕人数 |
| `box_count` / `box_person_count` / `box_profit` | `number` | 盲盒数量、人数、盈亏（仅统计本直播间） |
| `gift_profit` / `gift_person_count` | `number` | 礼物收益、人数 |
| `sc_profit` / `sc_person_count` | `number` | SC 收益、人数 |
| `captain_count` / `commander_count` / `governor_count` | `number` | 舰长/提督/总督开通数 |
| `*_ranking_faces` / `*_ranking_unames` / `*_ranking_counts` | `Array` | 五类排行榜数据，前缀为 `danmu` / `box` / `box_profit` / `gift` / `sc`，按数量降序 |
| `captain_infos` / `commander_infos` / `governor_infos` | `Array<[face, uname, months]>` | 大航海观众列表，按月数降序 |
| `box_profit_diagram` | `Array<number>` | 盲盒盈亏记录（每次盲盒后的累计盈亏） |
| `danmu_diagram` / `box_diagram` / `gift_diagram` / `sc_diagram` / `guard_diagram` | `Array<[timestamp, weight]>` | 各类互动时间及权重列表 |
| `all_danmu` | `Array<string>` | 弹幕原文列表（词云用） |

头像与立绘支持：`Canvas`/`Image` 实例、`Buffer`（图片字节）、`{ base64: "..." }`、本地路径、http(s) 链接。

## 与 Python 版的对应关系

| Python | Node.js |
| --- | --- |
| `painter/LiveReportGenerator.py` | `src/painter/LiveReportGenerator.js` |
| `painter/PicGenerator.py`（Pillow 链式绘图器） | `src/painter/PicGenerator.js`（@napi-rs/canvas） |
| `painter/RankingGenerator.py` | `src/painter/RankingGenerator.js` |
| `core/model.py` 的 `LiveReport` | `src/core/model.js` |
| `utils/config.py`（绘图/词云相关配置项） | `src/utils/config.js` |
| `utils/utils.py`（mask_round / split_list 等） | `src/utils/utils.js` |
| `scipy.interpolate.make_interp_spline`（not-a-knot 三次样条） | `src/charts/spline.js`（同一边界条件的自实现，<4 点时退化，>600 点时用 Catmull-Rom） |
| `matplotlib` + `mpl_toolkits.axisartist` 折线图 | `src/charts/LineDiagram.js`（canvas 复刻浮动坐标轴/填充/虚线网格样式） |
| `jieba` 分词 + 自定义词典 | `@node-rs/jieba`（同一分词器移植，词典格式兼容） |
| `wordcloud` 词云 | `src/wordcloud/WordCloud.js`（阿基米德螺旋布局 + 碰撞检测） |
| `loguru` | `src/utils/logger.js` |

## 配置项

与 Python 版同名同默认值：`PAINTER_NORMAL_FONT`、`PAINTER_BOLD_FONT`、`PAINTER_AUTO_SIZE_BY_LIMIT_MARGIN`、`DANMU_CLOUD_FONT`、`DANMU_CLOUD_BACKGROUND_COLOR`、`DANMU_CLOUD_MAX_FONT_SIZE`、`DANMU_CLOUD_MAX_WORDS`、`DANMU_CLOUD_STOP_WORDS`、`DANMU_CLOUD_DICT`、`SAVE_LIVE_REPORT_IMAGE`，另有 `RESOURCE_DIR` 指定资源目录。

## 已知差异

- 与 Python 版**不逐像素一致**：字体光栅化引擎（FreeType vs Skia）、样条与词云布局的细节实现均有差别，但视觉与功能等价。
- 折线图为 matplotlib 样式的 canvas 复刻（浮动坐标轴、箭头、虚线网格、红绿填充），非 matplotlib 本尊。
- 词云字号按词频名次线性递减（对应 wordcloud `relative_scaling` 偏小方向的表现），放置算法为同类的螺旋碰撞布局，词的具体落位与 Python 版不同。
- Python 版 `generate()` 为同步函数；Node 版为 `async`（图片加载异步）。
- 未移植数据采集层（弹幕 WebSocket 连接、Redis 数据累积、`generate_live_report_param()`）。本包只负责"给参数 → 出图"，数据层可用 `bilibili-live-ws` + `ioredis` 按原逻辑接入后传入相同结构的 `param`。

## 许可证

本项目是 [StarBot](https://github.com/Starlwr/StarBot)（AGPL-3.0）Python 版直播报告绘制部分（`starbot/painter/` 等）的 Node.js 移植，属于其衍生作品，因此同样以 **GNU Affero 通用公共许可证第 3 版（AGPL-3.0-only）** 发布，完整许可证文本见 [LICENSE](./LICENSE)。

- 原始 Python 实现的版权归 Starlwr 及 StarBot 贡献者所有；本程序不附带任何担保。
- 源码文件头部均带有 `SPDX-License-Identifier: AGPL-3.0-only` 声明。
- 依据 AGPL 第 13 条：若将本程序或集成了本程序的服务通过网络向用户提供交互，须向这些用户提供完整的对应源码（包括你自己的修改部分）。
