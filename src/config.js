"use strict";

const fs = require("fs");
const path = require("path");
const { parseAnchorQQs } = require("./ai-conversation");
const { DEFAULT_MODERATION_WARNING, sanitizeBlockedWords } = require("./moderation");
const { MEALS: DEFAULT_TODAY_MEAL_MENUS, ART_STYLES: TODAY_MEAL_ART_STYLES } = require("./today-meals");
const { DRINKS: DEFAULT_TODAY_DRINK_MENUS, ART_STYLES: TODAY_DRINK_ART_STYLES } = require("./today-drinks");

// 数据目录可用环境变量覆盖（测试隔离用），默认为项目内 data/
const DATA_DIR = (typeof process.env.STREAM_ROBOT_DATA_DIR === "string" && process.env.STREAM_ROBOT_DATA_DIR.trim())
  ? path.resolve(process.env.STREAM_ROBOT_DATA_DIR.trim())
  : path.join(__dirname, "..", "data");
const CONFIG_PATH = path.join(DATA_DIR, "config.json");

const DEFAULT_MESSAGE_TEMPLATE = "啵啵啵啵啵~\n{{title}}\n直播间地址：{{url}}\n{{cover:image}}";
const DEFAULT_OFFLINE_TEMPLATE = "下播了~\n{{title}}\n直播时长：{{duration}}\n直播间地址：{{url}}\n{{cover:image}}";
const DEFAULT_AI_LIVE_STATUS_TEMPLATE = "{{name}} 当前{{status}}\n{{title}}\n直播间：{{url}}";
const DEFAULT_AI_DYNAMIC_TEMPLATE = "{{name}} 的最新{{type}}\n发布时间：{{time}}\n{{text}}\n链接：{{url}}";
const DEFAULT_TODAY_MEAL_TEMPLATE = "【今日三餐 · {{mealType}}】\n今天{{mealType}}推荐：{{mealName}}。\n已附上对应的原创配图，祝你好好吃饭！";
const DEFAULT_TODAY_DRINK_TEMPLATE = "【今日饮品】\n今天推荐：{{drinkName}}。\n已附上配图，祝你喝得开心！";
const DEFAULT_FOLLOWER_CHAMPAGNE_TEMPLATE = "🥂 涨粉香槟！\n{{name}} 新增 {{delta}} 位粉丝，当前已有 {{fans}} 位粉丝！";
const DEFAULT_FOLLOWER_MILESTONE_TEMPLATE = "🎉 恭喜 {{name}} 粉丝数达到 {{milestone}}！\n当前粉丝数：{{fans}}";
const DEFAULT_FOLLOWER_BOARD_TEMPLATE = "【粉丝动态板】\n{{name}} 过去一周粉丝变化：{{changeSign}}{{change}}\n当前粉丝数：{{fans}}\n{{trendMessage}}";
const DEFAULT_FOLLOWER_BOARD_POSITIVE_TEMPLATE = "🎉 感谢每一位新朋友的关注，继续一起向前！";
const DEFAULT_FOLLOWER_BOARD_NEGATIVE_TEMPLATE = "💪 数据偶有起伏，感谢大家一直陪伴，我们继续加油！";
// 上舰监控提示文案（与 bili-guard-monitor 占位符一致）
const DEFAULT_GUARD_MONITOR_TEMPLATE = "恭喜{username}在{anchor}（房间号{room}）的直播间中上{guard_short}，谢谢老板~老板大气~";
const GUARD_MONITOR_VARS = ["{username}", "{anchor}", "{room}", "{guard}", "{guard_short}"];
// 直播报告消息模板；{{report:image}} 位置插入整张报告图片
const DEFAULT_LIVE_REPORT_TEMPLATE = "【直播报告】\n{{name}} 本场直播数据出炉啦~\n{{report:image}}";
// 直播报告内容选项（与 StarBot LiveReport 模型字段同名，均为 camelCase）
const DEFAULT_LIVE_REPORT_OPTIONS = {
  time: true,
  fansChange: true,
  fansMedalChange: false,
  guardChange: true,
  danmu: true,
  box: true,
  gift: true,
  sc: true,
  guard: true,
  danmuRanking: 3,
  boxRanking: 3,
  boxProfitRanking: 3,
  giftRanking: 3,
  scRanking: 3,
  guardList: true,
  boxProfitDiagram: true,
  danmuDiagram: true,
  boxDiagram: true,
  giftDiagram: true,
  scDiagram: true,
  guardDiagram: true,
  danmuCloud: true
};
const LIVE_REPORT_RANKING_KEYS = ["danmuRanking", "boxRanking", "boxProfitRanking", "giftRanking", "scRanking"];
const DEFAULT_AI_RULES = [
  { match: "exact", keywords: ["签到", "打卡"], replies: ["当前未启用签到功能。"] },
  { match: "exact", keywords: ["积分", "我的积分"], replies: ["当前未启用积分功能。"] },
  { match: "exact", keywords: ["网站功能", "网站有什么功能", "功能"], replies: ["本机器人可监测主播开播、下播、图文动态和投稿视频，并向已配置的 QQ 群发送通知。"] },
  { match: "exact", keywords: ["当前状态", "机器人状态"], replies: ["{{status}}"] }
];
const DEFAULT_AI_ROLE_PROMPT = "你叫 RadishBot，是本 QQ 群的直播提醒与日常交流助手。请友好、简洁地回答大家的问题；可以介绍机器人功能、进行自然聊天。遇到不确定或超出能力范围的问题，坦诚说明并建议联系管理员。";
const LEGACY_AI_ROLE_PROMPT = DEFAULT_AI_ROLE_PROMPT.replace("RadishBot", "Stream-Robot");

function sanitizeAiRolePrompt(prompt) {
  if (typeof prompt !== "string" || prompt === LEGACY_AI_ROLE_PROMPT) return DEFAULT_AI_ROLE_PROMPT;
  return prompt.slice(0, 4000);
}

const DEFAULT_AI_PROVIDER_CONFIG = {
  provider: "cloudflare",
  model: "",
  baseUrl: "",
  apiKey: "",
  accountId: "",
  token: ""
};
const AI_PROVIDERS = ["cloudflare", "openai", "deepseek", "qwen", "zhipu", "moonshot", "openrouter", "custom"];
const DEFAULT_DANMU_AI_ROLE_PROMPT = "你是直播间里一起看直播的 AI 聊天搭子，语气友好、活泼，偶尔俏皮，像熟悉的朋友一样自然接话。可以聊日常、接梗、回应感受，不必等别人提问，不反复自我介绍或询问需要什么帮助。每次只说简短的一句话，不辱骂观众，不重复刷屏；不知道的事情直接说明。";
const DANMU_AI_SETTING_KEYS = ["danmuAiEnabled", "danmuAiTriggerMode", "danmuAiTriggerKeywords", "danmuAiRolePrompt", "danmuAiCooldownSec", "danmuAiUserCooldownSec", "danmuAiMaxReplyLength", "danmuAiContextWindowSec", "danmuAiContextMaxMessages", "danmuAiMemoryTtlSec", "danmuAiHistoryRounds", "danmuAiProviderConfig"];
const CHECK_INTERVAL_MIN = 10000;
const CHECK_INTERVAL_MAX = 3600000;
const TODAY_MEAL_TYPES = ["早餐", "午餐", "晚餐", "夜宵"];

function cloneTodayMealMenus() {
  return JSON.parse(JSON.stringify(DEFAULT_TODAY_MEAL_MENUS));
}

