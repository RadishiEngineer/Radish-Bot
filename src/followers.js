"use strict";

const { resolveStreamerName } = require("./streamer-name");
const { getFollowerCount } = require("./bilibili");
const { loadConfig, saveConfig, roomSetting, withConfigLock } = require("./config");

function safeObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : Object.create(null);
}

function roomKey(room) {
  return String(room.uid || "") + "@" + String(room.groupId || "");
}

function pad2(n) { return n < 10 ? "0" + n : "" + n; }

// 统一使用上海时区做日历判断（与 index.js 的生日彩蛋一致）。
// 直接用服务器本地时区时，部署在 UTC 容器里会把"周日 22:00"错位到北京周一早上。
var SH_TZ = "Asia/Shanghai";
var shPartsFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: SH_TZ,
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  hourCycle: "h23",
  weekday: "short"
});
var SH_WEEKDAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function shanghaiParts(date) {
  var out = {};
  var parts = shPartsFormatter.formatToParts(date);
  for (var i = 0; i < parts.length; i++) {
    var p = parts[i];
    if (p.type === "literal") continue;
    if (p.type === "weekday") {
      out.weekday = SH_WEEKDAY_INDEX[p.value] !== undefined ? SH_WEEKDAY_INDEX[p.value] : -1;
    } else {
      out[p.type] = Number(p.value);
    }
  }
  return out;
}

// 上海时区的日历日（用 UTC 字段承载，避免本地时区参与运算）
function shanghaiCalendarDate(parts) {
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
}

function localDateKey(date) {
  var p = shanghaiParts(date);
  return p.year + "-" + pad2(p.month) + "-" + pad2(p.day);
}

// 返回"上海时区最近一个周日"的日历日（UTC 字段 = 该日历日）
function mostRecentSunday(date) {
  var p = shanghaiParts(date);
  var d = shanghaiCalendarDate(p);
  d.setUTCDate(d.getUTCDate() - p.weekday);
  return d;
}

function dateKeyOfUtcCalendar(d) {
  return d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate());
}

// 上海时区某日历日 00:00 的 epoch 毫秒（= 当日 UTC 零点减 8 小时）
function shanghaiMidnightMs(utcCalendar) {
  return utcCalendar.getTime() - 8 * 3600 * 1000;
}

function formatDate(date) {
  return (date.getUTCMonth() + 1) + "月" + date.getUTCDate() + "日";
}

function buildFollowerMessage(template, vars) {
  var text = String(template || "");
  var values = vars || {};
  return [{ type: "text", data: {
    text: text.replace(/\{\{([a-zA-Z][a-zA-Z0-9]*)\}\}/g, function (_, key) {
      return Object.prototype.hasOwnProperty.call(values, key) ? String(values[key] === undefined || values[key] === null ? "" : values[key]) : _;
    })
  } }];
}

async function sendGroupText(client, groupId, template, vars) {
  if (!client || !groupId) throw new Error("QQ 群发送客户端不可用");
  await client.sendGroupMsg(Number(groupId), buildFollowerMessage(template, vars));
  return true;
}

function hasAnyFollowerFeature(room, config) {
  return roomSetting(room, "followerChampagneEnabled", config) === true || roomSetting(room, "followerBoardEnabled", config) === true;
}

/**
 * 检查粉丝数，并执行涨粉香槟与每周粉丝动态板。
 * 首次获得某个对象的数据只建立基线，绝不把已有粉丝当作本次新增。
 * 全程持有配置互斥锁（长周期"load→处理→save"读改写，避免旧快照回滚其它模块的 runtime 状态）。
 */
function checkFollowers(napcatClient, overrideConfig, nowOverride) {
  return withConfigLock(function () {
    return runFollowerCheck(napcatClient, overrideConfig, nowOverride);
  });
}

