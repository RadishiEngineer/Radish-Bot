"use strict";

/**
 * 主播动态转发模块
 * 定期拉取"被监听主播（UID）"的最新动态，转发到所有开启【动态转发】的监听群。
 * 依赖：
 *  - config.dynamicCookie   B站登录 Cookie（SESSDATA），读取动态必需（全局）
 *  - config.dynamicIntervalSec 检查间隔（秒，全局）
 *  - config.dynamicNotify   全局默认开关（每个监听对象可用 settings.dynamicNotify 单独覆盖）
 *  - config.runtime.dynamic 已转发动态去重记录（uid -> [动态id]）
 * B站动态接口需完整设备指纹 Cookie（SESSDATA + buvid3 + b_nut），由 bilibili.js 自动补齐。
 */

const { isDeepStrictEqual } = require("node:util");
const { getUserDynamics, resolveUidByRoomId } = require("./bilibili");
const { prepareDynamic, formatDynamic } = require("./dynamic-content");
const { saveConfig, roomSetting, withConfigLock } = require("./config");
const { QQSendError } = require("./qq-outbox");

// 单个主播单轮最多转发条数，防止一次性刷屏
var MAX_FORWARD_PER_ROUND = 5;
var MAX_FORWARD_PER_GROUP_PER_ROUND = 2;
// 只转发 24 小时内发布的动态（毫秒），超出窗口的旧动态（含置顶）一律跳过
var DYNAMIC_WINDOW_MS = 24 * 60 * 60 * 1000;
// 直播动态类型：一律不转发。开播提醒已由开播通知模块发送，
// 再转发"发布了直播动态"会对同一事件重复打扰（需求：动态转发不转发直播动态）。
var LIVE_DYNAMIC_TYPES = { "DYNAMIC_TYPE_LIVE": 1, "DYNAMIC_TYPE_LIVE_RCMD": 1 };