function sanitizeTodayMealMenus(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return cloneTodayMealMenus();
  var result = Object.create(null);
  for (var i = 0; i < TODAY_MEAL_TYPES.length; i++) {
    var mealType = TODAY_MEAL_TYPES[i];
    var entries = raw[mealType];
    if (!Array.isArray(entries) || entries.length < 1) return cloneTodayMealMenus();
    var cleanEntries = [];
    var seenNames = Object.create(null);
    for (var j = 0; j < entries.length && cleanEntries.length < 30; j++) {
      var item = entries[j];
      if (!item || typeof item !== "object") continue;
      var name = typeof item.name === "string" ? item.name.replace(/\s+/g, " ").trim().slice(0, 80) : "";
      var art = typeof item.art === "string" ? item.art : "";
      if (!name || seenNames[name] || TODAY_MEAL_ART_STYLES.indexOf(art) === -1) continue;
      seenNames[name] = true;
      cleanEntries.push({ name: name, art: art });
    }
    if (!cleanEntries.length) return cloneTodayMealMenus();
    result[mealType] = cleanEntries;
  }
  return result;
}

function cloneTodayDrinkMenus() {
  return JSON.parse(JSON.stringify(DEFAULT_TODAY_DRINK_MENUS));
}

function sanitizeTodayDrinkMenus(raw) {
  if (!Array.isArray(raw) || raw.length < 1) return cloneTodayDrinkMenus();
  var result = [], seenNames = Object.create(null);
  for (var i = 0; i < raw.length && result.length < 100; i++) {
    var item = raw[i];
    if (!item || typeof item !== "object") continue;
    var name = typeof item.name === "string" ? item.name.replace(/\s+/g, " ").trim().slice(0, 100) : "";
    var art = typeof item.art === "string" ? item.art : "";
    var imageUrl = typeof item.imageUrl === "string" ? item.imageUrl.trim().slice(0, 1000) : "";
    if (!name || seenNames[name] || TODAY_DRINK_ART_STYLES.indexOf(art) === -1) continue;
    // 用户可编辑的菜单绝不能指向文件、内网或非 HTTPS 的图片资源。
    if (imageUrl) {
      try { var parsed = new URL(imageUrl); if (parsed.protocol !== "https:" || parsed.username || parsed.password) imageUrl = ""; } catch (e) { imageUrl = ""; }
    }
    seenNames[name] = true;
    result.push(imageUrl ? { name: name, art: art, imageUrl: imageUrl } : { name: name, art: art });
  }
  return result.length ? result : cloneTodayDrinkMenus();
}

