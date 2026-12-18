"use strict";

const { resolveStreamerName } = require("./streamer-name");
const { getFollowerCount, retryOnRateLimit } = require("./bilibili");
const { bindingKey } = require("./room-match");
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

const FOLLOWER_NOTICE_TTL = 15 * 60_000;

function canRetryFollowerNotice(client, error, occurredAt) {
  if (error?.code === "QQ_CAPACITY") return true;
  if (error?.code !== "QQ_EXPIRED" || Date.now() >= occurredAt + FOLLOWER_NOTICE_TTL) return false;
  var control = client?.qqOutbox?.control();
  return !control?.paused && occurredAt >= (control?.resumeAfter || 0);
}

async function sendFollowerMessages(client, room, blocks, eventId, timestamp) {
  if (!client || !room.groupId) throw new Error("QQ 群发送客户端不可用");
  var text = blocks.map(block => buildFollowerMessage(block.template, block.vars)[0].data.text).join("\n\n");
  var result = await client.sendGroupMsg(Number(room.groupId), [{ type: "text", data: { text } }], {
    source: "follower", room, eventId, occurredAt: timestamp,
    expiresAt: Math.min(timestamp + FOLLOWER_NOTICE_TTL, Date.now() + 20_000)
  });
  return result?.duplicate ? 0 : 1;
}

function hasAnyFollowerFeature(room, config) {
  return roomSetting(room, "followerChampagneEnabled", config) === true || roomSetting(room, "followerBoardEnabled", config) === true;
}

/**
 * 检查粉丝数，并执行涨粉香槟与每周粉丝动态板。
 * 首次获得某个对象的数据只建立基线，绝不把已有粉丝当作本次新增。
 * 采样期间不占用配置锁。在锁内重新校验群绑定和功能开关后再更新基线。
 */
async function checkFollowers(onebotClient, overrideConfig, nowOverride) {
  var config = overrideConfig || await withConfigLock(loadConfig);
  if (!config.enabled || !Array.isArray(config.rooms) || !config.rooms.length) {
    return { checked: 0, notified: 0, errors: 0, skipped: "disabled_or_no_rooms" };
  }

  var watched = config.rooms.filter(function (room) {
    return room && room.uid && room.groupId && hasAnyFollowerFeature(room, config);
  });
  if (!watched.length) return { checked: 0, notified: 0, errors: 0, skipped: "no_feature_enabled" };
  const bindings = new Set(watched.map(bindingKey));

  var uniqueUids = [], seen = Object.create(null);
  watched.forEach(function (room) {
    var uid = String(room.uid);
    if (!seen[uid]) { seen[uid] = true; uniqueUids.push(uid); }
  });

  var counts = Object.create(null), errors = 0;
  for (var start = 0; start < uniqueUids.length; start += 3) {
    var batch = uniqueUids.slice(start, start + 3);
    await Promise.all(batch.map(async function (uid) {
      try { counts[uid] = await retryOnRateLimit(() => getFollowerCount(uid)); }
      catch (e) { errors++; console.error("[Followers] 获取 UID " + uid + " 粉丝数失败: " + (e && e.message ? e.message : "未知错误")); }
    }));
  }

  return withConfigLock(() => {
    const latest = overrideConfig || loadConfig();
    const current = latest.enabled ? latest.rooms.filter(room =>
      bindings.has(bindingKey(room)) && hasAnyFollowerFeature(room, latest)) : [];
    if (!current.length) return { checked: 0, notified: 0, errors, skipped: "disabled_or_no_rooms" };
    return applyFollowerCounts(onebotClient, latest, current, counts, errors, nowOverride, !overrideConfig);
  });
}

