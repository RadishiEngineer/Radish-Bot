"use strict";

const express = require("express");
const path = require("path");
const fs = require("fs");
const { loadConfig, saveConfig, withConfigLock, DEFAULT_MESSAGE_TEMPLATE, DEFAULT_OFFLINE_TEMPLATE, DEFAULT_AI_LIVE_STATUS_TEMPLATE, DEFAULT_AI_DYNAMIC_TEMPLATE, DEFAULT_TODAY_MEAL_TEMPLATE, DEFAULT_TODAY_DRINK_TEMPLATE, DEFAULT_FOLLOWER_CHAMPAGNE_TEMPLATE, DEFAULT_FOLLOWER_MILESTONE_TEMPLATE, DEFAULT_FOLLOWER_BOARD_TEMPLATE, DEFAULT_FOLLOWER_BOARD_POSITIVE_TEMPLATE, DEFAULT_FOLLOWER_BOARD_NEGATIVE_TEMPLATE, DEFAULT_GUARD_MONITOR_TEMPLATE, GUARD_MONITOR_VARS, DEFAULT_LIVE_REPORT_TEMPLATE, DEFAULT_LIVE_REPORT_OPTIONS, sanitizeGuardMonitorTemplate, sanitizeLiveReportTemplate, sanitizeLiveReportOptions, DEFAULT_AI_PROVIDER_CONFIG, AI_PROVIDERS, CHECK_INTERVAL_MIN, CHECK_INTERVAL_MAX, TODAY_MEAL_ART_STYLES, TODAY_DRINK_ART_STYLES, sanitizeRoom, sanitizeSettings, sanitizeAiRules, sanitizeAiProviderConfig, sanitizeTodayMealMenus, sanitizeTodayDrinkMenus, sanitizeFollowerMilestones, roomSetting, isSafeAiBaseUrl } = require("./config");
const { scrapeRecentDrinks } = require("./drink-scraper");
const { scrapeRecentMeals } = require("./meal-scraper");
const { resolveStreamerName } = require("./streamer-name");
const { checkLiveStatus, buildMessageFromTemplate, formatDuration, liveNoticeSession,
  liveDeliveryState, recordLiveDelivery } = require("./notifier");
const { buildFollowerMessage } = require("./followers");
const { createEventHandler } = require("./events");
const { parseAnchorQQs, qqId } = require("./ai-conversation");
const { parseAdminCommand, isRoomAdmin } = require("./admin-commands");
const { registerUpdateRoutes, equalSecret } = require("./update-control");
const { createHash, createHmac, timingSafeEqual } = require("node:crypto");
const { BlockList, isIP } = require("node:net");
const { QQSendError } = require("./qq-outbox");
const { NapCatClient } = require("./napcat");
const { DEFAULT_MODERATION_WARNING, validateModerationSettings, safeImageUrl, safeImageFile } = require("./moderation");
const { createDynamicsMonitor } = require("./dynamics");
const { getRoomInfo, getRoomInfoByUid, getMasterInfo, getFollowerCount, isValidId, isBiliUrl, retryOnRateLimit } = require("./bilibili");
const { getResourceDir } = require("./report-generator");
const https = require("https");
const dns = require("dns");
const { createBiliAuthManager } = require("./bili-auth");
const { registerBiliAuthRoutes } = require("./bili-auth-web");
const { sanitizeBiliAuth } = require("./config");
const { DANMU_AI_SETTING_KEYS, sanitizeDanmuAiSettings, qqTestGroups } = require("./config");