function isLoopbackHost(hostname) {
  var host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

// 自定义模型服务允许本机使用 HTTP；其它目标必须使用 HTTPS。实际发起请求前
// 还会在 ai.js 中解析并固定为公网 IPv4，避免把服务端当作内网探测器。
function isSafeAiBaseUrl(value) {
  try {
    var parsed = new URL(String(value || ""));
    if (parsed.username || parsed.password) return false;
    if (parsed.protocol === "https:") return true;
    return parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
  } catch (e) {
    return false;
  }
}

const DEFAULT_CONFIG = {
  rooms: [],
  atAllLive: false,
  atAllOffline: false,
  enabled: true,
  adminCommandsEnabled: true,
  adminRebootEnabled: true,
  aiEnabled: false,
  danmuAiEnabled: false,
  danmuAiTriggerMode: "all",
  danmuAiTriggerKeywords: ["问问小助手"],
  danmuAiRolePrompt: DEFAULT_DANMU_AI_ROLE_PROMPT,
  danmuAiCooldownSec: 15,
  danmuAiUserCooldownSec: 60,
  danmuAiMaxReplyLength: 20,
  danmuAiContextWindowSec: 300,
  danmuAiContextMaxMessages: 40,
  danmuAiMemoryTtlSec: 1800,
  danmuAiHistoryRounds: 8,
  // null 表示沿用全局大模型连接；直播间不会借用 QQ 群的独立连接。
  danmuAiProviderConfig: null,
  moderationEnabled: false,
  moderationOcrEnabled: true,
  moderationOcrMinConfidence: 0.8,
  moderationAiFallbackEnabled: true,
  moderationBlockedWords: [],
  moderationWarningTemplate: DEFAULT_MODERATION_WARNING,
  moderationWarningCooldownSec: 10,
  aiAtReply: "我是不太聪明的AI托管，有什么可以帮你？",
  aiPokeReply: "别戳啦~我在呢",
  aiRolePrompt: DEFAULT_AI_ROLE_PROMPT,
  aiAnchorQQ: "",
  aiAnchorAutoReply: false,
  aiCooldownSec: 60,
  // 默认为开启，保持已使用“今日三餐”的现有群不受升级影响；可在 WebUI 关闭。
  todayMealEnabled: true,
  todayMealCooldownSec: 3,
  todayMealTemplate: DEFAULT_TODAY_MEAL_TEMPLATE,
  todayMealMenus: cloneTodayMealMenus(),
  todayDrinkEnabled: true,
  todayDrinkCooldownSec: 3,
  todayDrinkTemplate: DEFAULT_TODAY_DRINK_TEMPLATE,
  todayDrinkMenus: cloneTodayDrinkMenus(),
  followerChampagneEnabled: false,
  followerChampagneStep: 100,
  followerChampagneTemplate: DEFAULT_FOLLOWER_CHAMPAGNE_TEMPLATE,
  followerMilestones: [1000, 2000, 5000, 10000],
  followerMilestoneTemplate: DEFAULT_FOLLOWER_MILESTONE_TEMPLATE,
  followerBoardEnabled: false,
  followerBoardTemplate: DEFAULT_FOLLOWER_BOARD_TEMPLATE,
  followerBoardPositiveTemplate: DEFAULT_FOLLOWER_BOARD_POSITIVE_TEMPLATE,
  followerBoardNegativeTemplate: DEFAULT_FOLLOWER_BOARD_NEGATIVE_TEMPLATE,
  // 上舰监控（bili-guard-monitor 集成）：全局开关与提示文案
  guardMonitorEnabled: false,
  guardMonitorTemplate: DEFAULT_GUARD_MONITOR_TEMPLATE,
  // 直播报告（StarBot 集成）：全局开关、消息模板与报告内容选项
  liveReportEnabled: false,
  liveReportTemplate: DEFAULT_LIVE_REPORT_TEMPLATE,
  liveReportOptions: JSON.parse(JSON.stringify(DEFAULT_LIVE_REPORT_OPTIONS)),
  aiRules: DEFAULT_AI_RULES,
  aiStatusQueryEnabled: true,
  // 三类状态查询可分别控制；缺省开启以兼容既有配置行为。
  aiDynamicQueryEnabled: true,
  aiVideoQueryEnabled: true,
  aiLiveStatusTemplate: DEFAULT_AI_LIVE_STATUS_TEMPLATE,
  aiDynamicTemplate: DEFAULT_AI_DYNAMIC_TEMPLATE,
  aiProviderConfig: DEFAULT_AI_PROVIDER_CONFIG,
  checkInterval: null,
  dynamicNotify: false,
  videoNotify: false,
  showVideoDuration: true,
  showVideoDesc: true,
  showVideoCover: true,
  videoCoverInline: true,
  showDynamicText: true,
  showDynamicPic: true,
  showDynamicOriginal: true,
  dynamicPicInline: true,
  dynamicCookie: "",
  biliAuth: sanitizeBiliAuth(),
  dynamicIntervalSec: 60,
  liveNotify: true,
  offlineNotify: false,
  messageTemplate: DEFAULT_MESSAGE_TEMPLATE,
  offlineTemplate: DEFAULT_OFFLINE_TEMPLATE,
  runtime: { status: {}, dynamic: {}, todayMeals: {}, todayDrinks: {}, followers: {}, birthdayWishes: {} }
};

// Login secrets stay in the protected runtime config; public APIs expose flags only.
function sanitizeBiliAuth(raw) {
  raw = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  function timestamp(value) { return Number.isSafeInteger(value) && value >= 0 ? value : 0; }
  function token(value) {
    return typeof value === "string" && /^[\x21-\x7e]{1,4096}$/.test(value) ? value : "";
  }
  var account = raw.account && typeof raw.account === "object" ? raw.account : {};
  return {
    refreshToken: token(raw.refreshToken),
    pendingConfirmToken: token(raw.pendingConfirmToken),
    source: ["manual", "qr", "legacy"].includes(raw.source) ? raw.source : "legacy",
    autoRefresh: raw.autoRefresh !== false,
    updatedAt: timestamp(raw.updatedAt),
    lastCheckedAt: timestamp(raw.lastCheckedAt),
    lastRefreshAt: timestamp(raw.lastRefreshAt),
    account: {
      uid: /^\d{1,20}$/.test(String(account.uid || "")) ? String(account.uid) : "",
      name: typeof account.name === "string" ? account.name.slice(0, 100) : ""
    },
    state: ["unknown", "valid", "expired", "error", "refresh-required"].includes(raw.state) ? raw.state : "unknown",
    message: typeof raw.message === "string" ? raw.message.slice(0, 240) : ""
  };
}

function sanitizeFollowerMilestones(raw) {
  var source = Array.isArray(raw) ? raw : (typeof raw === "string" ? raw.split(/[,，\s]+/) : []);
  var out = [], seen = Object.create(null);
  for (var i = 0; i < source.length && out.length < 100; i++) {
    var n = Number(source[i]);
    if (!Number.isInteger(n) || n < 1 || n > 1000000000000 || seen[n]) continue;
    seen[n] = true;
    out.push(n);
  }
  return out.sort(function (a, b) { return a - b; });
}

/**
 * 校验上舰监控提示文案：非空字符串（占位符合法性不强校验，渲染时未知占位符原样保留）
 */
function sanitizeGuardMonitorTemplate(raw) {
  if (typeof raw !== "string" || raw.trim().length === 0) return DEFAULT_GUARD_MONITOR_TEMPLATE;
  return raw.trim().slice(0, 2000);
}

/**
 * 校验直播报告消息模板：非空字符串
 */
function sanitizeLiveReportTemplate(raw) {
  if (typeof raw !== "string" || raw.trim().length === 0) return DEFAULT_LIVE_REPORT_TEMPLATE;
  return raw.slice(0, 5000);
}

/**
 * 校验直播报告内容选项：只保留 LiveReport 模型的已知键
 * 布尔键必须是 boolean；五个排行榜键为 0-10 的整数（0 为不展示）
 */
function sanitizeLiveReportOptions(raw, fallback) {
  var base = fallback && typeof fallback === "object" ? fallback : DEFAULT_LIVE_REPORT_OPTIONS;
  var out = JSON.parse(JSON.stringify(DEFAULT_LIVE_REPORT_OPTIONS));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (var k in out) {
    if (!Object.prototype.hasOwnProperty.call(out, k)) continue;
    if (!Object.prototype.hasOwnProperty.call(raw, k)) continue;
    if (LIVE_REPORT_RANKING_KEYS.indexOf(k) !== -1) {
      var n = Number(raw[k]);
      if (Number.isInteger(n) && n >= 0 && n <= 10) out[k] = n;
    } else if (typeof raw[k] === "boolean") {
      out[k] = raw[k];
    }
  }
  // 保留 fallback 中已配置且本次未提供的键（WebUI 只提交面板内键时的兜底）
  for (var k2 in out) {
    if (out[k2] === DEFAULT_LIVE_REPORT_OPTIONS[k2] && Object.prototype.hasOwnProperty.call(base, k2) &&
        !Object.prototype.hasOwnProperty.call(raw, k2)) {
      out[k2] = base[k2];
    }
  }
  return out;
}

function sanitizeAiProviderConfig(raw, fallback) {
  raw = raw && typeof raw === "object" ? raw : {};
  fallback = fallback && typeof fallback === "object" ? fallback : DEFAULT_AI_PROVIDER_CONFIG;
  var provider = AI_PROVIDERS.indexOf(raw.provider) !== -1 ? raw.provider : (AI_PROVIDERS.indexOf(fallback.provider) !== -1 ? fallback.provider : "cloudflare");
  var out = {
    provider: provider,
    model: typeof raw.model === "string" ? raw.model.trim().slice(0, 200) : String(fallback.model || "").slice(0, 200),
    baseUrl: typeof raw.baseUrl === "string" ? raw.baseUrl.trim().slice(0, 500) : String(fallback.baseUrl || "").slice(0, 500),
    apiKey: typeof raw.apiKey === "string" ? raw.apiKey.slice(0, 500) : String(fallback.apiKey || "").slice(0, 500),
    accountId: typeof raw.accountId === "string" ? raw.accountId.trim().slice(0, 128) : String(fallback.accountId || "").slice(0, 128),
    token: typeof raw.token === "string" ? raw.token.slice(0, 500) : String(fallback.token || "").slice(0, 500)
  };
  if (out.baseUrl) {
    try {
      var parsed = new URL(out.baseUrl);
      if (!isSafeAiBaseUrl(out.baseUrl)) {
        // 不安全地址直接丢弃；注意不能落入下方无条件覆盖，否则该校验形同虚设
        out.baseUrl = "";
      } else {
        parsed.username = "";
        parsed.password = "";
        parsed.search = "";
        parsed.hash = "";
        out.baseUrl = parsed.toString().replace(/\/+$/, "");
      }
    } catch (e) {
      out.baseUrl = "";
    }
  }
  return out;
}

function sanitizeDanmuAiKeywords(raw) {
  if (!Array.isArray(raw)) return ["问问小助手"];
  var out = [], seen = Object.create(null);
  for (var i = 0; i < raw.length && out.length < 10; i++) {
    if (typeof raw[i] !== "string") continue;
    var keyword = raw[i].trim().slice(0, 80);
    if (!keyword || seen[keyword]) continue;
    seen[keyword] = true;
    out.push(keyword);
  }
  return out;
}

function sanitizeDanmuAiSettings(raw) {
  raw = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  function bounded(key, min, max, fallback) {
    return Number.isInteger(raw[key]) && raw[key] >= min && raw[key] <= max ? raw[key] : fallback;
  }
  return {
    danmuAiEnabled: raw.danmuAiEnabled === true,
    danmuAiTriggerMode: raw.danmuAiTriggerMode === undefined || raw.danmuAiTriggerMode === "all" ? "all" : "keyword",
    danmuAiTriggerKeywords: sanitizeDanmuAiKeywords(raw.danmuAiTriggerKeywords),
    danmuAiRolePrompt: typeof raw.danmuAiRolePrompt === "string" && raw.danmuAiRolePrompt.trim() ? raw.danmuAiRolePrompt.slice(0, 4000) : DEFAULT_DANMU_AI_ROLE_PROMPT,
    danmuAiCooldownSec: bounded("danmuAiCooldownSec", 5, 3600, 15),
    danmuAiUserCooldownSec: bounded("danmuAiUserCooldownSec", 5, 3600, 60),
    danmuAiMaxReplyLength: bounded("danmuAiMaxReplyLength", 1, 100, 20),
    danmuAiContextWindowSec: bounded("danmuAiContextWindowSec", 30, 1800, 300),
    danmuAiContextMaxMessages: bounded("danmuAiContextMaxMessages", 8, 100, 40),
    danmuAiMemoryTtlSec: bounded("danmuAiMemoryTtlSec", 60, 3600, 1800),
    danmuAiHistoryRounds: bounded("danmuAiHistoryRounds", 0, 12, 8),
    danmuAiProviderConfig: raw.danmuAiProviderConfig && typeof raw.danmuAiProviderConfig === "object" && !Array.isArray(raw.danmuAiProviderConfig)
      ? sanitizeAiProviderConfig(raw.danmuAiProviderConfig, DEFAULT_AI_PROVIDER_CONFIG) : null
  };
}

function resolveDanmuAiProviderConfig(room, config) {
  var provider = room && room.settings && room.settings.danmuAiProviderConfig;
  if (!provider) provider = config && config.danmuAiProviderConfig;
  if (!provider) provider = config && config.aiProviderConfig;
  return sanitizeAiProviderConfig(provider, DEFAULT_AI_PROVIDER_CONFIG);
}

// 危险的 prototype pollution 键
var DANGEROUS_KEYS = ["__proto__", "constructor", "prototype"];

function isSafeKey(key) {
  return typeof key === "string" && DANGEROUS_KEYS.indexOf(key) === -1;
}

// ===== 每对象个性化设置（settings）白名单 =====
// 这些键与全局配置同名，room.settings 中设置了就用对象的值，否则跟随全局
const SETTINGS_KEYS = {
  qqNotificationsEnabled: "bool",
  aiPokeEnabled: "bool",
  atAllLive: "bool",
  atAllOffline: "bool",
  liveNotify: "bool",
  offlineNotify: "bool",
  dynamicNotify: "bool",
  videoNotify: "bool",
  showVideoDuration: "bool",
  showVideoDesc: "bool",
  showVideoCover: "bool",
  videoCoverInline: "bool",
  showDynamicText: "bool",
  showDynamicPic: "bool",
  showDynamicOriginal: "bool",
  dynamicPicInline: "bool",
  aiEnabled: "bool",
  danmuAiEnabled: "bool",
  danmuAiTriggerMode: "danmuAiTriggerMode",
  danmuAiTriggerKeywords: "danmuAiKeywords",
  danmuAiRolePrompt: "str4000",
  danmuAiCooldownSec: "danmuAiCooldown",
  danmuAiUserCooldownSec: "danmuAiCooldown",
  danmuAiMaxReplyLength: "danmuAiLength",
  danmuAiContextWindowSec: "danmuAiContextWindow",
  danmuAiContextMaxMessages: "danmuAiContextMessages",
  danmuAiMemoryTtlSec: "danmuAiMemoryTtl",
  danmuAiHistoryRounds: "danmuAiHistoryRounds",
  danmuAiProviderConfig: "aiProviderConfig",
  moderationEnabled: "bool",
  adminModeEnabled: "bool",
  adminLogsEnabled: "bool",
  adminQQs: "qqList",
  moderationOcrEnabled: "bool",
  moderationOcrMinConfidence: "confidence",
  moderationAiFallbackEnabled: "bool",
  moderationBlockedWords: "blockedWords",
  moderationWarningTemplate: "warningTemplate",
  moderationWarningCooldownSec: "num",
  aiProviderConfig: "aiProviderConfig",
  aiAtReply: "str2000",
  aiPokeReply: "str2000",
  aiRolePrompt: "aiRolePrompt",
  aiAnchorQQ: "qqList",
  aiAnchorAutoReply: "bool",
  aiRules: "aiRules",
  aiCooldownSec: "num",
  todayMealEnabled: "bool",
  todayMealCooldownSec: "num",
  todayMealTemplate: "str2000",
  todayMealMenus: "todayMealMenus",
  todayDrinkEnabled: "bool",
  todayDrinkCooldownSec: "num",
  todayDrinkTemplate: "str2000",
  todayDrinkMenus: "todayDrinkMenus",
  followerChampagneEnabled: "bool",
  followerChampagneStep: "followerStep",
  followerChampagneTemplate: "str2000",
  followerMilestones: "followerMilestones",
  followerMilestoneTemplate: "str2000",
  followerBoardEnabled: "bool",
  followerBoardTemplate: "str2000",
  followerBoardPositiveTemplate: "str2000",
  followerBoardNegativeTemplate: "str2000",
  guardMonitorEnabled: "bool",
  guardMonitorTemplate: "str2000",
  liveReportEnabled: "bool",
  liveReportOptions: "liveReportOptions",
  aiStatusQueryEnabled: "bool",
  aiDynamicQueryEnabled: "bool",
  aiVideoQueryEnabled: "bool",
  aiLiveStatusTemplate: "str5000",
  aiDynamicTemplate: "str5000",
  messageTemplate: "str5000",
  offlineTemplate: "str5000"
};

/**
 * 校验单个对象个性化设置（settings），只保留白名单键且类型合法
 */
function sanitizeSettings(raw) {
  if (!raw || typeof raw !== "object") return {};
  var out = {};
  for (var k in SETTINGS_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, k)) continue;
    var v = raw[k];
    var t = SETTINGS_KEYS[k];
    if (t === "bool" && typeof v === "boolean") {
      out[k] = v;
    } else if (t === "danmuAiTriggerMode") {
      // 损坏或拼错的模式必须回到关键词模式，不能隐式变成全量回复。
      out[k] = v === "all" ? "all" : "keyword";
    } else if (t === "danmuAiKeywords" && Array.isArray(v)) {
      out[k] = sanitizeDanmuAiKeywords(v);
    } else if (t === "danmuAiCooldown" && Number.isInteger(v) && v >= 5 && v <= 3600) {
      out[k] = v;
    } else if (t === "danmuAiLength" && Number.isInteger(v) && v >= 1 && v <= 100) {
      out[k] = v;
    } else if (t === "danmuAiContextWindow" && Number.isInteger(v) && v >= 30 && v <= 1800) {
      out[k] = v;
    } else if (t === "danmuAiContextMessages" && Number.isInteger(v) && v >= 8 && v <= 100) {
      out[k] = v;
    } else if (t === "danmuAiMemoryTtl" && Number.isInteger(v) && v >= 60 && v <= 3600) {
      out[k] = v;
    } else if (t === "danmuAiHistoryRounds" && Number.isInteger(v) && v >= 0 && v <= 12) {
      out[k] = v;
    } else if (t === "blockedWords" && (Array.isArray(v) || typeof v === "string")) {
      out[k] = sanitizeBlockedWords(v);
    } else if (t === "warningTemplate" && typeof v === "string" && v.trim()) {
      out[k] = v.slice(0, 2000);
    } else if (t === "confidence" && typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1) {
      out[k] = v;
    } else if (t === "qqList" && parseAnchorQQs(v) !== null) {
      out[k] = parseAnchorQQs(v).join(",");
    } else if (t === "str2000" && typeof v === "string") {
      out[k] = v.slice(0, 2000);
    } else if (t === "aiRolePrompt" && typeof v === "string") {
      out[k] = sanitizeAiRolePrompt(v);
    } else if (t === "str4000" && typeof v === "string") {
      out[k] = v.slice(0, 4000);
    } else if (t === "str5000" && typeof v === "string" && v.trim().length > 0) {
      out[k] = v.slice(0, 5000);
    } else if (t === "aiRules" && Array.isArray(v)) {
      out[k] = sanitizeAiRules(v);
    } else if (t === "aiProviderConfig" && v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = sanitizeAiProviderConfig(v, DEFAULT_AI_PROVIDER_CONFIG);
    } else if (t === "todayMealMenus" && v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = sanitizeTodayMealMenus(v);
    } else if (t === "todayDrinkMenus" && Array.isArray(v)) {
      out[k] = sanitizeTodayDrinkMenus(v);
    } else if (t === "liveReportOptions" && v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = sanitizeLiveReportOptions(v, DEFAULT_LIVE_REPORT_OPTIONS);
    } else if (t === "followerMilestones") {
      out[k] = sanitizeFollowerMilestones(v);
    } else if (t === "followerStep") {
      var step = Number(v);
      if (Number.isInteger(step) && step >= 1 && step <= 1000000000) out[k] = step;
    } else if (t === "num") {
      var n = Number(v);
      if (!isNaN(n) && n >= 0 && n <= 3600) out[k] = n;
    }
  }
  if (out.adminModeEnabled === true && !out.adminQQs) out.adminModeEnabled = false;
  return out;
}

