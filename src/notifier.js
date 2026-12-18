"use strict";

const { getBatchRoomInfo, getBatchStatusByUids, resolveUidByRoomId, isBiliUrl } = require("./bilibili");
const { loadConfig, saveConfig, roomSetting, withConfigLock, DEFAULT_MESSAGE_TEMPLATE, DEFAULT_OFFLINE_TEMPLATE,
  CHECK_INTERVAL_MIN, CHECK_INTERVAL_MAX } = require("./config");

const { getStreamerName } = require("./streamer-name");
const { bindingKey } = require("./room-match");

// 通知发送速率限制：同一监听对象（UID+群）最少间隔 30 秒发送一次通知
var _lastNotifyTime = {};
var NOTIFY_COOLDOWN_MS = 30000;

// B站 get_info 的 live_time 为北京时间且无时区标记（"YYYY-MM-DD HH:mm:ss"）。
// 显式按 UTC+8 解析：直接 new Date 会按服务器本地时区解析，
// 部署在非东八区机器（如 UTC 容器）时直播时长会偏差数小时。
function parseBiliLiveTime(liveTimeStr) {
  var str = String(liveTimeStr || "").trim();
  if (/^0+$/.test(str) || str.startsWith("0000-")) return NaN;
  var m = /^(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/.exec(str);
  if (m) {
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), m[6] ? Number(m[6]) : 0) - 8 * 3600 * 1000;
  }
  // 兜底：纯数字按 Unix 秒处理；其余沿用旧的宽松解析
  if (/^\d{9,12}$/.test(str)) return Number(str) * 1000;
  return new Date(str.replace(/-/g, "/")).getTime();
}

function formatDuration(liveTimeStr) {
  if (!liveTimeStr || typeof liveTimeStr !== "string") {
    return "未知";
  }
  try {
    var start = parseBiliLiveTime(liveTimeStr);
    if (isNaN(start)) return "未知";
    var diff = Date.now() - start;
    if (diff < 0) diff = 0;
    var totalMinutes = Math.floor(diff / 60000);
    var hours = Math.floor(totalMinutes / 60);
    var minutes = totalMinutes % 60;
    if (hours > 0) {
      return hours + "小时" + minutes + "分钟";
    } else {
      return minutes + "分钟";
    }
  } catch (e) {
    return "未知";
  }
}

function buildMessageFromTemplate(template, vars, atAll) {
  var message = [];

  if (atAll) {
    message.push({ type: "at", data: { qq: "all" } });
  }

  var title = String(vars.title || "");
  var url = String(vars.url || "");
  var roomId = String(vars.roomId || "");
  var name = String(vars.name || "");
  var cover = String(vars.cover || "");
  var duration = String(vars.duration || "");

  const values = { title, url, roomId, name, roomName: name, cover, duration };
  function replaceText(str) {
    return str.replace(/\{\{(title|url|roomId|name|roomName|cover|duration)\}\}/g, (_, key) => values[key]);
  }

  var imageMarker = "{{cover:image}}";
  var parts = template.split(imageMarker);

  for (var i = 0; i < parts.length; i++) {
    var textPart = replaceText(parts[i]);
    if (textPart.length > 0) {
      message.push({ type: "text", data: { text: textPart } });
    }
    // 校验封面 URL 属于 B站域名后才插入 image 消息段
    if (i < parts.length - 1 && cover && isBiliUrl(cover)) {
      message.push({ type: "image", data: { url: cover } });
    }
  }

  return message;
}

function buildLiveMessage(roomInfo, atAll, template) {
  var tpl = template;
  if (!tpl) {
    try {
      var config = loadConfig();
      tpl = config.messageTemplate || DEFAULT_MESSAGE_TEMPLATE;
    } catch (e) {
      console.warn("[Notifier] 无法读取配置，使用默认模板");
      tpl = DEFAULT_MESSAGE_TEMPLATE;
    }
  }
  return buildMessageFromTemplate(tpl, {
    title: roomInfo.title,
    url: roomInfo.url,
    roomId: roomInfo.roomId || "",
    cover: roomInfo.cover,
    name: getStreamerName(null, null, roomInfo)
  }, atAll);
}

/**
 * 检查通知冷却期，防止短时间内重复发送
 */
function canNotify(roomKey, type) {
  var key = roomKey + ":" + type;
  var now = Date.now();
  if (_lastNotifyTime[key] && (now - _lastNotifyTime[key]) < NOTIFY_COOLDOWN_MS) {
    return false;
  }
  _lastNotifyTime[key] = now;
  return true;
}

