"use strict";

/**
 * AI托管事件处理模块
 * 接收 OneBot 服务 上报的 OneBot 11 事件，当发通知的 QQ 群里：
 *  - 有人 @ 机器人    -> 预设回复 -> Workers AI -> 兜底回复
 *  - 机器人被戳一戳    -> 回复 aiPokeReply
 * 开关与回复内容均可针对每个监听对象单独设置（room.settings），
 * 未单独设置时跟随全局配置。@回复 与 戳一戳 各自有冷却时间，防止刷屏。
 */

const { isDeepStrictEqual } = require("node:util");
const { withConfigLock, roomSetting, DEFAULT_AI_LIVE_STATUS_TEMPLATE, DEFAULT_AI_DYNAMIC_TEMPLATE, DEFAULT_TODAY_MEAL_TEMPLATE, DEFAULT_TODAY_DRINK_TEMPLATE } = require("./config");
const { bindingKey } = require("./room-match");
const { getAiReply, getAiImageContent, AI_FALLBACK_REPLY } = require("./ai");
const { getCachedRoomInfo, getCachedRoomInfoByUid, resolveUidByRoomId } = require("./bilibili");
const { getStreamerName, resolveStreamerName } = require("./streamer-name");
const { MEALS, getTodayMealType, getTodayMealReply } = require("./today-meals");
const { isSpecialMealAccount, getSpecialMealChoices, SPECIAL_REPLY_TEMPLATE } = require("./special-today-meals");
const { DRINKS, isTodayDrinkCommand, getTodayDrinkReply } = require("./today-drinks");
const { qqId, messageId, senderIdentity, messageText, buildUserContent, createConversationStore } = require("./ai-conversation");
const { createModerator } = require("./moderation");
const { isRoomAdmin, parseAdminCommand } = require("./admin-commands");
const { allowedQQText, allowedQQImage, dynamicPreviewBody } = require("./qq-content");
const { getForwardOpts, originalContent, originalText } = require("./dynamic-content");

function normalizeText(value) {
  return String(value || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s，。！？、,.!?~～]/g, "");
}

function getAtMessageText(message) {
  if (!Array.isArray(message)) return "";
  var text = "";
  for (var i = 0; i < message.length; i++) {
    var seg = message[i];
    if (seg && seg.type === "text" && seg.data && typeof seg.data.text === "string") {
      text += seg.data.text;
    }
  }
  return text.trim();
}

function getRuleReplies(rule) {
  if (!rule || typeof rule !== "object") return [];
  if (Array.isArray(rule.replies)) {
    return rule.replies.filter(function (reply) {
      return typeof reply === "string" && reply.trim();
    });
  }
  // 兼容尚未保存为新版格式的旧配置。
  return typeof rule.reply === "string" && rule.reply.trim() ? [rule.reply] : [];
}

function matchPresetRule(text, rules) {
  var normalizedText = normalizeText(text);
  if (!normalizedText || !Array.isArray(rules)) return null;
  for (var i = 0; i < rules.length; i++) {
    var rule = rules[i];
    var replies = getRuleReplies(rule);
    if (!rule || !Array.isArray(rule.keywords) || !replies.length) continue;
    for (var j = 0; j < rule.keywords.length; j++) {
      var keyword = normalizeText(rule.keywords[j]);
      if (!keyword) continue;
      if ((rule.match === "contains" && normalizedText.indexOf(keyword) !== -1) ||
          (rule.match !== "contains" && normalizedText === keyword)) {
        return replies[Math.floor(Math.random() * replies.length)];
      }
    }
  }
  return null;
}

function renderPresetReply(template, config, gid) {
  var roomCount = Array.isArray(config && config.rooms) ? config.rooms.length : 0;
  var status = "机器人运行中，正在监听 " + roomCount + " 个直播间，AI 托管已开启。";
  return String(template || "")
    .replace(/\{\{status\}\}/g, status)
    .replace(/\{\{rooms\}\}/g, String(roomCount))
    .replace(/\{\{groupId\}\}/g, String(gid));
}

// 状态问答走确定的数据接口，而不是让 AI 根据上下文猜测。
function isLiveStatusQuery(text) {
  var normalized = normalizeText(text);
  return normalized.indexOf("开播") !== -1 ||
    normalized.indexOf("在播") !== -1 ||
    normalized.indexOf("下播") !== -1 ||
    normalized.indexOf("直播信息") !== -1 ||
    normalized.indexOf("直播情况") !== -1 ||
    normalized.indexOf("直播详情") !== -1 ||
    normalized.indexOf("直播标题") !== -1 ||
    normalized.indexOf("直播地址") !== -1 ||
    normalized.indexOf("直播状态") !== -1 ||
    normalized.indexOf("直播间状态") !== -1 ||
    normalized.indexOf("正在直播") !== -1 ||
    normalized.indexOf("直播了吗") !== -1 ||
    normalized.indexOf("直播没") !== -1 ||
    normalized.indexOf("直播吗") !== -1 ||
    normalized.indexOf("是否直播") !== -1;
}

function isLatestDynamicQuery(text) {
  var normalized = normalizeText(text);
  return normalized.indexOf("最新动态") !== -1 ||
    normalized.indexOf("最近动态") !== -1 ||
    normalized.indexOf("新动态") !== -1 ||
    normalized.indexOf("有动态") !== -1 ||
    normalized.indexOf("发动态") !== -1 ||
    normalized.indexOf("最近发什么") !== -1 ||
    normalized.indexOf("最近发了什么") !== -1 ||
    normalized.indexOf("最近有没有发") !== -1;
}

