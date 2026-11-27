"use strict";

/**
 * B站直播上舰监控（集成自 bili-guard-monitor-nodejs）
 *
 * 监控指定B站直播间（弹幕 WebSocket，由 danmu-ws 提供连接），当有观众开通 / 续费
 * 舰长 / 提督 / 总督 时，按模板通过 NapCat OneBot HTTP API 发送群消息。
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

const GUARD_NAME = { 1: "总督", 2: "提督", 3: "舰长" };
const GUARD_SHORT = { 1: "总", 2: "提", 3: "舰" };

// 同一次上舰往往同时触发多条消息（USER_TOAST_MSG / GUARD_BUY），做短窗口去重
const DEDUP_WINDOW = 15 * 1000;
const USERNAME_WAIT_MS = 1000;
// 给 NapCat 的 10 秒请求超时和本次昵称等待留出投递时间。
const USERNAME_WAIT_MIN_REMAINING_MS = 12_000;
const GUARD_EVENT_TTL = 45_000;

function positiveInteger(value) {
  if (typeof value !== "number" && !(typeof value === "string" && /^\d+$/.test(value))) return 0;
  var number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
}

/**
 * 从弹幕消息中提取上舰事件，兼容 USER_TOAST_MSG（v1/v2）与 GUARD_BUY（旧版）。
 */
function extractGuardEvent(v) {
  var cmd = v && v.cmd;
  if (cmd !== "USER_TOAST_MSG" && cmd !== "USER_TOAST_MSG_V2" && cmd !== "GUARD_BUY") return null;
  var d = (v.data != null) ? v.data : {};
  if (cmd === "USER_TOAST_MSG_V2" && d.data && typeof d.data === "object") d = d.data;
  var guardLevel = (d.guard_level != null) ? d.guard_level : (d.guard_info && d.guard_info.guard_level);
  if (guardLevel !== 1 && guardLevel !== 2 && guardLevel !== 3) return null;
  var sender = d.sender_uinfo;
  var username = [d.username, sender?.name, sender?.base?.name, sender?.base?.uname, d.uname]
    .find(function (value) { return typeof value === "string" && value.trim(); }) || "";
  return {
    uid: positiveInteger(d.uid) || positiveInteger(sender?.uid),
    username: username,
    guardLevel: guardLevel,
    // num 提取链与 live-report.js 的 handleGuardBuy 保持一致：
    // V2 事件可能没有顶层 num，月数在 guard_info.num 或 pay_info.num
    num: (d.num != null) ? d.num :
      (d.guard_info && d.guard_info.num != null) ? d.guard_info.num :
      (d.pay_info && d.pay_info.num != null) ? d.pay_info.num : 1,
    startTime: positiveInteger(d.start_time) || positiveInteger(d.guard_info?.start_time)
  };
}

/** 渲染上舰提示文案（与原工具 render 一致）。 */
function renderGuardTemplate(tpl, ev, info) {
  return String(tpl || DEFAULT_GUARD_MONITOR_TEMPLATE)
    .split("{username}").join(ev.username || "未知用户")
    .split("{anchor}").join(info.uname)
    .split("{room}").join(String(info.roomId))
    .split("{guard_short}").join(GUARD_SHORT[ev.guardLevel] || "?")
    .split("{guard}").join(GUARD_NAME[ev.guardLevel] || "未知");
}

/** 同一上舰事件的昵称与各群的发送状态。 */
class Deduper {
  constructor() {
    this.seen = new Map();
    this.usernames = new Map();
  }
  rememberUsername(key, candidate) {
    if (!key) return { username: candidate };
    var now = Date.now();
    for (var [eventKey, event] of this.usernames) {
      if (now >= event.expiresAt) this.usernames.delete(eventKey);
    }
    var entry = this.usernames.get(key);
    if (!entry) {
      entry = { username: "", waitUntil: now + USERNAME_WAIT_MS, expiresAt: now + GUARD_EVENT_TTL };
      this.usernames.set(key, entry);
    }
    if (candidate && !entry.username) {
      entry.username = candidate;
      entry.finishWaiting?.();
    }
    return entry;
  }
  waitForUsername(entry, expiresAt) {
    // 补齐昵称的包也经过同一个等待点，由先到的包先尝试入队。
    if (entry.waiting) return entry.waiting;
    var now = Date.now();
    if (entry.username || !entry.waitUntil || now >= entry.waitUntil ||
        expiresAt - now <= USERNAME_WAIT_MIN_REMAINING_MS) return null;
    entry.waiting = new Promise(function (resolve) {
      var timer = setTimeout(finish, entry.waitUntil - now);
      function finish() {
        clearTimeout(timer);
        entry.finishWaiting = null;
        resolve();
      }
      entry.finishWaiting = finish;
    });
    return entry.waiting;
  }
  claim(key) {
    if (!key) return true;
    var now = Date.now();
    for (var pair of this.seen) {
      if (now - pair[1] > DEDUP_WINDOW) this.seen.delete(pair[0]);
    }
    if (this.seen.has(key)) return false;
    // 在发送完成前保留占位，避免并发的同类事件向同一群重复发送。
    this.seen.set(key, Infinity);
    return true;
  }
  finish(key, sent) {
    if (!key) return;
    if (sent) this.seen.set(key, Date.now());
    else this.seen.delete(key);
  }
}