async function runFollowerCheck(napcatClient, overrideConfig, nowOverride) {
  var config = overrideConfig || loadConfig();
  if (!config.enabled || !Array.isArray(config.rooms) || !config.rooms.length) {
    return { checked: 0, notified: 0, errors: 0, skipped: "disabled_or_no_rooms" };
  }

  var watched = config.rooms.filter(function (room) {
    return room && room.uid && room.groupId && hasAnyFollowerFeature(room, config);
  });
  if (!watched.length) return { checked: 0, notified: 0, errors: 0, skipped: "no_feature_enabled" };

  var uniqueUids = [], seen = Object.create(null);
  watched.forEach(function (room) {
    var uid = String(room.uid);
    if (!seen[uid]) { seen[uid] = true; uniqueUids.push(uid); }
  });

  var counts = Object.create(null), errors = 0;
  for (var start = 0; start < uniqueUids.length; start += 3) {
    var batch = uniqueUids.slice(start, start + 3);
    await Promise.all(batch.map(async function (uid) {
      try { counts[uid] = await getFollowerCount(uid); }
      catch (e) { errors++; console.error("[Followers] 获取 UID " + uid + " 粉丝数失败: " + (e && e.message ? e.message : "未知错误")); }
    }));
  }

  var runtime = safeObject(config.runtime);
  config.runtime = runtime;
  var followerRuntime = safeObject(runtime.followers);
  runtime.followers = followerRuntime;
  var snapshots = safeObject(followerRuntime.snapshots);
  var roomStates = safeObject(followerRuntime.rooms);
  followerRuntime.snapshots = snapshots;
  followerRuntime.rooms = roomStates;

  var now = nowOverride instanceof Date ? nowOverride : new Date();
  var nowInfo = shanghaiParts(now);
  var sunday = mostRecentSunday(now);
  var sundayKey = dateKeyOfUtcCalendar(sunday);
  var sundayStart = shanghaiMidnightMs(sunday);
  var notified = 0;

  for (var i = 0; i < watched.length; i++) {
    var room = watched[i];
    var uid = String(room.uid);
    if (!Object.prototype.hasOwnProperty.call(counts, uid)) continue;
    var fans = counts[uid];
    var key = roomKey(room);
    var state = safeObject(roomStates[key]);
    roomStates[key] = state;
    var isFirstSample = !Number.isInteger(state.lastFans);
    var previousFans = isFirstSample ? fans : state.lastFans;
    var boardEnabled = roomSetting(room, "followerBoardEnabled", config) === true;
    var champagneEnabled = roomSetting(room, "followerChampagneEnabled", config) === true;

    if (isFirstSample) {
      state.lastFans = fans;
      state.lastChampagneFans = fans;
      state.weeklyBase = fans;
      state.weeklyBaseAt = now.getTime();
      state.sentMilestones = [];
    }

    // 涨粉香槟：按“上次庆祝后的新增数”计算，单次大幅增长也只发一条，避免刷屏。
    if (!isFirstSample && champagneEnabled) {
      var step = Number(roomSetting(room, "followerChampagneStep", config)) || 100;
      var champagneBase = Number.isInteger(state.lastChampagneFans) ? state.lastChampagneFans : previousFans;
      if (fans - champagneBase >= step) {
        var champagneTemplate = roomSetting(room, "followerChampagneTemplate", config);
        try {
          await sendGroupText(napcatClient, room.groupId, champagneTemplate, {
            name: await resolveStreamerName(room, config), fans: fans, delta: fans - champagneBase, change: fans - champagneBase
          });
          state.lastChampagneFans = fans;
          notified++;
          console.info("[Followers] " + (room.name ? "「" + room.name + "」" : "") + "(UID " + uid +
            ") 涨粉庆祝已发送到群 " + room.groupId + "：当前 " + fans + " 人，较上次庆祝 +" + (fans - champagneBase));
        } catch (e) { errors++; console.error("[Followers] 涨粉香槟发送失败: " + (e && e.message ? e.message : "未知错误")); }
      }

      // 里程碑以实际跨越时刻判断；已庆祝的里程碑会持久化，粉丝数回落后再涨回不会重复通知。
      // 里程碑基线（lastMilestoneFans）只在"本轮没有任何发送失败"时推进：
      // 否则发送失败的那一轮已经把 lastFans 更新为 >= 里程碑的值，
      // 下一轮跨越判断不再成立，通知会永久丢失。与香槟的 lastChampagneFans 机制对齐。
      var milestones = roomSetting(room, "followerMilestones", config) || [];
      var sent = Array.isArray(state.sentMilestones) ? state.sentMilestones : [];
      if (!Number.isInteger(state.lastMilestoneFans)) state.lastMilestoneFans = previousFans;
      var milestoneBase = state.lastMilestoneFans;
      var milestoneFailed = false;
      for (var mi = 0; mi < milestones.length; mi++) {
        var milestone = Number(milestones[mi]);
        if (!Number.isInteger(milestone) || sent.indexOf(milestone) !== -1 || milestoneBase >= milestone || fans < milestone) continue;
        try {
          await sendGroupText(napcatClient, room.groupId, roomSetting(room, "followerMilestoneTemplate", config), {
            name: await resolveStreamerName(room, config), fans: fans, milestone: milestone, delta: fans - previousFans, change: fans - previousFans
          });
          sent.push(milestone);
          notified++;
          console.info("[Followers] " + (room.name ? "「" + room.name + "」" : "") + "(UID " + uid +
            ") 达成粉丝里程碑 " + milestone + "，已发送到群 " + room.groupId + "（当前 " + fans + " 人）");
        } catch (e2) { errors++; milestoneFailed = true; console.error("[Followers] 粉丝里程碑发送失败: " + (e2 && e2.message ? e2.message : "未知错误")); }
      }
      state.sentMilestones = sent.slice(-200);
      if (!milestoneFailed) state.lastMilestoneFans = fans;
    }

    // 周日：只要当日观察到直播，就等待这场直播结束；没有直播则在 22:00 发送。
    // 若直播跨到周一，仍会根据保留的 sawLiveOnSunday 在下播后发送该周报。
    // 直播状态来自轮询模块写入的 runtime.status；若该对象尚无状态记录
    //（首次部署 / 查询持续失败），22:00 分支保持等待，避免在直播中误发周报。
    var statusEntry = config.runtime && config.runtime.status ? config.runtime.status[uid] : null;
    var isLive = !!(statusEntry && statusEntry.liveStatus === 1);
    var hasStatus = !!statusEntry;
    if (nowInfo.weekday === 0 && isLive) state.sawLiveOnSunday = sundayKey;
    var pendingSundayKey = state.sawLiveOnSunday === sundayKey ? sundayKey : (nowInfo.weekday !== 0 && state.sawLiveOnSunday ? state.sawLiveOnSunday : "");
    var shouldSendBoard = false;
    var reportKey = sundayKey;
    if (boardEnabled && state.weeklySentWeek !== sundayKey && Number.isInteger(state.weeklyBase) && Number(state.weeklyBaseAt) < sundayStart) {
      if (nowInfo.weekday === 0) {
        shouldSendBoard = state.sawLiveOnSunday === sundayKey ? !isLive : (hasStatus && nowInfo.hour >= 22);
      } else if (pendingSundayKey && state.weeklySentWeek !== pendingSundayKey && !isLive) {
        // 周日直播跨过午夜时，沿用上一个周日的报告标记。
        reportKey = pendingSundayKey;
        shouldSendBoard = true;
      }
    }
    if (shouldSendBoard) {
      var change = fans - state.weeklyBase;
      var trendTemplate = change > 0
        ? roomSetting(room, "followerBoardPositiveTemplate", config)
        : (change < 0 ? roomSetting(room, "followerBoardNegativeTemplate", config) : "粉丝数本周保持平稳，感谢大家的陪伴！");
      var reportSunday = sunday;
      if (pendingSundayKey && nowInfo.weekday !== 0) {
        var parts = pendingSundayKey.split("-");
        reportSunday = new Date(Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])));
      }
      var weekStart = new Date(reportSunday.getTime()); weekStart.setUTCDate(weekStart.getUTCDate() - 6);
      try {
        await sendGroupText(napcatClient, room.groupId, roomSetting(room, "followerBoardTemplate", config), {
          name: await resolveStreamerName(room, config), fans: fans, change: Math.abs(change), delta: change,
          changeSign: change > 0 ? "+" : (change < 0 ? "-" : ""), trendMessage: trendTemplate,
          weekStart: formatDate(weekStart), weekEnd: formatDate(reportSunday)
        });
        state.weeklySentWeek = pendingSundayKey || reportKey;
        state.weeklyBase = fans;
        state.weeklyBaseAt = now.getTime();
        if (state.sawLiveOnSunday === state.weeklySentWeek) delete state.sawLiveOnSunday;
        notified++;
        console.info("[Followers] " + (room.name ? "「" + room.name + "」" : "") + "(UID " + uid +
          ") 周粉丝动态板已发送到群 " + room.groupId + "（本周 " + (change >= 0 ? "+" : "") + change + " 人）");
      } catch (e3) { errors++; console.error("[Followers] 粉丝动态板发送失败: " + (e3 && e3.message ? e3.message : "未知错误")); }
    }

    state.lastFans = fans;
    snapshots[uid] = { fans: fans, sampledAt: now.getTime() };
  }

  if (!overrideConfig) saveConfig(config);
  return { checked: watched.length, notified: notified, errors: errors };
}

module.exports = { checkFollowers: checkFollowers, buildFollowerMessage: buildFollowerMessage };