// 投稿视频使用和图文动态相同的 B 站动态接口，但要明确识别，避免落入
// AI 自由聊天的兜底回复。这里刻意不使用过于宽泛的“视频”单个关键词，
// 以免普通聊天（例如“视频怎么发”）被误判为状态查询。
function isLatestVideoQuery(text) {
  var normalized = normalizeText(text);
  // 允许“最新的视频投稿”“最近发的视频”等自然语言写法；中间最多容纳
  // 两个连接字，仍要求包含表示时效的词，避免把普通的视频聊天误判为查询。
  return /(?:最新|最近|新).{0,2}(?:视频)?投稿/.test(normalized) ||
    /(?:最新|最近|新).{0,2}视频/.test(normalized) ||
    normalized.indexOf("有没有视频投稿") !== -1 ||
    normalized.indexOf("有无视频投稿") !== -1;
}

function briefText(value, maxLength) {
  var text = String(value || "").replace(/\s+/g, " ").trim();
  if (text.length > maxLength) return text.slice(0, maxLength) + "…";
  return text;
}

function renderStatusQueryTemplate(template, values, fallback) {
  var text = String(template || "").replace(/\{\{([A-Za-z0-9_]+)\}\}/g, function (token, key) {
    if (Object.prototype.hasOwnProperty.call(values, key)) return String(values[key] == null ? "" : values[key]);
    return token;
  }).trim();
  return text || fallback;
}

function replyText(reply) {
  return typeof reply === "string" ? reply : (reply.text || "") + (reply.afterImageText || "");
}

async function getLiveStatusReply(room, config) {
  var info;
  // 有房间号时优先使用房间接口；它能正确区分未开播、直播和轮播。
  if (room.roomId) {
    info = await getCachedRoomInfo.fresh(room.roomId);
    if (room.uid && info.uid && String(info.uid) !== String(room.uid)) {
      info = await getCachedRoomInfoByUid.fresh(room.uid);
    }
  } else if (room.uid) {
    info = await getCachedRoomInfoByUid.fresh(room.uid);
  } else {
    throw new Error("监听对象缺少房间号和主播UID");
  }

  var name = await resolveStreamerName(room, config, info);
  var status = Number(info.liveStatus);
  var uid = String(room.uid || info.uid || "");
  var cached = (config.runtime && config.runtime.status && config.runtime.status[uid]) || {};
  var title = briefText(info.title || cached.title || "", 160);
  var url = info.url || (room.roomId ? "https://live.bilibili.com/" + room.roomId : "");
  var statusText = status === 1 ? "正在直播" : (status === 2 ? "正在轮播（不是实时开播）" : (status === 0 ? "未开播" : "状态暂时无法确认"));
  var template = roomSetting(room, "aiLiveStatusTemplate", config) || DEFAULT_AI_LIVE_STATUS_TEMPLATE;
  var reply = renderStatusQueryTemplate(template, {
    name: name,
    status: statusText,
    title: title,
    url: url,
    roomId: String(room.roomId || info.roomId || "")
  }, name + " 当前" + statusText + (url ? "\n直播间：" + url : ""));

  return reply;
}

async function getLatestContentReply(room, config, dynamicsMonitor, options) {
  options = options || {};
  var methodName = options.methodName || "getLatestDynamic";
  var contentName = options.contentName || "最新动态";
  if (!dynamicsMonitor || typeof dynamicsMonitor[methodName] !== "function") {
    return { text: contentName + "查询暂不可用，请稍后再试。", imageUrl: "" };
  }
  var uid = room.uid ? String(room.uid) : await resolveUidByRoomId(room.roomId);
  if (!uid) return { text: "暂时无法确定该监听对象的主播 UID，无法读取" + contentName + "。", imageUrl: "" };

  var result = await dynamicsMonitor[methodName](uid, config);
  if (!result || !result.dynamic) {
    if (result && result.skipped === "no_cookie") {
      return { text: "暂时无法读取" + contentName + "：管理员尚未配置有效的 B 站 Cookie。", imageUrl: "" };
    }
    return {
      text: getStreamerName(room, config) + " 暂无可展示的" + contentName +
        (result && result.message ? "（" + briefText(result.message, 100) + "）" : "。"),
      imageUrl: ""
    };
  }

  const dynamic = result.dynamic;
  const isDynamicQuery = methodName === "getLatestDynamic";
  const template = roomSetting(room, "aiDynamicTemplate", config) || DEFAULT_AI_DYNAMIC_TEMPLATE;
  const name = isDynamicQuery && template === DEFAULT_AI_DYNAMIC_TEMPLATE
    ? "" : await resolveStreamerName(room, config, { uid });
  const context = { name, isDynamicQuery, contentName };
  const reply = renderContentReply(dynamic, room, config, context);
  if (!isDynamicQuery || dynamic.type !== "DYNAMIC_TYPE_FORWARD") return reply;
  return {
    ...reply,
    // 使用同一条动态重新渲染，既不重复请求 B 站，也不误拦没有引用内容的自定义模板。
    stillAllowed(target, latest) {
      return roomSetting(target, "aiDynamicQueryEnabled", latest) === true &&
        isDeepStrictEqual(reply, renderContentReply(dynamic, target, latest, context));
    }
  };
}