/**
 * 创建上舰监控模块
 * @param {object} napcatClient NapCat OneBot HTTP 客户端
 * @param {Function} getConfig 配置读取函数（loadConfig）
 * @param {object} hub danmu-ws 的 DanmuHub（提供 'cmd' 事件）
 */
function createGuardMonitor(napcatClient, getConfig, hub) {
  // 支持注入配置读取器（测试隔离），缺省读取真实配置
  var configLoader = typeof getConfig === "function" ? getConfig : loadConfig;
  // 每个实际房间号一个去重器
  var dedupers = new Map();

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
      var match = false;
      if (room.roomId && session.aliases.has(String(room.roomId))) match = true;
      if (!match && room.uid && session.meta.uid && String(room.uid) === String(session.meta.uid)) match = true;
      if (match) out.push(room);
    }
    return out;
  }

  // 处理一条弹幕 CMD：提取上舰事件并发送
  async function handleCmd(session, v) {
    var receivedAt = Date.now();
    var ev = extractGuardEvent(v);
    if (!ev) return;

    var deduper = dedupers.get(session.actualRoomId);
    if (!deduper) {
      deduper = new Deduper();
      dedupers.set(session.actualRoomId, deduper);
    }
    // 与原工具一致：用时间戳做短窗口去重。
    // 键不能包含 num：同一次上舰的多条事件（USER_TOAST_MSG / GUARD_BUY / V2）
    // 的月数字段位置不统一，num 不一致会使键不同、去重失效、群消息重复发送。
    var key = ev.startTime > 0 ? (ev.uid + ":" + ev.guardLevel + ":" + ev.startTime) : null;
    var config = configLoader();
    var targets = findTargets(session, config);
    if (!targets.length) return;
    var entry = deduper.rememberUsername(ev.uid > 0 ? key : null, ev.username);
    var eventAt = ev.startTime * 1000 || receivedAt;
    var expiresAt = Math.min(receivedAt, eventAt) + GUARD_EVENT_TTL;
    // 各群独立入队，由 QQ 发件箱挑选当前有额度的群。
    await Promise.all(targets.map(async function (room) {
      var tpl = String(roomSetting(room, "guardMonitorTemplate", config) ||
        config.guardMonitorTemplate || DEFAULT_GUARD_MONITOR_TEMPLATE);
      var waiting = tpl.includes("{username}") && deduper.waitForUsername(entry, expiresAt);
      if (waiting) await waiting;
      var deliveryKey = key && key + ":" + room.groupId;
      if (!deduper.claim(deliveryKey)) return;
      var sent = false;
      try {
        var message = [{ type: "text", data: {
          // NapCat 取出队列任务并组装请求时读取，让排队期间到达的昵称仍可补齐。
          get text() {
            return renderGuardTemplate(tpl, { ...ev, username: entry.username }, {
              uname: session.meta.uname, roomId: session.actualRoomId
            });
          }
        } }];
        var delivery = await napcatClient.sendGroupMsg(room.groupId, message, {
          source: "guard", room, eventId: key && ["guard", session.actualRoomId, key],
          occurredAt: eventAt, expiresAt, dedupeMs: 300_000
        });
        sent = true;
        if (!delivery?.duplicate) console.info("[上舰监控] 已通知 群" + room.groupId);
      } catch (e) {
        sent = Boolean(e?.code);
        if (!["QQ_PAUSED", "QQ_EXPIRED", "QQ_UNAUTHORIZED", "QQ_STOPPED"].includes(e?.code)) {
          console.warn("[上舰监控] 群 %s 发送未确认 [%s]", room.groupId, e?.code || "UNKNOWN");
        }
      } finally {
        // 同一事件再次到达时只补发失败的群。
        deduper.finish(deliveryKey, sent);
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