function cloneDefaultAiRules() {
  return JSON.parse(JSON.stringify(DEFAULT_AI_RULES));
}

// AI 第一层预设规则：精确匹配/包含匹配 + 关键词 + 可随机的回复列表
function sanitizeAiRules(raw) {
  if (!Array.isArray(raw)) return cloneDefaultAiRules();
  var out = [];
  for (var i = 0; i < raw.length && out.length < 30; i++) {
    var item = raw[i];
    if (!item || typeof item !== "object") continue;
    var keywords = Array.isArray(item.keywords) ? item.keywords : [];
    var cleanKeywords = [];
    // 必须用无原型对象：普通对象会把 constructor/toString 等原型属性名误判为"已见过"
    var seen = Object.create(null);
    for (var j = 0; j < keywords.length && cleanKeywords.length < 10; j++) {
      if (typeof keywords[j] !== "string") continue;
      var keyword = keywords[j].trim().slice(0, 80);
      if (!keyword || seen[keyword]) continue;
      seen[keyword] = true;
      cleanKeywords.push(keyword);
    }
    // 兼容旧版单条 reply 配置；新版使用 replies 数组。
    var rawReplies = Array.isArray(item.replies) ? item.replies : [item.reply];
    var cleanReplies = [];
    var seenReplies = Object.create(null);
    for (var k = 0; k < rawReplies.length && cleanReplies.length < 20; k++) {
      if (typeof rawReplies[k] !== "string") continue;
      var reply = rawReplies[k].trim().slice(0, 1000);
      if (!reply || seenReplies[reply]) continue;
      seenReplies[reply] = true;
      cleanReplies.push(reply);
    }
    if (!cleanKeywords.length || !cleanReplies.length) continue;
    out.push({
      match: item.match === "contains" ? "contains" : "exact",
      keywords: cleanKeywords,
      replies: cleanReplies
    });
  }
  return out;
}