function liveNoticeSession(previous, info, observedAt, live) {
  if (!live) return previous.sessionStartedAt || parseBiliLiveTime(previous.liveTime);
  return (previous.liveStatus === 1 && (previous.sessionStartedAt || parseBiliLiveTime(previous.liveTime))) ||
    previous.pendingSessionStart || parseBiliLiveTime(info.liveTime) || observedAt;
}

function liveDeliveryState(status, key, type, session) {
  const record = status.__liveDeliveries?.[key]?.[type];
  return record?.session === session ? record.outcome : undefined;
}

function recordLiveDelivery(status, key, type, session, outcome) {
  if (!Number.isFinite(session) || session <= 0) return;
  const deliveries = status.__liveDeliveries || {};
  const group = deliveries[key] || {};
  if (group[type]?.session > session || group[type]?.session === session && group[type].outcome === "sent") return;
  status.__liveDeliveries = { ...deliveries, [key]: { ...group, [type]: { session, outcome } } };
}

/**
 * 直播状态轮询（按主播 UID 查询，每对象独立设置）
 * 直播信息（标题/封面/时长等）以 UID 为键存储到 config.runtime.status；
 * 通知状态（liveNotified）按 "UID@群号" 独立存储（runtime.status.__notified），
 * 使同一主播被多个群监听时，每个群都能独立收到开播/下播通知。
 *
 * 同一个引擎的定时和手动检查共享一轮观测，避免并发请求绕过连续两轮防抖。
 * 网络采样不持有配置锁。投递与写回在锁内重新读取最新配置。
 */
const runningChecks = new Map();
function checkLiveStatus(onebotClient, overrideConfig, canContinue = () => true) {
  if (overrideConfig) return sampleLiveStatus(onebotClient, overrideConfig, canContinue);
  const current = runningChecks.get(onebotClient);
  if (current && !current.cancelled) {
    current.callers.add(canContinue);
    return current.promise;
  }
  const round = { callers: new Set([canContinue]) };
  function active() {
    for (const caller of round.callers) if (caller()) return true;
    round.cancelled = true;
    return false;
  }
  round.promise = sampleLiveStatus(onebotClient, undefined, active).finally(() => {
    if (runningChecks.get(onebotClient) === round) runningChecks.delete(onebotClient);
  });
  runningChecks.set(onebotClient, round);
  return round.promise;
}

function skipLiveCheck(skipped) {
  return { checked: 0, notified: 0, errors: 0, skipped };
}

async function sampleLiveStatus(onebotClient, overrideConfig, canContinue) {
  const config = overrideConfig || await withConfigLock(loadConfig);
  if (!canContinue()) return skipLiveCheck("cancelled");
  if (!config.enabled) return skipLiveCheck("disabled");
  if (!config.rooms?.length) return skipLiveCheck("no_rooms");
  const bindings = new Set(config.rooms.map(bindingKey));
  const sample = await collectLiveStatus(config.rooms, canContinue);
  if (!sample || !canContinue()) return skipLiveCheck("cancelled");
  return withConfigLock(() => {
    if (!canContinue()) return skipLiveCheck("cancelled");
    const latest = overrideConfig || loadConfig();
    if (!latest.enabled) return skipLiveCheck("disabled");
    const rooms = latest.rooms.filter(room => bindings.has(bindingKey(room)));
    if (!rooms.length) return skipLiveCheck("no_rooms");
    return applyLiveStatus(onebotClient, latest, rooms, sample, canContinue, !overrideConfig);
  });
}

