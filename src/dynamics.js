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

const { getUserDynamics, resolveUidByRoomId } = require("./bilibili");
const { saveConfig, roomSetting, withConfigLock } = require("./config");

// 单个主播单轮最多转发条数，防止一次性刷屏
var MAX_FORWARD_PER_ROUND = 5;
// 只转发 24 小时内发布的动态（毫秒），超出窗口的旧动态（含置顶）一律跳过
var DYNAMIC_WINDOW_MS = 24 * 60 * 60 * 1000;
// 直播动态类型：一律不转发。开播提醒已由开播通知模块发送，
// 再转发"发布了直播动态"会对同一事件重复打扰（需求：动态转发不转发直播动态）。
var LIVE_DYNAMIC_TYPES = { "DYNAMIC_TYPE_LIVE": 1, "DYNAMIC_TYPE_LIVE_RCMD": 1 };

// 日志用动态正文摘要：压平空白并截断
function briefText(value, maxLength) {
  var text = String(value || "").replace(/\s+/g, " ").trim();
  if (text.length > maxLength) return text.slice(0, maxLength) + "…";
  return text;
}

function createDynamicsMonitor(napcatClient, getConfig) {
  // 发送一条动态：文本段 + 封面图段。投稿视频可按 opts 决定封面是否携带、是否合并到信息中。
  // resolve(true) 表示文本已发出；resolve(false) 表示发送失败，由调用方决定是否重试。
  function sendDynamic(gid, dyn, opts) {
    var text = formatDynamic(dyn, opts);
    var isVideo = dyn.type === "DYNAMIC_TYPE_AV";
    var segments = [{ type: "text", data: { text: text } }];

    // 是否携带封面/图片：投稿视频按 showVideoCover，图文动态按 showDynamicPic
    var wantCover = isVideo
      ? (!!dyn.pic && (!opts || opts.cover !== false))
      : (!!dyn.pic && (!opts || opts.pic !== false));
    if (wantCover) {
      // 是否合并到信息中：投稿视频按 videoCoverInline，图文动态按 dynamicPicInline
      var inline = isVideo
        ? (!opts || opts.videoInline !== false)
        : (!opts || opts.dynamicInline !== false);
      if (inline) {
        segments.push({ type: "image", data: { url: dyn.pic } });
        return napcatClient.sendGroupMsg(gid, segments)
          .then(function () { return true; })
          .catch(function () { console.error("[动态] 转发发送失败"); return false; });
      }
      // 不合并：先发文本消息，再单独发一张封面图消息。
      // 文本发出即视为成功（封面失败仅记录），避免下轮重发正文造成刷屏。
      return napcatClient.sendGroupMsg(gid, segments)
        .then(function () {
          napcatClient.sendGroupMsg(gid, [{ type: "image", data: { url: dyn.pic } }])
            .catch(function () { console.error("[动态] 封面图发送失败"); });
          return true;
        })
        .catch(function () { console.error("[动态] 转发发送失败"); return false; });
    }

    return napcatClient.sendGroupMsg(gid, segments)
      .then(function () { return true; })
      .catch(function () { console.error("[动态] 转发发送失败"); return false; });
  }

  // 动态类型 -> 中文动作描述（用于转发文案）
  var DYNAMIC_TYPE_LABEL = {
    "DYNAMIC_TYPE_DRAW": "发布了图文动态",
    "DYNAMIC_TYPE_WORD": "发布了文字动态",
    "DYNAMIC_TYPE_AV": "发布了视频",
    "DYNAMIC_TYPE_FORWARD": "转发了动态",
    "DYNAMIC_TYPE_LIVE": "发布了直播动态",
    "DYNAMIC_TYPE_LIVE_RCMD": "发布了直播动态",
    "DYNAMIC_TYPE_ARTICLE": "发布了专栏",
    "DYNAMIC_TYPE_MUSIC": "发布了音乐",
    "DYNAMIC_TYPE_COMMON_SQUARE": "发布了动态"
  };

  // 读取转发选项（投稿视频 + 图文动态），每对象覆盖优先，缺省跟随全局
  function getForwardOpts(room, config) {
    return {
      // 投稿视频
      duration: roomSetting(room, "showVideoDuration", config) !== false,
      desc: roomSetting(room, "showVideoDesc", config) !== false,
      cover: roomSetting(room, "showVideoCover", config) !== false,
      videoInline: roomSetting(room, "videoCoverInline", config) !== false,
      // 图文动态
      text: roomSetting(room, "showDynamicText", config) !== false,
      pic: roomSetting(room, "showDynamicPic", config) !== false,
      dynamicInline: roomSetting(room, "dynamicPicInline", config) !== false
    };
  }

  // 秒 -> mm:ss 或 hh:mm:ss
  function formatSeconds(total) {
    total = Number(total) || 0;
    if (total <= 0) return "";
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = Math.floor(total % 60);
    function pad(n) { return n < 10 ? "0" + n : "" + n; }
    if (h > 0) return h + ":" + pad(m) + ":" + pad(s);
    return pad(m) + ":" + pad(s);
  }

  // 从动态对象构建转发文本（动态正文完整拼入消息）
  // opts: 投稿视频选项 { duration, desc }，缺省均携带
  function formatDynamic(dyn, opts) {
    // ===== 视频投稿（DYNAMIC_TYPE_AV）：用视频专属格式转发 =====
    if (dyn.type === "DYNAMIC_TYPE_AV") {
      var vtitle = dyn.text ? String(dyn.text).trim() : "";
      var lines = "【投稿】主播发布了新视频";
      if (vtitle) lines += "\n\n" + vtitle;
      // 时长开关（默认携带）
      if ((!opts || opts.duration !== false) && dyn.duration) {
        var durText = formatSeconds(dyn.duration);
        if (durText) lines += "\n时长：" + durText;
      }
      // 简介开关（默认携带）
      if ((!opts || opts.desc !== false) && dyn.desc) {
        var vdesc = String(dyn.desc);
        if (vdesc.length > 300) vdesc = vdesc.slice(0, 300) + "…";
        lines += "\n" + vdesc;
      }
      var vlink = dyn.bvid ? "https://www.bilibili.com/video/" + dyn.bvid : ("https://t.bilibili.com/" + dyn.id);
      lines += "\n\n链接：" + vlink;
      return lines;
    }

    // ===== 其它动态 =====
    var text = dyn.text ? String(dyn.text).replace(/\s+/g, " ").trim() : "";
    // 文本过长截断，避免刷屏
    if (text.length > 500) text = text.slice(0, 500) + "…";
    var action = (dyn.type && DYNAMIC_TYPE_LABEL[dyn.type]) || "发布了新动态";
    var lines2 = "【动态】主播" + action;
    // 动态内容开关（默认携带）
    if (text && (!opts || opts.text !== false)) lines2 += "\n\n" + text;
    lines2 += "\n\n链接：https://t.bilibili.com/" + dyn.id;
    return lines2;
  }

  // 读取某对象的去重集合（兼容旧格式：字符串 -> 单元素数组）
  function getForwardedSet(records, uid) {
    var key = String(uid);
    var rec = records[key];
    if (Array.isArray(rec)) return rec.slice();
    if (rec) return [String(rec)];
    return [];
  }

  // ===== 手动转发的按群去重标记 =====
  // 手动转发只发一个群，若直接写入按 UID 的全局去重集合，同主播其它监听群
  // 会被自动轮询跳过、永远收不到该动态。因此手动转发记录到
  // runtime.dynamicManual[uid] = [{ id, gid }]，自动轮询发送时跳过
  // "该群已手动收到"的目标群，其余群正常转发。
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
    list.push({ id: String(dynId), gid: String(groupId || "") });
    if (list.length > 200) list = list.slice(list.length - 200);
    manualMap[String(uid)] = list;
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
      var uid = await resolveUidByRoomId(room.roomId);
      if (uid) room.uid = uid;
      return uid;
    }
    return null;
  }

  /**
   * 执行一轮动态检查：对所有开启动态转发的对象，按 UID 去重拉取，转发到对应群。
   * 全程持有配置互斥锁：与直播状态检查等长周期读改写任务串行，
   * 避免本模块 finally 里的 saveConfig 用旧快照回滚 runtime.status（导致重复开播通知）
   * 或被回滚 runtime.dynamic（导致重复转发）。
   */
  function checkAndForward() {
    return withConfigLock(function () { return runCheckAndForward(); });
  }

  async function runCheckAndForward() {
    var config = getConfig();
    if (!config) return { checked: 0, dynChecked: 0, videoChecked: 0, forwarded: 0, forwardedDynamic: 0, forwardedVideo: 0, errors: 0, skipped: "no_config" };

    var rooms = config.rooms || [];
    // 两个独立开关：图文/普通动态(dynamicNotify) 与 投稿视频(videoNotify)
    var dynRooms = rooms.filter(function (r) { return isDynamicEnabled(r, config); });
    var videoRooms = rooms.filter(function (r) { return isVideoEnabled(r, config); });
    if (dynRooms.length === 0 && videoRooms.length === 0) {
      console.log("[动态] 检查跳过：没有开启动态转发/投稿视频转发的监听对象");
      return { checked: 0, dynChecked: dynRooms.length, videoChecked: videoRooms.length, forwarded: 0, forwardedDynamic: 0, forwardedVideo: 0, errors: 0, skipped: "disabled" };
    }
    if (!config.dynamicCookie || typeof config.dynamicCookie !== "string" || config.dynamicCookie.length === 0) {
      console.log("[动态] 检查跳过：未配置B站Cookie");
      return { checked: 0, dynChecked: dynRooms.length, videoChecked: videoRooms.length, forwarded: 0, forwardedDynamic: 0, forwardedVideo: 0, errors: 1, skipped: "no_cookie" };
    }
    console.log("[动态] 开始检查（图文动态对象 " + dynRooms.length + " 个，投稿视频对象 " + videoRooms.length + " 个）...");

    // 确保 runtime 结构存在（防止写入时 TypeError）
    if (!config.runtime || typeof config.runtime !== "object") { config.runtime = {}; }
    if (!config.runtime.dynamic || typeof config.runtime.dynamic !== "object") { config.runtime.dynamic = {}; }
    var records = config.runtime.dynamic || {};
    var manualMap = ensureManualMap(config);
    var forwarded = 0;       // 总数（兼容）
    var dynForwarded = 0;    // 图文动态转发数
    var videoForwarded = 0;  // 投稿视频转发数
    var errors = 0;

    try {
      // ===== 按 UID 分组（区分图文群 / 视频群），同一主播只拉取一次动态 =====
      var uidDynGroups = {};   // uid -> [图文动态群]
      var uidVideoGroups = {}; // uid -> [投稿视频群]
      for (var i = 0; i < dynRooms.length; i++) {
        var r1 = dynRooms[i];
        // 单个旧房间反查失败只影响自己：中断整轮会让其它对象的动态检查停摆
        var u1 = null;
        try { u1 = await ensureUid(r1); } catch (eUid1) { u1 = null; }
        if (!u1) { errors++; continue; }
        if (!uidDynGroups[u1]) uidDynGroups[u1] = [];
        uidDynGroups[u1].push(r1);
      }
      for (var j = 0; j < videoRooms.length; j++) {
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
          var forwardedSet = getForwardedSet(records, uidStr);
          var nowMs = Date.now();
          var fresh = [];
          for (var di = 0; di < dynamics.length; di++) {
            var did = String(dynamics[di].id);
            // 直播动态不转发（开播提醒由开播通知模块负责）
            if (LIVE_DYNAMIC_TYPES[dynamics[di].type]) {
              continue;
            }
            // 24 小时过滤：超过 24 小时的动态(含置顶旧动态)跳过
            if (dynamics[di].ts && (nowMs - dynamics[di].ts * 1000) > DYNAMIC_WINDOW_MS) {
              continue;
            }
            // 已转发集合去重：只要转发过的 id 一律不再转发
            if (forwardedSet.indexOf(did) !== -1) {
              continue;
            }
            fresh.push(dynamics[di]);
          }
          console.log("[动态] uid=" + uidStr + " 动态" + dynamics.length + "条, 已转发" + forwardedSet.length + "条, 待转发=" + fresh.length);
          // 按发布时间排序，从旧到新转发，保持阅读顺序
          fresh.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
          if (fresh.length > MAX_FORWARD_PER_ROUND) {
            fresh = fresh.slice(fresh.length - MAX_FORWARD_PER_ROUND);
          }

          // 转发：按动态类型分流到对应开关的群
          for (var fi = 0; fi < fresh.length; fi++) {
            var dyn = fresh[fi];
            // 视频投稿 -> 投稿视频开关的群；其它 -> 图文动态开关的群
            var targets = (dyn.type === "DYNAMIC_TYPE_AV") ? videoTargets : dynTargets;
            if (!targets || targets.length === 0) {
              // 无对应开关的群：不转发、也不去重（等用户开启对应开关后下轮再转）
              continue;
            }
            var sendResults = [];
            for (var gi = 0; gi < targets.length; gi++) {
              var gr = targets[gi];
              // 该群已通过"手动转发"收到过这条动态：跳过，其余群正常转发
              if (hasManualMarker(manualMap, uidStr, dyn.id, gr.groupId)) continue;
              // 按该对象的投稿选项发送（时长/简介/封面/合并）
              var sentOk = await sendDynamic(gr.groupId, dyn, getForwardOpts(gr, config));
              if (sentOk) {
                forwarded++;
                if (dyn.type === "DYNAMIC_TYPE_AV") {
                  videoForwarded++;
                } else {
                  dynForwarded++;
                }
                console.info("[动态] 已转发到群 " + gr.groupId + "：" + (DYNAMIC_TYPE_LABEL[dyn.type] || "发布了新动态") +
                  "：" + briefText(dyn.text, 60) + "（动态 " + dyn.id + "）");
              } else {
                errors++;
              }
              sendResults.push(sentOk);
            }
            // 全部群发送失败（多为 NapCat/网络瞬时故障）时不计入去重，下一轮自动重试；
            // 只要有一群成功就去重，避免个别群永久失败导致已成功群反复收到重复消息。
            var allFailed = sendResults.length > 0 && sendResults.every(function (ok) { return !ok; });
            var fid = String(dyn.id);
            if (!allFailed && forwardedSet.indexOf(fid) === -1) forwardedSet.push(fid);
          }
          // 持久化：已转发集合写入 records（限制长度，防无限增长）
          if (forwardedSet.length > 200) {
            forwardedSet = forwardedSet.slice(forwardedSet.length - 200);
          }
          records[uidStr] = forwardedSet;
        } catch (e) {
          errors++;
          var emsg = (e && e.message) ? String(e.message) : "未知错误";
          console.error("[动态] uid=" + uidStr + " 处理失败：" + emsg + (emsg.indexOf("风控") !== -1 ? "（临时风控，下轮自动重试）" : ""));
        }
      }
    } finally {
      // 无条件持久化：无论本轮转发成功、失败、或部分对象出错，
      // 都把最新的去重记录与 uid 缓存落盘，防止重启后重复转发
      try {
        saveConfig(config);
      } catch (se) {
        console.error("[动态] 保存配置失败");
      }
    }

    console.log("[动态] 检查完成：图文转发 " + dynForwarded + " 条，投稿转发 " + videoForwarded + " 条，错误 " + errors + " 个");
    return {
      checked: dynRooms.length + videoRooms.length,
      dynChecked: dynRooms.length,
      videoChecked: videoRooms.length,
      forwarded: forwarded,
      forwardedDynamic: dynForwarded,
      forwardedVideo: videoForwarded,
      errors: errors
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
    } catch (e) {
      var emsg = (e && e.message) ? String(e.message) : "预览失败";
      return { ok: true, skipped: "error", message: emsg };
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
    } catch (e) {
      var emsg2 = (e && e.message) ? String(e.message) : "预览失败";
      return { ok: true, skipped: "error", message: emsg2 };
    }
  }

  /**
   * 手动转发某对象最新一条（动态或视频投稿），并计入去重记录。
   * 与自动检查一样持有配置互斥锁，避免发送期间的旧快照落盘回滚 runtime。
   */
  async function forwardLatest(room, picker, failMsg) {
    return withConfigLock(function () { return runForwardLatest(room, picker, failMsg); });
  }

  async function runForwardLatest(room, picker, failMsg) {
    var config = getConfig();
    if (!config) return { ok: false, message: "配置读取失败" };
    if (!room || !room.groupId) return { ok: false, message: "该对象未配置QQ群号" };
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

    // 按该对象的投稿选项发送（时长/简介/封面/合并）
    var sentOk = await sendDynamic(room.groupId, dyn, getForwardOpts(room, config));
    if (!sentOk) {
      // 发送失败不计入去重记录，用户稍后重试或下一轮自动转发都不会丢失
      return { ok: false, message: "消息发送失败（NapCat 不可用或群消息被拒），请稍后重试" };
    }
    console.info("[动态] 已手动转发到群 " + room.groupId + "：" + (DYNAMIC_TYPE_LABEL[dyn.type] || "发布了新动态") +
      "：" + briefText(dyn.text, 60) + "（动态 " + dyn.id + "）");

    // 计入按群去重标记，避免自动监测重复转发到本群；
    // 注意不写入按 UID 的全局去重集合——同主播的其它监听群仍需自动转发这条动态。
    try {
      markManualForwarded(config, uid, dyn.id, room.groupId);
      saveConfig(config);
    } catch (se) {
      console.error("[动态] 保存去重记录失败");
    }

    return { ok: true, dynamic: dyn, uid: String(uid) };
  }

  // 转发最新一条动态
  function forwardLatestForRoom(room) {
    return forwardLatest(room, getLatestDynamic, "暂无动态可转发");
  }

  // 转发最新一条视频投稿
  function forwardLatestVideoForRoom(room) {
    return forwardLatest(room, getLatestVideo, "暂无视频投稿可转发");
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