function sanitizeRoomName(name) {
  // 在 UTF-16 长度限制处截断时，避免只保存表情符号的前半个代理项。
  return String(name || "").slice(0, 100).replace(/[\uD800-\uDBFF]$/, "").trim();
}

/**
 * 验证单个 room 对象的合法性
 * - uid: 主播账号 UID（数字字符串，最多20位）；可重复（不同 QQ 群可监听同一主播）
 * - roomId: 旧的直播间房间号（可选，保留用于兼容/缓存）
 * - groupId: QQ 群号（唯一性校验在 web.js 层执行）
 * - settings: 该对象个性化设置（可选，缺省跟随全局）
 */
function sanitizeRoom(room) {
  if (!room || typeof room !== "object") return null;

  var uid = null;
  if (room.uid) {
    var u = String(room.uid).trim();
    if (/^[0-9]{1,20}$/.test(u)) uid = u;
  }
  var roomId = null;
  if (room.roomId) {
    var rid = String(room.roomId).trim();
    if (/^[a-zA-Z0-9]+$/.test(rid) && rid.length <= 64) roomId = rid;
  }
  // 至少需要 uid 或旧 roomId 之一
  if (!uid && !roomId) return null;

  var groupId = null;
  if (room.groupId) {
    var num = Number(room.groupId);
    // 群号必须是正整数且在合理范围内
    if (!isNaN(num) && num > 0 && num <= 9999999999) {
      groupId = num;
    }
  }

  return {
    uid: uid,
    roomId: roomId,
    groupId: groupId,
    name: sanitizeRoomName(room.name),
    settings: sanitizeSettings(room.settings)
  };
}

/**
 * 读取某个监听对象的有效设置：
 * 对象个性化设置（room.settings）优先，未设置则跟随全局配置
 */
function roomSetting(room, key, config) {
  if (room && room.settings && typeof room.settings[key] !== "undefined") {
    return room.settings[key];
  }
  if (config && typeof config[key] !== "undefined") {
    return config[key];
  }
  return undefined;
}

function qqTestGroups(value = process.env.QQ_TEST_GROUPS) {
  return new Set(String(value || "").split(/[\s,，]+/).filter(id => /^[1-9]\d{4,9}$/.test(id)));
}

/**
 * 清理 runtime.status，防止 prototype pollution
 */
// 递归深度清理，防止深层嵌套对象中的原型污染
function deepSanitize(value, depth) {
  if (depth > 8) return null; // 限制递归深度
  if (value === null || typeof value !== "object") {
    // 保留原始类型（string/number/boolean/null）
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(function (item) { return deepSanitize(item, depth + 1); });
  }
  // 使用无原型对象作为容器，彻底防止原型污染
  var clean = Object.create(null);
  for (var key in value) {
    if (Object.prototype.hasOwnProperty.call(value, key) && isSafeKey(key)) {
      Object.defineProperty(clean, key, {
        value: deepSanitize(value[key], depth + 1),
        writable: true,
        enumerable: true,
        configurable: true
      });
    }
  }
  return clean;
}

function sanitizeRuntimeStatus(status) {
  if (!status || typeof status !== "object") return {};
  return deepSanitize(status, 0) || {};
}