async function applyFollowerCounts(onebotClient, config, watched, counts, errors, nowOverride, persist) {
  var runtime = safeObject(config.runtime);
  config.runtime = runtime;
  var followerRuntime = safeObject(runtime.followers);
  runtime.followers = followerRuntime;
  var snapshots = safeObject(followerRuntime.snapshots);
  var roomStates = safeObject(followerRuntime.rooms);
  followerRuntime.snapshots = snapshots;
  followerRuntime.rooms = roomStates;

  var now = nowOverride instanceof Date ? nowOverride : new Date();
  var sampledAt = now.getTime();
  var nowInfo = shanghaiParts(now);
  var sunday = mostRecentSunday(now);
  var sundayKey = dateKeyOfUtcCalendar(sunday);
  var sundayStart = shanghaiMidnightMs(sunday);
  var notified = 0;
  var resumeAfter = onebotClient?.qqOutbox?.control().resumeAfter || 0;

  for (var i = 0; i < watched.length; i++) {
    var room = watched[i];
    var uid = String(room.uid);
    if (!Object.prototype.hasOwnProperty.call(counts, uid)) continue;
    var fans = counts[uid];
    var key = roomKey(room);
    var state = safeObject(roomStates[key]);
    roomStates[key] = state;
    var isFirstSample = !Number.isInteger(state.lastFans);
    var rebaseline = resumeAfter && Number(state.sampledAt || 0) < resumeAfter;
    var previousFans = isFirstSample ? fans : state.lastFans;
    var boardEnabled = roomSetting(room, "followerBoardEnabled", config) === true;
    var champagneEnabled = roomSetting(room, "followerChampagneEnabled", config) === true;

    if (isFirstSample || rebaseline) {
      state.lastFans = fans;
      state.lastChampagneFans = fans;
      state.weeklyBase = fans;
      state.weeklyBaseAt = now.getTime();
      if (isFirstSample) state.sentMilestones = [];
      state.lastMilestoneFans = fans;
      if (rebaseline) {
        delete state.sawLiveOnSunday;
        delete state.pendingGrowth;
        delete state.pendingBoard;
      }
    }

    // 涨粉香槟：按“上次庆祝后的新增数”计算，单次大幅增长也只发一条，避免刷屏。
    if (!isFirstSample && !rebaseline && champagneEnabled) {
      var step = Number(roomSetting(room, "followerChampagneStep", config)) || 100;
      var champagneBase = Number.isInteger(state.lastChampagneFans) ? state.lastChampagneFans : previousFans;
      var hasChampagne = fans - champagneBase >= step;
      var milestones = roomSetting(room, "followerMilestones", config) || [];
      var sent = Array.isArray(state.sentMilestones) ? state.sentMilestones : [];
      var milestoneBase = Number.isInteger(state.lastMilestoneFans) ? state.lastMilestoneFans : previousFans;
      var crossed = milestones.map(Number).filter(milestone =>
        Number.isInteger(milestone) && !sent.includes(milestone) && milestoneBase < milestone && fans >= milestone);
      var growth = state.pendingGrowth || { at: sampledAt, hasChampagne, crossed, fans, champagneBase, previousFans };
      var handled = true;
      var suppressDuplicateMilestones = false;
      if ((growth.hasChampagne || growth.crossed.length) && sampledAt < growth.at + FOLLOWER_NOTICE_TTL) {
        try {
          var name = await resolveStreamerName(room, config);
          var blocks = [];
          if (growth.hasChampagne) blocks.push({ template: roomSetting(room, "followerChampagneTemplate", config),
            vars: { name, fans: growth.fans, delta: growth.fans - growth.champagneBase, change: growth.fans - growth.champagneBase } });
          if (growth.crossed.length) blocks.push({ template: roomSetting(room, "followerMilestoneTemplate", config),
            vars: { name, fans: growth.fans, milestone: growth.crossed.join("、"),
              delta: growth.fans - growth.previousFans, change: growth.fans - growth.previousFans } });
          notified += await sendFollowerMessages(onebotClient, room, blocks,
            ["follower-growth", uid, growth.hasChampagne ? growth.champagneBase : null, growth.crossed], growth.at);
          suppressDuplicateMilestones = true;
        } catch (error) {
          var retryGrowth = canRetryFollowerNotice(onebotClient, error, growth.at);
          handled = Boolean(error?.code?.startsWith("QQ_")) && !retryGrowth;
          if (retryGrowth) state.pendingGrowth = growth;
          suppressDuplicateMilestones = error?.code === "QQ_UNKNOWN";
          if (!["QQ_PAUSED", "QQ_EXPIRED", "QQ_UNAUTHORIZED", "QQ_STOPPED"].includes(error?.code)) {
            errors++;
            console.warn("[Followers] 群 %s 涨粉通知未确认 [%s]", room.groupId, error?.code || "UNKNOWN");
          }
        }
      }
      if (handled) {
        delete state.pendingGrowth;
        if (growth.hasChampagne) state.lastChampagneFans = growth.fans;
        if (suppressDuplicateMilestones) state.sentMilestones = sent.concat(growth.crossed).slice(-200);
        state.lastMilestoneFans = growth.fans;
      }
    } else if (!champagneEnabled) {
      delete state.pendingGrowth;
    }

    // 周日：只要当日观察到直播，就等待这场直播结束；没有直播则在 22:00 发送。
    // 若直播跨到周一，仍会根据保留的 sawLiveOnSunday 在下播后发送该周报。
    // 直播状态来自轮询模块写入的 runtime.status；若该对象尚无状态记录
    //（首次部署 / 查询持续失败），22:00 分支保持等待，避免在直播中误发周报。
    var statusEntry = config.runtime && config.runtime.status ? config.runtime.status[uid] : null;
    var isLive = !!(statusEntry && statusEntry.liveStatus === 1);
    var hasStatus = !!statusEntry;
    if (state.pendingBoard && sampledAt >= state.pendingBoard.at + FOLLOWER_NOTICE_TTL) {
      var expiredWeek = state.pendingBoard.week;
      state.weeklyAttemptedWeek = expiredWeek;
      if (state.sawLiveOnSunday === expiredWeek) delete state.sawLiveOnSunday;
      delete state.pendingBoard;
    }
    if (nowInfo.weekday === 0 && isLive) state.sawLiveOnSunday = sundayKey;
    var pendingSundayKey = state.sawLiveOnSunday === sundayKey ? sundayKey : (nowInfo.weekday !== 0 && state.sawLiveOnSunday ? state.sawLiveOnSunday : "");
    var shouldSendBoard = false;
    var reportKey = sundayKey;
    var completedWeek = state.weeklyAttemptedWeek || state.weeklySentWeek;
    if (boardEnabled && completedWeek !== sundayKey && Number.isInteger(state.weeklyBase) && Number(state.weeklyBaseAt) < sundayStart) {
      if (nowInfo.weekday === 0) {
        shouldSendBoard = state.sawLiveOnSunday === sundayKey ? !isLive : (hasStatus && nowInfo.hour >= 22);
      } else if (pendingSundayKey && completedWeek !== pendingSundayKey && !isLive) {
        // 周日直播跨过午夜时，沿用上一个周日的报告标记。
        reportKey = pendingSundayKey;
        shouldSendBoard = true;
      }
    }
    if (boardEnabled && state.pendingBoard && !isLive && completedWeek !== state.pendingBoard.week) {
      shouldSendBoard = true;
      reportKey = state.pendingBoard.week;
    } else if (!boardEnabled) {
      delete state.pendingBoard;
    }
    if (shouldSendBoard) {
      var change = fans - state.weeklyBase;
      var trendTemplate = change > 0
        ? roomSetting(room, "followerBoardPositiveTemplate", config)
        : (change < 0 ? roomSetting(room, "followerBoardNegativeTemplate", config) : "粉丝数本周保持平稳，感谢大家的陪伴！");
      var reportSunday = sunday;
      if (reportKey !== sundayKey) {
        var parts = reportKey.split("-");
        reportSunday = new Date(Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])));
      }
      var weekStart = new Date(reportSunday.getTime()); weekStart.setUTCDate(weekStart.getUTCDate() - 6);
      var boardHandled = true;
      var boardSent = false;
      var boardAt = state.pendingBoard?.week === reportKey ? state.pendingBoard.at : sampledAt;
      try {
        if (sampledAt < boardAt + FOLLOWER_NOTICE_TTL) {
          notified += await sendFollowerMessages(onebotClient, room, [{
            template: roomSetting(room, "followerBoardTemplate", config), vars: {
              name: await resolveStreamerName(room, config), fans: fans, change: Math.abs(change), delta: change,
              changeSign: change > 0 ? "+" : (change < 0 ? "-" : ""), trendMessage: trendTemplate,
              weekStart: formatDate(weekStart), weekEnd: formatDate(reportSunday)
            }
          }], ["follower-board", uid, reportKey], boardAt);
          boardSent = true;
        }
      } catch (error) {
        var retryBoard = canRetryFollowerNotice(onebotClient, error, boardAt);
        boardHandled = Boolean(error?.code?.startsWith("QQ_")) && !retryBoard;
        if (retryBoard) state.pendingBoard = { week: reportKey, at: boardAt };
        if (!["QQ_PAUSED", "QQ_EXPIRED", "QQ_UNAUTHORIZED", "QQ_STOPPED"].includes(error?.code)) {
          errors++;
          console.warn("[Followers] 群 %s 周报未确认 [%s]", room.groupId, error?.code || "UNKNOWN");
        }
      }
      if (boardHandled) {
        delete state.pendingBoard;
        if (boardSent) state.weeklySentWeek = reportKey;
        state.weeklyAttemptedWeek = reportKey;
        state.weeklyBase = fans;
        state.weeklyBaseAt = sampledAt;
        if (state.sawLiveOnSunday === reportKey) delete state.sawLiveOnSunday;
      }
    }

    state.lastFans = fans;
    state.sampledAt = sampledAt;
    snapshots[uid] = { fans: fans, sampledAt };
  }

  if (persist) await saveConfig(config);
  return { checked: watched.length, notified: notified, errors: errors };
}

module.exports = { checkFollowers: checkFollowers, buildFollowerMessage: buildFollowerMessage };