async function applyLiveStatus(onebotClient, config, rooms, sample, canContinue, persist) {
  const { roomInfos, infos, legacyUidMap } = sample;
  var configuredInterval = Number(config.checkInterval || process.env.CHECK_INTERVAL);
  var pollInterval = configuredInterval >= CHECK_INTERVAL_MIN && configuredInterval <= CHECK_INTERVAL_MAX
    ? configuredInterval : 30_000;
  var deliveryWindow = Math.max(120_000, pollInterval + 60_000);

  // 使用无原型对象作为 status，防止原型污染
  var status = Object.create(null);
  // 从配置中拷贝安全的 status 数据
  var rawStatus = config.runtime.status || {};
  for (var rk in rawStatus) {
    if (Object.prototype.hasOwnProperty.call(rawStatus, rk)) {
      status[rk] = rawStatus[rk];
    }
  }
  function legacyRoomStatus(roomId, uid) {
    if (!roomId || String(roomId) === uid) return null;
    var record = status[String(roomId)];
    return record && (!record.uid || String(record.uid) === uid) ? record : null;
  }

  // ===== 一次性迁移旧版本的通知状态 =====
  // 旧版本把 liveNotified 存在 status[uid] 里（同 UID 多群会互相阻塞），
  // 这里在进入主循环前，把每个群的旧标记搬到 __notified[uid@群]，
  // 避免主循环中先处理的群覆盖共享 status[uid] 导致后续群迁移失败。
  for (const mroom of rooms) {
    if (!mroom.uid) continue;
    const muid = String(mroom.uid);
    const oldSt = status[muid] || legacyRoomStatus(mroom.roomId, muid);
    if (oldSt?.liveNotified) {
      if (!status.__notified || typeof status.__notified !== "object") {
        status.__notified = Object.create(null);
      }
      const mnk = muid + "@" + String(mroom.groupId || "");
      if (status.__notified[mnk] === undefined) {
        status.__notified[mnk] = true;
      }
    }
  }

  var notified = 0;
  var errors = 0;
  var liveEnded = [];
  var checkedAt = Date.now();
  var checks = Object.create(null);
  function recordLiveCheck(room, failed, liveStatus) {
    if (!room.groupId) return;
    var group = String(room.groupId);
    var uid = String(room.uid || "");
    var roomId = String(room.roomId || "");
    var previous = status.__checks?.[group];
    if (previous?.uid !== uid || previous?.roomId !== roomId) previous = null;
    checks[group] = {
      uid: uid, roomId: roomId, liveCheckFailed: failed,
      liveCheckedAt: failed ? previous?.liveCheckedAt || 0 : checkedAt,
      liveStatus: failed ? previous?.liveStatus : liveStatus
    };
  }
  // 每个 UID 每轮只有一次观测；所有群共享防抖结果和上一轮快照。
  var observations = new Map();

  // 全局通知速率限制：每轮最多发送 5 条
  var globalSendCount = 0;
  var MAX_SENDS_PER_CYCLE = 5;

  for (var ri2 = 0; ri2 < rooms.length && canContinue(); ri2++) {
    var room = rooms[ri2];
    var uid = room.uid ? String(room.uid) : (legacyUidMap[String(room.roomId)] || null);
    if (!uid) {
      recordLiveCheck(room, true);
      errors++;
      continue;
    }
    // 旧配置迁移：补上 uid 并持久化
    if (!room.uid) {
      room.uid = uid;
    }

    var key = uid;
    // 防止 prototype pollution：拒绝危险键
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      errors++;
      continue;
    }
    var roomInfo = room.roomId
      ? roomInfos.get(String(room.roomId))
      : infos.get(key);
    // 兼容：旧 status 以房间号存储，读取时顺带迁移

    if (!roomInfo || roomInfo.error || (roomInfo.uid && String(roomInfo.uid) !== uid)) {
      recordLiveCheck(room, true);
      errors++;
      continue;
    }
    // 旧记录缺少房间号时自动补全；下轮起即可使用能识别轮播状态的房间接口。
    if (!room.roomId && roomInfo.roomId) {
      room.roomId = String(roomInfo.roomId);
    }
    var legacy = legacyRoomStatus(room.roomId, key);
    var reportedLiveStatus = Number(roomInfo.liveStatus);
    recordLiveCheck(room, false, [0, 1, 2].includes(reportedLiveStatus) ? reportedLiveStatus : undefined);

    // ===== 每对象个性化设置（缺省跟随全局） =====
    var atAllLive = room.settings?.atAllLive === true;
    var atAllOffline = room.settings?.atAllOffline === true;
    var liveNotify = roomSetting(room, "liveNotify", config) !== false;
    var offlineNotify = roomSetting(room, "offlineNotify", config) === true;
    var liveTemplate = roomSetting(room, "messageTemplate", config) || DEFAULT_MESSAGE_TEMPLATE;
    var offlineTemplate = roomSetting(room, "offlineTemplate", config) || DEFAULT_OFFLINE_TEMPLATE;

    // ===== 状态防抖：B站 API 偶发返回错误的 liveStatus（短暂归0又恢复），
    // 会导致"下播→开播"误判、重复通知。
    // 维护一个"有效状态"(liveStatus 字段)，仅当连续两次观察到与有效状态
    // 不同的真实状态时，才切换有效状态。首次运行（无历史）直接采信真实状态。 =====
    var observation = observations.get(key);
    if (!observation) {
      var previous = status[key] || legacy;
      if (previous?.liveStatus !== 0 && previous?.liveStatus !== 1) previous = null;
      var previousLive = !!previous && previous.liveStatus === 1;
      var realLive = roomInfo.liveStatus === 1;
      var pending = !!previous && realLive !== previousLive && previous._pendingLive !== realLive;
      observation = {
        previous: previous || {},
        isLive: pending ? previousLive : realLive,
        pendingLive: pending ? realLive : undefined,
        observedAt: previous?._pendingLive === realLive && previous._pendingLiveAt || Date.now(),
        confirmedAt: Date.now()
      };
      observations.set(key, observation);
    }
    var prevStatus = observation.previous;
    var isLive = observation.isLive;

    // 通知状态容器：按 UID+群 独立记录（同 UID 多群可各自通知）
    if (!status.__notified || typeof status.__notified !== "object") {
      status.__notified = Object.create(null);
    }
    var notifiedMap = status.__notified;
    var notifyKey = key + "@" + String(room.groupId || "");
    // liveNotified: 该群本轮开播是否已处理（通知已发送或被设置关闭；持久化到 runtime.status.__notified）
    // 兼容旧数据：旧版本把 liveNotified 存在 status[uid] 里，迁移到 __notified
    var liveNotified = !!notifiedMap[notifyKey];
    if (notifiedMap[notifyKey] === undefined && prevStatus.liveNotified) {
      liveNotified = true;
    }
    if (isLive && prevStatus.liveStatus === 0) liveNotified = false;

    // 消息中的房间号：优先当前真实房间号，其次缓存/旧值
    var roomIdForMsg = roomInfo.roomId || prevStatus.roomId || room.roomId || "";
    var urlForMsg = roomIdForMsg ? "https://live.bilibili.com/" + roomIdForMsg : roomInfo.url;
    var previousSession = status[key]?.pendingSessionStart
      ? { ...prevStatus, pendingSessionStart: status[key].pendingSessionStart } : prevStatus;
    var sessionKey = liveNoticeSession(previousSession, roomInfo, observation.observedAt, isLive);
    var liveObservedAt = prevStatus.liveStatus === 1 && prevStatus.liveObservedAt || observation.observedAt;
    var offlineObservedAt = prevStatus.offlineObservedAt || observation.observedAt;
    var liveConfirmedAt = prevStatus.liveStatus === 1 && prevStatus.liveConfirmedAt || observation.confirmedAt;
    var offlineConfirmedAt = prevStatus.liveStatus === 0 && prevStatus.offlineConfirmedAt || observation.confirmedAt;
    var liveDeadline = liveConfirmedAt + deliveryWindow;
    var offlineDeadline = offlineConfirmedAt + deliveryWindow;
    if (isLive && liveDeliveryState(status, notifyKey, "live", sessionKey)) liveNotified = true;
    if (isLive && liveNotified && prevStatus.liveStatus === 1 && !prevStatus.liveNoticeTracked) {
      if (!status.__legacyLive || typeof status.__legacyLive !== "object") status.__legacyLive = Object.create(null);
      status.__legacyLive[notifyKey] = sessionKey;
    } else if (!isLive && status.__legacyLive) {
      delete status.__legacyLive[notifyKey];
    }

    // ===== 开播检测（通知开启时只发一次；关闭时仍记录本轮状态） =====
    if (isLive && !liveNotified) {
      if (!liveNotify || !room.groupId || !onebotClient || Date.now() >= liveDeadline) {
        // 关闭开播通知时仍记录本轮开播，避免中途重新开启后补发，也保留下播检测；
        // 无群可发/无发送客户端时同样仅记录（无处发送，不能反复重试）。
        liveNotified = true;
      } else if (globalSendCount < MAX_SENDS_PER_CYCLE && canNotify(notifyKey, "live")) {
        var liveMsg = buildMessageFromTemplate(liveTemplate, {
          title: roomInfo.title,
          url: urlForMsg,
          roomId: roomIdForMsg,
          cover: roomInfo.cover,
          name: getStreamerName(room, config, roomInfo)
        }, atAllLive);

        if (persist && (prevStatus.liveStatus !== 1 || !prevStatus.sessionStartedAt) &&
            !status[key]?.pendingSessionStart && !observation.sessionPrepared) {
          status[key] = { ...prevStatus, pendingSessionStart: sessionKey };
          config.runtime.status = status;
          try { await saveConfig(config, { strict: true }); }
          catch (error) {
            delete _lastNotifyTime[notifyKey + ":live"];
            throw error;
          }
          observation.sessionPrepared = true;
        }
        if (!canContinue()) break;
        try {
          var liveDelivery = await onebotClient.sendGroupMsg(room.groupId, liveMsg, {
            source: "live", room, eventId: ["live", uid, sessionKey],
            occurredAt: Math.min(sessionKey, liveObservedAt), expiresAt: liveDeadline, allowed: canContinue
          });
          recordLiveDelivery(status, notifyKey, "live", sessionKey, "sent");
          if (!liveDelivery?.duplicate) {
            console.info("[Notifier] 已发送开播提醒（UID " + uid + "，房间 " + roomIdForMsg + "，群 " + room.groupId + "）");
            notified++;
            globalSendCount++;
          }
          liveNotified = true;
        } catch (e) {
          if (e?.code === "QQ_UNKNOWN") recordLiveDelivery(status, notifyKey, "live", sessionKey, "unknown");
          liveNotified = canContinue() && !["QQ_CAPACITY", "QQ_TEMPORARY"].includes(e?.code);
          if (!liveNotified) delete _lastNotifyTime[notifyKey + ":live"];
          if (["QQ_PAUSED", "QQ_EXPIRED", "QQ_UNAUTHORIZED", "QQ_STOPPED"].includes(e?.code)) {
            console.info("[Notifier] 开播通知跳过，UID %s 群 %s [%s]", uid, room.groupId, e.code);
          } else {
            errors++;
            console.warn("[Notifier] 开播通知未确认，UID %s 群 %s [%s]", uid, room.groupId, e?.code || "UNKNOWN");
          }
        }
      }
      // 本轮发送预算已用尽（监听对象过多、同一时刻多人开播）：
      // 保持"未通知"，下一轮预算恢复后继续发送，避免通知被静默丢弃。
    } else if (!isLive && (liveNotified || prevStatus.liveStatus === 1)) {
      // ===== 下播检测：已开播已通知 -> 现在下播了，发送下播通知并重置 =====
      // 供粉丝动态板在周日直播结束时立即补发周报使用；不依赖下播通知是否开启。
      if (prevStatus.liveStatus === 1) liveEnded.push({ uid: uid, groupId: room.groupId, roomKey: notifyKey });
      if (!offlineNotify || !room.groupId || !onebotClient || Date.now() >= offlineDeadline ||
          liveDeliveryState(status, notifyKey, "offline", sessionKey)) {
        // 未开启下播通知（或无群可发）：下播时也重置状态，恢复开播监控
        liveNotified = false;
      } else if (globalSendCount < MAX_SENDS_PER_CYCLE && canNotify(notifyKey, "offline")) {
        var duration = formatDuration(prevStatus.liveTime);
        var offlineMsg = buildMessageFromTemplate(offlineTemplate, {
          title: prevStatus.title || roomInfo.title || "未知标题",
          url: prevStatus.url || urlForMsg,
          roomId: roomIdForMsg,
          cover: prevStatus.cover || roomInfo.cover,
          name: getStreamerName(room, config, roomInfo),
          duration: duration
        }, atAllOffline);

        try {
          var offlineDelivery = await onebotClient.sendGroupMsg(room.groupId, offlineMsg, {
            source: "offline", room, eventId: ["offline", uid, sessionKey],
            occurredAt: offlineObservedAt,
            expiresAt: offlineDeadline, allowed: canContinue
          });
          recordLiveDelivery(status, notifyKey, "offline", sessionKey, "sent");
          if (!offlineDelivery?.duplicate) {
            console.info("[Notifier] 已发送下播提醒（UID " + uid + "，房间 " + roomIdForMsg + "，群 " + room.groupId + "）");
            notified++;
            globalSendCount++;
          }
          liveNotified = false;
        } catch (e) {
          if (e?.code === "QQ_UNKNOWN") recordLiveDelivery(status, notifyKey, "offline", sessionKey, "unknown");
          liveNotified = !canContinue() || ["QQ_CAPACITY", "QQ_TEMPORARY"].includes(e?.code);
          if (liveNotified) delete _lastNotifyTime[notifyKey + ":offline"];
          if (["QQ_PAUSED", "QQ_EXPIRED", "QQ_UNAUTHORIZED", "QQ_STOPPED"].includes(e?.code)) {
            console.info("[Notifier] 下播通知跳过，UID %s 群 %s [%s]", uid, room.groupId, e.code);
          } else {
            errors++;
            console.warn("[Notifier] 下播通知未确认，UID %s 群 %s [%s]", uid, room.groupId, e?.code || "UNKNOWN");
          }
        }
      } else {
        // 即使此前没有发过开播提醒，也要保留到下一轮继续处理下播。
        liveNotified = true;
      }
    }

    // 通知状态写回（按 UID+群 独立持久化）
    notifiedMap[notifyKey] = liveNotified;
    // 直播信息写回（按 UID 存储；不再包含 liveNotified，避免同 UID 多群互相阻塞）
    // 直播结束后的接口可能返回占位开播时间和不同标题，保留本场信息供下播通知补发。
    var keepLastLive = roomInfo.liveStatus !== 1 && Number.isFinite(parseBiliLiveTime(prevStatus.liveTime));
    status[key] = {
      liveStatus: isLive ? 1 : 0,   // 存"有效状态"（防抖后），供下轮对比
      _pendingLive: observation.pendingLive,  // 防抖挂起标记（undefined 时 JSON 自动省略）
      _pendingLiveAt: observation.pendingLive === undefined ? undefined : observation.observedAt,
      pendingSessionStart: observation.pendingLive === true ? previousSession.pendingSessionStart : undefined,
      sessionStartedAt: observation.pendingLive === true ? prevStatus.sessionStartedAt
        : Number.isFinite(sessionKey) ? sessionKey : undefined,
      liveNoticeTracked: true,
      liveObservedAt: isLive ? liveObservedAt : undefined,
      liveConfirmedAt: isLive ? liveConfirmedAt : undefined,
      offlineObservedAt: isLive ? undefined : offlineObservedAt,
      offlineConfirmedAt: isLive ? undefined : offlineConfirmedAt,
      title: (keepLastLive && prevStatus.title) || roomInfo.title || prevStatus.title || "",
      cover: (keepLastLive && prevStatus.cover) || roomInfo.cover || prevStatus.cover || "",
      url: urlForMsg,
      roomId: roomIdForMsg,
      uid: uid,
      uname: String(roomInfo.uname || prevStatus.uname || "").trim(),
      liveTime: !keepLastLive && Number.isFinite(parseBiliLiveTime(roomInfo.liveTime))
        ? roomInfo.liveTime : (prevStatus.liveTime || "")
    };
    // 清理旧房间号键（迁移完成）
    if (legacy) {
      delete status[String(room.roomId)];
    }
  }

  // 将本地的 status 拷贝写回 config.runtime.status（否则新增字段不持久化）
  status.__checks = canContinue() && rooms.length === config.rooms.length ? checks : { ...status.__checks, ...checks };
  config.runtime.status = status;

  if (persist) {
    await saveConfig(config);
  }

  return { checked: ri2, notified: notified, errors: errors, liveEnded: liveEnded };
}