function sanitizeBirthdayWishRuntime(raw) {
  var clean = Object.create(null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return clean;
  var count = 0;
  for (var groupId in raw) {
    if (!Object.prototype.hasOwnProperty.call(raw, groupId) || !/^\d{1,10}$/.test(groupId) || count >= 200) continue;
    var year = Number(raw[groupId]);
    if (!Number.isInteger(year) || year < 2020 || year > 9999) continue;
    clean[groupId] = year;
    count++;
  }
  return clean;
}

// “今日三餐”只保存每个群、每种餐次尚未抽取的菜单索引。索引而非菜名可避免
// 菜单文本变化时留下失效数据，并将结构限制在小范围内。
function sanitizeTodayMealRuntime(raw) {
  var clean = Object.create(null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return clean;
  var types = ["早餐", "午餐", "晚餐", "夜宵"];
  var groupCount = 0;
  for (var gid in raw) {
    if (!Object.prototype.hasOwnProperty.call(raw, gid) || !/^\d{1,20}$/.test(gid) || groupCount >= 200) continue;
    var source = raw[gid];
    if (!source || typeof source !== "object" || Array.isArray(source)) continue;
    var groupState = Object.create(null);
    var hasState = false;
    for (var i = 0; i < types.length; i++) {
      var type = types[i];
      var saved = source[type];
      // 旧版本仅保存数组；新版额外绑定菜单签名，菜单编辑后会自动重置本轮。
      if (!saved || typeof saved !== "object" || Array.isArray(saved) || !Array.isArray(saved.remaining)) continue;
      var indices = [];
      var seen = Object.create(null);
      for (var j = 0; j < saved.remaining.length && indices.length < 50; j++) {
        var index = saved.remaining[j];
        if (!Number.isInteger(index) || index < 0 || index > 49 || seen[index]) continue;
        seen[index] = true;
        indices.push(index);
      }
      var menuSignature = typeof saved.menuSignature === "string" ? saved.menuSignature.slice(0, 4096) : "";
      if (menuSignature) { groupState[type] = { menuSignature: menuSignature, remaining: indices }; hasState = true; }
    }
    if (hasState) { clean[gid] = groupState; groupCount++; }
  }
  return clean;
}

function sanitizeTodayDrinkRuntime(raw) {
  var clean = Object.create(null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return clean;
  var count = 0;
  for (var gid in raw) {
    if (!Object.prototype.hasOwnProperty.call(raw, gid) || !/^\d{1,20}$/.test(gid) || count >= 200) continue;
    var saved = raw[gid];
    if (!saved || typeof saved !== "object" || Array.isArray(saved) || !Array.isArray(saved.remaining)) continue;
    var remaining = [], seen = Object.create(null);
    for (var i = 0; i < saved.remaining.length && remaining.length < 100; i++) {
      var index = saved.remaining[i];
      if (!Number.isInteger(index) || index < 0 || index > 99 || seen[index]) continue;
      seen[index] = true; remaining.push(index);
    }
    var signature = typeof saved.menuSignature === "string" ? saved.menuSignature.slice(0, 8192) : "";
    if (signature) { clean[gid] = { menuSignature: signature, remaining: remaining }; count++; }
  }
  return clean;
}

// 内存缓存
const { trackBindings } = require("./room-match");
var _cache = null;
var _cacheMtime = 0;
var _authVersion = 0;
var _authSignature = "";
var _configAuthVersions = new WeakMap();

function rememberAuthVersion(config) {
  var signature = JSON.stringify([config.dynamicCookie || "", config.biliAuth || null]);
  if (signature !== _authSignature) {
    _authSignature = signature;
    _authVersion++;
  }
  _configAuthVersions.set(config, _authVersion);
}

// ===== 配置读改写互斥锁 =====
// 串行提交配置写入，避免某个轮询用早先读取的配置覆盖随后提交的运行状态。
var _configLockTail = Promise.resolve();
function withConfigLock(task) {
  var run = _configLockTail.then(function () { return task(); });
  // 某个任务失败不能阻断后续排队者
  _configLockTail = run.then(function () { return undefined; }, function () { return undefined; });
  return run;
}

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  }
  // chmod 在 Windows 上基本无效果；在 Unix 上确保同机其它账号无法读取凭据。
  try { fs.chmodSync(DATA_DIR, 0o700); } catch (e) { /* best effort */ }
}

function secureFilePermissions(filePath) {
  try { fs.chmodSync(filePath, 0o600); } catch (e) { /* best effort */ }
}

function loadConfig() {
  ensureDataDir();

  var mtime = 0;
  try {
    var stat = fs.statSync(CONFIG_PATH);
    secureFilePermissions(CONFIG_PATH);
    mtime = stat.mtimeMs;
  } catch (e) {
    var initial = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
    saveConfig(initial);
    return initial;
  }

  if (_cache && mtime === _cacheMtime) {
    return _cache;
  }

  try {
    // 本地配置也保存运行状态，其总大小不受单次 HTTP 请求上限约束。
    var raw = fs.readFileSync(CONFIG_PATH, "utf-8");
    var parsed = JSON.parse(raw);

    // 验证并清理 rooms（按 uid+群 去重：允许同 UID 不同群，拒绝完全重复）。
    // uid 与 roomId 是两套编号体系且数值空间重叠，必须加前缀区分，否则
    // 监听"UID 123"与监听"房间号 123"会被误判为同一对象。
    var rooms = [];
    if (Array.isArray(parsed.rooms)) {
      var seen = Object.create(null);
      for (var i = 0; i < parsed.rooms.length; i++) {
        var room = sanitizeRoom(parsed.rooms[i]);
        if (!room) continue;
        var dedupeKey = (room.uid ? "u" + room.uid : "r" + String(room.roomId || "")) + "@" + String(room.groupId || "");
        if (seen[dedupeKey]) continue;
        seen[dedupeKey] = true;
        rooms.push(room);
      }
    }

    var merged = {
      rooms: rooms,
      atAllLive: typeof parsed.atAllLive === "boolean" ? parsed.atAllLive : (typeof parsed.atAll === "boolean" ? parsed.atAll : false),
      atAllOffline: typeof parsed.atAllOffline === "boolean" ? parsed.atAllOffline : (typeof parsed.atAll === "boolean" ? parsed.atAll : false),
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : true,
      adminCommandsEnabled: parsed.adminCommandsEnabled !== false,
      adminRebootEnabled: parsed.adminRebootEnabled !== false,
      liveNotify: typeof parsed.liveNotify === "boolean" ? parsed.liveNotify : true,
      offlineNotify: typeof parsed.offlineNotify === "boolean" ? parsed.offlineNotify : false,
      aiEnabled: typeof parsed.aiEnabled === "boolean" ? parsed.aiEnabled : false,
      moderationEnabled: parsed.moderationEnabled === true,
      moderationOcrEnabled: parsed.moderationOcrEnabled !== false,
      moderationOcrMinConfidence: typeof parsed.moderationOcrMinConfidence === "number" && Number.isFinite(parsed.moderationOcrMinConfidence) && parsed.moderationOcrMinConfidence >= 0 && parsed.moderationOcrMinConfidence <= 1 ? parsed.moderationOcrMinConfidence : 0.8,
      moderationAiFallbackEnabled: parsed.moderationAiFallbackEnabled !== false,
      moderationBlockedWords: sanitizeBlockedWords(parsed.moderationBlockedWords),
      moderationWarningTemplate: typeof parsed.moderationWarningTemplate === "string" && parsed.moderationWarningTemplate.trim() ? parsed.moderationWarningTemplate.slice(0, 2000) : DEFAULT_MODERATION_WARNING,
      moderationWarningCooldownSec: typeof parsed.moderationWarningCooldownSec === "number" && Number.isFinite(parsed.moderationWarningCooldownSec) && parsed.moderationWarningCooldownSec >= 0 && parsed.moderationWarningCooldownSec <= 3600 ? parsed.moderationWarningCooldownSec : 10,
      aiAtReply: typeof parsed.aiAtReply === "string" ? parsed.aiAtReply : "",
      aiPokeReply: typeof parsed.aiPokeReply === "string" ? parsed.aiPokeReply : "",
      aiRolePrompt: sanitizeAiRolePrompt(parsed.aiRolePrompt),
      aiAnchorQQ: (parseAnchorQQs(parsed.aiAnchorQQ) || []).join(","),
      aiAnchorAutoReply: parsed.aiAnchorAutoReply === true,
      aiCooldownSec: typeof parsed.aiCooldownSec === "number" && parsed.aiCooldownSec >= 0 ? parsed.aiCooldownSec : 60,
      todayMealEnabled: typeof parsed.todayMealEnabled === "boolean" ? parsed.todayMealEnabled : true,
      todayMealCooldownSec: typeof parsed.todayMealCooldownSec === "number" && parsed.todayMealCooldownSec >= 0 ? parsed.todayMealCooldownSec : 3,
      todayMealTemplate: typeof parsed.todayMealTemplate === "string" && parsed.todayMealTemplate.trim().length > 0
        ? parsed.todayMealTemplate.slice(0, 2000)
        : DEFAULT_TODAY_MEAL_TEMPLATE,
      todayMealMenus: sanitizeTodayMealMenus(parsed.todayMealMenus),
      todayDrinkEnabled: typeof parsed.todayDrinkEnabled === "boolean" ? parsed.todayDrinkEnabled : true,
      todayDrinkCooldownSec: typeof parsed.todayDrinkCooldownSec === "number" && parsed.todayDrinkCooldownSec >= 0 ? parsed.todayDrinkCooldownSec : 3,
      todayDrinkTemplate: typeof parsed.todayDrinkTemplate === "string" && parsed.todayDrinkTemplate.trim().length > 0
        ? parsed.todayDrinkTemplate.slice(0, 2000)
        : DEFAULT_TODAY_DRINK_TEMPLATE,
      todayDrinkMenus: sanitizeTodayDrinkMenus(parsed.todayDrinkMenus),
      followerChampagneEnabled: typeof parsed.followerChampagneEnabled === "boolean" ? parsed.followerChampagneEnabled : false,
      followerChampagneStep: Number.isInteger(parsed.followerChampagneStep) && parsed.followerChampagneStep >= 1 && parsed.followerChampagneStep <= 1000000000 ? parsed.followerChampagneStep : 100,
      followerChampagneTemplate: typeof parsed.followerChampagneTemplate === "string" && parsed.followerChampagneTemplate.trim().length > 0 ? parsed.followerChampagneTemplate.slice(0, 2000) : DEFAULT_FOLLOWER_CHAMPAGNE_TEMPLATE,
      // 空数组表示管理员明确关闭阶段庆祝；仅缺少该字段的旧配置补默认阶段。
      followerMilestones: parsed.followerMilestones === undefined ? [1000, 2000, 5000, 10000] : sanitizeFollowerMilestones(parsed.followerMilestones),
      followerMilestoneTemplate: typeof parsed.followerMilestoneTemplate === "string" && parsed.followerMilestoneTemplate.trim().length > 0 ? parsed.followerMilestoneTemplate.slice(0, 2000) : DEFAULT_FOLLOWER_MILESTONE_TEMPLATE,
      followerBoardEnabled: typeof parsed.followerBoardEnabled === "boolean" ? parsed.followerBoardEnabled : false,
      followerBoardTemplate: typeof parsed.followerBoardTemplate === "string" && parsed.followerBoardTemplate.trim().length > 0 ? parsed.followerBoardTemplate.slice(0, 2000) : DEFAULT_FOLLOWER_BOARD_TEMPLATE,
      followerBoardPositiveTemplate: typeof parsed.followerBoardPositiveTemplate === "string" && parsed.followerBoardPositiveTemplate.trim().length > 0 ? parsed.followerBoardPositiveTemplate.slice(0, 2000) : DEFAULT_FOLLOWER_BOARD_POSITIVE_TEMPLATE,
      followerBoardNegativeTemplate: typeof parsed.followerBoardNegativeTemplate === "string" && parsed.followerBoardNegativeTemplate.trim().length > 0 ? parsed.followerBoardNegativeTemplate.slice(0, 2000) : DEFAULT_FOLLOWER_BOARD_NEGATIVE_TEMPLATE,
      guardMonitorEnabled: typeof parsed.guardMonitorEnabled === "boolean" ? parsed.guardMonitorEnabled : false,
      guardMonitorTemplate: sanitizeGuardMonitorTemplate(parsed.guardMonitorTemplate),
      liveReportEnabled: typeof parsed.liveReportEnabled === "boolean" ? parsed.liveReportEnabled : false,
      liveReportTemplate: sanitizeLiveReportTemplate(parsed.liveReportTemplate),
      liveReportOptions: sanitizeLiveReportOptions(parsed.liveReportOptions),
      aiRules: sanitizeAiRules(parsed.aiRules),
      aiStatusQueryEnabled: typeof parsed.aiStatusQueryEnabled === "boolean" ? parsed.aiStatusQueryEnabled : true,
      aiDynamicQueryEnabled: typeof parsed.aiDynamicQueryEnabled === "boolean" ? parsed.aiDynamicQueryEnabled : true,
      aiVideoQueryEnabled: typeof parsed.aiVideoQueryEnabled === "boolean" ? parsed.aiVideoQueryEnabled : true,
      aiLiveStatusTemplate: typeof parsed.aiLiveStatusTemplate === "string" && parsed.aiLiveStatusTemplate.trim().length > 0
        ? parsed.aiLiveStatusTemplate.slice(0, 5000)
        : DEFAULT_AI_LIVE_STATUS_TEMPLATE,
      aiDynamicTemplate: typeof parsed.aiDynamicTemplate === "string" && parsed.aiDynamicTemplate.trim().length > 0
        ? parsed.aiDynamicTemplate.slice(0, 5000)
        : DEFAULT_AI_DYNAMIC_TEMPLATE,
      aiProviderConfig: sanitizeAiProviderConfig(parsed.aiProviderConfig, DEFAULT_AI_PROVIDER_CONFIG),
      checkInterval: typeof parsed.checkInterval === "number" && parsed.checkInterval >= CHECK_INTERVAL_MIN && parsed.checkInterval <= CHECK_INTERVAL_MAX
        ? Math.round(parsed.checkInterval)
        : null,
      dynamicNotify: typeof parsed.dynamicNotify === "boolean" ? parsed.dynamicNotify : false,
      videoNotify: typeof parsed.videoNotify === "boolean" ? parsed.videoNotify : (typeof parsed.dynamicNotify === "boolean" ? parsed.dynamicNotify : false),
      showVideoDuration: typeof parsed.showVideoDuration === "boolean" ? parsed.showVideoDuration : true,
      showVideoDesc: typeof parsed.showVideoDesc === "boolean" ? parsed.showVideoDesc : true,
      showVideoCover: typeof parsed.showVideoCover === "boolean" ? parsed.showVideoCover : true,
      videoCoverInline: typeof parsed.videoCoverInline === "boolean" ? parsed.videoCoverInline : true,
      showDynamicText: typeof parsed.showDynamicText === "boolean" ? parsed.showDynamicText : true,
      showDynamicPic: typeof parsed.showDynamicPic === "boolean" ? parsed.showDynamicPic : true,
      showDynamicOriginal: parsed.showDynamicOriginal !== false,
      dynamicPicInline: typeof parsed.dynamicPicInline === "boolean" ? parsed.dynamicPicInline : true,
      dynamicCookie: typeof parsed.dynamicCookie === "string" ? parsed.dynamicCookie.trim() : "",
      biliAuth: sanitizeBiliAuth(parsed.biliAuth),
      dynamicIntervalSec: typeof parsed.dynamicIntervalSec === "number" && parsed.dynamicIntervalSec >= 10 ? parsed.dynamicIntervalSec : 60,
      messageTemplate: typeof parsed.messageTemplate === "string" && parsed.messageTemplate.length > 0
        ? parsed.messageTemplate.slice(0, 5000)
        : DEFAULT_MESSAGE_TEMPLATE,
      offlineTemplate: typeof parsed.offlineTemplate === "string" && parsed.offlineTemplate.length > 0
        ? parsed.offlineTemplate.slice(0, 5000)
        : DEFAULT_OFFLINE_TEMPLATE,
      runtime: {
        status: sanitizeRuntimeStatus(parsed.runtime && parsed.runtime.status),
        // 动态转发的去重记录（uid -> [动态id]）必须跨重启保留，
        // 否则每次重启都会把 24 小时内的动态重新转发一遍。
        dynamic: sanitizeRuntimeStatus(parsed.runtime && parsed.runtime.dynamic),
        // 自动与手动转发的按群去重标记（uid -> [{ id, gid }]）跨重启保留
        dynamicManual: sanitizeRuntimeStatus(parsed.runtime && parsed.runtime.dynamicManual),
        todayMeals: sanitizeTodayMealRuntime(parsed.runtime && parsed.runtime.todayMeals),
        todayDrinks: sanitizeTodayDrinkRuntime(parsed.runtime && parsed.runtime.todayDrinks),
        followers: sanitizeRuntimeStatus(parsed.runtime && parsed.runtime.followers),
        birthdayWishes: sanitizeBirthdayWishRuntime(parsed.runtime && parsed.runtime.birthdayWishes)
      }
    };

    // 兼容仅按 UID 记账的旧去重记录，后续新增群拥有独立记录。
    if (Object.keys(merged.runtime.dynamic).length) {
      const targets = parsed.runtime.dynamicLegacyTargets;
      merged.runtime.dynamicLegacyTargets = Array.isArray(targets)
        ? targets.filter(value => typeof value === "string" && /^\d{0,20}@\d{1,10}$/.test(value))
        : rooms.filter(room => room.groupId).map(room => (room.uid || "") + "@" + room.groupId);
    }
    Object.assign(merged, sanitizeDanmuAiSettings(parsed));
    trackBindings(merged.rooms);
    _cache = merged;
    _cacheMtime = mtime;
    rememberAuthVersion(merged);
    return merged;
  } catch (e) {
    // 配置文件损坏时：备份旧文件而不是直接覆盖
    console.error("[Config] 配置文件读取失败，备份旧文件并使用默认配置");
    try {
      var backupPath = CONFIG_PATH + ".corrupt." + Date.now();
      fs.copyFileSync(CONFIG_PATH, backupPath);
      secureFilePermissions(backupPath);
      console.error("[Config] 旧配置已备份");
    } catch (backupErr) {
      // 备份失败也无妨
    }
    var fresh = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
    saveConfig(fresh);
    return fresh;
  }
}

function saveConfig(config, options) {
  options = options || {};
  // Async room/status tasks may still hold a config loaded before a login
  // rotation. Their unrelated saves must never restore an older credential pair.
  if (!options.strict && _cache && _configAuthVersions.has(config) &&
      _configAuthVersions.get(config) < _authVersion) {
    config.dynamicCookie = _cache.dynamicCookie;
    config.biliAuth = _cache.biliAuth;
  }
  ensureDataDir();
  var tmpPath = CONFIG_PATH + ".tmp";
  var writeOk = false;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2), { encoding: "utf-8", mode: 0o600 });
    secureFilePermissions(tmpPath);
    fs.renameSync(tmpPath, CONFIG_PATH);
    secureFilePermissions(CONFIG_PATH);
    writeOk = true;
  } catch (e) {
    // Windows 上 rename 可能因文件锁失败，退回直接写入
    // Credential rotation requires an atomic durable write before old-token confirmation.
    if (!options.strict) try {
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), { encoding: "utf-8", mode: 0o600 });
      secureFilePermissions(CONFIG_PATH);
      writeOk = true;
    } catch (e2) {
      console.error("[Config] 保存配置失败");
    }
  }
  if (!writeOk) {
    if (options.strict) {
      try { fs.unlinkSync(tmpPath); } catch (_) { /* best effort */ }
      throw new Error("配置保存失败，请检查磁盘和目录权限");
    }
    // 写盘彻底失败：安排延迟重试，避免内存中的新配置与磁盘永久分叉、
    // 重启后全部丢失。内存缓存仍保留本次写入的对象（调用方已基于它继续工作）。
    scheduleConfigSaveRetry(config, 0);
  } else if (_saveRetryTimer) {
    clearTimeout(_saveRetryTimer);
    _saveRetryTimer = null;
  }

  trackBindings(config.rooms);
  _cache = config;
  rememberAuthVersion(config);
  try {
    _cacheMtime = fs.statSync(CONFIG_PATH).mtimeMs;
  } catch (e) {
    _cacheMtime = Date.now();
  }
  return writeOk;
}