function createDynamicsMonitor(onebotClient, getConfig) {
  let runningCheck;
  function buildDynamicMessage(room, dyn, config) {
    const result = prepareDynamic(dyn, room, config);
    if (!result) return null;
    const { text, post } = result;
    const segments = [{ type: "text", data: { text } }];
    for (const file of new Set([post.pic, post.original?.pic])) {
      if (file) segments.push({ type: "image", data: { file } });
    }
    return segments;
  }

  function currentTarget(rooms, room) {
    return rooms.find(item => (!room.recordId || item.recordId === room.recordId) &&
      String(item.groupId) === String(room.groupId) &&
      (room.uid ? String(item.uid) === String(room.uid) : String(item.roomId) === String(room.roomId)));
  }

  function sendDynamic(room, dyn, segments, uid, requestedAt, canContinue = () => true) {
    var now = Date.now();
    var publishedAt = Number(dyn.ts) * 1000 || 0;
    return onebotClient.sendGroupMsg(room.groupId, segments, {
      source: requestedAt ? "web-dynamic" : "dynamic",
      eventId: ["dynamic", String(uid), String(dyn.id)],
      room,
      allowed: function () {
        if (!canContinue()) return false;
        var config = getConfig();
        var current = config && currentTarget(config.rooms || [], room);
        if (!current) return false;
        if (!requestedAt && !(dyn.type === "DYNAMIC_TYPE_AV" ? isVideoEnabled(current, config) : isDynamicEnabled(current, config))) return false;
        // 排队期间若关闭了原动态或图片，不能继续发出旧的消息。
        return isDeepStrictEqual(segments, buildDynamicMessage(current, dyn, config));
      },
      occurredAt: requestedAt || publishedAt,
      expiresAt: requestedAt ? requestedAt + 30_000 : Math.min(now + 20_000, publishedAt ? publishedAt + DYNAMIC_WINDOW_MS : Infinity)
    });
  }

  function alreadyForwarded(runtime, uid, dynId, groupId) {
    if (hasManualMarker(runtime?.dynamicManual || {}, uid, dynId, groupId)) return true;
    const records = runtime?.dynamic?.[uid];
    if (!records) return false;
    const targets = runtime.dynamicLegacyTargets;
    if (targets && !targets.includes(uid + "@" + groupId) && !targets.includes("@" + groupId)) return false;
    return (Array.isArray(records) ? records : [records]).some(id => String(id) === String(dynId));
  }

  // 保留旧的 dynamicManual 格式，自动与手动转发均按群写入成功记录。
  function ensureManualMap(config) {
    if (!config.runtime || typeof config.runtime !== "object") config.runtime = {};
    if (!config.runtime.dynamicManual || typeof config.runtime.dynamicManual !== "object") {
      config.runtime.dynamicManual = Object.create(null);
    }
    return config.runtime.dynamicManual;
  }

  function hasManualMarker(manualMap, uid, dynId, groupId) {
    var entries = manualMap[String(uid)];
    if (!Array.isArray(entries)) return false;
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      if (e && String(e.id) === String(dynId) && String(e.gid) === String(groupId)) return true;
    }
    return false;
  }

  function markManualForwarded(config, uid, dynId, groupId) {
    var manualMap = ensureManualMap(config);
    var list = manualMap[String(uid)];
    if (!Array.isArray(list)) list = [];
    if (hasManualMarker(manualMap, uid, dynId, groupId)) return;
    list.push({ id: String(dynId), gid: String(groupId || "") });
    if (list.length > 200) list = list.slice(list.length - 200);
    manualMap[String(uid)] = list;
  }

  function saveDelivery(room, uid, dynamicId) {
    return withConfigLock(function () {
      var config = getConfig();
      if (!config) return;
      var current = currentTarget(config.rooms || [], room);
      if (!current) return;
      markManualForwarded(config, uid, dynamicId, room.groupId);
      if (!current.uid) current.uid = uid;
      return saveConfig(config);
    });
  }

  // 该监听对象是否开启动态转发（图文/普通动态，个性化设置优先，缺省跟随全局）
  function isDynamicEnabled(room, config) {
    return room && room.groupId && roomSetting(room, "dynamicNotify", config) === true;
  }

  // 该监听对象是否开启投稿视频转发（个性化设置优先，缺省跟随全局）
  function isVideoEnabled(room, config) {
    return room && room.groupId && roomSetting(room, "videoNotify", config) === true;
  }

  /**
   * 确保对象有 uid（旧配置迁移：由 roomId 反查），返回 uid 或 null
   */
  async function ensureUid(room) {
    if (room.uid) return String(room.uid);
    if (room.roomId) {
      return resolveUidByRoomId(room.roomId);
    }
    return null;
  }

  function checkAndForward(canContinue) {
    if (runningCheck && !canContinue) {
      // 定时轮询遇到已超时的网页检查时，自己接续完成检查。
      return runningCheck.then(result => result.skipped === "cancelled" ? checkAndForward() : result);
    }
    canContinue ||= () => true;
    if (!runningCheck) runningCheck = runCheckAndForward(canContinue).finally(() => { runningCheck = null; });
    return runningCheck;
  }

  async function runCheckAndForward(canContinue) {
    var config = getConfig();
    if (!config) return { checked: 0, dynChecked: 0, videoChecked: 0, forwarded: 0, forwardedDynamic: 0, forwardedVideo: 0, errors: 0, skipped: "no_config" };

    var rooms = (config.rooms || []).filter(room => room.settings?.qqNotificationsEnabled === true)
      .map(room => ({ ...room }));
    // 两个独立开关：图文/普通动态(dynamicNotify) 与 投稿视频(videoNotify)
    var dynRooms = rooms.filter(function (r) { return isDynamicEnabled(r, config); });
    var videoRooms = rooms.filter(function (r) { return isVideoEnabled(r, config); });
    if (dynRooms.length === 0 && videoRooms.length === 0) {
      console.log("[动态] 检查跳过：没有同时开启转发及授权 QQ 主动通知的监听对象");
      return { checked: 0, dynChecked: dynRooms.length, videoChecked: videoRooms.length, forwarded: 0, forwardedDynamic: 0, forwardedVideo: 0, errors: 0, skipped: "disabled" };
    }
    if (!config.dynamicCookie || typeof config.dynamicCookie !== "string" || config.dynamicCookie.length === 0) {
      console.log("[动态] 检查跳过：未配置B站Cookie");
      return { checked: 0, dynChecked: dynRooms.length, videoChecked: videoRooms.length, forwarded: 0, forwardedDynamic: 0, forwardedVideo: 0, errors: 1, skipped: "no_cookie" };
    }
    console.log("[动态] 开始检查（图文动态对象 " + dynRooms.length + " 个，投稿视频对象 " + videoRooms.length + " 个）...");

    var forwarded = 0;       // 总数（兼容）
    var dynForwarded = 0;    // 图文动态转发数
    var videoForwarded = 0;  // 投稿视频转发数
    var errors = 0;
    var groupAttempts = new Map();

    try {
      // ===== 按 UID 分组（区分图文群 / 视频群），同一主播只拉取一次动态 =====
      var uidDynGroups = {};   // uid -> [图文动态群]
      var uidVideoGroups = {}; // uid -> [投稿视频群]
      for (var i = 0; i < dynRooms.length && canContinue(); i++) {
        var r1 = dynRooms[i];
        // 单个旧房间反查失败只影响自己：中断整轮会让其它对象的动态检查停摆
        var u1 = null;
        try { u1 = await ensureUid(r1); } catch (eUid1) { u1 = null; }
        if (!u1) { errors++; continue; }
        if (!uidDynGroups[u1]) uidDynGroups[u1] = [];
        uidDynGroups[u1].push(r1);
      }
      for (var j = 0; j < videoRooms.length && canContinue(); j++) {
        var r2 = videoRooms[j];
        var u2 = null;
        try { u2 = await ensureUid(r2); } catch (eUid2) { u2 = null; }
        if (!u2) { errors++; continue; }
        if (!uidVideoGroups[u2]) uidVideoGroups[u2] = [];
        uidVideoGroups[u2].push(r2);
      }
      var allUids = {};
      for (var k in uidDynGroups) allUids[k] = 1;
      for (var k2 in uidVideoGroups) allUids[k2] = 1;

      for (var uidKey in allUids) {
        if (!canContinue()) break;
        if (!Object.prototype.hasOwnProperty.call(allUids, uidKey)) continue;
        var uidStr = String(uidKey);
        var dynTargets = uidDynGroups[uidStr] || [];
        var videoTargets = uidVideoGroups[uidStr] || [];
        try {
          var dynamics = await getUserDynamics(uidStr, config.dynamicCookie);
          if (!Array.isArray(dynamics) || dynamics.length === 0) {
            console.log("[动态] uid=" + uidStr + " 无动态返回");
            continue;
          }

          // ===== 去重：已转发动态 id 集合 =====
          var nowMs = Date.now();
          var resumeAfter = onebotClient?.qqOutbox?.control().resumeAfter || 0;
          var skippedLive = 0;
          var skippedOld = 0;
          var skippedResume = 0;
          var skippedDuplicate = 0;
          var skippedContent = 0;
          var fresh = [];
          for (var di = 0; di < dynamics.length; di++) {
            var item = dynamics[di];
            var did = String(item.id);
            var publishedAt = Number(item.ts) * 1000 || 0;
            // 直播动态不转发（开播提醒由开播通知模块负责）
            if (LIVE_DYNAMIC_TYPES[item.type]) {
              skippedLive++;
              continue;
            }
            // 24 小时过滤：超过 24 小时的动态(含置顶旧动态)跳过
            if (publishedAt && nowMs - publishedAt >= DYNAMIC_WINDOW_MS) {
              skippedOld++;
              continue;
            }
            if (resumeAfter && publishedAt < resumeAfter) {
              skippedResume++;
              continue;
            }
            var targetsForItem = item.type === "DYNAMIC_TYPE_AV" ? videoTargets : dynTargets;
            var remaining = [];
            for (const room of targetsForItem) {
              if (alreadyForwarded(config.runtime, uidStr, did, room.groupId) ||
                  onebotClient?.qqOutbox?.hasDelivery("group:" + room.groupId, ["dynamic", uidStr, did])) {
                skippedDuplicate++;
                continue;
              }
              const segments = buildDynamicMessage(room, item, config);
              if (!segments) {
                skippedContent++;
                continue;
              }
              remaining.push({ room, segments });
            }
            if (remaining.length) fresh.push({ dynamic: item, targets: remaining });
          }
          console.log("[动态] uid=%s 动态%s条，待转发=%s，过滤：直播卡片%s，超过24小时%s，早于恢复发信或缺少发布时间%s，已有投递记录%s，消息内容限制%s",
            uidStr, dynamics.length, fresh.length, skippedLive, skippedOld, skippedResume, skippedDuplicate, skippedContent);
          // 按发布时间排序，从旧到新转发，保持阅读顺序
          fresh.sort(function (a, b) { return (a.dynamic.ts || 0) - (b.dynamic.ts || 0); });
          if (fresh.length > MAX_FORWARD_PER_ROUND) {
            fresh = fresh.slice(fresh.length - MAX_FORWARD_PER_ROUND);
          }

          // 转发：按动态类型分流到对应开关的群
          for (var fi = 0; fi < fresh.length && canContinue(); fi++) {
            var { dynamic: dyn, targets } = fresh[fi];
            for (var gi = 0; gi < targets.length && canContinue(); gi++) {
              var { room: gr, segments } = targets[gi];
              var group = String(gr.groupId);
              var count = groupAttempts.get(group) || 0;
              if (count >= MAX_FORWARD_PER_GROUP_PER_ROUND) continue;
              groupAttempts.set(group, count + 1);
              try {
                var delivery = await sendDynamic(gr, dyn, segments, uidStr, undefined, canContinue);
                await saveDelivery(gr, uidStr, dyn.id);
                if (delivery?.duplicate) continue;
                forwarded++;
                if (dyn.type === "DYNAMIC_TYPE_AV") {
                  videoForwarded++;
                } else {
                  dynForwarded++;
                }
                console.info("[动态] 已转发至群 %s，动态 %s", gr.groupId, dyn.id);
              } catch (error) {
                if (["QQ_PAUSED", "QQ_EXPIRED", "QQ_UNAUTHORIZED", "QQ_STOPPED"].includes(error?.code)) {
                  console.info("[动态] 群 %s 动态 %s 跳过 [%s]", gr.groupId, dyn.id, error.code);
                } else {
                  errors++;
                  console.warn("[动态] 群 %s 动态 %s 处理失败 [%s]", gr.groupId, dyn.id, error?.code || "UNKNOWN");
                }
              }
            }
          }
        } catch (e) {
          errors++;
          var emsg = (e && e.message) ? String(e.message) : "未知错误";
          console.error("[动态] uid=" + uidStr + " 处理失败：" + emsg + (emsg.indexOf("风控") !== -1 ? "（临时风控，下轮自动重试）" : ""));
        }
      }
    } catch (_) {
      errors++;
      console.warn("[动态] 动态轮询未完成");
    }

    console.log("[动态] 检查完成：图文转发 " + dynForwarded + " 条，投稿转发 " + videoForwarded + " 条，错误 " + errors + " 个");
    return {
      checked: dynRooms.length + videoRooms.length,
      dynChecked: dynRooms.length,
      videoChecked: videoRooms.length,
      forwarded: forwarded,
      forwardedDynamic: dynForwarded,
      forwardedVideo: videoForwarded,
      errors: errors,
      ...(canContinue() ? {} : { skipped: "cancelled" })
    };
  }

  // 从动态列表取"发布时间最新"（ts 最大）的一条；typeFilter 可选（如只取视频投稿）。
  // 未指定类型时排除直播动态（与自动转发的口径一致，预览/手动转发也不选中直播动态）。
  function pickLatest(dynamics, typeFilter) {
    if (!Array.isArray(dynamics) || dynamics.length === 0) return null;
    var candidates = typeFilter
      ? dynamics.filter(function (d) { return d.type === typeFilter; })
      : dynamics.filter(function (d) { return !LIVE_DYNAMIC_TYPES[d.type]; });
    if (!candidates || candidates.length === 0) return null;
    var latest = candidates[0];
    for (var i = 1; i < candidates.length; i++) {
      if ((candidates[i].ts || 0) > (latest.ts || 0)) latest = candidates[i];
    }
    return latest;
  }

  /**
   * 获取某主播最近一条动态（预览用，不转发、不改去重记录）
   */
  async function getLatestDynamic(uid, config) {
    if (!config || !config.dynamicCookie || typeof config.dynamicCookie !== "string" || config.dynamicCookie.length === 0) {
      return { ok: true, skipped: "no_cookie", message: "未配置B站Cookie，无法预览动态" };
    }
    if (!uid) {
      return { ok: true, skipped: "no_uid", message: "无法获取主播UID" };
    }
    try {
      var dynamics = await getUserDynamics(String(uid), config.dynamicCookie);
      if (!Array.isArray(dynamics) || dynamics.length === 0) {
        return { ok: true, skipped: "no_dynamic", message: "该主播暂无可展示的动态" };
      }
      var latest = pickLatest(dynamics, null);
      return { ok: true, dynamic: latest, uid: String(uid) };
    } catch (_) {
      return { ok: true, skipped: "error", message: "暂时无法获取 B 站动态，请稍后重试。" };
    }
  }

  /**
   * 获取某主播最新一条视频投稿（预览用，不转发、不改去重记录）
   */
  async function getLatestVideo(uid, config) {
    if (!config || !config.dynamicCookie || typeof config.dynamicCookie !== "string" || config.dynamicCookie.length === 0) {
      return { ok: true, skipped: "no_cookie", message: "未配置B站Cookie，无法预览投稿" };
    }
    if (!uid) {
      return { ok: true, skipped: "no_uid", message: "无法获取主播UID" };
    }
    try {
      var dynamics = await getUserDynamics(String(uid), config.dynamicCookie);
      if (!Array.isArray(dynamics) || dynamics.length === 0) {
        return { ok: true, skipped: "no_dynamic", message: "该主播暂无可展示的动态" };
      }
      var latest = pickLatest(dynamics, "DYNAMIC_TYPE_AV");
      if (!latest) {
        return { ok: true, skipped: "no_video", message: "该主播暂无视频投稿" };
      }
      return { ok: true, dynamic: latest, uid: String(uid) };
    } catch (_) {
      return { ok: true, skipped: "error", message: "暂时无法获取 B 站投稿，请稍后重试。" };
    }
  }

  async function forwardLatest(room, picker, failMsg, requestedAt = Date.now()) {
    var config = getConfig();
    if (!config) return { ok: false, message: "配置读取失败" };
    if (!room || !room.groupId) return { ok: false, message: "该对象未配置QQ群号" };
    var current = currentTarget(config.rooms, room);
    if (!current) return { ok: false, message: "监听对象已变更，请刷新后重试" };
    room = { ...current };
    if (!config.dynamicCookie || typeof config.dynamicCookie !== "string" || config.dynamicCookie.length === 0) {
      return { ok: false, message: "未配置B站Cookie，无法转发" };
    }
    var uid = await ensureUid(room);
    if (!uid) return { ok: false, message: "无法获取主播UID" };

    var latestRes = await picker(uid, config);
    if (!latestRes.ok || !latestRes.dynamic) {
      return { ok: false, message: latestRes.message || failMsg };
    }
    var dyn = latestRes.dynamic;

    var runtime = getConfig()?.runtime;
    if (alreadyForwarded(runtime, uid, dyn.id, room.groupId)) {
      return { ok: true, duplicate: true, dynamic: dyn, uid: String(uid) };
    }
    var segments = buildDynamicMessage(room, dyn, config);
    if (!segments) throw new QQSendError("QQ_CONTENT", "动态文案命中 QQ 出站规则");
    var delivery = await sendDynamic(room, dyn, segments, uid, requestedAt);
    await saveDelivery(room, uid, dyn.id);
    return { ok: true, duplicate: !!delivery?.duplicate, dynamic: dyn, uid: String(uid) };
  }

  // 转发最新一条动态
  function forwardLatestForRoom(room, requestedAt) {
    return forwardLatest(room, getLatestDynamic, "暂无动态可转发", requestedAt);
  }

  // 转发最新一条视频投稿
  function forwardLatestVideoForRoom(room, requestedAt) {
    return forwardLatest(room, getLatestVideo, "暂无视频投稿可转发", requestedAt);
  }

  return {
    checkAndForward: checkAndForward,
    getLatestDynamic: getLatestDynamic,
    getLatestVideo: getLatestVideo,
    forwardLatestForRoom: forwardLatestForRoom,
    forwardLatestVideoForRoom: forwardLatestVideoForRoom,
    formatDynamic: formatDynamic
  };
}

module.exports = { createDynamicsMonitor: createDynamicsMonitor };