function renderContentReply(dynamic, room, config, { name, isDynamicQuery, contentName }) {
  var typeLabels = {
    DYNAMIC_TYPE_DRAW: "图文动态",
    DYNAMIC_TYPE_WORD: "文字动态",
    DYNAMIC_TYPE_AV: "视频投稿",
    DYNAMIC_TYPE_FORWARD: "转发动态",
    DYNAMIC_TYPE_LIVE: "直播动态",
    DYNAMIC_TYPE_LIVE_RCMD: "直播动态",
    DYNAMIC_TYPE_ARTICLE: "专栏",
    DYNAMIC_TYPE_MUSIC: "音乐动态"
  };
  var summary = isDynamicQuery ? dynamicPreviewBody(dynamic.text) : briefText(dynamic.text, 300);
  const forward = isDynamicQuery && dynamic.type === "DYNAMIC_TYPE_FORWARD";
  const opts = forward && getForwardOpts(room, config);
  const original = forward && originalContent(dynamic, opts);
  if (forward) {
    summary = [opts.text && summary, originalText(original)].filter(Boolean).join("\n\n");
  }
  // 视频标题通常在 text，简介单独位于 desc；两者都给状态模板，信息更完整。
  if (dynamic.type === "DYNAMIC_TYPE_AV") {
    for (const field of new Set([dynamic.title, dynamic.desc])) {
      if (!field || field === dynamic.text) continue;
      const line = isDynamicQuery ? dynamicPreviewBody(field) : briefText(field, 300);
      if (line) summary += (summary ? "\n" : "") + line;
    }
  }
  var link = dynamic.bvid
    ? "https://www.bilibili.com/video/" + dynamic.bvid
    : "https://t.bilibili.com/" + encodeURIComponent(String(dynamic.id || ""));
  var time = briefText(dynamic.time, 80);
  var template = roomSetting(room, "aiDynamicTemplate", config) || DEFAULT_AI_DYNAMIC_TEMPLATE;
  var reply = { imageUrl: original?.pic || (forward && !opts.pic ? "" : dynamic.pic || "") };
  if (isDynamicQuery && template === DEFAULT_AI_DYNAMIC_TEMPLATE) {
    reply.text = [summary || (forward ? "主播转发了动态" : "暂无正文"), time].filter(Boolean).join("\n");
    reply.afterImageText = "\n在 B 站查看：" + link;
  } else {
    var type = typeLabels[dynamic.type] || "动态";
    reply.text = renderStatusQueryTemplate(template, {
      name: name,
      type: type,
      time: time,
      text: summary,
      url: link,
      id: String(dynamic.id || "")
    }, name + " 的最新" + type + (summary ? "\n" + summary : "") + "\n链接：" + link);
  }
  if (!allowedQQText(replyText(reply), roomSetting(room, "moderationBlockedWords", config))) {
    return { text: "查看" + contentName + "\n" + link, imageUrl: original ? "" : reply.imageUrl };
  }
  return reply;
}

function getLatestDynamicReply(room, config, dynamicsMonitor) {
  return getLatestContentReply(room, config, dynamicsMonitor, {
    methodName: "getLatestDynamic",
    contentName: "最新动态"
  });
}

function getLatestVideoReply(room, config, dynamicsMonitor) {
  return getLatestContentReply(room, config, dynamicsMonitor, {
    methodName: "getLatestVideo",
    contentName: "视频投稿"
  });
}

function getMonitoringReply(text, room, config, dynamicsMonitor) {
  var wantsLive = roomSetting(room, "aiStatusQueryEnabled", config) === true && isLiveStatusQuery(text);
  var wantsVideo = isLatestVideoQuery(text);
  // “视频投稿”也是一种动态，但用户明确提到投稿时只回答最新投稿，
  // 不额外混入最新图文动态。
  var wantsDynamic = !wantsVideo && isLatestDynamicQuery(text);
  if (!wantsLive && !wantsDynamic && !wantsVideo) return Promise.resolve(null);

  var tasks = [];
  if (wantsLive) {
    tasks.push(getLiveStatusReply(room, config).catch(function () {
      return { text: "暂时无法获取" + getStreamerName(room, config) + "的直播状态，请稍后再试。", imageUrl: "" };
    }).then(function (reply) {
      return typeof reply === "string" ? { text: reply, imageUrl: "" } : reply;
    }));
  }
  if (wantsDynamic) {
    if (roomSetting(room, "aiDynamicQueryEnabled", config) === true) {
      tasks.push(getLatestDynamicReply(room, config, dynamicsMonitor).catch(function () {
        return { text: "暂时无法获取" + getStreamerName(room, config) + "的最新动态，请稍后再试。", imageUrl: "" };
      }));
    } else {
      tasks.push({ text: "该群未开启最新动态查询。" });
    }
  }
  if (wantsVideo) {
    if (roomSetting(room, "aiVideoQueryEnabled", config) === true) {
      tasks.push(getLatestVideoReply(room, config, dynamicsMonitor).catch(function () {
        return { text: "暂时无法获取" + getStreamerName(room, config) + "的最新视频投稿，请稍后再试。", imageUrl: "" };
      }));
    } else {
      tasks.push({ text: "该群未开启最新投稿查询。" });
    }
  }
  return Promise.all(tasks).then(function (replies) {
    var texts = [];
    var imageUrl = "";
    var afterImageText = "";
    for (var i = 0; i < replies.length; i++) {
      var reply = replies[i] || {};
      if (reply.text) texts.push(reply.text);
      // 一条 OneBot 回复只附带第一张图片；目前一项查询也只有一张首图/封面。
      if (!imageUrl && reply.imageUrl) imageUrl = reply.imageUrl;
      if (reply.afterImageText) afterImageText = reply.afterImageText;
    }
    return { text: texts.join("\n\n"), imageUrl: imageUrl, afterImageText: afterImageText,
      stillAllowed: (target, latest) => replies.every(item => !item.stillAllowed || item.stillAllowed(target, latest)) };
  });
}