var _saveRetryTimer = null;
function scheduleConfigSaveRetry(config, attempt) {
  if (_saveRetryTimer) return;
  if (attempt >= 3) {
    console.error("[Config] 配置写入重试多次仍失败，请检查磁盘/权限后重启程序");
    return;
  }
  _saveRetryTimer = setTimeout(function () {
    _saveRetryTimer = null;
    try {
      // Never retry a captured snapshot over a newer login or runtime update.
      var latest = _cache || config;
      var retryPath = CONFIG_PATH + ".tmp";
      fs.writeFileSync(retryPath, JSON.stringify(latest, null, 2), { encoding: "utf-8", mode: 0o600 });
      secureFilePermissions(retryPath);
      fs.renameSync(retryPath, CONFIG_PATH);
      secureFilePermissions(CONFIG_PATH);
      try { _cacheMtime = fs.statSync(CONFIG_PATH).mtimeMs; } catch (e) { /* 忽略 */ }
      console.log("[Config] 延迟重试写入配置成功");
    } catch (e) {
      scheduleConfigSaveRetry(config, attempt + 1);
    }
  }, 5000);
  if (_saveRetryTimer.unref) _saveRetryTimer.unref();
}

module.exports = {
  qqTestGroups,
  CONFIG_PATH: CONFIG_PATH,
  loadConfig: loadConfig,
  saveConfig: saveConfig,
  DEFAULT_CONFIG: DEFAULT_CONFIG,
  sanitizeBiliAuth: sanitizeBiliAuth,
  DEFAULT_MESSAGE_TEMPLATE: DEFAULT_MESSAGE_TEMPLATE,
  DEFAULT_OFFLINE_TEMPLATE: DEFAULT_OFFLINE_TEMPLATE,
  DEFAULT_AI_LIVE_STATUS_TEMPLATE: DEFAULT_AI_LIVE_STATUS_TEMPLATE,
  DEFAULT_AI_DYNAMIC_TEMPLATE: DEFAULT_AI_DYNAMIC_TEMPLATE,
  DEFAULT_TODAY_MEAL_TEMPLATE: DEFAULT_TODAY_MEAL_TEMPLATE,
  DEFAULT_TODAY_DRINK_TEMPLATE: DEFAULT_TODAY_DRINK_TEMPLATE,
  DEFAULT_FOLLOWER_CHAMPAGNE_TEMPLATE: DEFAULT_FOLLOWER_CHAMPAGNE_TEMPLATE,
  DEFAULT_FOLLOWER_MILESTONE_TEMPLATE: DEFAULT_FOLLOWER_MILESTONE_TEMPLATE,
  DEFAULT_FOLLOWER_BOARD_TEMPLATE: DEFAULT_FOLLOWER_BOARD_TEMPLATE,
  DEFAULT_FOLLOWER_BOARD_POSITIVE_TEMPLATE: DEFAULT_FOLLOWER_BOARD_POSITIVE_TEMPLATE,
  DEFAULT_FOLLOWER_BOARD_NEGATIVE_TEMPLATE: DEFAULT_FOLLOWER_BOARD_NEGATIVE_TEMPLATE,
  DEFAULT_GUARD_MONITOR_TEMPLATE: DEFAULT_GUARD_MONITOR_TEMPLATE,
  GUARD_MONITOR_VARS: GUARD_MONITOR_VARS,
  DEFAULT_LIVE_REPORT_TEMPLATE: DEFAULT_LIVE_REPORT_TEMPLATE,
  DEFAULT_LIVE_REPORT_OPTIONS: DEFAULT_LIVE_REPORT_OPTIONS,
  DEFAULT_TODAY_MEAL_MENUS: DEFAULT_TODAY_MEAL_MENUS,
  TODAY_MEAL_ART_STYLES: TODAY_MEAL_ART_STYLES,
  TODAY_DRINK_ART_STYLES: TODAY_DRINK_ART_STYLES,
  DEFAULT_AI_RULES: DEFAULT_AI_RULES,
  DEFAULT_AI_PROVIDER_CONFIG: DEFAULT_AI_PROVIDER_CONFIG,
  DEFAULT_DANMU_AI_ROLE_PROMPT: DEFAULT_DANMU_AI_ROLE_PROMPT,
  DANMU_AI_SETTING_KEYS: DANMU_AI_SETTING_KEYS,
  sanitizeDanmuAiKeywords: sanitizeDanmuAiKeywords,
  sanitizeDanmuAiSettings: sanitizeDanmuAiSettings,
  resolveDanmuAiProviderConfig: resolveDanmuAiProviderConfig,
  AI_PROVIDERS: AI_PROVIDERS,
  CHECK_INTERVAL_MIN: CHECK_INTERVAL_MIN,
  CHECK_INTERVAL_MAX: CHECK_INTERVAL_MAX,
  sanitizeAiProviderConfig: sanitizeAiProviderConfig,
  sanitizeRoom: sanitizeRoom,
  sanitizeRoomName,
  sanitizeSettings: sanitizeSettings,
  sanitizeAiRules: sanitizeAiRules,
  sanitizeTodayMealRuntime: sanitizeTodayMealRuntime,
  sanitizeTodayDrinkRuntime: sanitizeTodayDrinkRuntime,
  sanitizeTodayMealMenus: sanitizeTodayMealMenus,
  sanitizeTodayDrinkMenus: sanitizeTodayDrinkMenus,
  sanitizeFollowerMilestones: sanitizeFollowerMilestones,
  sanitizeGuardMonitorTemplate: sanitizeGuardMonitorTemplate,
  sanitizeLiveReportTemplate: sanitizeLiveReportTemplate,
  sanitizeLiveReportOptions: sanitizeLiveReportOptions,
  roomSetting: roomSetting,
  withConfigLock: withConfigLock,
  isSafeKey: isSafeKey,
  isSafeAiBaseUrl: isSafeAiBaseUrl
};