async function collectLiveStatus(rooms, canContinue) {
  // 房间号接口可以区分轮播和未开播，缺少房间号时才回退到 UID。
  const roomIds = new Set(), uids = new Set(), legacy = new Set();
  for (const room of rooms) {
    if (room.roomId) {
      roomIds.add(String(room.roomId));
      if (!room.uid) legacy.add(String(room.roomId));
    } else if (room.uid) uids.add(String(room.uid));
  }
  const roomInfos = await getBatchRoomInfo(Array.from(roomIds, roomId => ({ roomId })), canContinue);
  if (!canContinue()) return;
  const infos = await getBatchStatusByUids([...uids], canContinue);
  const legacyUidMap = Object.create(null);
  for (const id of legacy) {
    if (!canContinue()) return;
    const info = roomInfos.get(id);
    legacyUidMap[id] = info && !info.error && info.uid ? String(info.uid) : await resolveUidByRoomId(id);
  }
  return { roomInfos, infos, legacyUidMap };
}

module.exports = {
  buildLiveMessage: buildLiveMessage,
  buildMessageFromTemplate: buildMessageFromTemplate,
  checkLiveStatus: checkLiveStatus,
  liveNoticeSession: liveNoticeSession,
  liveDeliveryState: liveDeliveryState,
  recordLiveDelivery: recordLiveDelivery,
  formatDuration: formatDuration,
  parseBiliLiveTime: parseBiliLiveTime
};
