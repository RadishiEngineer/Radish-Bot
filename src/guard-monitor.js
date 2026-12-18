"use strict";

/**
 * B站直播上舰监控（集成自 bili-guard-monitor-nodejs）
 *
 * 监控指定B站直播间（弹幕 WebSocket，由 danmu-ws 提供连接），当有观众开通 / 续费
 * 舰长 / 提督 / 总督 时，按模板通过 OneBot HTTP API 发送群消息。
 *
 * 配置：
 * - config.guardMonitorEnabled       全局总开关
 * - config.guardMonitorTemplate      提示文案（占位符与原工具一致）
 * - room.settings.guardMonitorEnabled 每个监听对象独立开关（缺省跟随全局）
 *
 * 提示文案占位符：
 *   {username}    上舰用户的B站昵称
 *   {anchor}      主播昵称
 *   {room}        直播间实际房间号
 *   {guard}       舰长 / 提督 / 总督
 *   {guard_short} 舰 / 提 / 总
 */

const { loadConfig, roomSetting, DEFAULT_GUARD_MONITOR_TEMPLATE } = require("./config");

const { parseGuard, GUARD_NAME, MATCH_WINDOW } = require("./guard-event");
const { matchesRoom, bindingKey } = require("./room-match");
const { getStreamerName } = require("./streamer-name");
const GUARD_SHORT = { 1: "总", 2: "提", 3: "舰" };

function extractGuardEvent(message) {
  return parseGuard(message)?.event || null;
}

function renderGuardTemplate(tpl, ev, info) {
  const values = {
    username: ev.username, anchor: info.uname, room: info.roomId,
    guard_short: GUARD_SHORT[ev.guardLevel] || "?", guard: GUARD_NAME[ev.guardLevel] || "未知"
  };
  return String(tpl || DEFAULT_GUARD_MONITOR_TEMPLATE)
    .replace(/\{(username|anchor|room|guard_short|guard)\}/g, (_, key) => values[key]);
}

/**
 * 创建上舰监控模块
 * @param {object} onebotClient OneBot HTTP 客户端
 * @param {Function} getConfig 配置读取函数（loadConfig）
 * @param {object} hub danmu-ws 的 DanmuHub（提供 'cmd' 事件）
 * @param {Function} [resolveViewer] 缺少昵称时按 UID 查询，完整消息到达时取消同一笔查询
 */