function createEventHandler(onebotClient, getConfig, dynamicsMonitor, saveRuntimeConfig, adminCommands) {
  var selfId = null;
  var selfIdPromise = null;
  var conversations = createConversationStore({ statePath: process.env.STREAM_ROBOT_AI_CONTEXT_PERSIST === "0" ? null :
    require("path").join(require("path").dirname(require("./config").CONFIG_PATH), "ai-context.json") });
  var groupQueues = new Map();
  var moderator = createModerator(onebotClient, getAiImageContent);

  // 回复冷却按绑定和指令类型隔离，新绑定不会沿用旧指令的冷却时间。
  var cooldownMap = {};

  // 从一轮中尚未出现的菜品里抽取；清空后才重新洗牌。状态由调用方持久化，
  // 因而重启机器人也不会让同一餐次立即重复。
  function menuSignature(choices) {
    return choices.map(function (item) { return String(item.name || "") + "\u001f" + String(item.art || ""); }).join("\u001e");
  }

  function takeTodayMealIndex(config, gid, mealType, choices, stateClass) {
    choices = Array.isArray(choices) && choices.length ? choices : (MEALS[mealType] || []);
    if (!choices.length) return -1;
    if (!config.runtime || typeof config.runtime !== "object") config.runtime = {};
    if (!config.runtime.todayMeals || typeof config.runtime.todayMeals !== "object") config.runtime.todayMeals = Object.create(null);
    var allStates = config.runtime.todayMeals;
    // 仅特殊账户的键加 ":special" 后缀：特殊账户与普通用户的菜单不同（签名恒不相同），
    // 共用同一个键会让两类账户交替触发时不断重置洗牌、破坏"一轮内不重复"。
    // 普通用户保留原键，旧持久化数据无需迁移。
    var groupKey = String(gid) + (stateClass === "special" ? ":special" : "");
    var groupState = allStates[groupKey];
    if (!groupState || typeof groupState !== "object") {
      groupState = Object.create(null);
      allStates[groupKey] = groupState;
    }
    var signature = menuSignature(choices);
    var savedState = groupState[mealType];
    var remaining = savedState && typeof savedState === "object" && savedState.menuSignature === signature && Array.isArray(savedState.remaining)
      ? savedState.remaining.filter(function (index, position, values) {
      return Number.isInteger(index) && index >= 0 && index < choices.length && values.indexOf(index) === position;
      })
      : [];
    if (!remaining.length) {
      remaining = [];
      for (var i = 0; i < choices.length; i++) remaining.push(i);
      // Fisher–Yates：每轮完整随机排列，每个菜品恰好出现一次。
      for (var j = remaining.length - 1; j > 0; j--) {
        var swapAt = Math.floor(Math.random() * (j + 1));
        var temp = remaining[j]; remaining[j] = remaining[swapAt]; remaining[swapAt] = temp;
      }
    }
    var selected = remaining.shift();
    groupState[mealType] = { menuSignature: signature, remaining: remaining };
    return selected;
  }

  // 饮品和三餐同样保证每群一轮内不重复；菜单改动后由签名自动开启新一轮。
  function takeTodayDrinkIndex(config, gid, choices) {
    choices = Array.isArray(choices) && choices.length ? choices : DRINKS;
    if (!choices.length) return -1;
    if (!config.runtime || typeof config.runtime !== "object") config.runtime = {};
    if (!config.runtime.todayDrinks || typeof config.runtime.todayDrinks !== "object") config.runtime.todayDrinks = Object.create(null);
    var allStates = config.runtime.todayDrinks;
    var groupKey = String(gid);
    var signature = menuSignature(choices);
    var saved = allStates[groupKey];
    var remaining = saved && typeof saved === "object" && saved.menuSignature === signature && Array.isArray(saved.remaining)
      ? saved.remaining.filter(function (index, position, values) { return Number.isInteger(index) && index >= 0 && index < choices.length && values.indexOf(index) === position; })
      : [];
    if (!remaining.length) {
      for (var i = 0; i < choices.length; i++) remaining.push(i);
      for (var j = remaining.length - 1; j > 0; j--) { var swapAt = Math.floor(Math.random() * (j + 1)); var temp = remaining[j]; remaining[j] = remaining[swapAt]; remaining[swapAt] = temp; }
    }
    var selected = remaining.shift();
    allStates[groupKey] = { menuSignature: signature, remaining: remaining };
    return selected;
  }

  async function drawForRoom(expectedBinding, gid, runtimeKey, draw) {
    try {
      return await withConfigLock(async () => {
        const latest = getConfig();
        const current = findRoomByGroup(latest, gid);
        if (!current || bindingKey(current) !== expectedBinding) return null;
        const config = { ...latest, runtime: { ...latest.runtime,
          [runtimeKey]: structuredClone(latest.runtime?.[runtimeKey] || {}) } };
        const index = draw(config);
        if (typeof saveRuntimeConfig === "function") await saveRuntimeConfig(config);
        return index;
      });
    } catch (_) {
      console.warn("[群聊菜单] 抽取进度保存失败");
      return null;
    }
  }

  // 获取机器人自身 QQ 号（懒加载 + 缓存）
  function getSelfId(fresh) {
    if (selfId && !fresh) return Promise.resolve(selfId);
    if (selfIdPromise) return selfIdPromise;
    selfIdPromise = onebotClient.getLoginInfo()
      .then(function (info) {
        selfId = String((info && info.user_id) || "");
        return selfId;
      })
      .catch(function () {
        return "";
      })
      .finally(function () {
        selfIdPromise = null;
      });
    return selfIdPromise;
  }

  // 查找该群对应的监听对象（在 rooms 的 groupId 中；QQ 群唯一，最多一个）
  function findRoomByGroup(config, gid) {
    var rooms = (config && config.rooms) || [];
    for (var i = 0; i < rooms.length; i++) {
      if (String(rooms[i].groupId) === String(gid)) return rooms[i];
    }
    return null;
  }

  // 检查冷却：同一群同一类型在冷却时间内不重复回复
  // 返回 true 表示允许回复（并记录本次时间），false 表示冷却中
  function canReply(expectedBinding, type, cooldownSec) {
    var key = expectedBinding + ":" + type;
    var now = Date.now();
    var cooldownMs = (cooldownSec > 0 ? cooldownSec : 0) * 1000;
    if (cooldownMap[key] && (now - cooldownMap[key]) < cooldownMs) {
      return false;
    }
    cooldownMap[key] = now;
    return true;
  }

  // 定期清理过期的冷却记录（避免 Map 无限增长）。
  // 清理阈值取"10 分钟"与当前配置的各类冷却时间的较大值：固定 10 分钟
  // 会把配置了更长冷却（上限 3600 秒）的记录提前删掉，使长冷却形同虚设。
  var cleaner = setInterval(function () {
    var maxMs = 600000;
    var cfgSnapshot;
    try { cfgSnapshot = getConfig(); } catch (_) { return; }
    if (cfgSnapshot) {
      var candidates = [
        Number(cfgSnapshot.aiCooldownSec),
        Number(cfgSnapshot.todayMealCooldownSec),
        Number(cfgSnapshot.todayDrinkCooldownSec)
      ];
      var roomsArr = Array.isArray(cfgSnapshot.rooms) ? cfgSnapshot.rooms : [];
      for (var ri = 0; ri < roomsArr.length; ri++) {
        var rs = roomsArr[ri] && roomsArr[ri].settings && typeof roomsArr[ri].settings === "object" ? roomsArr[ri].settings : null;
        if (rs) {
          candidates.push(Number(rs.aiCooldownSec), Number(rs.todayMealCooldownSec), Number(rs.todayDrinkCooldownSec));
        }
      }
      for (var ci = 0; ci < candidates.length; ci++) {
        if (Number.isFinite(candidates[ci]) && candidates[ci] > 0) maxMs = Math.max(maxMs, candidates[ci] * 1000);
      }
    }
    var now = Date.now();
    for (var k in cooldownMap) {
      if (!Object.prototype.hasOwnProperty.call(cooldownMap, k)) continue;
      if (now - cooldownMap[k] > maxMs) {
        delete cooldownMap[k];
      }
    }
  }, 600000);
  cleaner.unref && cleaner.unref(); // 不阻止进程退出

  // 发送文本回复；群消息场景可引用触发这次回复的原消息。
  function sendReply(gid, reply, replyMessageId, metadata) {
    var text = typeof reply === "string" ? reply : (reply && typeof reply.text === "string" ? reply.text : "");
    var imageUrl = reply && typeof reply === "object" && typeof reply.imageUrl === "string" ? reply.imageUrl : "";
    var imageFile = reply && typeof reply === "object" && typeof reply.imageFile === "string" ? reply.imageFile : "";
    var imageSummary = reply && typeof reply === "object" && typeof reply.imageSummary === "string" ? reply.imageSummary : "";
    if (!text) return Promise.resolve();
    var segments = [];
    var messageId = String(replyMessageId == null ? "" : replyMessageId).trim();
    // OneBot message_id 为数字；缺失或异常时安全地退回普通文本回复。
    if (/^-?\d{1,20}$/.test(messageId)) {
      segments.push({ type: "reply", data: { id: messageId } });
    }
    segments.push({ type: "text", data: { text: text } });
    // OneBot 的发图字段 file 支持 base64:// 和远程图片地址。
    if (imageFile) {
      segments.push({ type: "image", data: { file: imageFile, summary: imageSummary || "配图" } });
    } else if (imageUrl) {
      segments.push({ type: "image", data: metadata?.source === "monitor-reply" ? { file: imageUrl } : { url: imageUrl } });
    }
    if (reply.afterImageText) segments.push({ type: "text", data: { text: reply.afterImageText } });
    return onebotClient.sendGroupMsg(gid, segments, metadata)
      .then(function (result) {
        if (result?.duplicate) return false;
        if (result && result.message_id != null) conversations.cacheMessage(gid, result.message_id, replyText(reply), true);
        return true;
      })
      .catch(function () {
        console.error("[AI托管] 回复发送失败");
        return false;
      });
  }

  // 处理单条事件
  function processEvent(payload, receivedAt = Date.now(), expectedBinding) {
    try {
      if (!payload || typeof payload !== "object") return Promise.resolve();
      var config = getConfig();
      if (!config) return Promise.resolve();

      var gid = payload.group_id;
      if (!gid) return Promise.resolve();
      if (onebotClient.qqOutbox?.control().paused) return Promise.resolve();
      var occurredAt = Number.isSafeInteger(payload.time) && payload.time > 0 ? payload.time * 1000 : receivedAt;
      // Allow for the upstream event's second precision at the moment of capture.
      var expiresAt = Math.min(occurredAt + 60_000, receivedAt + 45_000);
      if (Date.now() >= expiresAt || occurredAt > receivedAt + 30_000) return Promise.resolve();
      var anchorWithoutMention = false;
      function stillBound() {
        const target = findRoomByGroup(getConfig(), gid);
        return !!target && bindingKey(target) === expectedBinding;
      }
      function replyToEvent(reply, replyId, source = "qq-reply") {
        if (!stillBound()) return Promise.resolve(false);
        var id = messageId(payload.message_id);
        return sendReply(gid, reply, replyId, { source, room, occurredAt, expiresAt, dedupeMs: 120_000,
          allowed: function () {
            var latest = getConfig();
            var target = findRoomByGroup(latest, gid);
            if (!target || bindingKey(target) !== expectedBinding) return false;
            var blockedWords = roomSetting(target, "moderationBlockedWords", latest);
            if (reply.stillAllowed && !reply.stillAllowed(target, latest)) return false;
            if (source === "ai" || source === "monitor-reply") {
              if (!allowedQQText(replyText(reply), blockedWords) ||
                  (reply.imageUrl && !allowedQQImage(reply.imageUrl))) return false;
            }
            var aiEnabled = roomSetting(target, "aiEnabled", latest) === true;
            if (source === "poke") return aiEnabled && target.settings?.aiPokeEnabled === true;
            if (anchorWithoutMention && (!aiEnabled || target.settings?.aiAnchorAutoReply !== true ||
                senderIdentity(payload, roomSetting(target, "aiAnchorQQ", latest)) !== "anchor")) return false;
            if (source === "ai" || source === "qq-reply") return aiEnabled;
            if (source === "meal") return roomSetting(target, "todayMealEnabled", latest) === true;
            if (source === "drink") return roomSetting(target, "todayDrinkEnabled", latest) === true;
            return true;
          },
          eventId: id ? ["reply", id] : payload.time ? ["poke", payload.time, payload.user_id] : undefined });
      }
      // 找到该群对应的监听对象（QQ 群唯一）
      var room = findRoomByGroup(config, gid);
      if (!room) return Promise.resolve();
      expectedBinding ??= bindingKey(room);
      if (bindingKey(room) !== expectedBinding) return Promise.resolve();
      var cooldownSec = roomSetting(room, "aiCooldownSec", config);
      var atReplyText = roomSetting(room, "aiAtReply", config);
      var pokeReplyText = roomSetting(room, "aiPokeReply", config);

      // ===== 戳一戳（独立冷却） =====
      // 仅当"机器人自己被戳"（target_id 为机器人自身QQ号）时才回复，忽略戳别人的事件
      if (payload.post_type === "notice" && payload.notice_type === "notify" &&
          payload.sub_type === "poke") {
        // 戳一戳仍属于 AI 托管功能，状态查询开关不影响它。
        if (roomSetting(room, "aiEnabled", config) !== true || room.settings?.aiPokeEnabled !== true || !pokeReplyText) {
          return Promise.resolve();
        }
        return getSelfId().then(function (sid) {
          if (!sid) return;
          var targetId = String(payload.target_id != null ? payload.target_id : "");
          // 必须有 target_id，且必须是机器人自己，才响应
          if (!targetId || targetId !== sid || !stillBound()) return;
          if (!canReply(expectedBinding, "poke", cooldownSec)) return;
          console.log("[AI托管] 群 " + gid + "：收到戳一戳（用户 " + String(payload.user_id || "?") + "），回复预设文案");
          return replyToEvent(pokeReplyText, undefined, "poke");
        });
      }

      // ===== 群消息 @ 机器人（独立冷却） =====
      if (payload.post_type === "message" && payload.message_type === "group") {
        return getSelfId().then(async function (sid) {
          if (!sid) return;
          if (qqId(payload.user_id) === sid) return;
          var msg = payload.message;
          if (!Array.isArray(msg)) return;
          // Login lookup can outlive a WebUI save. Refresh before any runtime
          // mutation so a synchronous draw cannot write an older permission list.
          config = getConfig();
          room = findRoomByGroup(config, gid);
          if (!room || bindingKey(room) !== expectedBinding) return;
          cooldownSec = roomSetting(room, "aiCooldownSec", config);
          atReplyText = roomSetting(room, "aiAtReply", config);
          var aiEnabled = roomSetting(room, "aiEnabled", config) === true;
          var anchorQQ = roomSetting(room, "aiAnchorQQ", config) || "";
          var identity = senderIdentity(payload, anchorQQ);
          var anchorAuto = aiEnabled && identity === "anchor" && room.settings?.aiAnchorAutoReply === true;
          var quotedSegment = msg.find(function (seg) { return seg && seg.type === "reply"; });
          var quotedCache = quotedSegment && conversations.getMessage(gid, quotedSegment.data && quotedSegment.data.id);
          var atMe = msg.some(function (seg) {
            return seg && seg.type === "at" &&
              (String(seg.data && seg.data.qq) === sid);
          });
          // 普通群聊仅留在短期本地引用缓存，不主动提交给模型。
          if (aiEnabled) conversations.cacheMessage(gid, payload.message_id, messageText(msg), false);
          var replyMessageId = payload.message_id;
          var userText = getAtMessageText(msg);
          var explicitCommand = userText.startsWith("/") && !msg.some(seg => seg?.type !== "text") &&
            (getTodayMealType(userText.slice(1)) || isTodayDrinkCommand(userText.slice(1)));
          if (!atMe && !anchorAuto && !explicitCommand && !(aiEnabled && quotedCache && quotedCache.bot)) return;
          anchorWithoutMention = anchorAuto && !atMe && !explicitCommand && !quotedCache?.bot;
          if (explicitCommand) userText = userText.slice(1);
          if (!atMe && !userText && !quotedSegment) return;

          // “今日三餐”是确定性本地功能，不依赖 AI 托管或外部图库。
          // 仅在有效开关开启时处理；对象设置优先于全局默认值。
          var todayMealType = getTodayMealType(userText);
          if (todayMealType && roomSetting(room, "todayMealEnabled", config) !== true) return;
          // 它使用独立的可配置冷却，避免被普通 @ 回复的默认 60 秒冷却误伤。
          if (todayMealType) {
            var mealCooldownSec = Number(roomSetting(room, "todayMealCooldownSec", config));
            if (!isFinite(mealCooldownSec) || mealCooldownSec < 0) mealCooldownSec = 3;
            mealCooldownSec = Math.min(3600, mealCooldownSec);
            var specialMealAccount = isSpecialMealAccount(payload.user_id);
            var choices;
            var mealTemplate;
            if (specialMealAccount) {
              // These accounts use only their dedicated menu and immutable
              // template. Until that menu is supplied, do not use the default.
              choices = getSpecialMealChoices(payload.user_id, todayMealType);
              if (!choices || !choices.length) return;
              mealTemplate = SPECIAL_REPLY_TEMPLATE;
            } else {
              var menus = roomSetting(room, "todayMealMenus", config);
              choices = menus && Array.isArray(menus[todayMealType]) && menus[todayMealType].length
                ? menus[todayMealType]
                : MEALS[todayMealType];
              mealTemplate = roomSetting(room, "todayMealTemplate", config) || DEFAULT_TODAY_MEAL_TEMPLATE;
            }
            if (!canReply(expectedBinding, "today-meals", mealCooldownSec)) return;
            var mealIndex = await drawForRoom(expectedBinding, gid, "todayMeals", current =>
              takeTodayMealIndex(current, gid, todayMealType, choices, specialMealAccount ? "special" : ""));
            if (mealIndex === null) return;
            var todayMealReply = getTodayMealReply(userText, null, mealTemplate, mealIndex, choices,
              specialMealAccount ? "unappetizing" : "");
            console.log("[今日三餐] 群 " + gid + "：用户 " + String(payload.user_id || "?") + " 触发「" +
              todayMealReply.mealType + "」，抽中 " + todayMealReply.mealName);
            return replyToEvent(todayMealReply, replyMessageId, "meal");
          }
          // “今日饮品”同样是本地确定性功能，不依赖 AI 托管；仅响应规定的三个命令。
          if (isTodayDrinkCommand(userText)) {
            if (roomSetting(room, "todayDrinkEnabled", config) !== true) return;
            var drinkCooldownSec = Number(roomSetting(room, "todayDrinkCooldownSec", config));
            if (!isFinite(drinkCooldownSec) || drinkCooldownSec < 0) drinkCooldownSec = 3;
            drinkCooldownSec = Math.min(3600, drinkCooldownSec);
            if (!canReply(expectedBinding, "today-drinks", drinkCooldownSec)) return;
            var drinkMenus = roomSetting(room, "todayDrinkMenus", config);
            var drinkChoices = Array.isArray(drinkMenus) && drinkMenus.length ? drinkMenus : DRINKS;
            var drinkIndex = await drawForRoom(expectedBinding, gid, "todayDrinks", current =>
              takeTodayDrinkIndex(current, gid, drinkChoices));
            if (drinkIndex === null) return;
            var todayDrinkReply = getTodayDrinkReply(userText, null, roomSetting(room, "todayDrinkTemplate", config) || DEFAULT_TODAY_DRINK_TEMPLATE, drinkIndex, drinkChoices);
            console.log("[今日饮品] 群 " + gid + "：用户 " + String(payload.user_id || "?") + " 触发饮品抽取，抽中 " + todayDrinkReply.drinkName);
            return replyToEvent(todayDrinkReply, replyMessageId, "drink");
          }
          // 主播使用独立冷却，普通成员不能占用主播的回复机会；共用同群队列防并发乱序。
          var replyCooldown = anchorAuto && !atMe ? Math.max(5, Number(cooldownSec) || 0) : cooldownSec;
          if (!canReply(expectedBinding, identity === "anchor" ? "anchor:" + qqId(payload.user_id) : "at", replyCooldown)) return;

          // 状态查询是独立功能：即使 AI 托管关闭，也允许通过 @ 机器人获取实时数据。
          // 直播状态、最新动态和视频投稿必须由实时数据回答，不能交由 AI 猜测。
          return getMonitoringReply(userText, room, config, dynamicsMonitor).then(function (monitoringReply) {
            if (monitoringReply) {
              if (!allowedQQText(replyText(monitoringReply), roomSetting(room, "moderationBlockedWords", config))) {
                if (atMe || quotedCache?.bot) return replyToEvent("查询结果含有该群限制发送的内容。", replyMessageId, "monitor-reply");
                return;
              }
              if (monitoringReply.imageUrl && !allowedQQImage(monitoringReply.imageUrl)) {
                monitoringReply = { ...monitoringReply, imageUrl: "" };
              }
              return replyToEvent(monitoringReply, replyMessageId, "monitor-reply");
            }

            // 其余 @ 回复、预设规则和自由聊天仍受 AI 托管开关控制。
            if (roomSetting(room, "aiEnabled", config) !== true) return;

            // 只有 @ 而没有文字时，保留原有的自定义欢迎语。
            if (!userText && !quotedSegment) {
              console.log("[AI托管] 群 " + gid + "：用户 " + String(payload.user_id || "?") + " @了机器人，回复欢迎语");
              return replyToEvent(atReplyText, replyMessageId);
            }

            // 第一层：可编辑的预设规则直接回复，不消耗 AI 额度。
            var presetReply = matchPresetRule(userText, roomSetting(room, "aiRules", config));
            var providerConfig = room.settings && room.settings.aiProviderConfig;
            var rolePrompt = roomSetting(room, "aiRolePrompt", config);
            var sessionKey = qqId(payload.user_id) && payload.sub_type !== "anonymous" ? String(gid) + ":" + qqId(payload.user_id) : "";
            var fingerprint = conversations.fingerprint([room.uid, room.roomId, rolePrompt, anchorQQ, identity, providerConfig || config.aiProviderConfig]);
            return conversations.quote(gid, msg, onebotClient).then(function (quotedMessage) {
              if (!stillBound()) return;
              var context = {
                aiProviderConfig: providerConfig,
                rolePrompt: rolePrompt,
                anchorQQ: anchorQQ,
                senderIdentity: identity,
                quotedMessage: quotedMessage,
                history: conversations.history(sessionKey, fingerprint)
              };
              // 第二层：使用当前对象的独立 API；未配置时跟随全局。
              var replyPromise = presetReply
                ? Promise.resolve(renderPresetReply(presetReply, config, gid))
                : getAiReply(userText || "请结合引用内容自然回复。", context);
              return replyPromise.then(async function (reply) {
                console.log("[AI托管] 群 " + gid + "：用户 " + String(payload.user_id || "?") +
                  " 已完成" + (presetReply ? "预设" : "AI") + "回复");
                var latest = getConfig();
                var target = findRoomByGroup(latest, gid);
                if (!target || bindingKey(target) !== expectedBinding || roomSetting(target, "aiEnabled", latest) !== true) return;
                if (!allowedQQText(reply, roomSetting(target, "moderationBlockedWords", latest))) {
                  if (atMe || quotedCache?.bot) return replyToEvent(AI_FALLBACK_REPLY, replyMessageId, "ai");
                  return;
                }
                var sent = await replyToEvent(reply, replyMessageId, "ai");
                if (sent) conversations.remember(sessionKey, fingerprint, buildUserContent(userText || "请结合引用内容自然回复。", quotedMessage), reply);
              });
            }).catch(function (err) {
              // 第三层：未配置、超时、额度耗尽、服务异常均使用同一兜底文案。
              console.error("[AI托管] 大模型不可用");
              // 免 @ 的自主回复失败时保持安静，避免服务故障刷屏。
              if (atMe || (quotedCache && quotedCache.bot)) return replyToEvent(AI_FALLBACK_REPLY, replyMessageId, "ai");
            });
          });
        });
      }
    } catch (e) {
      console.error("[AI托管] 事件处理异常");
    }
    return Promise.resolve();
  }

  function enqueueReply(payload, receivedAt, expectedBinding) {
    var key = String(payload.group_id);
    var queue = groupQueues.get(key) || { tail: Promise.resolve(), count: 0 };
    if (queue.count >= 20) return Promise.resolve();
    queue.count++;
    groupQueues.set(key, queue);
    var task = queue.tail.then(function () { return processEvent(payload, receivedAt, expectedBinding); });
    queue.tail = task.catch(function () {}).finally(function () {
      queue.count--;
      if (!queue.count && groupQueues.get(key) === queue) groupQueues.delete(key);
    });
    return task;
  }

  async function handle(payload, authenticated) {
    var receivedAt = Date.now();
    if (!payload || payload.post_type !== "message" || payload.message_type !== "group") return processEvent(payload, receivedAt);
    var config = getConfig();
    var room = findRoomByGroup(config, payload.group_id);
    if (!room) return;
    // 在第一次异步等待前记住绑定，避免队列中的旧指令落到改绑后的对象。
    const expectedBinding = bindingKey(room);
    var command = adminCommands && room.settings?.adminModeEnabled === true && parseAdminCommand(payload.message);
    var reserved = false;
    if (command && payload.message.some(function (segment) { return segment.type === "at"; })) {
      var reportedId = qqId(payload.self_id);
      var verifyLogin = authenticated === true && config.adminCommandsEnabled !== false && !!reportedId &&
        isRoomAdmin(room, qqId(payload.user_id)) && payload.message.some(function (segment) {
          return segment.type === "at" && qqId(segment.data?.qq) === reportedId;
        });
      var sid = await getSelfId(verifyLogin);
      config = getConfig();
      room = findRoomByGroup(config, payload.group_id);
      if (!room || bindingKey(room) !== expectedBinding) return;
      reserved = room.settings?.adminModeEnabled === true && !!sid && payload.message.some(function (segment) {
        return segment.type === "at" && qqId(segment.data?.qq) === sid;
      });
      var uniqueGroup = reserved && !config.rooms.some(function (other) {
        return other !== room && String(other.groupId) === String(room.groupId);
      });
      if (uniqueGroup && verifyLogin && await adminCommands.handle({ payload: payload, command: command,
        selfId: sid, config: config, room: room, authenticated: true })) return;
    }
    if (conversations.duplicate(payload.group_id, payload.message_id)) return Promise.resolve();
    if (roomSetting(room, "moderationEnabled", config) !== true) {
      if (!reserved) return enqueueReply(payload, receivedAt, expectedBinding);
      return;
    }
    // 群管理在 AI 的串行队列之外执行，慢速模型回复或队列满不会延误文字撤回。
    return getSelfId().then(function (sid) {
      if (!sid || qqId(payload.user_id) === sid) return;
      config = getConfig();
      room = findRoomByGroup(config, payload.group_id);
      if (!room || bindingKey(room) !== expectedBinding) return;
      if (roomSetting(room, "moderationEnabled", config) !== true) {
        if (!reserved) return enqueueReply(payload, receivedAt, expectedBinding);
        return;
      }
      var settings = {};
      ["moderationEnabled", "moderationOcrEnabled", "moderationOcrMinConfidence", "moderationAiFallbackEnabled", "moderationBlockedWords", "moderationWarningTemplate", "moderationWarningCooldownSec"].forEach(function (key) {
        settings[key] = roomSetting(room, key, config);
      });
      settings.aiProviderConfig = room.settings && room.settings.aiProviderConfig;
      settings.globalAiProviderConfig = config.aiProviderConfig;
      function canModerate() {
        const latest = getConfig();
        const target = findRoomByGroup(latest, payload.group_id);
        return !!target && bindingKey(target) === expectedBinding && roomSetting(target, "moderationEnabled", latest) === true;
      }
      return moderator.check(payload, settings, canModerate).then(function (handled) {
        if (!handled && !reserved) return enqueueReply(payload, receivedAt, expectedBinding);
      });
    });
  }

  return { handle: handle };
}

module.exports = {
  createEventHandler: createEventHandler,
  matchPresetRule: matchPresetRule
};