const eventPeers = new BlockList();
for (const [address, bits] of [["127.0.0.0", 8], ["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16]]) {
  eventPeers.addSubnet(address, bits, "ipv4");
}
eventPeers.addAddress("::1", "ipv6");
eventPeers.addSubnet("fc00::", 7, "ipv6");

const _proxyAgent = new https.Agent({ keepAlive: true, maxSockets: 5, timeout: 15000 });

function maskSecret(value) {
  var text = String(value || "");
  if (!text) return "";
  if (text.length <= 8) return "********";
  return text.slice(0, 4) + "********" + text.slice(-4);
}

function publicAiProviderConfig(config) {
  var ai = config.aiProviderConfig || DEFAULT_AI_PROVIDER_CONFIG;
  return {
    provider: ai.provider,
    model: ai.model || "",
    baseUrl: ai.baseUrl || "",
    accountId: ai.accountId || "",
    apiKey: maskSecret(ai.apiKey),
    token: maskSecret(ai.token),
    apiKeyConfigured: !!ai.apiKey,
    tokenConfigured: !!ai.token
  };
}

function publicDanmuAiSettings(config) {
  var settings = sanitizeDanmuAiSettings(config);
  if (settings.danmuAiProviderConfig) {
    settings.danmuAiProviderConfig = publicAiProviderConfig({ aiProviderConfig: settings.danmuAiProviderConfig });
  }
  return settings;
}

function publicRoom(room) {
  var result = Object.assign({}, room, { settings: Object.assign({}, room.settings) });
  if (result.settings.aiProviderConfig) {
    result.settings.aiProviderConfig = publicAiProviderConfig(result.settings);
  }
  if (result.settings.danmuAiProviderConfig) {
    result.settings.danmuAiProviderConfig = publicAiProviderConfig({ aiProviderConfig: result.settings.danmuAiProviderConfig });
  }
  return result;
}

function validateDanmuAiSettings(settings) {
  if (!settings || typeof settings !== "object") return "";
  if (settings.danmuAiEnabled !== undefined && typeof settings.danmuAiEnabled !== "boolean") return "弹幕 AI 开关必须是布尔值";
  if (settings.danmuAiTriggerMode !== undefined && !["keyword", "all"].includes(settings.danmuAiTriggerMode)) return "弹幕 AI 触发模式必须是 keyword 或 all";
  if (settings.danmuAiTriggerKeywords !== undefined && (!Array.isArray(settings.danmuAiTriggerKeywords) || settings.danmuAiTriggerKeywords.some(function (word) { return typeof word !== "string"; }))) return "弹幕 AI 触发词必须是字符串数组";
  if (settings.danmuAiRolePrompt !== undefined && typeof settings.danmuAiRolePrompt !== "string") return "弹幕 AI 角色风格必须是字符串";
  var numberRanges = {
    danmuAiCooldownSec: [5, 3600], danmuAiUserCooldownSec: [5, 3600], danmuAiMaxReplyLength: [1, 100],
    danmuAiContextWindowSec: [30, 1800], danmuAiContextMaxMessages: [8, 100],
    danmuAiMemoryTtlSec: [60, 3600], danmuAiHistoryRounds: [0, 12]
  };
  for (var key of Object.keys(numberRanges)) {
    if (settings[key] === undefined) continue;
    var min = numberRanges[key][0], max = numberRanges[key][1];
    if (!Number.isInteger(settings[key]) || settings[key] < min || settings[key] > max) return key + " 必须是 " + min + " 至 " + max + " 的整数";
  }
  return "";
}

function validateRoomAiSettings(settings) {
  var moderationError = validateModerationSettings(settings);
  if (moderationError) return moderationError;
  var danmuError = validateDanmuAiSettings(settings);
  if (danmuError) return danmuError;
  if (settings && settings.aiAnchorQQ !== undefined && parseAnchorQQs(settings.aiAnchorQQ) === null) {
    return "每个主播 QQ 必须是 5 至 11 位数字，最多 20 个，用逗号或换行分隔；留空禁用身份识别";
  }
  for (var providerKey of ["aiProviderConfig", "danmuAiProviderConfig"]) {
    var ai = settings && settings[providerKey];
    if (ai === undefined || ai === null) continue;
    if (typeof ai !== "object" || Array.isArray(ai)) return "大模型配置格式无效";
    if (ai.provider !== undefined && AI_PROVIDERS.indexOf(ai.provider) === -1) return "不支持的大模型服务商";
    if (ai.baseUrl && !isSafeAiBaseUrl(ai.baseUrl)) return "远程大模型 Base URL 必须使用 HTTPS，本机服务可使用 HTTP";
  }
  return "";
}

function readAiProviderConfig(raw, previous) {
    var oldAi = previous || DEFAULT_AI_PROVIDER_CONFIG;
    var input = Object.assign({}, raw);
    // 不把其他服务商或全局配置的凭据带入独立连接。
    if (input.provider && input.provider !== oldAi.provider) oldAi = DEFAULT_AI_PROVIDER_CONFIG;
    ["apiKey", "token"].forEach(function (key) {
      if (typeof input[key] !== "string" || !input[key] || /^\*+$/.test(input[key]) ||
          (oldAi[key] && input[key] === maskSecret(oldAi[key]))) input[key] = oldAi[key] || "";
    });
    if (input.clearApiKey === true) input.apiKey = "";
    if (input.clearToken === true) input.token = "";
    return sanitizeAiProviderConfig(input, oldAi);
}

function validateRoomSettings(settings) {
  var aiError = validateRoomAiSettings(settings);
  if (aiError || !settings) return aiError;
  var accounts = settings.adminQQs === undefined ? [] : parseAnchorQQs(settings.adminQQs);
  if (accounts === null) return "管理员 QQ 须为 5 至 11 位数字，最多 20 个，用逗号或换行分隔";
  if ((settings.adminModeEnabled !== undefined && typeof settings.adminModeEnabled !== "boolean") ||
      (settings.adminLogsEnabled !== undefined && typeof settings.adminLogsEnabled !== "boolean")) {
    return "管理员模式开关格式无效";
  }
  for (const key of ["qqNotificationsEnabled", "aiPokeEnabled"]) {
    if (settings[key] !== undefined && typeof settings[key] !== "boolean") return "QQ 发信开关须为布尔值";
  }
  if (settings.adminModeEnabled === true && !accounts.length) return "启用管理员模式时须填写至少一个管理员 QQ";
  return "";
}

var ROOM_IDENTITY_FIELDS = ["uid", "roomId", "groupId", "name"];
var ROOM_ADMIN_FIELDS = ["adminModeEnabled", "adminLogsEnabled", "adminQQs"];
function changesRoomBinding(current, changes) {
  return ["uid", "roomId", "groupId"].some(key => changes[key] !== undefined &&
    String(changes[key] || "").trim() !== String(current[key] || ""));
}
function adminConfigRevision(config) {
  var rooms = config.rooms.map(function (room) {
    return [room.groupId, room.uid, room.roomId, room.settings?.adminModeEnabled === true,
      room.settings?.adminLogsEnabled !== false, room.settings?.adminQQs || ""];
  });
  return createHash("sha256").update(JSON.stringify([
    config.adminCommandsEnabled !== false, config.adminRebootEnabled !== false, rooms
  ])).digest("hex");
}

function includesRoomAdminSettings(room) {
  return room?.settings && ROOM_ADMIN_FIELDS.some(function (key) {
    return Object.hasOwn(room.settings, key);
  });
}

function hasRoomAdminSnapshot(snapshot) {
  return typeof snapshot?.adminModeEnabled === "boolean" && typeof snapshot.adminLogsEnabled === "boolean" &&
    typeof snapshot.adminQQs === "string";
}

function matchesRoomSnapshot(current, snapshot) {
  return current && snapshot && typeof snapshot === "object" && !Array.isArray(snapshot) &&
    ROOM_IDENTITY_FIELDS.every(function (key) {
      return String(current[key] || "") === String(snapshot[key] || "");
    }) && (snapshot.adminModeEnabled === undefined || snapshot.adminModeEnabled === (current.settings?.adminModeEnabled === true)) &&
    (snapshot.adminLogsEnabled === undefined || snapshot.adminLogsEnabled === (current.settings?.adminLogsEnabled !== false)) &&
    (snapshot.adminQQs === undefined || snapshot.adminQQs === (current.settings?.adminQQs || ""));
}

function changedRoom(res) {
  return res.status(409).json({ ok: false, code: "ROOM_CHANGED", error: "该监听对象已被修改或移除，请刷新列表后重试" });
}

function readRoomSettings(raw, previous) {
  var settings = sanitizeSettings(raw);
  for (var key of ["aiProviderConfig", "danmuAiProviderConfig"]) {
    if (settings[key]) settings[key] = readAiProviderConfig(raw[key], previous && previous[key]);
  }
  return settings;
}

// B站 CDN 白名单域名
const BILI_DOMAINS = ["hdslb.com", "bilibili.com", "bilivideo.com", "bilivideo.cn"];

// 判断 IP 是否为私有/内网/回环地址（防 DNS rebinding SSRF）
function isPrivateIP(ip) {
  if (!ip) return true;
  if (typeof ip !== "string") return true;
  if (ip.indexOf(":") !== -1) return true; // IPv6 一律视为不可信
  var parts = ip.split(".");
  if (parts.length !== 4) return true;
  var a = Number(parts[0]);
  var b = Number(parts[1]);
  if (isNaN(a) || isNaN(b)) return true;
  if (a === 10) return true;             // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 127) return true;            // 127.0.0.0/8
  if (a === 0) return true;              // 0.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10
  return false;
}

// 解析 hostname：确认至少存在一个公网 IPv4（DNS rebinding 防护）
// 实际连接会固定使用该校验后的 IPv4，因此 IPv6 记录不阻止
function resolveAndCheckHost(hostname) {
  return new Promise(function (resolve) {
    dns.lookup(hostname, { all: true }, function (err, addresses) {
      if (err || !addresses || addresses.length === 0) {
        resolve(false);
        return;
      }
      var hasPublicIPv4 = false;
      for (var i = 0; i < addresses.length; i++) {
        if (addresses[i].family === 4 && !isPrivateIP(addresses[i].address)) {
          hasPublicIPv4 = true;
          break;
        }
      }
      // 必须至少有一个公网 IPv4 才放行（连接时固定用 IPv4）
      resolve(hasPublicIPv4);
    });
  });
}

// ===== 速率限制 =====
// 基于 IP 的简单内存速率限制，每分钟最多 60 次请求
var _rateLimitMap = new Map();
const RATE_LIMIT_WINDOW_MS = 60000;
const RATE_LIMIT_MAX_REQUESTS = 60;
// 监听列表最多 200 项，头像及其重试使用独立额度。
const IMAGE_RATE_LIMIT_MAX_REQUESTS = 500;

// /onebot/event 事件上报限流状态（模块级，供清理 interval 访问）
var _eventRate = new Map();
const EVENT_WINDOW_MS = 60000;
const EVENT_MAX = 600;

function rateLimit(req, res, next) {
  // 使用 connection.remoteAddress 而非 req.ip，防止 X-Forwarded-For 头欺骗绕过
  var ip = req.connection.remoteAddress || req.socket.remoteAddress || "unknown";
  ip = String(ip).replace(/^::ffff:/, "").replace(/^::1$/, "127.0.0.1");
  var now = Date.now();
  var imageRequest = req.method === "GET" && /^\/proxy-image\/?$/i.test(req.path);
  var key = imageRequest ? "image:" + ip : ip;
  var limit = imageRequest ? IMAGE_RATE_LIMIT_MAX_REQUESTS : RATE_LIMIT_MAX_REQUESTS;
  var record = _rateLimitMap.get(key);

  if (!record || (now - record.windowStart) > RATE_LIMIT_WINDOW_MS) {
    record = { windowStart: now, count: 1 };
    _rateLimitMap.set(key, record);
    next();
    return;
  }

  record.count++;
  if (record.count > limit) {
    res.status(429).json({ ok: false, error: "请求过于频繁，请稍后再试" });
    return;
  }
  next();
}

// 定期清理过期速率限制记录
setInterval(function () {
  var now = Date.now();
  for (var entry of _rateLimitMap) {
    if (now - entry[1].windowStart > RATE_LIMIT_WINDOW_MS * 2) {
      _rateLimitMap.delete(entry[0]);
    }
  }
  for (var entryE of _eventRate) {
    if (now - entryE[1].ts > EVENT_WINDOW_MS * 2) {
      _eventRate.delete(entryE[0]);
    }
  }
}, 120000);

// ===== 统一错误响应（不泄漏内部细节） =====
function safeError(res, e) {
  if (e instanceof QQSendError) {
    var status = e.code === "QQ_UNKNOWN" ? 409 : e.code === "QQ_UNAUTHORIZED" ? 403 : 503;
    return res.status(status).json({ ok: false, code: e.code, error: e.message });
  }
  // 始终返回通用错误消息，不暴露任何内部细节
  res.status(500).json({ ok: false, error: "操作失败" });
}

// ===== 输入校验工具 =====
function validateRoomId(req, res) {
  var roomId = String(req.params.roomId || "").trim();
  if (!roomId || !isValidId(roomId)) {
    res.status(400).json({ ok: false, error: "无效的房间号" });
    return null;
  }
  return roomId;
}

function validateGroupId(groupId) {
  if (!groupId) return null;
  var num = Number(groupId);
  // 必须是正整数：否则 "12.5"、"1e2" 这类值会通过校验落盘，发送时必然失败
  if (isNaN(num) || num <= 0 || num > 9999999999 || Math.floor(num) !== num) return null;
  return num;
}

// 抓取只补充菜单而不覆盖管理员已有条目；每个餐次沿用菜单的 30 条上限。
function mergeTodayMealMenus(existing, fetched) {
  var current = sanitizeTodayMealMenus(existing);
  var types = ["早餐", "午餐", "晚餐", "夜宵"];
  var merged = Object.create(null);
  var addedCount = 0;
  for (var i = 0; i < types.length; i++) {
    var mealType = types[i];
    var entries = current[mealType].map(function (item) { return { name: item.name, art: item.art }; });
    var names = Object.create(null);
    for (var j = 0; j < entries.length; j++) names[entries[j].name] = true;
    var additions = fetched && Array.isArray(fetched[mealType]) ? fetched[mealType] : [];
    for (var k = 0; k < additions.length && entries.length < 30; k++) {
      var item = additions[k];
      if (!item || typeof item.name !== "string" || names[item.name]) continue;
      names[item.name] = true;
      entries.push({ name: item.name, art: item.art });
      addedCount++;
    }
    merged[mealType] = entries;
  }
  return { menus: sanitizeTodayMealMenus(merged), addedCount: addedCount };
}

// ===== 房间信息缓存 =====
const _roomInfoCache = new Map();
const ROOM_CACHE_TTL = 30000;

async function getCachedRoomInfo(roomId) {
  var key = String(roomId);
  var cached = _roomInfoCache.get(key);
  var now = Date.now();
  if (cached && (now - cached.ts) < ROOM_CACHE_TTL) {
    return cached.info;
  }
  var info = await retryOnRateLimit(function () { return getRoomInfo(roomId); }, 6);
  _roomInfoCache.set(key, { info: info, ts: Date.now() });
  return info;
}

setInterval(function () {
  var now = Date.now();
  for (var entry of _roomInfoCache) {
    if (now - entry[1].ts > ROOM_CACHE_TTL * 2) {
      _roomInfoCache.delete(entry[0]);
    }
  }
  for (var entry2 of _uidRoomInfoCache) {
    if (now - entry2[1].ts > ROOM_CACHE_TTL * 2) {
      _uidRoomInfoCache.delete(entry2[0]);
    }
  }
  for (var profile of _masterInfoCache) {
    if (!profile[1].pending && now - profile[1].lastUsed > MASTER_INFO_TTL * 24) {
      _masterInfoCache.delete(profile[0]);
    }
  }
}, 60000);

// ===== 主播 UID 状态缓存 =====
const _uidRoomInfoCache = new Map();
const UID_CACHE_TTL = 30000;

async function getCachedRoomInfoByUid(uid, fresh = false) {
  var key = String(uid);
  var cached = _uidRoomInfoCache.get(key);
  var now = Date.now();
  if (!fresh && cached && (now - cached.ts) < UID_CACHE_TTL) {
    return cached.info;
  }
  var info = await retryOnRateLimit(function () { return getRoomInfoByUid(key); }, 6);
  _uidRoomInfoCache.set(key, { info: info, ts: Date.now() });
  return info;
}

// 头像按 UID 共用请求；短暂失败时保留上次成功的头像。
const _masterInfoCache = new Map();
const MASTER_INFO_TTL = 60 * 60 * 1000;
const MASTER_INFO_RETRY_MS = 10000;

async function getCachedMasterInfo(uid) {
  var key = String(uid || "");
  if (!/^[0-9]{1,20}$/.test(key)) return {};
  var now = Date.now();
  var entry = _masterInfoCache.get(key);
  if (!entry) {
    entry = { info: {}, nextLookup: 0, pending: null, lastUsed: now };
    _masterInfoCache.set(key, entry);
  }
  entry.lastUsed = now;
  if (entry.pending) return entry.pending;
  if (now < entry.nextLookup) return entry.info;

  entry.pending = retryOnRateLimit(function () { return getMasterInfo(key); }, 6)
    .then(function (master) {
      entry.info = {
        face: master.face || entry.info.face || "",
        uname: master.uname || entry.info.uname || ""
      };
      entry.nextLookup = Date.now() + (master.face ? MASTER_INFO_TTL : MASTER_INFO_RETRY_MS);
      return entry.info;
    })
    .catch(function () {
      entry.nextLookup = Date.now() + MASTER_INFO_RETRY_MS;
      return entry.info;
    })
    .finally(function () { entry.pending = null; });
  return entry.pending;
}

// 控制列表查询并发，避免冷缓存时一口气用完 B 站请求额度。
async function mapRoomStatuses(rooms, lookup) {
  var results = new Array(rooms.length);
  var next = 0;
  async function worker() {
    while (next < rooms.length) {
      var index = next++;
      results[index] = await lookup(rooms[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(rooms.length, 4) }, worker));
  return results;
}

/**
 * 确保监听对象有 uid（旧配置兼容：由 roomId 反查并持久化）
 * @returns {Promise<string|null>}
 */
// A lookup can finish after another request has saved a newer config. Apply
// only the missing field to the current room, and skip rooms edited/deleted meanwhile.
async function fillMissingRoomField(room, field, value) {
  return withConfigLock(function () {
    var latest = loadConfig();
    if (!latest.rooms.includes(room) || room[field]) return;
    room[field] = value;
    saveConfig(latest);
  });
}

async function resolveRoomUid(room) {
  if (room && room.uid) return String(room.uid);
  if (room && room.roomId) {
    try {
      var info = await getCachedRoomInfo(room.roomId);
      if (info && info.uid) {
        var uid = String(info.uid);
        try {
          await fillMissingRoomField(room, "uid", uid);
        } catch (e) { /* 持久化失败忽略 */ }
        return uid;
      }
    } catch (e) { /* 反查失败 */ }
  }
  return null;
}

/**
 * 创建 WebUI Express 应用
 */
function createWebApp(napcatClient, opts) {
  opts = opts || {};
  var guardMonitor = opts.guardMonitor || null;   // 上舰监控模块实例（可选）
  var liveReport = opts.liveReport || null;       // 直播报告模块实例（可选）
  var app = express();
  var port = opts.port || 3001;
  var eventToken = String(opts.eventToken ?? process.env.ONEBOT_EVENT_TOKEN ?? "").trim();
  var canAuthenticateEvents = eventToken.length >= 16;
  var dashboardPassword = opts.dashboardPassword;
  var testGroups = opts.testGroups || qqTestGroups();
  var authenticatedEvent = Symbol("authenticatedOneBotEvent");
  var authenticatedAdmin = Symbol("authenticatedWebAdmin");
  var lastOneBotEvent = null;
  function isEventPath(req) { return /^\/onebot\/event\/?$/i.test(req.path); }
  function requireAdmin(req, res, next) {
    if (req[authenticatedAdmin]) return next();
    return res.status(403).json({ ok: false, error: "QQ 发信管理需要登录 Bot 后台，请配置 STREAM_ROBOT_WEBUI_PASSWORD" });
  }
  function publicAdminSettings(config) {
    return {
      adminCommandsEnabled: config.adminCommandsEnabled !== false,
      adminRebootEnabled: config.adminRebootEnabled !== false,
      adminEventAuthConfigured: canAuthenticateEvents && !opts.eventBindFailed?.(),
      adminConfigRevision: adminConfigRevision(config)
    };
  }
  app.disable("x-powered-by");
  app.use(function (req, res, next) {
    if (req.path.indexOf("/api/bili-auth") === 0) res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Permissions-Policy", "geolocation=(), microphone=(), camera=()");
    next();
  });
  if (dashboardPassword) {
    app.use(function (req, res, next) {
      // These explicit update routes have their own Bearer or local health
      // authentication and must be able to use those credentials directly.
      if (isEventPath(req) || /^\/api\/update\/(health|status|apply)\/?$/i.test(req.path)) return next();
      var authorization = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(req.headers.authorization || "");
      var credential = authorization ? Buffer.from(authorization[1], "base64").toString("utf8") : "";
      if (equalSecret(credential, "admin:" + dashboardPassword)) {
        req[authenticatedAdmin] = true;
        return next();
      }
      res.setHeader("WWW-Authenticate", 'Basic realm="Stream Robot", charset="UTF-8"');
      res.setHeader("Cache-Control", "no-store");
      res.status(401).send("Stream Robot 管理后台需要登录。");
    });
  }
  app.use(function (req, res, next) {
    if (!isEventPath(req)) return next();
    if (opts.eventPort && req.socket.localPort !== opts.eventPort) return res.status(404).end();
    if (req.method !== "POST") return next();
    if (!canAuthenticateEvents) return res.status(503).json({ status: "event_callback_disabled" });
    var peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/i, "");
    var family = isIP(peer);
    if (!family || !eventPeers.check(peer, family === 6 ? "ipv6" : "ipv4")) {
      return res.status(403).json({ status: "untrusted_peer" });
    }
    if (!/^sha1=[a-f0-9]{40}$/i.test(String(req.headers["x-signature"] || ""))) {
      return res.status(403).json({ status: "invalid_signature" });
    }
    return next();
  });
  app.use(express.json({
    limit: "256kb",
    verify: function (req, res, bytes) {
      if (!canAuthenticateEvents || req.method !== "POST" || !isEventPath(req)) return;
      var signature = String(req.headers["x-signature"] || "");
      if (!/^sha1=[a-f0-9]{40}$/i.test(signature)) return;
      var expected = createHmac("sha1", eventToken).update(bytes).digest();
      req[authenticatedEvent] = timingSafeEqual(expected, Buffer.from(signature.slice(5), "hex"));
    }
  }));
  app.use(express.urlencoded({ extended: true, limit: "256kb" }));

  // 使用 Router 统一应用速率限制和 CSRF 防护到所有 API 端点
  var apiRouter = express.Router();
  apiRouter.use(rateLimit); // 速率限制：所有 /api 路由均受限制

  // CSRF 防护：状态修改方法（POST/PUT/DELETE）必须携带匹配的 Origin 头
  apiRouter.use(function (req, res, next) {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
      return next();
    }
    var origin = req.headers.origin || "";
    var host = req.headers.host || "";
    // 强制要求 Origin 且与 Host 匹配，缺失 Origin 也拒绝（防无头 CSRF）
    if (!origin || !host) {
      return res.status(403).json({ ok: false, error: "缺少安全校验信息" });
    }
    try {
      var originHost = new URL(origin).host;
      if (originHost !== host) {
        return res.status(403).json({ ok: false, error: "跨域请求被拒绝" });
      }
    } catch (e) {
      return res.status(403).json({ ok: false, error: "跨域请求被拒绝" });
    }
    next();
  });

  // 普通 WebUI/API 登录仍由外层站点校验；代码更新另外要求应用内管理员凭据。
  registerUpdateRoutes(apiRouter);
  var biliAuth = opts.biliAuth || createBiliAuthManager({
    loadConfig: loadConfig, saveConfig: saveConfig, withConfigLock: withConfigLock,
    onChange: function (config) {
      if (typeof opts.onConfigChange === "function") opts.onConfigChange(config);
    }
  });
  registerBiliAuthRoutes(apiRouter, biliAuth);

  if (opts.oneBotSettings && opts.napcatManagement) {
    var napcatManagement = opts.napcatManagement;
    apiRouter.use("/onebot", function (req, res, next) {
      res.setHeader("Cache-Control", "no-store");
      if (!req[authenticatedAdmin]) {
        return res.status(403).json({ ok: false, error: "OneBot 管理需要登录 Bot 后台，请配置 STREAM_ROBOT_WEBUI_PASSWORD。" });
      }
      next();
    });
    function oneBotRoute(handler) {
      return async function (req, res) {
        try {
          var result = await handler(req, res);
          res.json({ ok: true, ...result });
        } catch (error) {
          var status = Number.isInteger(error.status) ? error.status : 500;
          res.status(status).json({
            ok: false,
            code: status === 428 ? "NAPCAT_TOTP_REQUIRED" : undefined,
            error: status === 500 ? "OneBot 操作失败，请检查部署配置或数据目录权限。" : error.message
          });
        }
      };
    }
    apiRouter.get("/onebot/settings", oneBotRoute(() => ({
      settings: opts.oneBotSettings.publicSettings(), napcat: napcatManagement.info(), lastEventAt: lastOneBotEvent,
      eventBindFailed: Boolean(opts.eventBindFailed?.()),
      canRestart: Boolean(opts.botRestart)
    })));
    apiRouter.put("/onebot/settings", oneBotRoute(req => ({ settings: opts.oneBotSettings.save(req.body) })));
    apiRouter.post("/onebot/test", oneBotRoute(async req => {
      const probe = new NapCatClient(opts.oneBotSettings.probe(req.body));
      const result = await probe.ping();
      if (!result.ok || !result.data || !/^\d+$/.test(String(result.data.user_id || ""))) {
        throw Object.assign(new Error("OneBot 连接失败。请检查 HTTP 地址、令牌和 QQ 登录状态。"), { status: 502 });
      }
      return { account: String(result.data.user_id), nickname: String(result.data.nickname || "").slice(0, 80) };
    }));
    apiRouter.post("/onebot/restart", oneBotRoute((req, res) => {
      if (!opts.oneBotSettings.publicSettings().restartRequired || !opts.botRestart) {
        throw Object.assign(new Error("没有等待重启生效的 OneBot 配置。"), { status: 409 });
      }
      const restart = opts.botRestart.prepare();
      if (!restart) throw Object.assign(new Error("距离上一次 Bot 重启过近，请稍后再试。"), { status: 429 });
      res.once("finish", () => restart().catch(() => console.warn("[OneBot] Bot 重启失败")));
      return { restarting: true };
    }));
    apiRouter.post("/onebot/napcat/start", oneBotRoute(() => napcatManagement.start()));
    apiRouter.get("/onebot/napcat/login", oneBotRoute(() => napcatManagement.loginStatus()));
    apiRouter.post("/onebot/napcat/refresh-qr", oneBotRoute(() => napcatManagement.refreshQr()));
    apiRouter.post("/onebot/napcat/unlock", oneBotRoute(async req => { await napcatManagement.unlock(req.body?.code); }));
    apiRouter.get("/onebot/napcat/adapters", oneBotRoute(() => napcatManagement.adapters()));
    apiRouter.put("/onebot/napcat/adapters", oneBotRoute(req => napcatManagement.saveAdapters(req.body)));
  }

  // 静态文件
  app.use(express.static(path.join(__dirname, "..", "public"), {
    maxAge: 0,
    etag: true,
    lastModified: true,
    // 管理页的 HTML、JS 与 CSS 必须同步更新；否则浏览器拿到旧页面和新脚本时会缺少控件。
    // 图片等资源保留默认缓存策略，避免无谓地降低加载性能。
    setHeaders: function (res, filePath) {
      if (/\.(?:html|js|css)$/i.test(filePath)) {
        res.setHeader("Cache-Control", "no-store");
      }
    }
  }));

  // ===== /onebot/event 事件上报端点（NapCat 通过 HTTP 上报事件到此，绕过 CSRF） =====
  function isAdminEvent(req, body) {
    if (!body || req[authenticatedEvent] !== true || !opts.adminCommands || body.post_type !== "message" ||
        body.message_type !== "group" || !parseAdminCommand(body.message)) return false;
    var selfId = qqId(body.self_id);
    var sender = qqId(body.user_id);
    if (!selfId || !sender || sender === selfId || !body.message.some(function (segment) {
      return segment.type === "at" && qqId(segment.data.qq) === selfId;
    })) return false;
    var config = loadConfig();
    if (config.adminCommandsEnabled === false) return false;
    var matches = config.rooms.filter(function (room) { return String(room.groupId) === String(body.group_id); });
    return matches.length === 1 && isRoomAdmin(matches[0], sender);
  }
  function eventRateLimit(req, res, body) {
    var ip = String((req.connection && req.connection.remoteAddress) || req.socket.remoteAddress || "unknown")
      .replace(/^::ffff:/, "").replace(/^::1$/, "127.0.0.1");
    var priority = isAdminEvent(req, body);
    var key = priority ? "admin:" + ip : ip;
    var maximum = priority ? 60 : EVENT_MAX;
    var now = Date.now();
    var rec = _eventRate.get(key);
    if (!rec || (now - rec.ts) > EVENT_WINDOW_MS) {
      _eventRate.set(key, { ts: now, count: 1 });
      return true;
    }
    rec.count++;
    if (rec.count > maximum) {
      res.status(429).json({ status: "too_many" });
      return false;
    }
    return true;
  }
  // OneBot 事件体白名单清洗：只保留事件处理所需字段并做类型校验，拒绝任意 JSON 注入
  var VALID_POST_TYPES = ["message", "notice", "request", "meta_event"];
  function sanitizeEventBody(body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) return null;
    if (typeof body.post_type !== "string" || VALID_POST_TYPES.indexOf(body.post_type) === -1) return null;
    var out = { post_type: body.post_type };
    if (Number.isSafeInteger(body.time) && body.time > 0) out.time = body.time;
    if (typeof body.self_id === "string" || Number.isSafeInteger(body.self_id)) out.self_id = body.self_id;
    // 群号/用户ID/被戳对象ID：仅接受数字（或纯数字字符串）
    if (typeof body.group_id === "number") out.group_id = body.group_id;
    else if (typeof body.group_id === "string" && /^[0-9]{1,20}$/.test(body.group_id)) out.group_id = Number(body.group_id);
    // 引用回复需要保留 OneBot 原消息 ID；仅接受安全整数或纯数字字符串。
    if (typeof body.message_id === "number" && Number.isSafeInteger(body.message_id)) {
      out.message_id = body.message_id;
    } else if (typeof body.message_id === "string" && /^-?[0-9]{1,20}$/.test(body.message_id)) {
      out.message_id = body.message_id;
    }
    if (typeof body.user_id === "number" && Number.isSafeInteger(body.user_id) && body.user_id > 0) out.user_id = body.user_id;
    else if (typeof body.user_id === "string" && /^[1-9][0-9]{4,10}$/.test(body.user_id)) out.user_id = body.user_id;
    if (typeof body.message_type === "string") out.message_type = body.message_type;
    if (typeof body.notice_type === "string") out.notice_type = body.notice_type;
    if (typeof body.sub_type === "string") out.sub_type = body.sub_type;
    if (typeof body.target_id === "number") out.target_id = body.target_id;
    else if (typeof body.target_id === "string" && /^[0-9]{1,20}$/.test(body.target_id)) out.target_id = Number(body.target_id);
    // 消息段：保留 @、文字与 QQ 图片 URL；总大小已由 256KB 事件体限制。
    if (Array.isArray(body.message)) {
      out.message = [];
      for (var i = 0; i < body.message.length; i++) {
        var seg = body.message[i];
        if (!seg || typeof seg !== "object") continue;
        var segOut = {};
        if (typeof seg.type === "string") segOut.type = seg.type;
        segOut.data = {};
        if (seg.data && typeof seg.data === "object") {
          if (seg.type === "reply" && (typeof seg.data.id === "string" || typeof seg.data.id === "number") &&
              /^-?\d{1,20}$/.test(String(seg.data.id)) && (typeof seg.data.id !== "number" || Number.isSafeInteger(seg.data.id))) {
            segOut.data.id = String(seg.data.id);
          }
          if (typeof seg.data.qq !== "undefined") {
            segOut.data.qq = String(seg.data.qq).slice(0, 32);
          }
          // 群管理需要全文，不能截断后让尾部屏蔽词漏检。
          // AI 对话上下文仍在 ai-conversation.js 中单独限长。
          if (seg.type === "text" && typeof seg.data.text === "string") {
            segOut.data.text = seg.data.text;
          }
          if (seg.type === "image") {
            var imageUrl = safeImageUrl(seg.data.url) || safeImageUrl(seg.data.file);
            if (imageUrl) segOut.data.url = imageUrl;
            var imageFile = safeImageFile(seg.data.file);
            if (imageFile) segOut.data.file = imageFile;
          }
        }
        out.message.push(segOut);
      }
    }
    return out;
  }

  var dynamicsMonitor = opts.dynamicsMonitor || createDynamicsMonitor(napcatClient, loadConfig);
  var eventHandler = createEventHandler(napcatClient, loadConfig, dynamicsMonitor, saveConfig, opts.adminCommands);

  app.post("/onebot/event", function (req, res) {
    if (req[authenticatedEvent] !== true) {
      return res.status(403).json({ status: "invalid_signature" });
    }
    var eventBody = sanitizeEventBody(req.body);
    if (!eventRateLimit(req, res, eventBody)) return;
    if (!eventBody) {
      return res.status(400).json({ status: "bad_request" });
    }
    lastOneBotEvent = Date.now();
    // handle 返回 Promise：不兜底的话链内未捕获异常会成为 unhandledRejection
    // （Node ≥15 默认终止进程）
    Promise.resolve().then(function () {
      return eventHandler.handle(eventBody, true);
    }).catch(function (e) {
      console.error("[OneBot] 事件处理异常: " + (e && e.message ? e.message : "未知错误"));
    });
    res.json({ status: "ok" });
  });
  app.get("/onebot/event", function (req, res) {
    res.json({ status: "ok" }); // 供 NapCat 连通性测试
  });

  // ========== API 路由 ==========

  apiRouter.get("/config", function (req, res) {
    var config = loadConfig();
    res.json({
      ...publicDanmuAiSettings(config),
      ...publicAdminSettings(config),
      rooms: config.rooms.map(publicRoom),
      atAllLive: config.atAllLive,
      atAllOffline: config.atAllOffline,
      enabled: config.enabled,
      qqSendControl: napcatClient?.qqOutbox?.status() || null,
      qqSendAdmin: req[authenticatedAdmin] === true,
      liveNotify: config.liveNotify !== false,
      offlineNotify: config.offlineNotify || false,
      aiEnabled: config.aiEnabled || false,
      moderationEnabled: config.moderationEnabled === true,
      moderationOcrEnabled: config.moderationOcrEnabled !== false,
      moderationOcrMinConfidence: config.moderationOcrMinConfidence,
      moderationAiFallbackEnabled: config.moderationAiFallbackEnabled !== false,
      moderationBlockedWords: config.moderationBlockedWords || [],
      moderationWarningTemplate: config.moderationWarningTemplate || DEFAULT_MODERATION_WARNING,
      moderationWarningCooldownSec: config.moderationWarningCooldownSec === undefined ? 10 : config.moderationWarningCooldownSec,
      aiAtReply: config.aiAtReply || "",
      aiPokeReply: config.aiPokeReply || "",
      aiRolePrompt: config.aiRolePrompt || "",
      aiAnchorQQ: config.aiAnchorQQ || "",
      aiAnchorAutoReply: false,
      aiCooldownSec: config.aiCooldownSec !== undefined ? config.aiCooldownSec : 60,
      todayMealEnabled: config.todayMealEnabled !== false,
      todayMealCooldownSec: config.todayMealCooldownSec !== undefined ? config.todayMealCooldownSec : 3,
      todayMealTemplate: config.todayMealTemplate || DEFAULT_TODAY_MEAL_TEMPLATE,
      todayMealMenus: config.todayMealMenus,
      todayMealArtStyles: TODAY_MEAL_ART_STYLES,
      todayDrinkEnabled: config.todayDrinkEnabled !== false,
      todayDrinkCooldownSec: config.todayDrinkCooldownSec !== undefined ? config.todayDrinkCooldownSec : 3,
      todayDrinkTemplate: config.todayDrinkTemplate || DEFAULT_TODAY_DRINK_TEMPLATE,
      todayDrinkMenus: config.todayDrinkMenus,
      todayDrinkArtStyles: TODAY_DRINK_ART_STYLES,
      followerChampagneEnabled: config.followerChampagneEnabled === true,
      followerChampagneStep: config.followerChampagneStep || 100,
      followerChampagneTemplate: config.followerChampagneTemplate || DEFAULT_FOLLOWER_CHAMPAGNE_TEMPLATE,
      followerMilestones: config.followerMilestones || [],
      followerMilestoneTemplate: config.followerMilestoneTemplate || DEFAULT_FOLLOWER_MILESTONE_TEMPLATE,
      followerBoardEnabled: config.followerBoardEnabled === true,
      followerBoardTemplate: config.followerBoardTemplate || DEFAULT_FOLLOWER_BOARD_TEMPLATE,
      followerBoardPositiveTemplate: config.followerBoardPositiveTemplate || DEFAULT_FOLLOWER_BOARD_POSITIVE_TEMPLATE,
      followerBoardNegativeTemplate: config.followerBoardNegativeTemplate || DEFAULT_FOLLOWER_BOARD_NEGATIVE_TEMPLATE,
      guardMonitorEnabled: config.guardMonitorEnabled === true,
      guardMonitorTemplate: config.guardMonitorTemplate || DEFAULT_GUARD_MONITOR_TEMPLATE,
      guardMonitorVars: GUARD_MONITOR_VARS,
      liveReportEnabled: config.liveReportEnabled === true,
      liveReportTemplate: config.liveReportTemplate || DEFAULT_LIVE_REPORT_TEMPLATE,
      liveReportOptions: Object.assign({}, DEFAULT_LIVE_REPORT_OPTIONS, config.liveReportOptions || {}),
      liveReportOptionsDefaults: DEFAULT_LIVE_REPORT_OPTIONS,
      aiRules: config.aiRules || [],
      aiStatusQueryEnabled: config.aiStatusQueryEnabled !== false,
      aiDynamicQueryEnabled: config.aiDynamicQueryEnabled !== false,
      aiVideoQueryEnabled: config.aiVideoQueryEnabled !== false,
      aiLiveStatusTemplate: config.aiLiveStatusTemplate || DEFAULT_AI_LIVE_STATUS_TEMPLATE,
      aiDynamicTemplate: config.aiDynamicTemplate || DEFAULT_AI_DYNAMIC_TEMPLATE,
      checkInterval: config.checkInterval || 30000,
      aiProviderConfig: publicAiProviderConfig(config),
      dynamicNotify: config.dynamicNotify || false,
      videoNotify: config.videoNotify || false,
      showVideoDuration: config.showVideoDuration !== false,
      showVideoDesc: config.showVideoDesc !== false,
      showVideoCover: config.showVideoCover !== false,
      videoCoverInline: config.videoCoverInline !== false,
      showDynamicText: config.showDynamicText !== false,
      showDynamicPic: config.showDynamicPic !== false,
      dynamicPicInline: config.dynamicPicInline !== false,
      dynamicIntervalSec: config.dynamicIntervalSec !== undefined ? config.dynamicIntervalSec : 60,
      dynamicCookieConfigured: !!config.dynamicCookie,
      messageTemplate: config.messageTemplate || DEFAULT_MESSAGE_TEMPLATE,
      offlineTemplate: config.offlineTemplate || DEFAULT_OFFLINE_TEMPLATE
    });
  });

  // 删除/替换监听对象后清理其 runtime 状态：残留的 status[uid] 与
  // __notified[uid@群] 会让"删除后重新添加"的对象被视为"本轮已通知"，
  // 吞掉下一次开播提醒（与 DELETE /rooms/:idx 的清理行为保持一致）。
  function cleanupRoomRuntime(config, room) {
    if (!room) return;
    var runtime = config.runtime = (config.runtime && typeof config.runtime === "object") ? config.runtime : {};
    var status = runtime.status = (runtime.status && typeof runtime.status === "object") ? runtime.status : {};
    if (status.__checks) delete status.__checks[String(room.groupId || "")];
    if (!room.uid) return;
    var stillUsed = (Array.isArray(config.rooms) ? config.rooms : []).some(function (r) {
      return String(r.uid) === String(room.uid);
    });
    if (!stillUsed) {
      delete status[room.uid];
      _uidRoomInfoCache.delete(String(room.uid));
    }
    if (status.__notified && typeof status.__notified === "object") {
      delete status.__notified[String(room.uid) + "@" + String(room.groupId || "")];
    }
    if (status.__legacyLive && typeof status.__legacyLive === "object") {
      delete status.__legacyLive[String(room.uid) + "@" + String(room.groupId || "")];
    }
    if (status.__liveDeliveries && typeof status.__liveDeliveries === "object") {
      delete status.__liveDeliveries[String(room.uid) + "@" + String(room.groupId || "")];
    }
  }

  apiRouter.post("/config", function (req, res) {
    return withConfigLock(function () {
    try {
      var body = req.body || {};
      if (!req[authenticatedAdmin] && Array.isArray(body.rooms) &&
          body.rooms.some(room => room?.settings?.qqNotificationsEnabled === true)) {
        return res.status(403).json({ ok: false, error: "授权 QQ 主动通知需要登录 Bot 后台" });
      }
      var identityError = validateRoomAiSettings(body);
      if (identityError) return res.status(400).json({ ok: false, error: identityError });
      var stored = loadConfig();
      var replacingRooms = Array.isArray(body.rooms);
      var changesGlobalAdmin = typeof body.adminCommandsEnabled === "boolean" || typeof body.adminRebootEnabled === "boolean";
      var protectsBulkAdmin = replacingRooms && (body.rooms.some(includesRoomAdminSettings) || stored.rooms.some(includesRoomAdminSettings));
      var changesBulkAdmin = replacingRooms && (body.adminConfigRevision !== undefined || protectsBulkAdmin || changesGlobalAdmin);
      if (!req[authenticatedAdmin] && (changesGlobalAdmin || protectsBulkAdmin)) return requireAdmin(req, res);
      var expectedAdmin = body.expectedAdminSettings;
      if ((expectedAdmin !== undefined || (changesGlobalAdmin && !replacingRooms)) && (!expectedAdmin ||
          expectedAdmin.adminCommandsEnabled !== (stored.adminCommandsEnabled !== false) ||
          expectedAdmin.adminRebootEnabled !== (stored.adminRebootEnabled !== false))) {
        return res.status(409).json({ ok: false, error: "管理员指令设置已更改，请刷新页面后重试" });
      }
      if (changesBulkAdmin && body.adminConfigRevision !== adminConfigRevision(stored)) {
        return res.status(409).json({ ok: false, error: "管理员配置已变更，请重新读取当前配置后再批量保存" });
      }
      var config = { ...stored, runtime: replacingRooms ? structuredClone(stored.runtime) : stored.runtime };
      var credentialsChanged = false;
      if (typeof body.dynamicCookie === "string" &&
          (body.dynamicCookie.length > 16384 || /[\r\n\x00]/.test(body.dynamicCookie))) {
        return res.status(400).json({ ok: false, error: "Cookie 格式不正确" });
      }

      if (replacingRooms) {
        var groupCounts = new Map();
        for (var entry of body.rooms) {
          var group = validateGroupId(entry?.groupId);
          if (group) groupCounts.set(group, (groupCounts.get(group) || 0) + 1);
        }
        for (var aiRoom of body.rooms) {
          var settingsError = validateRoomSettings(aiRoom && aiRoom.settings);
          if (settingsError) return res.status(400).json({ ok: false, error: settingsError });
          if (aiRoom?.settings?.adminModeEnabled === true && !validateGroupId(aiRoom.groupId)) {
            return res.status(400).json({ ok: false, error: "启用管理员模式的监听对象须填写有效的 QQ 群号" });
          }
          if (aiRoom?.settings?.adminModeEnabled === true && groupCounts.get(validateGroupId(aiRoom.groupId)) > 1) {
            return res.status(400).json({ ok: false, error: "启用管理员模式前，请为该监听对象设置独立的 QQ 群号" });
          }
        }
        var seen = Object.create(null);
        var seenGroups = Object.create(null);
        var oldRooms = Array.isArray(config.rooms) ? config.rooms : [];
        config.rooms = body.rooms
          .map(function (r) {
            var clean = sanitizeRoom(r);
            if (clean) {
              var previous = oldRooms.find(function (old) {
                return String(old.uid || "") === String(clean.uid || "") &&
                  String(old.roomId || "") === String(clean.roomId || "") && String(old.groupId) === String(clean.groupId);
              });
              clean.settings = readRoomSettings(r.settings, previous && previous.settings);
              if (previous && !includesRoomAdminSettings(r)) {
                for (var key of ROOM_ADMIN_FIELDS) {
                  if (Object.hasOwn(previous.settings || {}, key)) clean.settings[key] = previous.settings[key];
                }
              }
            }
            return clean;
          })
          .filter(function (r) {
            if (!r) return false;
            // uid 与 roomId 是两套编号体系，加前缀避免撞号误判
            var dedupeKey = (r.uid ? "u" + r.uid : "r" + String(r.roomId || "")) + "@" + String(r.groupId || "");
            if (seen[dedupeKey]) return false;
            // 项目契约：QQ 群号全局唯一（与 POST /rooms、PUT /rooms/:idx 一致）。
            // 此前只按对象完全重复去重，可通过本入口把两个监听对象挂到同一群，
            // 导致 findRoomByGroup 只命中第一个、AI 回复与三餐错乱、通知重复发送。
            if (seenGroups[String(r.groupId)]) return false;
            seen[dedupeKey] = true;
            seenGroups[String(r.groupId)] = true;
            return true;
          })
          .slice(0, 200); // 限制最多 200 个监听对象
        // 被移除对象的 runtime 状态必须清理：残留的 __notified 会让
        // "删除后重新添加同一对象"的开播提醒被吞掉
        for (var oi = 0; oi < oldRooms.length; oi++) {
          var oldRoom = oldRooms[oi];
          var stillThere = config.rooms.some(function (r) {
            return String(r.uid) === String(oldRoom.uid) && String(r.groupId) === String(oldRoom.groupId);
          });
          if (!stillThere) cleanupRoomRuntime(config, oldRoom);
        }
      }

      if (typeof body.atAllLive === "boolean") config.atAllLive = body.atAllLive;
      if (typeof body.atAllOffline === "boolean") config.atAllOffline = body.atAllOffline;
      if (typeof body.enabled === "boolean") config.enabled = body.enabled;
      if (typeof body.adminCommandsEnabled === "boolean") config.adminCommandsEnabled = body.adminCommandsEnabled;
      if (typeof body.adminRebootEnabled === "boolean") config.adminRebootEnabled = body.adminRebootEnabled;
      if (typeof body.liveNotify === "boolean") config.liveNotify = body.liveNotify;
      if (typeof body.offlineNotify === "boolean") config.offlineNotify = body.offlineNotify;
      if (typeof body.aiEnabled === "boolean") config.aiEnabled = body.aiEnabled;
      var cleanDanmuAi = sanitizeDanmuAiSettings(body);
      DANMU_AI_SETTING_KEYS.forEach(function (key) {
        if (key !== "danmuAiProviderConfig" && Object.prototype.hasOwnProperty.call(body, key)) config[key] = cleanDanmuAi[key];
      });
      if (Object.prototype.hasOwnProperty.call(body, "danmuAiProviderConfig")) {
        config.danmuAiProviderConfig = body.danmuAiProviderConfig === null ? null
          : readAiProviderConfig(body.danmuAiProviderConfig, config.danmuAiProviderConfig);
      }
      var cleanModeration = sanitizeSettings(body);
      ["moderationEnabled", "moderationOcrEnabled", "moderationOcrMinConfidence", "moderationAiFallbackEnabled", "moderationBlockedWords", "moderationWarningTemplate", "moderationWarningCooldownSec"].forEach(function (key) {
        if (Object.prototype.hasOwnProperty.call(cleanModeration, key)) config[key] = cleanModeration[key];
      });
      if (typeof body.aiAtReply === "string") config.aiAtReply = body.aiAtReply.slice(0, 2000);
      if (typeof body.aiPokeReply === "string") config.aiPokeReply = body.aiPokeReply.slice(0, 2000);
      if (typeof body.aiRolePrompt === "string") config.aiRolePrompt = body.aiRolePrompt.slice(0, 4000);
      if (body.aiAnchorQQ !== undefined) {
        config.aiAnchorQQ = parseAnchorQQs(body.aiAnchorQQ).join(",");
      }
      if (typeof body.aiAnchorAutoReply === "boolean") config.aiAnchorAutoReply = body.aiAnchorAutoReply;
      if (typeof body.aiCooldownSec === "number" && body.aiCooldownSec >= 0 && body.aiCooldownSec <= 3600) config.aiCooldownSec = body.aiCooldownSec;
      if (typeof body.aiCooldownSec === "string" && body.aiCooldownSec.trim() !== "" && !isNaN(Number(body.aiCooldownSec))) config.aiCooldownSec = Math.max(0, Math.min(3600, Number(body.aiCooldownSec)));
      if (typeof body.todayMealEnabled === "boolean") config.todayMealEnabled = body.todayMealEnabled;
      if (typeof body.todayMealCooldownSec === "number" && body.todayMealCooldownSec >= 0 && body.todayMealCooldownSec <= 3600) config.todayMealCooldownSec = body.todayMealCooldownSec;
      if (typeof body.todayMealCooldownSec === "string" && body.todayMealCooldownSec.trim() !== "" && !isNaN(Number(body.todayMealCooldownSec))) config.todayMealCooldownSec = Math.max(0, Math.min(3600, Number(body.todayMealCooldownSec)));
      if (typeof body.todayMealTemplate === "string" && body.todayMealTemplate.trim().length > 0) config.todayMealTemplate = body.todayMealTemplate.slice(0, 2000);
      if (body.todayMealMenus && typeof body.todayMealMenus === "object" && !Array.isArray(body.todayMealMenus)) config.todayMealMenus = sanitizeTodayMealMenus(body.todayMealMenus);
      if (typeof body.todayDrinkEnabled === "boolean") config.todayDrinkEnabled = body.todayDrinkEnabled;
      if (typeof body.todayDrinkCooldownSec === "number" && body.todayDrinkCooldownSec >= 0 && body.todayDrinkCooldownSec <= 3600) config.todayDrinkCooldownSec = body.todayDrinkCooldownSec;
      if (typeof body.todayDrinkCooldownSec === "string" && body.todayDrinkCooldownSec.trim() !== "" && !isNaN(Number(body.todayDrinkCooldownSec))) config.todayDrinkCooldownSec = Math.max(0, Math.min(3600, Number(body.todayDrinkCooldownSec)));
      if (typeof body.todayDrinkTemplate === "string" && body.todayDrinkTemplate.trim().length > 0) config.todayDrinkTemplate = body.todayDrinkTemplate.slice(0, 2000);
      if (Array.isArray(body.todayDrinkMenus)) config.todayDrinkMenus = sanitizeTodayDrinkMenus(body.todayDrinkMenus);
      if (typeof body.followerChampagneEnabled === "boolean") config.followerChampagneEnabled = body.followerChampagneEnabled;
      if (body.followerChampagneStep !== undefined) {
        var followerStep = Number(body.followerChampagneStep);
        if (!Number.isInteger(followerStep) || followerStep < 1 || followerStep > 1000000000) return res.status(400).json({ ok: false, error: "涨粉庆祝间隔必须是 1 到 10 亿之间的整数" });
        config.followerChampagneStep = followerStep;
      }
      if (typeof body.followerChampagneTemplate === "string" && body.followerChampagneTemplate.trim()) config.followerChampagneTemplate = body.followerChampagneTemplate.slice(0, 2000);
      if (body.followerMilestones !== undefined) config.followerMilestones = sanitizeFollowerMilestones(body.followerMilestones);
      if (typeof body.followerMilestoneTemplate === "string" && body.followerMilestoneTemplate.trim()) config.followerMilestoneTemplate = body.followerMilestoneTemplate.slice(0, 2000);
      if (typeof body.followerBoardEnabled === "boolean") config.followerBoardEnabled = body.followerBoardEnabled;
      if (typeof body.followerBoardTemplate === "string" && body.followerBoardTemplate.trim()) config.followerBoardTemplate = body.followerBoardTemplate.slice(0, 2000);
      if (typeof body.followerBoardPositiveTemplate === "string" && body.followerBoardPositiveTemplate.trim()) config.followerBoardPositiveTemplate = body.followerBoardPositiveTemplate.slice(0, 2000);
      if (typeof body.followerBoardNegativeTemplate === "string" && body.followerBoardNegativeTemplate.trim()) config.followerBoardNegativeTemplate = body.followerBoardNegativeTemplate.slice(0, 2000);
      if (typeof body.guardMonitorEnabled === "boolean") config.guardMonitorEnabled = body.guardMonitorEnabled;
      if (body.guardMonitorTemplate !== undefined) config.guardMonitorTemplate = sanitizeGuardMonitorTemplate(body.guardMonitorTemplate);
      if (typeof body.liveReportEnabled === "boolean") config.liveReportEnabled = body.liveReportEnabled;
      if (body.liveReportTemplate !== undefined) config.liveReportTemplate = sanitizeLiveReportTemplate(body.liveReportTemplate);
      if (body.liveReportOptions !== undefined) config.liveReportOptions = sanitizeLiveReportOptions(body.liveReportOptions, config.liveReportOptions);
      if (Array.isArray(body.aiRules)) config.aiRules = sanitizeAiRules(body.aiRules);
      if (typeof body.aiStatusQueryEnabled === "boolean") config.aiStatusQueryEnabled = body.aiStatusQueryEnabled;
      if (typeof body.aiDynamicQueryEnabled === "boolean") config.aiDynamicQueryEnabled = body.aiDynamicQueryEnabled;
      if (typeof body.aiVideoQueryEnabled === "boolean") config.aiVideoQueryEnabled = body.aiVideoQueryEnabled;
      if (typeof body.aiLiveStatusTemplate === "string" && body.aiLiveStatusTemplate.trim().length > 0) config.aiLiveStatusTemplate = body.aiLiveStatusTemplate.slice(0, 5000);
      if (typeof body.aiDynamicTemplate === "string" && body.aiDynamicTemplate.trim().length > 0) config.aiDynamicTemplate = body.aiDynamicTemplate.slice(0, 5000);
      if (body.checkInterval !== undefined) {
        var checkInterval = Number(body.checkInterval);
        if (!isFinite(checkInterval) || checkInterval < CHECK_INTERVAL_MIN || checkInterval > CHECK_INTERVAL_MAX) {
          return res.status(400).json({ ok: false, error: "轮询间隔必须在 10 秒到 1 小时之间" });
        }
        config.checkInterval = Math.round(checkInterval);
      }
      if (body.aiProviderConfig && typeof body.aiProviderConfig === "object") {
        var aiBody = body.aiProviderConfig;
        if (aiBody.provider !== undefined && AI_PROVIDERS.indexOf(aiBody.provider) === -1) {
          return res.status(400).json({ ok: false, error: "不支持的大模型服务商" });
        }
        if (aiBody.baseUrl) {
          try {
            var aiUrl = new URL(String(aiBody.baseUrl));
          if (!isSafeAiBaseUrl(aiUrl.toString())) throw new Error("unsafe url");
          } catch (urlError) {
            return res.status(400).json({ ok: false, error: "大模型 Base URL 必须是 http 或 https 地址" });
          }
        }
        var oldAi = config.aiProviderConfig || DEFAULT_AI_PROVIDER_CONFIG;
        var aiInput = Object.assign({}, aiBody);
        // 掩码判定只认"全部为星号"：包含连续星号的真实 Key 不再被误判丢弃
        if (typeof aiInput.apiKey !== "string" || !aiInput.apiKey || /^\*+$/.test(aiInput.apiKey)) aiInput.apiKey = oldAi.apiKey || "";
        if (typeof aiInput.token !== "string" || !aiInput.token || /^\*+$/.test(aiInput.token)) aiInput.token = oldAi.token || "";
        if (aiBody.clearApiKey === true) aiInput.apiKey = "";
        if (aiBody.clearToken === true) aiInput.token = "";
        config.aiProviderConfig = sanitizeAiProviderConfig(aiInput, oldAi);
      }
      if (typeof body.dynamicNotify === "boolean") config.dynamicNotify = body.dynamicNotify;
      if (typeof body.videoNotify === "boolean") config.videoNotify = body.videoNotify;
      if (typeof body.showVideoDuration === "boolean") config.showVideoDuration = body.showVideoDuration;
      if (typeof body.showVideoDesc === "boolean") config.showVideoDesc = body.showVideoDesc;
      if (typeof body.showVideoCover === "boolean") config.showVideoCover = body.showVideoCover;
      if (typeof body.videoCoverInline === "boolean") config.videoCoverInline = body.videoCoverInline;
      if (typeof body.showDynamicText === "boolean") config.showDynamicText = body.showDynamicText;
      if (typeof body.showDynamicPic === "boolean") config.showDynamicPic = body.showDynamicPic;
      if (typeof body.dynamicPicInline === "boolean") config.dynamicPicInline = body.dynamicPicInline;
      if (typeof body.dynamicCookie === "string" && body.dynamicCookie.trim() && body.dynamicCookie.trim() !== config.dynamicCookie) {
        config.dynamicCookie = body.dynamicCookie.trim();
        credentialsChanged = true;
      }
      if (body.clearDynamicCookie === true) {
        config.dynamicCookie = "";
        credentialsChanged = true;
      }
      if (credentialsChanged) {
        config.biliAuth = sanitizeBiliAuth({ autoRefresh: (config.biliAuth || {}).autoRefresh, source: "legacy", updatedAt: Date.now() });
      }
      if (typeof body.dynamicIntervalSec === "number" && body.dynamicIntervalSec >= 10 && body.dynamicIntervalSec <= 86400) config.dynamicIntervalSec = body.dynamicIntervalSec;
      if (typeof body.dynamicIntervalSec === "string" && body.dynamicIntervalSec.trim() !== "" && !isNaN(Number(body.dynamicIntervalSec))) config.dynamicIntervalSec = Math.max(10, Math.min(86400, Number(body.dynamicIntervalSec)));
      if (typeof body.messageTemplate === "string" && body.messageTemplate.trim().length > 0) {
        config.messageTemplate = body.messageTemplate.slice(0, 5000);
      }
      if (typeof body.offlineTemplate === "string" && body.offlineTemplate.trim().length > 0) {
        config.offlineTemplate = body.offlineTemplate.slice(0, 5000);
      }

      saveConfig(config, { strict: replacingRooms || changesGlobalAdmin });
      if (credentialsChanged) biliAuth.noteConfigChange();
      // 配置变更后通知宿主（如重建动态定时器，使间隔修改即时生效）
      if (opts.onConfigChange && typeof opts.onConfigChange === "function") {
        opts.onConfigChange(config);
      }
      res.json({ ok: true, config: { ...publicDanmuAiSettings(config), ...publicAdminSettings(config), moderationEnabled: config.moderationEnabled, moderationOcrEnabled: config.moderationOcrEnabled, moderationOcrMinConfidence: config.moderationOcrMinConfidence, moderationAiFallbackEnabled: config.moderationAiFallbackEnabled, moderationBlockedWords: config.moderationBlockedWords, moderationWarningTemplate: config.moderationWarningTemplate, moderationWarningCooldownSec: config.moderationWarningCooldownSec, rooms: config.rooms.map(publicRoom), atAllLive: config.atAllLive, atAllOffline: config.atAllOffline, enabled: config.enabled, liveNotify: config.liveNotify !== false, offlineNotify: config.offlineNotify, aiEnabled: config.aiEnabled, aiAtReply: config.aiAtReply, aiPokeReply: config.aiPokeReply, aiRolePrompt: config.aiRolePrompt, aiCooldownSec: config.aiCooldownSec, todayMealEnabled: config.todayMealEnabled, todayMealCooldownSec: config.todayMealCooldownSec, todayMealTemplate: config.todayMealTemplate, todayMealMenus: config.todayMealMenus, todayMealArtStyles: TODAY_MEAL_ART_STYLES, todayDrinkEnabled: config.todayDrinkEnabled, todayDrinkCooldownSec: config.todayDrinkCooldownSec, todayDrinkTemplate: config.todayDrinkTemplate, todayDrinkMenus: config.todayDrinkMenus, todayDrinkArtStyles: TODAY_DRINK_ART_STYLES, followerChampagneEnabled: config.followerChampagneEnabled, followerChampagneStep: config.followerChampagneStep, followerChampagneTemplate: config.followerChampagneTemplate, followerMilestones: config.followerMilestones, followerMilestoneTemplate: config.followerMilestoneTemplate, followerBoardEnabled: config.followerBoardEnabled, followerBoardTemplate: config.followerBoardTemplate, followerBoardPositiveTemplate: config.followerBoardPositiveTemplate, followerBoardNegativeTemplate: config.followerBoardNegativeTemplate, guardMonitorEnabled: config.guardMonitorEnabled, guardMonitorTemplate: config.guardMonitorTemplate, liveReportEnabled: config.liveReportEnabled, liveReportTemplate: config.liveReportTemplate, liveReportOptions: config.liveReportOptions, aiRules: config.aiRules, aiStatusQueryEnabled: config.aiStatusQueryEnabled, aiDynamicQueryEnabled: config.aiDynamicQueryEnabled, aiVideoQueryEnabled: config.aiVideoQueryEnabled, aiLiveStatusTemplate: config.aiLiveStatusTemplate, aiDynamicTemplate: config.aiDynamicTemplate, checkInterval: config.checkInterval, aiProviderConfig: publicAiProviderConfig(config), dynamicNotify: config.dynamicNotify, videoNotify: config.videoNotify, showVideoDuration: config.showVideoDuration, showVideoDesc: config.showVideoDesc, showVideoCover: config.showVideoCover, videoCoverInline: config.videoCoverInline, showDynamicText: config.showDynamicText, showDynamicPic: config.showDynamicPic, dynamicPicInline: config.dynamicPicInline, dynamicCookieConfigured: !!config.dynamicCookie, dynamicIntervalSec: config.dynamicIntervalSec, messageTemplate: config.messageTemplate, offlineTemplate: config.offlineTemplate } });
    } catch (e) {
      safeError(res, e);
    }
    }).catch(function (e) { if (!res.headersSent) safeError(res, e); });
  });

  // 一键更新只使用内置的大陆品牌官网白名单；抓取成功后立即成为本地预设菜单。
  apiRouter.post("/today-drinks/refresh", async function (req, res) {
    try {
      var result = await scrapeRecentDrinks();
      var config = loadConfig();
      // 抓取结果合并到已有本地菜单，网络波动或单一品牌页面改版时不会丢失管理员已有配置。
      config.todayDrinkMenus = sanitizeTodayDrinkMenus((Array.isArray(config.todayDrinkMenus) ? config.todayDrinkMenus : []).concat(result.drinks));
      saveConfig(config);
      // count 为合并后的本地菜单总数；scrapedCount 为本次抓取识别的数量（供提示文案使用）
      res.json({ ok: true, menus: config.todayDrinkMenus, count: config.todayDrinkMenus.length, scrapedCount: result.drinks.length, sources: result.sources, warnings: result.warnings || [] });
    } catch (e) {
      res.status(502).json({ ok: false, error: e && e.message ? e.message : "饮品抓取失败" });
    }
  });

  // 供监听对象的独立设置使用：只返回白名单官网的识别结果，由前端填入当前
  // 对象的编辑器，管理员点击该对象的“保存设置”后才会写入其个性化菜单。
  apiRouter.post("/today-drinks/scrape", async function (req, res) {
    try {
      var result = await scrapeRecentDrinks();
      res.json({ ok: true, menus: sanitizeTodayDrinkMenus(result.drinks), count: result.drinks.length, sources: result.sources, warnings: result.warnings || [] });
    } catch (e) {
      res.status(502).json({ ok: false, error: e && e.message ? e.message : "饮品抓取失败" });
    }
  });

  // 一键抓取只访问内置的近三个月公开来源；菜品会按餐次合并，不会覆盖本地预设。
  apiRouter.post("/today-meals/refresh", async function (req, res) {
    try {
      var result = await scrapeRecentMeals();
      var config = loadConfig();
      var merged = mergeTodayMealMenus(config.todayMealMenus, result.menus);
      config.todayMealMenus = merged.menus;
      saveConfig(config);
      res.json({ ok: true, menus: config.todayMealMenus, count: result.count, addedCount: merged.addedCount, sources: result.sources, warnings: result.warnings || [] });
    } catch (e) {
      res.status(502).json({ ok: false, error: e && e.message ? e.message : "餐品抓取失败" });
    }
  });

  // 监听对象的专属菜单先在浏览器里合并，点击该对象的“保存设置”后才落盘。
  apiRouter.post("/today-meals/scrape", async function (req, res) {
    try {
      var result = await scrapeRecentMeals();
      res.json({ ok: true, menus: result.menus, count: result.count, sources: result.sources, warnings: result.warnings || [] });
    } catch (e) {
      res.status(502).json({ ok: false, error: e && e.message ? e.message : "餐品抓取失败" });
    }
  });

  apiRouter.post("/rooms", async function (req, res) {
    try {
      var body = req.body || {};
      if (!req[authenticatedAdmin] && includesRoomAdminSettings(body)) return requireAdmin(req, res);
      if (!req[authenticatedAdmin] && body.settings?.qqNotificationsEnabled === true) {
        return res.status(403).json({ ok: false, error: "授权 QQ 主动通知需要登录 Bot 后台" });
      }
      var settingsError = validateRoomSettings(body.settings);
      if (settingsError) return res.status(400).json({ ok: false, error: settingsError });
      var uid = String(body.uid || "").trim();
      var roomId = String(body.roomId || "").trim();
      if (!uid && !roomId) {
        return res.status(400).json({ ok: false, error: "请填写主播UID或直播间房间号" });
      }
      if (uid && !/^[0-9]{1,20}$/.test(uid)) {
        return res.status(400).json({ ok: false, error: "主播UID无效（应为数字）" });
      }
      if (roomId && !isValidId(roomId)) {
        return res.status(400).json({ ok: false, error: "直播间房间号无效" });
      }
      var groupId = validateGroupId(body.groupId);
      if (!groupId) {
        return res.status(400).json({ ok: false, error: "QQ群号无效" });
      }
      var config = loadConfig();
      // 主播 UID 允许重复添加，仅检查 QQ 群号是否重复
      if (config.rooms.some(function (r) { return String(r.groupId) === String(groupId); })) {
        return res.status(400).json({ ok: false, error: "该QQ群号已存在" });
      }
      if (config.rooms.length >= 200) {
        return res.status(400).json({ ok: false, error: "监听对象数已达上限" });
      }

      // 填写房间号时由房间信息补全 UID；只填写 UID 时反查并补全房间号。
      // 最终始终以房间号查询进行交叉验证，保证二者属于同一主播。
      var verifiedRoomInfo;
      try {
        if (roomId) {
          verifiedRoomInfo = await getCachedRoomInfo(roomId);
          if (!uid) uid = String(verifiedRoomInfo.uid || "");
        } else {
          var uidRoomInfo = await getCachedRoomInfoByUid(uid);
          roomId = String(uidRoomInfo && uidRoomInfo.roomId || "").trim();
          if (!roomId || !isValidId(roomId)) {
            return res.status(400).json({ ok: false, error: "无法通过主播UID获取直播间房间号，请确认后重试" });
          }
          verifiedRoomInfo = await getCachedRoomInfo(roomId);
        }
      } catch (e) {
        return res.status(400).json({ ok: false, error: roomId ? "无法验证直播间房间号，请确认后重试" : "无法通过主播UID获取直播间房间号，请确认后重试" });
      }
      if (!uid || !verifiedRoomInfo || String(verifiedRoomInfo.uid || "") !== uid) {
        return res.status(400).json({ ok: false, code: "UID_ROOM_MISMATCH", error: "主播UID与直播间房间号不属于同一人，请重新填写两项，或只填写其中一项" });
      }

      var name = String(body.name || "").slice(0, 100).trim();
      // 备注为空时尝试自动获取主播名称（失败不阻塞添加）
      if (!name) {
        name = String(verifiedRoomInfo.uname || "").slice(0, 100).trim();
        if (!name) name = (await getCachedMasterInfo(uid)).uname || "";
      }
      var room = sanitizeRoom({ uid: uid, groupId: groupId, name: name, roomId: roomId, settings: readRoomSettings(body.settings) });
      if (!room) {
        return res.status(400).json({ ok: false, error: "参数无效" });
      }
      await withConfigLock(function () {
        var latest = loadConfig();
        if (latest.rooms.some(function (r) { return String(r.groupId) === String(groupId); })) {
          return res.status(400).json({ ok: false, error: "该QQ群号已存在" });
        }
        if (latest.rooms.length >= 200) return res.status(400).json({ ok: false, error: "监听对象数已达上限" });
        var next = { ...latest, rooms: [...latest.rooms, room] };
        saveConfig(next, { strict: true });
        res.json({ ok: true, rooms: next.rooms.map(publicRoom) });
      });
    } catch (e) {
      safeError(res, e);
    }
  });

  apiRouter.delete("/rooms/:idx", function (req, res) {
    // 与进行中的直播状态轮询互斥：轮询结束时会把整份 runtime.status 快照写回，
    // 不加锁时并发删除的状态条目（runtime.status[uid] / __notified）会被旧快照复活。
    withConfigLock(async function () {
      try {
        var idx = Number(req.params.idx);
        if (!isFinite(idx) || idx < 0 || Math.floor(idx) !== idx) {
          return res.status(400).json({ ok: false, error: "无效的对象序号" });
        }
        var stored = loadConfig();
        var expectedRoom = req.body?.expectedRoom;
        if (expectedRoom !== undefined && !matchesRoomSnapshot(stored.rooms[idx], expectedRoom)) return changedRoom(res);
        if (idx >= stored.rooms.length) return res.status(404).json({ ok: false, error: "监听对象不存在" });
        if (!req[authenticatedAdmin] && includesRoomAdminSettings(stored.rooms[idx])) return requireAdmin(req, res);
        if (stored.rooms[idx].settings?.adminQQs && !hasRoomAdminSnapshot(expectedRoom)) return changedRoom(res);
        var config = { ...stored, rooms: stored.rooms.slice(), runtime: structuredClone(stored.runtime) };
        var room = config.rooms[idx];
        config.rooms.splice(idx, 1);
        cleanupRoomRuntime(config, room);
        saveConfig(config, { strict: true });
        if (room.roomId) _roomInfoCache.delete(room.roomId);
        res.json({ ok: true, rooms: config.rooms.map(publicRoom) });
      } catch (e) {
        safeError(res, e);
      }
    }).catch(function () { /* 锁队列不抛出，兜底防未处理拒绝 */ });
  });

  apiRouter.put("/rooms/:idx", async function (req, res) {
    try {
      var idx = Number(req.params.idx);
      if (!isFinite(idx) || idx < 0 || Math.floor(idx) !== idx) {
        return res.status(400).json({ ok: false, error: "无效的对象序号" });
      }
      var config = loadConfig();
      if (idx >= config.rooms.length) return res.status(404).json({ ok: false, error: "监听对象不存在" });
      var body = req.body || {};
      var room = config.rooms[idx];
      if (!req[authenticatedAdmin] && (includesRoomAdminSettings(body) ||
          includesRoomAdminSettings(room) && (changesRoomBinding(room, body) ||
            body.settings !== undefined && hasRoomAdminSnapshot(body.expectedRoom)))) return requireAdmin(req, res);
      if (!req[authenticatedAdmin] && (body.settings?.qqNotificationsEnabled === true ||
          room.settings?.qqNotificationsEnabled === true && changesRoomBinding(room, body))) {
        return res.status(403).json({ ok: false, error: "授权 QQ 主动通知需要登录 Bot 后台" });
      }
      var original = {};
      ROOM_IDENTITY_FIELDS.forEach(function (key) { original[key] = String(room[key] || ""); });
      if (body.expectedRoom !== undefined && !matchesRoomSnapshot(room, body.expectedRoom)) return changedRoom(res);
      var settingsError = validateRoomSettings(body.settings);
      if (settingsError) return res.status(400).json({ ok: false, error: settingsError });

      // 在临时对象上完成全部校验；网络失败或群号冲突均不得改动共享配置缓存。
      var next = Object.assign({}, room);
      var hasUid = body.uid !== undefined;
      var hasRoomId = body.roomId !== undefined;
      var uid = hasUid ? String(body.uid || "").trim() : String(room.uid || "");
      var roomId = hasRoomId ? String(body.roomId || "").trim() : String(room.roomId || "");
      if (hasUid && uid && !/^[0-9]{1,20}$/.test(uid)) {
        return res.status(400).json({ ok: false, error: "主播UID无效（应为数字）" });
      }
      if (hasRoomId && roomId && !isValidId(roomId)) {
        return res.status(400).json({ ok: false, error: "直播间房间号无效" });
      }
      if ((hasUid || hasRoomId) && !uid && !roomId) {
        return res.status(400).json({ ok: false, error: "请填写主播UID或直播间房间号" });
      }
      if (body.groupId !== undefined) {
        var gid = validateGroupId(body.groupId);
        if (!gid) return res.status(400).json({ ok: false, error: "QQ群号无效" });
        next.groupId = gid;
      }
      if (body.settings?.adminModeEnabled === true && !validateGroupId(next.groupId)) {
        return res.status(400).json({ ok: false, error: "启用管理员模式的监听对象须填写有效的 QQ 群号" });
      }
      function groupTaken(rooms) {
        return rooms.some(function (other, i) { return i !== idx && String(other.groupId) === String(next.groupId); });
      }
      if (body.groupId !== undefined && groupTaken(config.rooms)) {
        return res.status(400).json({ ok: false, error: "该QQ群号已被其他监听对象使用" });
      }
      if (body.name !== undefined) next.name = String(body.name || "").slice(0, 100).trim();
      var identityChanged = uid !== original.uid || roomId !== original.roomId;
      if ((hasUid || hasRoomId) && identityChanged) {
        var verified;
        try {
          // 单独改房间号以新房间为准；单独改 UID 反查新房间；两项均填时交叉验证。
          if (hasRoomId && roomId) {
            verified = await getCachedRoomInfo(roomId);
          } else if (uid) {
            var byUid = await getCachedRoomInfoByUid(uid);
            roomId = String(byUid && byUid.roomId || "").trim();
            if (!roomId || !isValidId(roomId)) {
              return res.status(400).json({ ok: false, error: "无法通过主播UID获取直播间房间号，请确认后重试" });
            }
            verified = await getCachedRoomInfo(roomId);
          } else if (roomId) {
            verified = await getCachedRoomInfo(roomId);
          }
        } catch (e2) {
          return res.status(400).json({ ok: false, error: "无法验证主播UID与直播间房间号的对应关系，请稍后重试" });
        }
        var verifiedUid = String(verified && !verified.error && verified.uid || "");
        if (!/^[0-9]{1,20}$/.test(verifiedUid)) {
          return res.status(400).json({ ok: false, error: "无法获取直播间对应的主播UID，请确认后重试" });
        }
        if (hasUid && uid && verifiedUid !== uid) {
          return res.status(400).json({ ok: false, code: "UID_ROOM_MISMATCH", error: "主播UID与直播间房间号不属于同一人，请重新填写两项，或只填写其中一项" });
        }
        next.uid = verifiedUid;
        next.roomId = roomId;
      }

      // 与轮询写回互斥；网络校验期间对象可能被删除、移动或修改，提交前重新检查。
      await withConfigLock(function () {
        var latest = loadConfig();
        var current = latest.rooms[idx];
        if (current !== room || !matchesRoomSnapshot(current, original)) return changedRoom(res);
        if (!req[authenticatedAdmin] && changesRoomBinding(current, next) &&
            (includesRoomAdminSettings(current) || current.settings?.qqNotificationsEnabled === true)) {
          return requireAdmin(req, res);
        }
        if (body.groupId !== undefined && groupTaken(latest.rooms)) {
          return res.status(400).json({ ok: false, error: "该QQ群号已被其他监听对象使用" });
        }
        // 基本信息编辑保留最新的独立设置和密钥，不覆盖校验期间保存的设置。
        next.settings = body.settings === undefined ? current.settings : readRoomSettings(body.settings, current.settings);
        if (body.settings !== undefined && !hasRoomAdminSnapshot(body.expectedRoom)) {
          if (includesRoomAdminSettings({ settings: body.settings })) return changedRoom(res);
          // Older API clients can still update unrelated settings.
          for (var key of ROOM_ADMIN_FIELDS) {
            if (Object.hasOwn(current.settings || {}, key)) next.settings[key] = current.settings[key];
          }
        }
        if (String(next.groupId || "") !== original.groupId) {
          next.settings = { ...next.settings };
          for (const key of ["qqNotificationsEnabled", "atAllLive", "atAllOffline"]) delete next.settings[key];
        }
        if (next.settings?.adminModeEnabled === true && groupTaken(latest.rooms)) {
          return res.status(400).json({ ok: false, error: "启用管理员模式前，请为该监听对象设置独立的 QQ 群号" });
        }
        var updated = { ...latest, rooms: latest.rooms.slice() };
        updated.rooms[idx] = next;
        if (String(next.uid || "") !== original.uid || String(next.groupId || "") !== original.groupId) {
          updated.runtime = structuredClone(latest.runtime);
          cleanupRoomRuntime(updated, room);
        }
        saveConfig(updated, { strict: true });
        if (next.uid !== room.uid || next.roomId !== room.roomId) {
          if (room.roomId) _roomInfoCache.delete(String(room.roomId));
          if (room.uid) _uidRoomInfoCache.delete(String(room.uid));
        }
        if (opts.onConfigChange && typeof opts.onConfigChange === "function") opts.onConfigChange(updated);
        res.json({ ok: true, room: publicRoom(next), rooms: updated.rooms.map(publicRoom) });
      });
    } catch (e) {
      safeError(res, e);
    }
  });

  apiRouter.post("/atAllLive", function (req, res) {
    try {
      var body = req.body || {};
      var config = loadConfig();
      config.atAllLive = !!body.atAll;
      saveConfig(config);
      res.json({ ok: true, atAllLive: config.atAllLive });
    } catch (e) {
      safeError(res, e);
    }
  });

  apiRouter.post("/atAllOffline", function (req, res) {
    try {
      var body = req.body || {};
      var config = loadConfig();
      config.atAllOffline = !!body.atAll;
      saveConfig(config);
      res.json({ ok: true, atAllOffline: config.atAllOffline });
    } catch (e) {
      safeError(res, e);
    }
  });

  apiRouter.post("/enabled", function (req, res) {
    try {
      var body = req.body || {};
      var config = loadConfig();
      config.enabled = !!body.enabled;
      saveConfig(config);
      res.json({ ok: true, enabled: config.enabled });
    } catch (e) {
      safeError(res, e);
    }
  });

  apiRouter.post("/offline-notify", function (req, res) {
    try {
      var body = req.body || {};
      var config = loadConfig();
      config.offlineNotify = !!body.offlineNotify;
      saveConfig(config);
      res.json({ ok: true, offlineNotify: config.offlineNotify });
    } catch (e) {
      safeError(res, e);
    }
  });

  apiRouter.post("/live-notify", function (req, res) {
    try {
      var body = req.body || {};
      var config = loadConfig();
      config.liveNotify = body.liveNotify !== false;
      saveConfig(config);
      res.json({ ok: true, liveNotify: config.liveNotify });
    } catch (e) {
      safeError(res, e);
    }
  });

  // ===== 消息模板 API =====
  apiRouter.get("/message-template", function (req, res) {
    var config = loadConfig();
    res.json({ ok: true, template: config.messageTemplate || DEFAULT_MESSAGE_TEMPLATE, defaultTemplate: DEFAULT_MESSAGE_TEMPLATE });
  });

  apiRouter.post("/message-template", function (req, res) {
    try {
      var body = req.body || {};
      var template = body.template;
      if (typeof template !== "string" || template.trim().length === 0) {
        return res.status(400).json({ ok: false, error: "消息模板不能为空" });
      }
      var config = loadConfig();
      config.messageTemplate = template.slice(0, 5000);
      saveConfig(config);
      res.json({ ok: true, template: config.messageTemplate });
    } catch (e) {
      safeError(res, e);
    }
  });

  apiRouter.post("/message-template/reset", function (req, res) {
    try {
      var config = loadConfig();
      config.messageTemplate = DEFAULT_MESSAGE_TEMPLATE;
      saveConfig(config);
      res.json({ ok: true, template: DEFAULT_MESSAGE_TEMPLATE });
    } catch (e) {
      safeError(res, e);
    }
  });

  // ===== 下播通知模板 API =====
  apiRouter.get("/offline-template", function (req, res) {
    var config = loadConfig();
    res.json({ ok: true, template: config.offlineTemplate || DEFAULT_OFFLINE_TEMPLATE, defaultTemplate: DEFAULT_OFFLINE_TEMPLATE });
  });

  apiRouter.post("/offline-template", function (req, res) {
    try {
      var template = req.body.template;
      if (typeof template !== "string" || template.trim().length === 0) {
        return res.status(400).json({ ok: false, error: "下播通知模板不能为空" });
      }
      var config = loadConfig();
      config.offlineTemplate = template.slice(0, 5000);
      saveConfig(config);
      res.json({ ok: true, template: config.offlineTemplate });
    } catch (e) {
      safeError(res, e);
    }
  });

  apiRouter.post("/offline-template/reset", function (req, res) {
    try {
      var config = loadConfig();
      config.offlineTemplate = DEFAULT_OFFLINE_TEMPLATE;
      saveConfig(config);
      res.json({ ok: true, template: DEFAULT_OFFLINE_TEMPLATE });
    } catch (e) {
      safeError(res, e);
    }
  });

  // ===== NapCat =====
  apiRouter.get("/napcat/status", async function (req, res) {
    if (!napcatClient) return res.json({ ok: false, error: "NapCat 客户端未初始化" });
    try {
      var rootCheck = await napcatClient.checkRoot();
      if (!rootCheck.ok) {
        // 返回通用错误消息，不暴露 rootCheck.error 的具体内容
        return res.json({ ok: false, error: "NapCat 连接异常", diagnostic: "请检查 NapCat 服务配置。" });
      }
      var result = await napcatClient.ping();
      if (result.ok) {
        res.json({ ok: true, data: result.data });
      } else {
        res.json({ ok: false, error: "NapCat 连接异常" });
      }
    } catch (e) {
      safeError(res, e);
    }
  });

  apiRouter.get("/napcat/groups", async function (req, res) {
    if (!napcatClient) return res.status(500).json({ ok: false, error: "NapCat 客户端未初始化" });
    try {
      var groups = await napcatClient.getGroupList();
      res.json({ ok: true, groups: groups || [] });
    } catch (e) {
      safeError(res, e);
    }
  });

  apiRouter.get("/rooms/:uid/status", async function (req, res) {
    try {
      var uid = String(req.params.uid || "").trim();
      if (!/^[0-9]{1,20}$/.test(uid)) {
        return res.status(400).json({ ok: false, error: "主播UID无效" });
      }
      var config = loadConfig();
      var configuredRoom = null;
      for (var i = 0; i < config.rooms.length; i++) {
        if (String(config.rooms[i].uid || "") === uid && config.rooms[i].roomId) {
          configuredRoom = config.rooms[i];
          break;
        }
      }
      var info = configuredRoom
        ? await getCachedRoomInfo(configuredRoom.roomId)
        : await getCachedRoomInfoByUid(uid);
      var cached = (config.runtime.status && config.runtime.status[uid]) || {};
      var face = info.face || (await getCachedMasterInfo(info.uid || uid)).face || "";
      res.json({ ok: true, data: { liveStatus: Number(info.liveStatus), title: info.title || cached.title || "", cover: info.cover || cached.cover || "", face: face, url: info.url, roomId: (configuredRoom && configuredRoom.roomId) || info.roomId || "" } });
    } catch (e) {
      safeError(res, e);
    }
  });

  apiRouter.get("/rooms/status", async function (req, res) {
    try {
      var config = loadConfig();
      var result = await mapRoomStatuses(config.rooms, async function (room) {
        var uid = room.uid || (await resolveRoomUid(room)) || null;
        if (!uid) {
          return { uid: room.uid || "", roomId: room.roomId || "", name: room.name, groupId: room.groupId, error: "无法获取主播UID" };
        }
        try {
          // 已记录房间号时优先按房间查询。B站 UID 接口会把轮播状态误报为未开播，
          // 房间接口的 live_status 才能准确区分未开播(0)、直播(1)、轮播(2)。
          var info;
          var roomId = room.roomId;
          if (roomId) {
            info = await getCachedRoomInfo(roomId);
          } else {
            info = await getCachedRoomInfoByUid(uid);
            // 兼容旧页面创建的记录：自动补全房间号，并立即改用房间接口复查状态。
            if (info.roomId && isValidId(info.roomId)) {
              roomId = String(info.roomId);
              await fillMissingRoomField(room, "roomId", roomId);
              info = await getCachedRoomInfo(roomId);
            }
          }
          var cached = (config.runtime.status && config.runtime.status[uid]) || {};
          var face = info.face || (await getCachedMasterInfo(info.uid || uid)).face || "";
          return { uid: uid, roomId: roomId || info.roomId || "", name: room.name, groupId: room.groupId, liveStatus: Number(info.liveStatus), title: info.title || cached.title || "", cover: info.cover || cached.cover || "", face: face, url: info.url };
        } catch (e) {
          var lastFace = (await getCachedMasterInfo(uid)).face || "";
          return { uid: uid, roomId: room.roomId || "", name: room.name, groupId: room.groupId, face: lastFace, error: "获取失败" };
        }
      });
      res.json({ ok: true, rooms: result });
    } catch (e) {
      safeError(res, e);
    }
  });

  // ===== 概览页正在直播的主播 =====
  // 监听配置允许同一主播关联多个 QQ 群，但概览是主播视图：按 UID 聚合，
  // 永远不把群号返回给前端，也不会因多个群而重复显示同一个主播。
  apiRouter.get("/overview/live-rooms", async function (req, res) {
    try {
      var config = loadConfig();
      var rooms = Array.isArray(config.rooms) ? config.rooms : [];
      var records = await mapRoomStatuses(rooms, async function (room) {
        var uid = await resolveRoomUid(room);
        if (!uid) return null;
        try {
          var info = room.roomId
            ? await getCachedRoomInfo(room.roomId)
            : await getCachedRoomInfoByUid(uid);
          if (Number(info.liveStatus) !== 1) return null;
          var master = await getCachedMasterInfo(info.uid || uid);
          return { uid: String(info.uid || uid), name: String(room.name || ""), roomId: String(room.roomId || info.roomId || ""), info: info, master: master };
        } catch (e) {
          return null;
        }
      });

      var byUid = Object.create(null);
      for (var i = 0; i < records.length; i++) {
        var record = records[i];
        if (!record || !record.info || Number(record.info.liveStatus) !== 1) continue;
        var key = record.uid;
        // 第一条有效配置作为展示来源；重复 UID 的其它 QQ 群不产生新条目。
        if (!byUid[key]) byUid[key] = record;
      }

      var liveRooms = Object.keys(byUid).map(function (uid) {
        var record = byUid[uid];
        var info = record.info;
        return {
          uid: uid,
          name: record.name || info.uname || record.master.uname || ("UID " + uid),
          roomId: record.roomId,
          liveStatus: Number(info.liveStatus),
          title: String(info.title || ""),
          online: Math.max(0, Number(info.online) || 0),
          face: info.face || record.master.face || "",
          url: info.url || (info.roomId ? "https://live.bilibili.com/" + info.roomId : "")
        };
      });
      liveRooms.sort(function (a, b) { return b.online - a.online; });
      res.json({ ok: true, liveRooms: liveRooms });
    } catch (e) {
      safeError(res, e);
    }
  });

  apiRouter.post("/qq-send-control", requireAdmin, function (req, res) {
    try {
      if (typeof req.body?.paused !== "boolean" || (req.body.clearBlocks !== undefined &&
          (req.body.clearBlocks !== true || req.body.paused !== true))) {
        return res.status(400).json({ ok: false, error: "解除发信限制前须保持暂停" });
      }
      if (!napcatClient?.qqOutbox) return res.status(503).json({ ok: false, error: "QQ 发信服务不可用" });
      res.json({ ok: true, ...napcatClient.qqOutbox.setPaused(req.body.paused, req.body.clearBlocks) });
    } catch (e) {
      safeError(res, e);
    }
  });

  apiRouter.post("/check", requireAdmin, async function (req, res) {
    try {
      // 检查直播状态
      var result = await checkLiveStatus(napcatClient);
      // 检查主播动态并转发未转发的新动态
      var dyn = await dynamicsMonitor.checkAndForward();
      res.json({
        ok: true,
        checked: result.checked,
        notified: result.notified,
        errors: result.errors,
        dynamicChecked: dyn ? dyn.checked : 0,
        dynamicForwarded: dyn ? dyn.forwarded : 0,
        dynamicErrors: dyn ? dyn.errors : 0,
        dynamicSkipped: dyn ? dyn.skipped : ""
      });
    } catch (e) {
      safeError(res, e);
    }
  });

  // ===== 手动转发最新动态 =====
  apiRouter.post("/forward-dynamics", requireAdmin, async function (req, res) {
    try {
      var result = await dynamicsMonitor.checkAndForward();
      res.json({
        ok: true,
        checked: result ? result.checked : 0,
        forwarded: result ? result.forwarded : 0,
        errors: result ? result.errors : 0,
        skipped: result ? result.skipped : ""
      });
    } catch (e) {
      safeError(res, e);
    }
  });

  apiRouter.post("/test-send", requireAdmin, async function (req, res) {
    try {
      var groupId = validateGroupId(req.body && req.body.groupId);
      if (!groupId) return res.status(400).json({ ok: false, error: "缺少有效群号" });
      if (!testGroups.has(String(groupId)) && !loadConfig().rooms.some(room => String(room.groupId) === String(groupId))) {
        return res.status(403).json({ ok: false, error: "该 QQ 群未配置为监听群或测试群" });
      }
      if (!napcatClient) return res.status(500).json({ ok: false, error: "NapCat 客户端未初始化" });
      var testMsg = [{ type: "text", data: { text: "【测试消息】哔哩哔哩开播提醒机器人已连接成功\n这是一条来自 Stream-Robot 的测试消息。" } }];
      var delivery = await napcatClient.sendGroupMsg(groupId, testMsg,
        { source: "web-test", eventId: "web-test", dedupeMs: 60_000 });
      res.json({ ok: true, duplicate: delivery?.duplicate === true });
    } catch (e) {
      safeError(res, e);
    }
  });

  // ===== 立即发送（按监听对象序号 + 类型：live / offline / dynamic） =====
  apiRouter.post("/rooms/:idx/send", requireAdmin, async function (req, res) {
    try {
      var requestedAt = Date.now();
      var idx = Number(req.params.idx);
      if (!isFinite(idx) || idx < 0 || Math.floor(idx) !== idx) {
        return res.status(400).json({ ok: false, error: "无效的对象序号" });
      }
      if (!napcatClient) return res.status(500).json({ ok: false, error: "NapCat 客户端未初始化" });
      var config = loadConfig();
      if (idx >= config.rooms.length) return res.status(404).json({ ok: false, error: "监听对象不存在" });
      var room = config.rooms[idx];
      if (req.body?.expectedRoom !== undefined && !matchesRoomSnapshot(room, req.body.expectedRoom)) return changedRoom(res);
      if (!room.groupId) return res.status(400).json({ ok: false, error: "该对象未配置QQ群号" });
      var type = String((req.body && req.body.type) || "live");
      if (!["live", "offline", "dynamic", "video"].includes(type)) {
        return res.status(400).json({ ok: false, error: "无效的消息类型" });
      }

      // ===== 最新动态：转发该主播最新一条动态（计入去重记录） =====
      if (type === "dynamic") {
        var dynRes = await dynamicsMonitor.forwardLatestForRoom(room, requestedAt);
        if (!dynRes.ok) return res.json({ ok: false, error: dynRes.message || "动态转发失败" });
        console.info("[WebUI] 手动转发最新动态: uid=" + (dynRes.uid || room.uid) + " 群" + room.groupId);
        return res.json({ ok: true, duplicate: !!dynRes.duplicate, type: "dynamic", groupId: room.groupId, dynamic: dynRes.dynamic || null });
      }

      // ===== 最新投稿：转发该主播最新一条视频投稿（计入去重记录） =====
      if (type === "video") {
        var videoRes = await dynamicsMonitor.forwardLatestVideoForRoom(room, requestedAt);
        if (!videoRes.ok) return res.json({ ok: false, error: videoRes.message || "投稿转发失败" });
        console.info("[WebUI] 手动转发最新投稿: uid=" + (videoRes.uid || room.uid) + " 群" + room.groupId);
        return res.json({ ok: true, duplicate: !!videoRes.duplicate, type: "video", groupId: room.groupId, dynamic: videoRes.dynamic || null });
      }

      // ===== 开播 / 下播 =====
      var roomSettingsIdentity = Object.fromEntries(ROOM_IDENTITY_FIELDS.map(key => [key, String(room[key] || "")]));
      var uid = room.uid || (await resolveRoomUid(room)) || null;
      if (!uid) return res.status(400).json({ ok: false, error: "无法获取主播UID" });
      var info = await getCachedRoomInfoByUid(uid, true);
      var roomId = info.roomId || room.roomId || "";

      var roomInfoStatus = Number(info.liveStatus);
      var deliveryKey = String(uid) + "@" + String(room.groupId);
      var prepared = await withConfigLock(function () {
        var current = loadConfig();
        if (!matchesRoomSnapshot(current.rooms[idx], roomSettingsIdentity)) return null;
        var state = current.runtime.status;
        var legacy = state[String(room.roomId)];
        var previous = state[uid] || (legacy && (!legacy.uid || String(legacy.uid) === String(uid)) ? legacy : {});
        if (type === "live" && roomInfoStatus === 1) {
          var session = liveNoticeSession(previous, info, requestedAt, true);
          var marker = state.__notified?.[deliveryKey];
          var legacyMarker = !previous.liveNoticeTracked && previous.liveStatus === 1 &&
            (marker === true || marker === undefined && previous.liveNotified === true);
          if (legacyMarker || state.__legacyLive?.[deliveryKey] === session) {
            return { previous, duplicate: true };
          }
          if (!(previous.liveStatus === 1 && previous.sessionStartedAt) && !state[uid]?.pendingSessionStart) {
            var status = { ...state, [uid]: { ...previous, pendingSessionStart: session } };
            saveConfig({ ...current, runtime: { ...current.runtime, status } }, { strict: true });
          }
          return { previous, session, outcome: liveDeliveryState(state, deliveryKey, type, session) };
        }
        var offlineSession = type === "offline" && [0, 2].includes(roomInfoStatus)
          ? liveNoticeSession(previous, info, requestedAt, false) : null;
        return { previous, session: offlineSession, outcome: liveDeliveryState(state, deliveryKey, type, offlineSession) };
      });
      if (!prepared) return changedRoom(res);
      var prev = prepared.previous;
      var liveTitle = info.title || prev.title || "未知标题";
      if (prepared.duplicate || prepared.outcome === "sent") {
        return res.json({ ok: true, duplicate: true, type, groupId: room.groupId, title: liveTitle });
      }
      if (prepared.outcome === "unknown") throw new QQSendError("QQ_UNKNOWN", "此前投递结果未知，请核对 QQ 消息");
      var session = prepared.session;
      var metadata = { source: "web-" + type, room, occurredAt: requestedAt, expiresAt: requestedAt + 30_000 };
      if (Number.isFinite(session) && session > 0) {
        metadata.eventId = [type, String(uid), session];
      } else {
        metadata.eventId = ["web", type, String(uid)];
        metadata.dedupeMs = 60_000;
      }
      async function saveNoticeOutcome(outcome) {
        if (!Number.isFinite(session) || session <= 0) return;
        await withConfigLock(function () {
          var current = loadConfig();
          if (!current.rooms.some(item =>
            String(item.groupId || "") === roomSettingsIdentity.groupId &&
            (!roomSettingsIdentity.roomId || String(item.roomId || "") === roomSettingsIdentity.roomId) &&
            (String(item.uid || "") === String(uid) || !item.uid && !roomSettingsIdentity.uid))) return;
          var status = { ...current.runtime.status };
          recordLiveDelivery(status, deliveryKey, type, session, outcome);
          saveConfig({ ...current, runtime: { ...current.runtime, status } }, { strict: true });
        });
      }
      async function sendNotice(segments) {
        var result;
        try {
          result = await napcatClient.sendGroupMsg(Number(room.groupId), segments, metadata);
        } catch (error) {
          if (error?.code === "QQ_UNKNOWN") await saveNoticeOutcome("unknown");
          throw error;
        }
        await saveNoticeOutcome("sent");
        return result;
      }

      if (type === "offline") {
        var tpl = roomSetting(room, "offlineTemplate", config) || DEFAULT_OFFLINE_TEMPLATE;
        var duration = formatDuration(prev.liveTime);
        var msg = buildMessageFromTemplate(tpl, {
          title: prev.title || info.title || "未知标题",
          url: roomId ? "https://live.bilibili.com/" + roomId : info.url,
          roomId: roomId,
          cover: prev.cover || info.cover,
          name: await resolveStreamerName(room, config, info),
          duration: duration
        }, room.settings?.atAllOffline === true);
        var offlineDelivery = await sendNotice(msg);
        return res.json({ ok: true, duplicate: offlineDelivery?.duplicate === true, type: "offline", groupId: room.groupId, title: prev.title || info.title });
      }

      // 默认开播（未开播时回退到缓存的上次直播间标题，避免显示用户空间标题）
      var tplLive = roomSetting(room, "messageTemplate", config) || DEFAULT_MESSAGE_TEMPLATE;
      var msgLive = buildMessageFromTemplate(tplLive, {
        title: liveTitle,
        url: roomId ? "https://live.bilibili.com/" + roomId : info.url,
        roomId: roomId,
        cover: info.cover || prev.cover,
        name: await resolveStreamerName(room, config, info)
      }, room.settings?.atAllLive === true);
      var liveDelivery = await sendNotice(msgLive);
      res.json({ ok: true, duplicate: liveDelivery?.duplicate === true, type: "live", groupId: room.groupId, title: liveTitle });
    } catch (e) {
      safeError(res, e);
    }
  });

  // ===== 预览（按监听对象序号 + 类型：live / offline / dynamic） =====
  apiRouter.get("/rooms/:idx/preview", async function (req, res) {
    try {
      var idx = Number(req.params.idx);
      if (!isFinite(idx) || idx < 0 || Math.floor(idx) !== idx) {
        return res.status(400).json({ ok: false, error: "无效的对象序号" });
      }
      var config = loadConfig();
      if (idx >= config.rooms.length) return res.status(404).json({ ok: false, error: "监听对象不存在" });
      var room = config.rooms[idx];
      var type = String((req.query && req.query.type) || "live");

      // 最新动态预览
      if (type === "dynamic") {
        var dynRes = await dynamicsMonitor.getLatestDynamic(room.uid, config);
        return res.json({
          ok: true, type: "dynamic",
          skipped: dynRes.skipped || "",
          message: dynRes.message || "",
          dynamic: dynRes.dynamic || null,
          uid: dynRes.uid || room.uid || ""
        });
      }

      // 最新投稿预览
      if (type === "video") {
        var videoRes = await dynamicsMonitor.getLatestVideo(room.uid, config);
        return res.json({
          ok: true, type: "video",
          skipped: videoRes.skipped || "",
          message: videoRes.message || "",
          dynamic: videoRes.dynamic || null,
          uid: videoRes.uid || room.uid || ""
        });
      }

      var uid = room.uid || (await resolveRoomUid(room)) || null;
      var info = uid ? await getCachedRoomInfoByUid(uid) : null;
      var prev = uid ? (config.runtime.status[uid] || {}) : {};
      var roomId = (info && info.roomId) || room.roomId || prev.roomId || "";
      var title = (info && info.title) || prev.title || "未知标题";
      var cover = (info && info.cover) || prev.cover || "";
      var url = roomId ? "https://live.bilibili.com/" + roomId : (info ? info.url : "");

      if (type === "offline") {
        var tpl = roomSetting(room, "offlineTemplate", config) || DEFAULT_OFFLINE_TEMPLATE;
        var duration = formatDuration(prev.liveTime);
        var msg = buildMessageFromTemplate(tpl, { title: title, url: url, roomId: roomId, cover: cover, name: await resolveStreamerName(room, config, info), duration: duration }, room.settings?.atAllOffline === true);
        return res.json({ ok: true, type: "offline", message: msg, template: tpl, info: { liveStatus: info ? info.liveStatus : 0, title: title, cover: cover, url: url, duration: duration } });
      }

      var tplLive = roomSetting(room, "messageTemplate", config) || DEFAULT_MESSAGE_TEMPLATE;
      var msgLive = buildMessageFromTemplate(tplLive, { title: title, url: url, roomId: roomId, cover: cover, name: await resolveStreamerName(room, config, info) }, room.settings?.atAllLive === true);
      res.json({ ok: true, type: "live", message: msgLive, template: tplLive, info: { liveStatus: info ? info.liveStatus : 0, title: title, cover: cover, url: url } });
    } catch (e) {
      safeError(res, e);
    }
  });

  apiRouter.post("/preview-template", async function (req, res) {
    try {
      var body = req.body || {};
      if (typeof body.template !== "string" || body.template.trim().length === 0) {
        return res.status(400).json({ ok: false, error: "模板不能为空" });
      }
      var config = loadConfig();
      var uid = String(body.uid || "").trim();
      if (!/^[0-9]{1,20}$/.test(uid)) {
        // 回退：第一个监听对象 / 示例主播
        var firstRoom = config.rooms[0];
        uid = (firstRoom && firstRoom.uid) || "6129393";
      }
      var room = config.rooms.find(function (r) { return String(r.uid) === uid; }) || null;
      var info = await getCachedRoomInfoByUid(uid);
      var cached = (config.runtime.status && config.runtime.status[uid]) || {};
      var roomId = info.roomId || (room && room.roomId) || "";
      var url = roomId ? "https://live.bilibili.com/" + roomId : info.url;
      var title = info.title || cached.title || "未知标题";
      var useAtAll = body.atAll !== undefined ? !!body.atAll : config.atAllLive;
      var message = buildMessageFromTemplate(body.template.slice(0, 5000), { title: title, url: url, roomId: roomId, cover: info.cover || cached.cover, name: await resolveStreamerName(room || { uid: uid }, config, info) }, useAtAll);
      res.json({ ok: true, message: message, info: { liveStatus: info.liveStatus, title: title, cover: info.cover || cached.cover, url: url } });
    } catch (e) {
      safeError(res, e);
    }
  });

  apiRouter.post("/preview-offline-template", async function (req, res) {
    try {
      var body = req.body || {};
      if (typeof body.template !== "string" || body.template.trim().length === 0) {
        return res.status(400).json({ ok: false, error: "模板不能为空" });
      }
      var config = loadConfig();
      var uid = String(body.uid || "").trim();
      if (!/^[0-9]{1,20}$/.test(uid)) {
        var firstRoom = config.rooms[0];
        uid = (firstRoom && firstRoom.uid) || "6129393";
      }
      var room = config.rooms.find(function (r) { return String(r.uid) === uid; }) || null;
      var info = await getCachedRoomInfoByUid(uid);
      var cached = (config.runtime.status && config.runtime.status[uid]) || {};
      var roomId = info.roomId || (room && room.roomId) || "";
      var url = roomId ? "https://live.bilibili.com/" + roomId : info.url;
      var title = info.title || cached.title || "未知标题";
      var useAtAll = body.atAll !== undefined ? !!body.atAll : config.atAllOffline;
      // formatDuration 对空值恒返回"未知"（truthy），|| 兜底永不生效；显式判断
      var duration = formatDuration(info.liveTime || cached.liveTime);
      if (!duration || duration === "未知") duration = "2小时15分钟";
      var message = buildMessageFromTemplate(body.template.slice(0, 5000), { title: title, url: url, roomId: roomId, cover: info.cover || cached.cover, name: await resolveStreamerName(room || { uid: uid }, config, info), duration: duration }, useAtAll);
      res.json({ ok: true, message: message, info: { liveStatus: info.liveStatus, title: title, cover: info.cover || cached.cover, url: url, duration: duration } });
    } catch (e) {
      safeError(res, e);
    }
  });

  // 粉丝功能预览不请求第三方接口：优先使用当前页面刚手动获取的数值，
  // 其次使用最近一次自动采样值，缺省则用示例数值。手动数值不写入监测基线。
  apiRouter.post("/preview-followers", async function (req, res) {
    try {
      var body = req.body || {};
      var config = loadConfig();
      var uid = String(body.uid || "").trim();
      var room = config.rooms.find(function (item) { return String(item.uid) === uid; }) || config.rooms[0] || null;
      if (!room) return res.status(400).json({ ok: false, error: "请先添加监听对象" });
      var type = body.type === "milestone" || body.type === "board" ? body.type : "champagne";
      var requestedFans = Number(body.fans);
      var hasRequestedFans = Number.isSafeInteger(requestedFans) && requestedFans >= 0 && requestedFans <= 1000000000000;
      var snapshot = config.runtime && config.runtime.followers && config.runtime.followers.snapshots && config.runtime.followers.snapshots[String(room.uid)];
      var fans = hasRequestedFans ? requestedFans : (snapshot && Number.isInteger(snapshot.fans) ? snapshot.fans : 12345);
      var template = typeof body.template === "string" && body.template.trim() ? body.template.slice(0, 2000) : "";
      if (!template) return res.status(400).json({ ok: false, error: "模板不能为空" });
      var variables = { name: await resolveStreamerName(room, config), fans: fans, delta: 100, change: 100, changeSign: "+", milestone: 10000, weekStart: "9月15日", weekEnd: "9月21日" };
      if (type === "board") {
        variables.trendMessage = typeof body.trendTemplate === "string" && body.trendTemplate.trim()
          ? body.trendTemplate.slice(0, 2000)
          : "🎉 感谢每一位新朋友的关注，继续一起向前！";
      }
      res.json({ ok: true, type: type, message: buildFollowerMessage(template, variables), fans: fans });
    } catch (e) {
      safeError(res, e);
    }
  });

  // 手动刷新只读取公开的汇总粉丝数，便于在管理页确认数据；它不改写
  // 自动监测的基线，因此不会因为管理员查看数据而触发或跳过涨粉通知。
  apiRouter.post("/followers/fetch", async function (req, res) {
    try {
      var config = loadConfig();
      var rooms = Array.isArray(config.rooms) ? config.rooms : [];
      var requestedUid = String((req.body && req.body.uid) || "").trim();
      if (requestedUid && !/^[0-9]{1,20}$/.test(requestedUid)) {
        return res.status(400).json({ ok: false, error: "主播 UID 无效" });
      }
      if (requestedUid) {
        rooms = rooms.filter(function (room) { return String(room && room.uid || "") === requestedUid; });
        if (!rooms.length) {
          return res.status(404).json({ ok: false, error: "未找到该监听对象" });
        }
      }
      var uniqueRooms = [];
      var seenUids = Object.create(null);
      for (var i = 0; i < rooms.length; i++) {
        var room = rooms[i];
        var uid = String(room && room.uid || "").trim();
        if (!/^[0-9]{1,20}$/.test(uid) || seenUids[uid]) continue;
        seenUids[uid] = true;
        uniqueRooms.push({ uid: uid, name: String(room.name || ("UID " + uid)).slice(0, 100) });
      }
      if (!uniqueRooms.length) {
        return res.status(400).json({ ok: false, error: "请先添加至少一个有效的监听对象" });
      }

      var counts = Object.create(null);
      var failed = Object.create(null);
      // 与定时采样保持一致的低并发，避免手动刷新时对公开接口造成突发请求。
      for (var start = 0; start < uniqueRooms.length; start += 3) {
        var batch = uniqueRooms.slice(start, start + 3);
        await Promise.all(batch.map(async function (item) {
          try {
            counts[item.uid] = await getFollowerCount(item.uid);
          } catch (e) {
            failed[item.uid] = true;
            console.error("[WebUI] 获取 UID " + item.uid + " 粉丝数失败: " + (e && e.message ? e.message : "未知错误"));
          }
        }));
      }

      var results = uniqueRooms.map(function (item) {
        return {
          uid: item.uid,
          name: item.name,
          fans: Object.prototype.hasOwnProperty.call(counts, item.uid) ? counts[item.uid] : null,
          ok: !failed[item.uid]
        };
      });
      var successCount = results.filter(function (item) { return item.ok; }).length;
      res.json({ ok: true, fetchedAt: Date.now(), results: results, successCount: successCount, failedCount: results.length - successCount });
    } catch (e) {
      safeError(res, e);
    }
  });

  // ===== 动态预览：返回某主播（UID）的最近一条动态 =====
  apiRouter.get("/preview-dynamic/:uid", async function (req, res) {
    try {
      var uid = String(req.params.uid || "").trim();
      if (!/^[0-9]{1,20}$/.test(uid)) {
        return res.status(400).json({ ok: false, error: "主播UID无效" });
      }
      var config = loadConfig();
      var room = config.rooms.find(function (r) { return String(r.uid) === uid; }) || null;
      var dynRes = await dynamicsMonitor.getLatestDynamic(uid, config);
      res.json({
        ok: true,
        skipped: dynRes.skipped || "",
        message: dynRes.message || "",
        dynamic: dynRes.dynamic || null,
        uid: uid,
        roomName: await resolveStreamerName(room || { uid: uid }, config)
      });
    } catch (e) {
      // 底层异常消息可能包含内部 URL/路径等细节，不直接透给前端；详情记日志
      console.error("[WebUI] 动态预览失败: " + (e && e.message ? e.message : ""));
      res.json({ ok: true, skipped: "error", message: "预览失败，请稍后重试" });
    }
  });

  apiRouter.get("/danmu-ai/status", function (req, res) {
    try {
      res.json({ rooms: opts.danmuAi ? opts.danmuAi.status() : [] });
    } catch (e) {
      safeError(res, e);
    }
  });

  // ===== 上舰监控：状态与文案预览 =====
  apiRouter.get("/guard-monitor/status", function (req, res) {
    try {
      if (!guardMonitor) return res.json({ ok: true, globalEnabled: false, enabledRooms: [], sessions: [], available: false });
      var st = guardMonitor.status();
      st.ok = true;
      st.available = true;
      res.json(st);
    } catch (e) {
      safeError(res, e);
    }
  });

  // 用模拟上舰事件渲染提示文案（不发送任何群消息）
  apiRouter.post("/guard-monitor/preview", function (req, res) {
    try {
      var body = req.body || {};
      var tpl = typeof body.template === "string" && body.template.trim() ? body.template.slice(0, 2000) : "";
      var config = loadConfig();
      if (!tpl) tpl = config.guardMonitorTemplate || DEFAULT_GUARD_MONITOR_TEMPLATE;
      var sampleEvent = { uid: 1024, username: "老板甲", guardLevel: Number(body.guardLevel) === 1 || Number(body.guardLevel) === 2 ? Number(body.guardLevel) : 3, num: 1, startTime: 0 };
      var sampleInfo = { uname: "测试主播", roomId: 23058 };
      var text = guardMonitor && guardMonitor.renderGuardTemplate
        ? guardMonitor.renderGuardTemplate(tpl, sampleEvent, sampleInfo)
        : String(tpl);
      res.json({ ok: true, text: text });
    } catch (e) {
      safeError(res, e);
    }
  });

  // ===== 直播报告：状态与图片预览 =====
  apiRouter.get("/live-report/status", function (req, res) {
    try {
      if (!liveReport) return res.json({ ok: true, globalEnabled: false, enabledRooms: [], recorders: [], available: false });
      var st = liveReport.status();
      st.ok = true;
      st.available = true;
      res.json(st);
    } catch (e) {
      safeError(res, e);
    }
  });

  // 构造带示例数据的采集状态（预览用，不落盘、不发送）
  function buildMockRecorderState(room, streamerName) {
    var { newRecorderState } = require("./live-report");
    var st = newRecorderState(room.uid || "10000", room.roomId || 23058, streamerName);
    var now = Math.floor(Date.now() / 1000);
    st.live = true;
    st.startTs = now - 2 * 3600;
    st.endTs = 0;
    st.baseline = { fans: 120000, guard: 128, medal: -1, ts: now * 1000 };
    st.danmuCount = 1234;
    st.danmuPersons = { "101": "甲", "102": "乙", "103": "丙" };
    st.danmuRank = { "101": { n: "阿檀不想上班", f: "", c: 233 }, "102": { n: "栗子酱", f: "", c: 120 }, "103": { n: "摸鱼大师傅", f: "", c: 88 } };
    st.allDanmu = ["主播太强了", "哈哈哈哈哈", "节目效果", "来了来了", "上大分", "感谢老板"];
    st.boxCount = 56;
    st.boxPersons = { "101": true };
    st.boxProfitTotal = 66.6;
    st.boxRank = { "101": { n: "阿檀不想上班", f: "", c: 56 } };
    st.boxProfitRank = { "101": { n: "阿檀不想上班", f: "", c: 66.6 }, "103": { n: "摸鱼大师傅", f: "", c: -12.4 } };
    st.boxProfitDiagram = [-6.6, 3.2, 12.6, 8.8, -2.4, 42.2, 66.6];
    st.giftProfit = 234.5;
    st.giftPersons = { "102": true, "103": true };
    st.giftRank = { "102": { n: "栗子酱", f: "", c: 200 }, "103": { n: "摸鱼大师傅", f: "", c: 34.5 } };
    st.scProfit = 500;
    st.scPersons = { "103": true };
    st.scRank = { "103": { n: "摸鱼大师傅", f: "", c: 500 } };
    st.guardCounts = { governor: 1, commander: 2, captain: 12 };
    st.guardPersons = { "101": true };
    st.guardInfos = {
      governor: { "201": { n: "星光不问赶路人", f: "", m: 1 } },
      commander: { "202": { n: "一杯敬明天", f: "", m: 3 } },
      captain: { "101": { n: "阿檀不想上班", f: "", m: 1 }, "203": { n: "汪汪队立大功", f: "", m: 6 } }
    };
    for (var i = 0; i < 240; i++) {
      st.diagrams.danmu.push([st.startTs + i * 30, 1]);
    }
    st.diagrams.gift.push([st.startTs + 3600, 100]);
    st.diagrams.gift.push([st.startTs + 5400, 66]);
    st.diagrams.sc.push([st.startTs + 4800, 300]);
    st.diagrams.box.push([st.startTs + 6000, 1]);
    st.diagrams.guard.push([st.startTs + 7200, 1]);
    return st;
  }

  // 直播报告图片预览：有采集数据用真实数据；否则用示例数据。返回 PNG。
  apiRouter.get("/live-report/preview-image", async function (req, res) {
    try {
      var uid = String((req.query && req.query.uid) || "").trim();
      var config = loadConfig();
      var room = config.rooms.find(function (r) { return String(r.uid) === uid; }) || config.rooms[0] || null;
      if (!room) return res.status(400).json({ ok: false, error: "请先添加监听对象" });
      var opts = Object.assign({}, DEFAULT_LIVE_REPORT_OPTIONS, config.liveReportOptions || {});
      var roomOptions = (req.query && req.query.global === "1") ? null : roomSetting(room, "liveReportOptions", config);
      if (roomOptions && typeof roomOptions === "object" && !Array.isArray(roomOptions)) {
        opts = sanitizeLiveReportOptions(roomOptions, opts);
      }
      var base64 = null;
      if (liveReport) {
        try {
          var preview = await liveReport.preview(String(room.uid || ""), opts);
          if (preview && preview.base64) base64 = preview.base64;
        } catch (e) { /* 回退到示例数据 */ }
      }
      if (!base64) {
        var mockState = buildMockRecorderState(room, await resolveStreamerName(room, config));
        var fallbackFace = "";
        try {
          var dir = await getResourceDir();
          var facePath = path.join(dir, "face.png");
          if (fs.existsSync(facePath)) fallbackFace = facePath;
        } catch (e) { /* 保持空串 */ }
        // 预览示例数据统一使用本地默认头像，避免空头像导致绘制失败
        for (var k of ["danmuRank", "boxRank", "boxProfitRank", "giftRank", "scRank"]) {
          for (var kk in mockState[k]) { if (!mockState[k][kk].f) mockState[k][kk].f = fallbackFace; }
        }
        for (var tier of ["governor", "commander", "captain"]) {
          for (var uk in mockState.guardInfos[tier]) { if (!mockState.guardInfos[tier][uk].f) mockState.guardInfos[tier][uk].f = fallbackFace; }
        }
        var param = liveReport
          ? liveReport.buildParam({ state: mockState }, opts, fallbackFace)
          : null;
        if (!param) return res.status(500).json({ ok: false, error: "直播报告模块未初始化" });
        var { generateLiveReport } = require("./report-generator");
        base64 = await generateLiveReport(param, opts);
      }
      var buf = Buffer.from(base64, "base64");
      res.set("Content-Type", "image/png");
      res.set("Cache-Control", "no-store");
      res.send(buf);
    } catch (e) {
      safeError(res, e);
    }
  });

  // ===== 图片代理（修复 SSRF + DNS rebinding） =====
  apiRouter.get("/proxy-image", async function (req, res) {
    var imageUrl = req.query.url;
    if (!imageUrl || typeof imageUrl !== "string") {
      return res.status(400).send("missing url");
    }

    var parsed;
    try {
      parsed = new URL(imageUrl);
    } catch (e) {
      return res.status(400).send("invalid url");
    }

    // 只允许 https 协议
    if (parsed.protocol !== "https:") {
      return res.status(403).send("protocol not allowed");
    }
    // 拒绝包含 userinfo 的 URL
    if (parsed.username || parsed.password) {
      return res.status(403).send("userinfo not allowed");
    }

    var hostname = parsed.hostname.toLowerCase();
    var allowed = false;
    for (var i = 0; i < BILI_DOMAINS.length; i++) {
      if (hostname === BILI_DOMAINS[i] || hostname.endsWith("." + BILI_DOMAINS[i])) {
        allowed = true;
        break;
      }
    }
    if (!allowed) {
      return res.status(403).send("domain not allowed");
    }
    // 拒绝 IP 地址形式（IPv4 和 IPv6）
    if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname)) {
      return res.status(403).send("ip not allowed");
    }
    if (hostname.startsWith("[") || hostname.includes(":")) {
      return res.status(403).send("ip not allowed");
    }

    // DNS 预检：确认 hostname 解析到公网 IPv4（防向内网发起请求）
    var safe = await resolveAndCheckHost(hostname);
    if (!safe) {
      return res.status(403).send("host resolves to internal address");
    }

    // 目标为硬编码 B站 CDN 白名单域名（攻击者无法控制其 DNS），
    // 交由 Node 自动进行 DNS+TLS 建立连接（多边缘 IP 场景下最可靠）。
    var proxyReq = https.get(parsed, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        "Referer": "https://live.bilibili.com/"
      },
      timeout: 10000,
      agent: _proxyAgent
    }, function (upstream) {
      if (upstream.statusCode !== 200) {
        res.status(upstream.statusCode).send("upstream error");
        upstream.resume();
        return;
      }
      // 限制代理响应大小 5MB
      var totalBytes = 0;
      var limited = false;
      res.set("Content-Type", upstream.headers["content-type"] || "image/jpeg");
      res.set("Cache-Control", "public, max-age=3600");
      upstream.on("data", function (chunk) {
        if (limited) return;
        totalBytes += chunk.length;
        if (totalBytes > 5 * 1024 * 1024) {
          limited = true;
          proxyReq.destroy();
          if (!res.headersSent) res.status(413).send("response too large");
          else res.end(); // headers 已发出：立即结束响应，避免客户端挂起等待
          return;
        }
        res.write(chunk);
      });
      upstream.on("end", function () {
        res.end();
      });
      upstream.on("error", function () {
        if (!res.headersSent) res.status(502).set("Cache-Control", "no-store").type("text").send("upstream error");
        else res.destroy();
      });
    });

    proxyReq.on("error", function () {
      if (!res.headersSent) res.status(502).send("proxy error");
      else res.end();
    });
    proxyReq.on("timeout", function () {
      proxyReq.destroy();
      if (!res.headersSent) res.status(504).send("proxy timeout");
    });
  });

  // 挂载 API 路由
  app.use("/api", apiRouter);

  return { app: app, port: port, biliAuth: biliAuth };
}

module.exports = { createWebApp: createWebApp };