function createGuardMonitor(onebotClient, getConfig, hub, resolveViewer) {
  // 支持注入配置读取器（测试隔离），缺省读取真实配置
  var configLoader = typeof getConfig === "function" ? getConfig : loadConfig;
  // 同一次上舰共用首条带有效昵称的事件，各群分别记录发送状态。
  const notices = new Set();

  // 某监听对象是否开启上舰监控（对象个性化设置优先，缺省跟随全局）
  function isGuardEnabled(room, config) {
    return !!(room && room.groupId && roomSetting(room, "guardMonitorEnabled", config) === true);
  }

  // 找出与实际房间/主播匹配且开启上舰监控的监听对象
  function findTargets(session, config) {
    var rooms = (config && Array.isArray(config.rooms)) ? config.rooms : [];
    var out = [];
    for (var i = 0; i < rooms.length; i++) {
      var room = rooms[i];
      if (!isGuardEnabled(room, config)) continue;
      if (matchesRoom(room, session)) out.push(room);
    }
    return out;
  }

  function noticeFor(roomId, ev, now) {
    // 月数在不同协议包中可能不一致。同一观众、等级的两条消息都有时间时，必须严格匹配。
    const viewer = ev.uid > 0 ? String(ev.uid) : "name:" + ev.username;
    const userLevel = viewer + ":" + ev.guardLevel;
    const startTime = Number(ev.startTime) || 0;
    let match;
    for (const item of notices) {
      if (!item.pending && now - item.updatedAt > MATCH_WINDOW) {
        notices.delete(item);
        continue;
      }
      if (item.roomId !== roomId || item.userLevel !== userLevel) continue;
      if (item.startTime && startTime && item.startTime !== startTime) continue;
      match = item;
    }
    if (match) {
      // 先到的包可能缺时间。补齐后，下一次有不同时间的续费可正常通知。
      if (!match.startTime) match.startTime = startTime;
      return match;
    }
    if (!ev.username) return null;
    const notice = { roomId, userLevel, startTime, event: ev, groups: new Set(), pending: 0, updatedAt: now };
    notices.add(notice);
    return notice;
  }

  // 处理一条弹幕 CMD：提取上舰事件并发送
  async function handleCmd(session, v) {
    const receivedAt = Date.now();
    const ev = extractGuardEvent(v);
    if (!ev) return;
    let config = configLoader();
    let targets = findTargets(session, config);
    if (!targets.length) return;
    const roomId = session.actualRoomId;
    let notice = noticeFor(roomId, ev, receivedAt);
    if (ev.username) resolveViewer?.(ev, roomId);
    else if (notice) return;
    else {
      if (!ev.uid || !resolveViewer || (ev.startTime && receivedAt >= ev.startTime * 1000 + 45_000)) return;
      const anchorId = session.meta.uid;
      const bindings = new Set(targets.map(bindingKey));
      const profile = await resolveViewer(ev, roomId);
      if (!profile || Date.now() - receivedAt >= MATCH_WINDOW || session.meta.uid !== anchorId) return;
      config = configLoader();
      targets = findTargets(session, config).filter(room => bindings.has(bindingKey(room)));
      if (!targets.length) return;
      ev.username = profile.username;
      notice = noticeFor(roomId, ev, Date.now());
    }
    const key = notice.startTime > 0 ? notice.userLevel + ":" + notice.startTime : null;
    const eventAt = notice.startTime * 1000 || receivedAt;
    const meta = session.meta;
    const anchor = getStreamerName(null, config, meta.uname === "未知主播" ? { uid: meta.uid } : meta);
    const info = { uname: anchor, roomId: session.actualRoomId };
    // 发送前同步占用所有目标群，避免并行处理的另一条 CMD 重复入队。
    const claimed = targets.filter(room => {
      const group = String(room.groupId);
      if (notice.groups.has(group)) return false;
      notice.groups.add(group);
      return true;
    });
    notice.pending += claimed.length;
    // 各群独立入队，限速和实际发送仍由共享 QQ 队列控制。
    await Promise.all(claimed.map(async room => {
      let sent = false;
      try {
        const custom = roomSetting(room, "guardMonitorTemplate", config);
        const tpl = custom?.trim() ? custom : config.guardMonitorTemplate;
        const text = renderGuardTemplate(tpl, notice.event, info);
        const message = [{ type: "text", data: { text } }];
        const delivery = await onebotClient.sendGroupMsg(room.groupId, message, {
          source: "guard", room, eventId: key && ["guard", session.actualRoomId, key],
          occurredAt: eventAt, expiresAt: Math.min(receivedAt, eventAt) + 45_000, dedupeMs: 300_000
        });
        sent = true;
        if (!delivery?.duplicate) console.info("[上舰监控] 已通知 群" + room.groupId);
      } catch (e) {
        sent = Boolean(e?.code) && !["QQ_CAPACITY", "QQ_TEMPORARY"].includes(e.code);
        if (!["QQ_PAUSED", "QQ_EXPIRED", "QQ_UNAUTHORIZED", "QQ_STOPPED"].includes(e?.code)) {
          console.warn("[上舰监控] 群 %s 发送未确认 [%s]", room.groupId, e?.code || "UNKNOWN");
        }
      } finally {
        // 同一事件再次到达时只补发失败的群。
        notice.pending--;
        notice.updatedAt = Date.now();
        if (!sent) notice.groups.delete(String(room.groupId));
      }
    }));
  }

  // 汇总当前状态（供 WebUI 展示）
  function status() {
    var config = configLoader();
    var rooms = (config && Array.isArray(config.rooms)) ? config.rooms : [];
    var enabledRooms = rooms.filter(function (r) { return isGuardEnabled(r, config); })
      .map(function (r) {
        return {
          uid: r.uid || "",
          roomId: r.roomId || "",
          name: r.name || "",
          groupId: r.groupId || null,
          customTemplate: Object.prototype.hasOwnProperty.call(r.settings || {}, "guardMonitorTemplate")
        };
      });
    return {
      globalEnabled: config.guardMonitorEnabled === true,
      enabledRooms: enabledRooms,
      sessions: hub ? hub.status() : []
    };
  }

  if (hub && typeof hub.on === "function") {
    hub.on("cmd", function (session, msg) {
      // 提前粗过滤：只处理上舰相关 CMD，避免每条弹幕都触发事件提取
      var cmd = msg && msg.cmd;
      if (cmd === "USER_TOAST_MSG" || cmd === "USER_TOAST_MSG_V2" || cmd === "GUARD_BUY") {
        handleCmd(session, msg).catch(function (e) {
          console.error("[上舰监控] 处理上舰消息失败：" + (e && e.message ? e.message : "未知错误"));
        });
      }
    });
  }

  return {
    handleCmd: handleCmd,
    extractGuardEvent: extractGuardEvent,
    renderGuardTemplate: renderGuardTemplate,
    status: status
  };
}

module.exports = {
  createGuardMonitor: createGuardMonitor,
  extractGuardEvent: extractGuardEvent,
  renderGuardTemplate: renderGuardTemplate,
  GUARD_NAME: GUARD_NAME,
  GUARD_SHORT: GUARD_SHORT
};
