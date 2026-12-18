"use strict";

/**
 * 直播报告模块（集成自 StarBot 直播报告生成器的数据采集层）
 *
 * StarBot Node 版只负责"给参数 -> 出图"；本模块在 StreamBot 内补齐数据层：
 * - 通过 danmu-ws 的弹幕 WebSocket 采集直播期间的弹幕、礼物（含新版 SEND_GIFT_V2）、盲盒、SC、大航海事件；
 * - 在开播时记录粉丝/粉丝团（勋章点亮数）/大航海基线，下播后重新获取，构成"变动"数据；
 *   （粉丝团接口需要登录，使用配置的 B站 Cookie，未配置时该行显示 "?"）
 * - 下播后等待一段缓冲时间，构建 param 调用生成器出图，并按模板通过
 *   OneBot HTTP API 发送到开启了直播报告的 QQ 群。
 *
 * 配置：
 * - config.liveReportEnabled        全局总开关
 * - config.liveReportTemplate       消息模板（{{name}} {{roomId}} {{duration}} {{report:image}}）
 * - config.liveReportOptions        报告内容选项（LiveReport 模型字段）
 * - room.settings.liveReportEnabled 每个监听对象独立开关（缺省跟随全局）
 * - room.settings.liveReportOptions 每个监听对象独立的报告内容选项（缺省跟随全局）
 *
 * 采集数据持久化到 data/live-report-data.json（与 config.json 分离，避免超出配置体积限制），
 * 进程重启后若主播仍在直播，可恢复累计数据继续统计。
 */

const fs = require("fs");
const path = require("path");
const { loadConfig, roomSetting, sanitizeLiveReportOptions, DEFAULT_LIVE_REPORT_TEMPLATE, DEFAULT_LIVE_REPORT_OPTIONS } = require("./config");
const { getFollowerCount, fetchJson } = require("./bilibili");
const { parseGuard, GUARD_NAME, MATCH_WINDOW } = require("./guard-event");
const { matchesRoom } = require("./room-match");
const { getStreamerName } = require("./streamer-name");
const { generateLiveReport, getResourceDir } = require("./report-generator");

// 与 config.js 保持一致的数据目录（测试可用 STREAM_ROBOT_DATA_DIR 覆盖）
const DATA_DIR = (typeof process.env.STREAM_ROBOT_DATA_DIR === "string" && process.env.STREAM_ROBOT_DATA_DIR.trim())
  ? path.resolve(process.env.STREAM_ROBOT_DATA_DIR.trim())
  : path.join(__dirname, "..", "data");
const DATA_PATH = path.join(DATA_DIR, "live-report-data.json");
const DATA_VERSION = 1;

// 采集上限（内存与持久化体积保护）
const LIMITS = {
  allDanmu: 5000,          // 词云用弹幕原文条数
  diagram: 20000,          // 每类互动曲线点数
  boxProfitDiagram: 5000,  // 盲盒盈亏曲线点数
  rankPersons: 100,        // 排行榜保留人数（生成时再截取前 N 名）
  faceCache: 1000,         // 头像缓存条数
  hashToUid: 2000,         // 弹幕 user_hash -> uid 学习条数
  hashRank: 2000,          // uid 未知的隐私弹幕（按 user_hash 聚合）条数
  recorders: 50            // 同时采集的房间数
};

// 同一次上舰（开通/续费）会同时触发 GUARD_BUY、USER_TOAST_MSG、USER_TOAST_MSG_V2 三条事件，
// 以 (uid, 等级, start_time) 在此窗口内去重，只统计一次
const GUARD_DEDUP_MS = 5 * 60 * 1000;

// SUPER_CHAT_MESSAGE 与 SUPER_CHAT_MESSAGE_JPN 是同一条 SC 的两条推送，
// 按 data.id 在此窗口内去重，避免 SC 收益/排行翻倍
const SC_DEDUP_MS = 10 * 60 * 1000;
const EVENT_DEDUP_MS = 10 * 60 * 1000;
const GIFT_DIAGNOSTIC_DEFAULTS = {
  receivedV1: 0, receivedV2: 0, counted: 0, blind: 0, silver: 0,
  unknownCoin: 0, missingPrice: 0, missingUid: 0, invalidV1: 0, invalidV2: 0,
  duplicate: 0, zeroValue: 0, invalidQuantity: 0
};

// 下播后等待尾部事件（SC/礼物补推）的缓冲时间
const END_GRACE_MS = 90 * 1000;
// 进程内自动保存间隔
const AUTOSAVE_MS = 60 * 1000;
// 结束后数据保留时长（超时清理）
const RECORDER_RETENTION_MS = 24 * 60 * 60 * 1000;

const GUARD_TIER_FIELD = { 1: "governor", 2: "commander", 3: "captain" };

/**
 * 获取粉丝团人数（勋章点亮数），与原版 StarBot get_fans_medal_info 一致。
 * 该接口需要登录，使用配置的 B站 Cookie（SESSDATA）；无 Cookie、接口失败或数据异常时返回 -1（报告显示 ?）。
 */
async function getFansMedalCount(roomId, uid, cookie) {
  try {
    var sess = normalizeSessdata(cookie);
    if (!roomId || !uid || !sess) return -1;
    var url = "https://api.live.bilibili.com/xlive/app-ucenter/v1/fansMedal/fans_medal_info" +
      "?target_id=" + encodeURIComponent(String(uid)) +
      "&room_id=" + encodeURIComponent(String(roomId));
    var res = await fetchJson(url, { Cookie: sess });
    if (res && res.code === 0 && res.data &&
        typeof res.data.fans_medal_light_count === "number" &&
        res.data.fans_medal_light_count >= 0) {
      return res.data.fans_medal_light_count;
    }
  } catch (e) { /* 失败回退 */ }
  return -1;
}

const BILI_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

// ===========================================================================
// 工具函数
// ===========================================================================

function pad2(n) { return n < 10 ? "0" + n : "" + n; }

/** 与 StarBot timestampFormat 的 "%m/%d %H:%M:%S" 输出一致 */
function formatStamp(tsSec) {
  // 直播协议的时间按北京时间展示，与服务器所在时区无关。
  var d = new Date((tsSec + 8 * 3600) * 1000);
  return pad2(d.getUTCMonth() + 1) + "/" + pad2(d.getUTCDate()) + " " +
    pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes()) + ":" + pad2(d.getUTCSeconds());
}

function safeNumber(v, fallback) {
  var n = Number(v);
  return Number.isFinite(n) ? n : (fallback != null ? fallback : 0);
}

/** 上游可能使用秒或毫秒；0/缺失值不能作为有效事件时间。 */
function eventTimestamp(value) {
  var n = Number(value);
  if (!Number.isFinite(n) || n < 1000000000) return 0;
  return Math.floor(n >= 100000000000 ? n / 1000 : n);
}

function messageTimestamp(v) {
  if (!v) return 0;
  if (String(v.cmd || "").indexOf("DANMU_MSG") === 0) {
    return eventTimestamp(v.info && v.info[0] && v.info[0][4]);
  }
  var data = v.data || {};
  if (data.data && typeof data.data === "object" && !data.pb) data = data.data;
  const timestamp = eventTimestamp(data.timestamp) || eventTimestamp(v.data?.timestamp);
  if (timestamp) return timestamp;
  if (String(v.cmd || "").startsWith("SUPER_CHAT_MESSAGE")) return eventTimestamp(data.start_time);
  if (v.cmd === "GUARD_BUY" || v.cmd === "USER_TOAST_MSG" || v.cmd === "USER_TOAST_MSG_V2") {
    return eventTimestamp(data.start_time) || eventTimestamp(data.guard_info?.start_time) ||
      eventTimestamp(v.data?.start_time) || eventTimestamp(v.data?.guard_info?.start_time);
  }
  return 0;
}

function stableEventId(value) {
  if (typeof value !== "string" && typeof value !== "number") return "";
  var id = String(value).trim();
  return id && id !== "0" && id.length <= 128 ? id : "";
}

/** 金额（元）格式化：保留两位小数，负数带符号（盲盒盈亏可为负） */
function fmtYuan(v) {
  var n = safeNumber(v, 0);
  var rounded = Math.round(Math.abs(n) * 100) / 100;
  return (n < 0 ? "-" : "") + rounded.toFixed(2);
}

/** 控制台事件日志用的正文摘要：压平空白并截断 */
function briefEventText(text, max) {
  var t = String(text || "").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max) + "…" : t;
}

/** 事件日志里的用户显示名：昵称缺失时退回 UID */
function displayName(uid, uname) {
  var n = String(uname || "").trim();
  return n || ("UID " + uid);
}

function cloneDefaults() {
  return JSON.parse(JSON.stringify(DEFAULT_LIVE_REPORT_OPTIONS));
}

/** 按插入顺序裁剪 Map 条数（超出容量时淘汰最早写入的键） */
function pruneMap(map, cap) {
  var keys = Object.keys(map);
  if (keys.length <= cap) return;
  for (var i = 0; i < keys.length - cap; i++) delete map[keys[i]];
}

/**
 * 规范化用户配置的 B站 Cookie（URL 解码 + 补 SESSDATA= 前缀），
 * 与 bilibili.js 中动态接口的 Cookie 处理一致，供需要登录的接口使用
 */
function normalizeSessdata(cookie) {
  var raw = String(cookie || "").trim();
  if (!raw) return "";
  var decoded = raw;
  try {
    var d = decodeURIComponent(raw);
    if (d !== raw) decoded = d;
  } catch (e) { /* 含非法 % 序列时保持原样 */ }
  if (decoded.indexOf("=") === -1) decoded = "SESSDATA=" + decoded;
  return decoded.replace(/;\s*$/, "");
}

// ===========================================================================
// 持久化
// ===========================================================================

function saveDataFile(recorders) {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    var payload = { version: DATA_VERSION, recorders: {}, savedAt: Date.now() };
    var count = 0;
    for (var uid in recorders) {
      if (!Object.prototype.hasOwnProperty.call(recorders, uid)) continue;
      if (count >= LIMITS.recorders) break;
      payload.recorders[uid] = recorders[uid].serialize();
      count++;
    }
    var tmp = DATA_PATH + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(payload), { encoding: "utf-8", mode: 0o600 });
    fs.renameSync(tmp, DATA_PATH);
  } catch (e) {
    console.error("[直播报告] 采集数据保存失败：" + (e && e.message ? e.message : ""));
  }
}

function loadDataFile() {
  try {
    if (!fs.existsSync(DATA_PATH)) return null;
    var raw = fs.readFileSync(DATA_PATH, "utf-8");
    if (raw.length > 12 * 1024 * 1024) return null; // 体积保护
    var parsed = JSON.parse(raw);
    if (!parsed || parsed.version !== DATA_VERSION || !parsed.recorders || typeof parsed.recorders !== "object") return null;
    return parsed;
  } catch (e) {
    return null;
  }
}

// ===========================================================================
// 采集器（单个直播间）
// ===========================================================================

function newRecorderState(uid, roomId, uname) {
  return {
    uid: String(uid || ""),
    roomId: Number(roomId) || 0,
    uname: String(uname || "未知主播"),
    live: false,
    startTs: 0,
    endTs: 0,
    finalized: true,
    lastEventMs: Date.now(), // 最近一次收到事件的时间（用于残留采集器清理）
    baseline: null,          // { fans, guard, medal, ts }
    after: null,             // 下播后采集的 { fans, guard, medal }
    // 累计数据（JSON 友好结构）
    danmuEventCount: 0,      // 收到的 DANMU_MSG 事件数（含格式异常或无文本事件）
    danmuMissingUidCount: 0, // 有文本但无法解析发送者 UID 的弹幕数
    danmuDuplicateCount: 0,
    outOfSessionCount: 0,
    eventSeen: {},           // 仅按上游明确的消息/交易 ID 去重
    danmuCount: 0,
    danmuPersons: {},        // uid -> uname
    danmuRank: {},           // uid -> { n: uname, f: face, c: count }
    allDanmu: [],
    boxCount: 0,
    boxPersons: {},          // uid -> true
    boxProfitTotal: 0,       // 元
    boxRank: {},             // uid -> { n, f, c } 盲盒数量
    boxProfitRank: {},       // uid -> { n, f, c } 盲盒盈亏（元，可为负）
    boxProfitDiagram: [],    // 累计盈亏（元）
    giftProfit: 0,           // 元（不含盲盒）
    giftPersons: {},         // uid -> true
    giftRank: {},            // uid -> { n, f, c }（金额，元）
    giftDiagnostics: Object.assign({}, GIFT_DIAGNOSTIC_DEFAULTS),
    scProfit: 0,
    scPersons: {},
    scRank: {},              // uid -> { n, f, c }（金额，元）
    scSeen: {},              // SC 去重：id -> 首次见到的时间戳
    guardCounts: { governor: 0, commander: 0, captain: 0 }, // 开通人次
    guardInfos: { governor: {}, commander: {}, captain: {} }, // uid -> { n, f, m }（月数，重复开通累加）
    guardPersons: {},        // uid -> true（大航海互动曲线人数）
    guardSeen: {},           // uid:等级:开始时间 -> 首见时间和待补全的月数信息
    hashToUid: {},           // 弹幕 user_hash -> uid（从可识别弹幕学习，用于归并隐私弹幕）
    hashRank: {},            // uid 未知的隐私弹幕：user_hash -> { n: 打码昵称, c: 条数 }
    diagrams: { danmu: [], box: [], gift: [], sc: [], guard: [] }, // [ts, weight]
    faceCache: {}            // uid -> face url
  };
}

/** 兼容旧版持久化数据：补齐新增的采集字段 */
function ensureStateFields(st) {
  if (!st || typeof st !== "object") return st;
  st.giftDiagnostics = Object.assign(
    {},
    GIFT_DIAGNOSTIC_DEFAULTS,
    st.giftDiagnostics || {}
  );
  if (!st.eventSeen || typeof st.eventSeen !== "object") st.eventSeen = {};
  st.danmuDuplicateCount = safeNumber(st.danmuDuplicateCount, 0);
  st.outOfSessionCount = safeNumber(st.outOfSessionCount, 0);
  if (!st.guardSeen || typeof st.guardSeen !== "object") st.guardSeen = {};
  if (!st.scSeen || typeof st.scSeen !== "object") st.scSeen = {};
  if (!st.hashToUid || typeof st.hashToUid !== "object") st.hashToUid = {};
  if (!st.hashRank || typeof st.hashRank !== "object") st.hashRank = {};
  if (!Number.isFinite(st.lastEventMs) || st.lastEventMs <= 0) {
    // 旧文件无该字段：已结束的用结束时间，否则视为当前（给恢复流程留出清理宽限）
    st.lastEventMs = st.endTs ? st.endTs * 1000 : Date.now();
  }
  return st;
}

class Recorder {
  constructor(state) {
    this.state = ensureStateFields(state) || newRecorderState("", 0, "");
    this.dirty = false;
  }

  serialize() {
    // 状态本身即 JSON 友好结构，直接浅拷贝
    return JSON.parse(JSON.stringify(this.state));
  }

  touch() {
    this.dirty = true;
  }

  face(uid, fallback) {
    var f = this.state.faceCache[String(uid)];
    return f || fallback || "";
  }

  rememberFace(uid, face) {
    if (!uid || !face || typeof face !== "string") return;
    if (face.indexOf("http") !== 0) return;
    var cache = this.state.faceCache;
    cache[String(uid)] = face;
    var keys = Object.keys(cache);
    if (keys.length > LIMITS.faceCache) {
      for (var i = 0; i < keys.length - LIMITS.faceCache; i++) delete cache[keys[i]];
    }
  }

  /** 更新一个排行榜 Map（uid -> { n, f, c }），超额时裁剪到前 rankPersons 名 */
  bumpRank(rank, uid, uname, face, delta) {
    var key = String(uid);
    var entry = rank[key];
    if (!entry) { entry = rank[key] = { n: uname || ("UID " + key), f: face || "", c: 0 }; }
    if (uname) entry.n = uname;
    if (face && !entry.f) entry.f = face;
    entry.c += delta;
    this.touch();
    var keys = Object.keys(rank);
    if (keys.length > LIMITS.rankPersons * 2) {
      var sorted = keys.map(function (k) { return [k, rank[k].c]; })
        .sort(function (a, b) { return b[1] - a[1]; })
        .slice(0, LIMITS.rankPersons);
      var keep = {};
      for (var i = 0; i < sorted.length; i++) keep[sorted[i][0]] = rank[sorted[i][0]];
      // 原地替换
      for (var k2 in rank) delete rank[k2];
      for (var k3 in keep) rank[k3] = keep[k3];
    }
  }

  pushDiagram(list, ts, weight, cap) {
    if (list.length >= cap) return;
    list.push([Math.round(ts), Math.round(weight * 100) / 100]);
    this.touch();
  }
}

// ===========================================================================
// 消息段构建
// ===========================================================================

/**
 * 构建直播报告消息段：模板中 {{report:image}} 位置插入 base64 图片段，
 * 其余文本支持 {{name}} {{roomId}} {{duration}} 变量替换。
 */
function buildLiveReportMessage(template, vars, reportBase64) {
  var tpl = String(template || DEFAULT_LIVE_REPORT_TEMPLATE);
  var name = String(vars.name || "");
  var roomId = String(vars.roomId || "");
  var duration = String(vars.duration || "");

  const values = { name, roomId, duration };
  function replaceText(str) {
    return str.replace(/\{\{(name|roomId|duration)\}\}/g, (_, key) => values[key]);
  }

  var marker = "{{report:image}}";
  var parts = tpl.split(marker);
  var message = [];
  for (var i = 0; i < parts.length; i++) {
    var textPart = replaceText(parts[i]);
    if (textPart.length > 0) message.push({ type: "text", data: { text: textPart } });
    if (i < parts.length - 1 && reportBase64) {
      message.push({ type: "image", data: { file: "base64://" + reportBase64 } });
    }
  }
  return message;
}

// ===========================================================================
// param 构建（纯函数，供直播报告生成与预览/测试复用）
// ===========================================================================

// 快照值有效性：-1 是 fetchSnapshot 的"接口失败"哨兵值，不能当作有效数据
function validSnapshotValue(v) {
  return (Number.isInteger(v) && v >= 0) ? v : -1;
}

/** 收尾快照失败时保留未知，由绘图层展示 ? 和未知变动。 */
function resolveAfterValue(afterVal) {
  // 开播基线不能冒充下播人数，也不能证明本场增长为 0。
  return validSnapshotValue(afterVal);
}

/** 排行榜 Map -> [faces, unames, counts]，按数量/金额降序取前 n 名 */
function buildRanking(rank, n, fallbackFace) {
  var faces = [], unames = [], counts = [];
  if (!n || n <= 0) return [faces, unames, counts];
  var entries = Object.keys(rank).map(function (k) { return rank[k]; });
  entries.sort(function (a, b) { return b.c - a.c; });
  entries = entries.slice(0, n);
  for (var i = 0; i < entries.length; i++) {
    faces.push(entries[i].f || fallbackFace || "");
    unames.push(entries[i].n);
    counts.push(Math.round(entries[i].c * 100) / 100);
  }
  return [faces, unames, counts];
}

/** 大航海观众列表 -> [[face, uname, months], ...]，按月数降序 */
function buildGuardList(infos, fallbackFace) {
  var entries = Object.keys(infos).map(function (k) { return infos[k]; });
  entries.sort(function (a, b) { return b.m - a.m; });
  return entries.map(function (e) { return [e.f || fallbackFace || "", e.n, e.m]; });
}

// ===========================================================================
// SEND_GIFT_V2（新版礼物事件）protobuf 解码
// ===========================================================================
// B站已逐步停发旧版 SEND_GIFT，改为 SEND_GIFT_V2（protobuf 载荷，base64 于 data.data.pb）。
// 字段号与 StarBot 的 gift.proto（SendGiftV2）一致：
//   SendGiftV2: 1 uid, 2 uname, 3 face, 9 blind(BlindGift), 10 gifts(repeated GiftData), 15 sender(UserInfo)
//   UserInfo:   1 uid, 2 base(UserBase: 1 uname, 2 base)
//   BlindGift:  2 original_gift_id, 3 original_gift_name, 6 blind_price
//   GiftData:   1 gift_id, 2 gift_name, 3 num, 4 gift_type, 5 price, 6 discount_price,
//               7 total_coin, 8 coin_type, 10 timestamp

/** 读取一个 varint（uid 等值可能超过 32 位，用浮点保证 < 2^53 精度） */
function pbVarint(buf, off) {
  var result = 0, shift = 0, b;
  do {
    if (off >= buf.length) throw new Error("protobuf 数据截断");
    b = buf[off++];
    result += (b & 0x7f) * Math.pow(2, shift);
    shift += 7;
  } while (b & 0x80);
  return [result, off];
}

/** 按 protobuf wire format 展开一层字段：field_no -> 值（重复字段聚合为数组） */
function pbFields(buf) {
  var out = {};
  var off = 0;
  while (off < buf.length) {
    var tag;
    tag = pbVarint(buf, off); off = tag[1];
    var no = Math.floor(tag[0] / 8), wt = tag[0] % 8;
    var val;
    if (wt === 0) {
      val = pbVarint(buf, off); off = val[1]; val = val[0];
    } else if (wt === 1) {
      if (off + 8 > buf.length) throw new Error("protobuf 数据截断");
      val = buf.slice(off, off + 8); off += 8;
    } else if (wt === 2) {
      var len;
      len = pbVarint(buf, off); off = len[1];
      if (off + len[0] > buf.length) throw new Error("protobuf 数据截断");
      val = buf.slice(off, off + len[0]); off += len[0];
    } else if (wt === 5) {
      if (off + 4 > buf.length) throw new Error("protobuf 数据截断");
      val = buf.slice(off, off + 4); off += 4;
    } else {
      throw new Error("不支持的 wire type " + wt);
    }
    if (out[no] === undefined) out[no] = val;
    else if (Array.isArray(out[no])) out[no].push(val);
    else out[no] = [out[no], val];
  }
  return out;
}

function pbFirst(fields, no) {
  var v = fields[no];
  return Array.isArray(v) ? v[0] : v;
}

function pbStr(v) {
  return Buffer.isBuffer(v) ? v.toString("utf8") : "";
}

function pbMsg(v) {
  return Buffer.isBuffer(v) ? pbFields(v) : {};
}

/**
 * 解码 SEND_GIFT_V2 的 protobuf 载荷（base64 字符串）。
 * 返回 { uid, uname, face, sender: { uid, base: { uname } }, blind | null, gifts: [...] }，
 * 解析失败返回 null。
 */
function decodeSendGiftV2(base64) {
  try {
    var buf = Buffer.from(String(base64), "base64");
    if (!buf.length) return null;
    var root = pbFields(buf);
    var sender = pbMsg(pbFirst(root, 15));
    var senderBase = pbMsg(pbFirst(sender, 2));
    var blindRaw = pbFirst(root, 9);
    var blindField = blindRaw !== undefined ? pbMsg(blindRaw) : null;
    var giftsRaw = root[10];
    var giftList = giftsRaw === undefined ? [] : (Array.isArray(giftsRaw) ? giftsRaw : [giftsRaw]);
    var gifts = [];
    for (var i = 0; i < giftList.length; i++) {
      var gf = pbMsg(giftList[i]);
      gifts.push({
        gift_id: safeNumber(pbFirst(gf, 1), 0),
        gift_name: pbStr(pbFirst(gf, 2)),
        num: safeNumber(pbFirst(gf, 3), 0),
        gift_type: safeNumber(pbFirst(gf, 4), 0),
        price: pbFirst(gf, 5),
        // 保留缺失金额，不能在盲盒盈亏中把未知值当作 0。
        discount_price: pbFirst(gf, 6),
        total_coin: pbFirst(gf, 7),
        coin_type: pbStr(pbFirst(gf, 8)),
        timestamp: safeNumber(pbFirst(gf, 10), 0)
      });
    }
    return {
      uid: safeNumber(pbFirst(root, 1), 0),
      uname: pbStr(pbFirst(root, 2)),
      face: pbStr(pbFirst(root, 3)),
      sender: { uid: safeNumber(pbFirst(sender, 1), 0), base: { uname: pbStr(pbFirst(senderBase, 1)) } },
      blind: blindField ? {
        original_gift_id: safeNumber(pbFirst(blindField, 2), 0),
        original_gift_name: pbStr(pbFirst(blindField, 3)),
        blind_price: safeNumber(pbFirst(blindField, 6), 0)
      } : null,
      gifts: gifts
    };
  } catch (e) {
    return null;
  }
}

/**
 * 采集器状态 -> 直播报告 param（与 Python 版 generate_live_report_param 输出结构一致）
 * @param {object} rec 携带 state 的采集器（或 { state } 对象）
 * @param {object} opts 直播报告内容选项
 * @param {string} fallbackFace 无头像时的默认头像路径
 */
function buildParam(rec, opts, fallbackFace) {
  var st = rec.state;
  var start = st.startTs || Math.floor(Date.now() / 1000);
  var end = st.endTs || Math.floor(Date.now() / 1000);
  if (end < start) end = start;
  var totalSec = end - start;
  var hour = Math.floor(totalSec / 3600);
  var minute = Math.floor((totalSec % 3600) / 60);
  var second = totalSec % 60;

  var baseline = st.baseline || { fans: -1, guard: -1, medal: -1 };
  var after = st.after || { fans: -1, guard: -1, medal: -1 };

  // 未识别 uid 的隐私弹幕（按 user_hash 聚合）并入弹幕排行，显示 B站打码昵称
  var danmuRank = st.danmuRank || {};
  var pendingHash = st.hashRank;
  var pendingHashCount = 0;
  if (pendingHash && typeof pendingHash === "object") {
    pendingHashCount = Object.keys(pendingHash).length;
    if (pendingHashCount > 0) {
      danmuRank = {};
      for (var rk in st.danmuRank) danmuRank[rk] = st.danmuRank[rk];
      for (var hk in pendingHash) {
        danmuRank["hash:" + hk] = { n: pendingHash[hk].n, f: "", c: pendingHash[hk].c };
      }
    }
  }

  var param = {
    uname: st.uname,
    room_id: st.roomId,
    start_timestamp: start,
    end_timestamp: end,
    start_time: formatStamp(start),
    end_time: formatStamp(end),
    hour: hour, minute: minute, second: second,

    fans_before: validSnapshotValue(baseline.fans),
    fans_after: resolveAfterValue(after.fans),
    fans_medal_before: validSnapshotValue(baseline.medal),
    fans_medal_after: resolveAfterValue(after.medal),
    guard_before: validSnapshotValue(baseline.guard),
    guard_after: resolveAfterValue(after.guard),

    danmu_count: st.danmuCount,
    danmu_person_count: Object.keys(st.danmuPersons).length + pendingHashCount,
    box_count: st.boxCount,
    box_person_count: Object.keys(st.boxPersons).length,
    box_profit: Math.round(st.boxProfitTotal * 100) / 100,
    gift_profit: Math.round(st.giftProfit * 100) / 100,
    gift_person_count: Object.keys(st.giftPersons).length,
    sc_profit: Math.round(st.scProfit * 100) / 100,
    sc_person_count: Object.keys(st.scPersons).length,
    captain_count: st.guardCounts.captain,
    commander_count: st.guardCounts.commander,
    governor_count: st.guardCounts.governor
  };

  var dr = buildRanking(danmuRank, opts.danmuRanking, fallbackFace);
  param.danmu_ranking_faces = dr[0]; param.danmu_ranking_unames = dr[1]; param.danmu_ranking_counts = dr[2];
  var br = buildRanking(st.boxRank, opts.boxRanking, fallbackFace);
  param.box_ranking_faces = br[0]; param.box_ranking_unames = br[1]; param.box_ranking_counts = br[2];
  var bpr = buildRanking(st.boxProfitRank, opts.boxProfitRanking, fallbackFace);
  param.box_profit_ranking_faces = bpr[0]; param.box_profit_ranking_unames = bpr[1]; param.box_profit_ranking_counts = bpr[2];
  var gr = buildRanking(st.giftRank, opts.giftRanking, fallbackFace);
  param.gift_ranking_faces = gr[0]; param.gift_ranking_unames = gr[1]; param.gift_ranking_counts = gr[2];
  var sr = buildRanking(st.scRank, opts.scRanking, fallbackFace);
  param.sc_ranking_faces = sr[0]; param.sc_ranking_unames = sr[1]; param.sc_ranking_counts = sr[2];

  param.captain_infos = buildGuardList(st.guardInfos.captain, fallbackFace);
  param.commander_infos = buildGuardList(st.guardInfos.commander, fallbackFace);
  param.governor_infos = buildGuardList(st.guardInfos.governor, fallbackFace);

  param.box_profit_diagram = st.boxProfitDiagram.slice();

  // 曲线图：只保留 [start, end] 内的点并按时间排序。
  // 下播缓冲期（90 秒）内到达的尾部补推事件计入各类总量统计，但不进曲线：
  // 绘制层会把超出 end 的点全部截掉，放宽到 end+120 反而会产生越界分桶（NaN）。
  function buildDiagram(list) {
    return list.filter(function (p) { return p[0] >= start && p[0] <= end; })
      .sort(function (a, b) { return a[0] - b[0]; });
  }
  param.danmu_diagram = buildDiagram(st.diagrams.danmu);
  param.box_diagram = buildDiagram(st.diagrams.box);
  param.gift_diagram = buildDiagram(st.diagrams.gift);
  param.sc_diagram = buildDiagram(st.diagrams.sc);
  param.guard_diagram = buildDiagram(st.diagrams.guard);

  param.all_danmu = st.allDanmu.slice();
  return param;
}

// ===========================================================================
// 模块主体
// ===========================================================================

function createLiveReportModule(onebotClient, getConfig, hub, resolveViewer) {
  // 支持注入配置读取器（测试隔离），缺省读取真实配置
  var configLoader = typeof getConfig === "function" ? getConfig : loadConfig;
  var recorders = Object.create(null); // uid -> Recorder
  var finalizeTimers = Object.create(null); // uid -> timer
  var generating = Object.create(null); // uid -> Set<下播标记>（同场去重，新场可独立生成）
  var activeFinalizations = new Set();
  var deliveryGate = null;
  var faceFallbackPath = ""; // 默认头像（资源目录 face.png），懒加载

  // 某监听对象是否开启直播报告（对象个性化设置优先，缺省跟随全局）
  function isReportEnabled(room, config) {
    return !!(room && room.groupId && roomSetting(room, "liveReportEnabled", config) === true);
  }

  function reportOptionsForRoom(room, config) {
    var options = Object.assign(cloneDefaults(), config && config.liveReportOptions || {});
    var roomOptions = roomSetting(room, "liveReportOptions", config);
    if (roomOptions && typeof roomOptions === "object" && !Array.isArray(roomOptions)) {
      options = sanitizeLiveReportOptions(roomOptions, options);
    }
    return options;
  }

  // 找到与实际房间/主播匹配且开启直播报告的监听对象
  function findTargets(session, config) {
    var rooms = (config && Array.isArray(config.rooms)) ? config.rooms : [];
    var out = [];
    for (var i = 0; i < rooms.length; i++) {
      var room = rooms[i];
      if (!isReportEnabled(room, config)) continue;
      if (matchesRoom(room, session)) out.push(room);
    }
    return out;
  }

  // 是否存在任何开启直播报告的对象（决定是否为该会话建立采集器）
  function hasReportTarget(session, config) {
    return findTargets(session, config).length > 0;
  }

  async function ensureFaceFallback() {
    if (faceFallbackPath) return faceFallbackPath;
    try {
      var dir = await getResourceDir();
      var p = path.join(dir, "face.png");
      if (fs.existsSync(p)) faceFallbackPath = p;
    } catch (e) { /* 保持空串 */ }
    return faceFallbackPath;
  }

  // ---- 统计数据获取 ----

  /** 大航海总数（guardTab topList 的 info.num），失败返回 -1 */
  async function getGuardCount(roomId, uid) {
    try {
      var url = "https://api.live.bilibili.com/xlive/app-room/v2/guardTab/topList?roomid=" +
        encodeURIComponent(String(roomId)) + "&page=1&page_size=1" +
        (uid ? "&ruid=" + encodeURIComponent(String(uid)) : "");
      var res = await fetchJson(url);
      if (res && res.code === 0 && res.data && res.data.info && typeof res.data.info.num === "number") {
        return res.data.info.num;
      }
    } catch (e) { /* 失败回退 */ }
    return -1;
  }

  /** 采集一次基线/收尾数据：{ fans, guard, medal }（medal 需要已配置 B站 Cookie，失败 -1 显示 ?） */
  async function fetchSnapshot(roomId, uid) {
    var snap = { fans: -1, guard: -1, medal: -1, ts: Date.now() };
    var cookie = "";
    try {
      var cfg = configLoader();
      cookie = (cfg && cfg.dynamicCookie) || "";
    } catch (e) { /* 无配置时按无 Cookie 处理 */ }
    // 同时发起请求，避免粉丝/粉丝团接口超时拖延开播大航海基线。
    await Promise.all([
      (async function () {
        if (roomId) snap.guard = await getGuardCount(roomId, uid);
      })(),
      (async function () {
        if (uid) {
          try { snap.fans = await getFollowerCount(uid); } catch (e) { /* 保持 -1 */ }
        }
      })(),
      (async function () {
        if (roomId && uid) snap.medal = await getFansMedalCount(roomId, uid, cookie);
      })()
    ]);
    return snap;
  }

  // ---- 采集器生命周期 ----

  function getOrCreateRecorder(session) {
    var uid = String(session.meta.uid || "");
    if (!uid) return null;
    var rec = recorders[uid];
    if (rec) {
      // 会话信息回填（主播改名 / 别名等）
      if (session.meta.uname && rec.state.uname !== session.meta.uname) {
        rec.state.uname = session.meta.uname;
        rec.touch();
      }
      if (!rec.state.roomId && session.actualRoomId) {
        rec.state.roomId = session.actualRoomId;
        rec.touch();
      }
      return rec;
    }
    var count = Object.keys(recorders).length;
    if (count >= LIMITS.recorders) return null;
    rec = new Recorder(newRecorderState(uid, session.actualRoomId, session.meta.uname));
    recorders[uid] = rec;
    // 恢复场景：若当前正在直播（来自轮询状态），补齐开播时间
    seedLiveState(rec, configLoader());
    return rec;
  }

  // 从轮询状态恢复直播中标记（进程重启 / 会话晚于开播建立的场景）
  function seedLiveState(rec, config) {
    if (rec.state.live) return;
    var st = config && config.runtime && config.runtime.status && config.runtime.status[rec.state.uid];
    if (st && Number(st.liveStatus) === 1) {
      var startTs = 0;
      if (st.liveTime) {
        // B站 live_time 是北京时间且无时区标记，显式按 UTC+8 解析；
        // 直接 new Date 会按服务器本地时区解析，非东八区部署时基线时间会偏移
        var mt = /^(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/.exec(String(st.liveTime).trim());
        var t = mt
          ? Date.UTC(Number(mt[1]), Number(mt[2]) - 1, Number(mt[3]), Number(mt[4]), Number(mt[5]), mt[6] ? Number(mt[6]) : 0) - 8 * 3600 * 1000
          : NaN;
        if (!Number.isFinite(t)) t = new Date(String(st.liveTime).replace(/-/g, "/")).getTime();
        if (Number.isFinite(t)) startTs = Math.floor(t / 1000);
      }
      // PREPARING 比轮询更及时。同一场的旧 liveStatus=1 不能取消首次下播
      // 边界；只有更晚的开播时间，或明确收到 LIVE，才允许重新开播。
      if (rec.state.endTs > 0 && (!startTs || startTs <= rec.state.endTs)) return false;
      if (!startTs) startTs = Math.floor(Date.now() / 1000);
      beginLive(rec, startTs, true);
      console.log("[直播报告] " + rec.state.uname + "（房间 " + rec.state.roomId +
        "）根据轮询状态补齐开播，开始采集直播数据");
      return true;
    }
    return false;
  }

  /** 清零上一场直播的累计数据（用于新一场开播，防止上一场数据并入本场报告） */
  function resetSessionStats(st) {
    st.danmuEventCount = 0;
    st.danmuMissingUidCount = 0;
    st.danmuDuplicateCount = 0;
    st.outOfSessionCount = 0;
    st.eventSeen = {};
    st.danmuCount = 0;
    st.danmuPersons = {};
    st.danmuRank = {};
    st.allDanmu = [];
    st.boxCount = 0;
    st.boxPersons = {};
    st.boxProfitTotal = 0;
    st.boxRank = {};
    st.boxProfitRank = {};
    st.boxProfitDiagram = [];
    st.giftProfit = 0;
    st.giftPersons = {};
    st.giftRank = {};
    st.giftDiagnostics = Object.assign({}, GIFT_DIAGNOSTIC_DEFAULTS);
    st.scProfit = 0;
    st.scPersons = {};
    st.scRank = {};
    st.guardCounts = { governor: 0, commander: 0, captain: 0 };
    st.guardInfos = { governor: {}, commander: {}, captain: {} };
    st.guardPersons = {};
    st.guardSeen = {};
    st.scSeen = {};
    st.hashToUid = {};
    st.hashRank = {};
    st.diagrams = { danmu: [], box: [], gift: [], sc: [], guard: [] };
    st.baseline = null;
  }

  function beginLive(rec, startTs, silent) {
    if (rec.state.live) return;
    var st = rec.state;
    // 快速重开（下播缓冲期内重新开播）：沿用原开始时间与累计数据；
    // 其余情况视为新的一场，清零上一场残留（如收尾失败后未清理的数据）
    var isReconnect = st.endTs > 0 && st.finalized === false;
    if (isReconnect) {
      startTs = st.startTs || startTs;
    } else {
      resetSessionStats(st);
      rec.sessionToken = {};
      rec.baselinePromise = null;
    }
    st.live = true;
    st.startTs = startTs;
    st.endTs = 0;
    st.finalized = false;
    st.reportPending = false;
    delete st.reportRetryTargets;
    st.after = null;
    rec.endToken = null;
    rec.touch();
    // 尽早落盘开播边界，减少进程在下一个自动保存周期前退出时丢失整场状态的概率。
    saveDataFile(recorders);
    // 取消可能存在的 finalize 定时器（快速重开的场景）
    if (finalizeTimers[rec.state.uid]) {
      clearTimeout(finalizeTimers[rec.state.uid]);
      delete finalizeTimers[rec.state.uid];
    }
    if (!silent) {
      console.log("[直播报告] " + rec.state.uname + "（房间 " + rec.state.roomId + "）开播，开始采集直播数据");
    }
    // 快速重开保留本场最初的基线，也复用尚未完成的请求。
    if (st.baseline || rec.baselinePromise) return;
    var sessionToken = rec.sessionToken;
    // 异步采集基线（粉丝/粉丝团/大航海），失败不阻塞采集。
    // 较早场次的慢请求不能覆盖新一场的数据。
    rec.baselinePromise = fetchSnapshot(st.roomId, st.uid).then(function (snap) {
      if (rec.sessionToken === sessionToken) {
        rec.state.baseline = snap;
        rec.touch();
        saveDataFile(recorders);
      }
      // 已冻结的旧场仍需要这份基线，但不能覆盖重新开播后的新场。
      return snap;
    }).catch(function () { /* 保持无基线 */ });
  }

  function endLive(rec, endTs) {
    if (!rec.state.live) return;
    rec.state.live = false;
    rec.state.endTs = endTs;
    rec.state.reportPending = false;
    var endToken = rec.endToken = {};
    rec.touch();
    console.log("[直播报告] " + rec.state.uname + "（房间 " + rec.state.roomId + "）下播，" +
      Math.round(END_GRACE_MS / 1000) + " 秒后生成直播报告");
    // 延迟生成：等待尾部 SC / 礼物事件补推
    var uid = rec.state.uid;
    if (finalizeTimers[uid]) clearTimeout(finalizeTimers[uid]);
    var finalizeTimer = setTimeout(function () {
      if (finalizeTimers[uid] === finalizeTimer) delete finalizeTimers[uid];
      finalizeAndSend(rec, endToken).catch(function (e) {
        console.error("[直播报告] 生成/发送失败：" + (e && e.message ? e.message : "未知错误"));
        if (rec.endToken === endToken && !rec.state.live) {
          rec.state.finalized = true;
          rec.touch();
          saveDataFile(recorders);
        }
      });
    }, END_GRACE_MS);
    finalizeTimers[uid] = finalizeTimer;
    saveDataFile(recorders);
  }

  // ---- 直播事件控制台日志 ----
  // 主播开播且开启了直播报告后，把采集到的每条弹幕、礼物（含盲盒）、SC、
  // 舰长/提督/总督实时输出到控制台，与报告统计口径一致（能被计入统计的事件才输出）。
  function logLiveEvent(rec, msg) {
    var time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    console.log("[直播报告] [" + rec.state.uname + "·房间 " + rec.state.roomId + "] " + time + " " + msg);
  }

  function countGift(rec, field) {
    rec.state.giftDiagnostics[field]++;
    rec.touch();
  }

  function acceptEventTime(rec, ts, isDanmu) {
    var st = rec.state, now = Math.floor(Date.now() / 1000);
    var inGrace = !st.live && st.endTs > 0 && !st.finalized && now <= st.endTs + END_GRACE_MS / 1000;
    // 无时间的礼物/SC补推仍可收尾；无时间的下播聊天不能归入本场。
    if ((!st.live && !inGrace) || (inGrace && isDanmu && !ts) ||
        (ts && (ts < st.startTs || (!st.live && ts > st.endTs)))) {
      st.outOfSessionCount++;
      rec.touch();
      return false;
    }
    rec.eventTs = ts || (st.live ? now : st.endTs);
    return true;
  }

  function duplicateEvent(rec, key) {
    if (!key) return false;
    var seen = rec.state.eventSeen, now = Date.now();
    for (var k in seen) if (now - seen[k] > EVENT_DEDUP_MS) delete seen[k];
    if (Object.prototype.hasOwnProperty.call(seen, key)) return true;
    seen[key] = now;
    pruneMap(seen, 5000);
    return false;
  }

  // ---- CMD 处理 ----

  function handleCmd(session, v) {
    var config = configLoader();
    var cmd = v && typeof v.cmd === "string" ? v.cmd : "";
    var uidKey = String(session.meta.uid || "");

    // 直播状态事件（不依赖采集器是否已存在）
    if (cmd === "LIVE" || cmd === "PREPARING") {
      var rec0 = recorders[uidKey];
      if (!rec0 && cmd === "LIVE" && hasReportTarget(session, config)) {
        rec0 = getOrCreateRecorder(session);
      }
      if (rec0) {
        if (cmd === "LIVE") {
          beginLive(rec0, Math.floor(Date.now() / 1000), false);
        } else if (cmd === "PREPARING" && rec0.state.live) {
          endLive(rec0, Math.floor(Date.now() / 1000));
        }
      }
      if (cmd === "PREPARING") return; // PREPARING 无需继续采集
    }

    // 采集器不存在时按需创建（需要至少一个开启直播报告的对象）
    var rec = recorders[uidKey];
    if (!rec) {
      if (!hasReportTarget(session, config)) return;
      rec = getOrCreateRecorder(session);
      if (!rec) return;
    } else if (hasReportTarget(session, config)) {
      // 已存在的采集器也要对账。否则启动时恢复的旧采集器若错过 LIVE，
      // 重连后收到弹幕时不会经过 getOrCreateRecorder，整场都会保持 live=false。
      seedLiveState(rec, config);
    }
    // 只要收到事件就刷新采集器活跃时间（含非直播状态），
    // 周期清理据此判断残留采集器是否可回收
    rec.state.lastEventMs = Date.now();

    // 直播中采集；下播后的缓冲期内仍继续采集尾部补推事件（SC/礼物）
    var inGrace = !rec.state.live && rec.state.endTs > 0 && rec.state.finalized === false;
    if (!rec.state.live && !inGrace) return;

    // V2 的每项礼物有各自时间，在解码后逐项判断。
    if (cmd !== "SEND_GIFT_V2" && !acceptEventTime(rec, messageTimestamp(v), cmd.indexOf("DANMU_MSG") === 0)) return;

    try {
      if (cmd.indexOf("DANMU_MSG") === 0) {
        handleDanmu(rec, v);
      } else if (cmd === "SEND_GIFT" || cmd === "COMBO_SEND") {
        if (cmd === "SEND_GIFT") {
          countGift(rec, "receivedV1");
          handleGift(rec, v);
        }
      } else if (cmd === "SEND_GIFT_V2") {
        countGift(rec, "receivedV2");
        handleGiftV2(rec, v);
      } else if (cmd === "SUPER_CHAT_MESSAGE" || cmd === "SUPER_CHAT_MESSAGE_JPN") {
        handleSuperChat(rec, v);
      } else if (cmd === "USER_TOAST_MSG" || cmd === "USER_TOAST_MSG_V2" || cmd === "GUARD_BUY") {
        handleGuardBuy(rec, v);
      }
    } catch (e) {
      console.error("[直播报告] 采集消息处理异常：" + (e && e.message ? e.message : ""));
    }
  }

  // 从各种事件载体中提取 (uid, uname, face)
  function extractUser(rec, data, senderUinfo, userInfo) {
    var uid = 0, uname = "", face = "";
    if (senderUinfo && typeof senderUinfo === "object") {
      uid = safeNumber(senderUinfo.uid, 0);
      var base = senderUinfo.base || {};
      uname = String(base.name || base.uname || "");
      face = String(base.face || "");
    }
    if (userInfo && typeof userInfo === "object") {
      if (!uid) uid = safeNumber(userInfo.uid, 0);
      if (!uname) uname = String(userInfo.uname || userInfo.name || userInfo.base?.name || "");
      if (!face) face = String(userInfo.face || "");
    }
    if (data) {
      if (!uid) uid = safeNumber(data.uid, 0);
      if (!uname) uname = String(data.uname || data.username || "");
      if (!face) face = String(data.face || "");
    }
    if (uid) rec.rememberFace(uid, face);
    return { uid: uid, uname: uname, face: face };
  }

  function handleDanmu(rec, v) {
    var st = rec.state;
    st.danmuEventCount = safeNumber(st.danmuEventCount, 0) + 1;
    rec.touch();

    var info = v.info;
    if (!Array.isArray(info) || info.length < 3) return;
    var text = String(info[1] || "").trim();
    var uarr = Array.isArray(info[2]) ? info[2] : [];
    var uid = safeNumber(uarr[0], 0);
    var uname = String(uarr[1] || "");
    var face = "";
    var userHash = "";
    var messageId = "";
    // 新版协议：info[0][15] 为扩展 JSON 字符串/对象，含 user.uid 与 user.base 信息；
    // 其 extra 内的 user_hash 对同一名观众恒定（含 uid 被隐私保护置 0 的弹幕），用于跨弹幕归并
    try {
      var extra = info[0] && info[0][15];
      var extraObj = null;
      if (typeof extra === "string") extraObj = JSON.parse(extra);
      else if (extra && typeof extra === "object") extraObj = extra;
      if (extraObj) {
        if (extraObj.user) {
          if (!uid) uid = safeNumber(extraObj.user.uid, 0);
          if (extraObj.user.base) {
            if (!uname || uid) uname = String(extraObj.user.base.name || extraObj.user.base.uname || uname);
            face = String(extraObj.user.base.face || "");
          }
        }
        var inner = extraObj.extra;
        if (typeof inner === "string") {
          try { inner = JSON.parse(inner); } catch (e) { inner = null; }
        }
        if (inner && typeof inner === "object" && inner.user_hash != null) userHash = String(inner.user_hash);
        else if (extraObj.user_hash != null) userHash = String(extraObj.user_hash);
        messageId = stableEventId((inner && inner.id_str) || extraObj.id_str);
      }
    } catch (e) { /* 扩展信息解析失败忽略 */ }
    if (!text) return;
    if (duplicateEvent(rec, messageId ? "danmu:" + messageId : "")) {
      st.danmuDuplicateCount++;
      rec.touch();
      return;
    }

    // 弹幕总数、词云和曲线只依赖有效文本，不要求一定能识别发送者。
    st.danmuCount++;
    if (st.allDanmu.length < LIMITS.allDanmu) st.allDanmu.push(text.slice(0, 100));
    rec.pushDiagram(st.diagrams.danmu, rec.eventTs, 1, LIMITS.diagram);

    // 开启隐私保护的观众弹幕 uid 为 0：先尝试用 user_hash 映射到已知 uid
    if (!uid && userHash && st.hashToUid[userHash]) {
      uid = st.hashToUid[userHash];
      uname = ""; // 沿用该 uid 已记录的真实昵称，避免打码昵称覆盖
    }

    // 控制台实时输出本条弹幕（含隐私弹幕：昵称显示"神秘观众"或打码昵称）
    logLiveEvent(rec, "弹幕#" + st.danmuCount + " " +
      (uid ? (uname || st.danmuPersons[uid] || ("UID " + uid)) : (uname || "神秘观众")) +
      "：" + briefEventText(text, 100));

    // UID 缺失只影响发送人数与用户排行，不应抹掉这条弹幕本身。
    if (!uid) {
      st.danmuMissingUidCount = safeNumber(st.danmuMissingUidCount, 0) + 1;
      if (userHash) {
        // 未能识别身份的隐私弹幕按 user_hash 聚合，报告生成时并入排行榜（显示打码昵称）
        var pending = st.hashRank[userHash];
        if (!pending) pending = st.hashRank[userHash] = { n: uname || "神秘观众", c: 0 };
        pending.c += 1;
        pruneMap(st.hashRank, LIMITS.hashRank);
      }
      rec.touch();
      return;
    }

    if (userHash) {
      if (!st.hashToUid[userHash]) {
        st.hashToUid[userHash] = uid;
        pruneMap(st.hashToUid, LIMITS.hashToUid);
      }
      // 该 hash 此前以隐私弹幕形式累计的条数并入真实 uid 名下
      var owed = st.hashRank[userHash];
      if (owed) {
        delete st.hashRank[userHash];
        if (owed.c > 0) {
          var entry = st.danmuRank[String(uid)];
          if (entry) {
            entry.c += owed.c;
          } else {
            rec.bumpRank(st.danmuRank, uid, owed.n || "", "", owed.c);
          }
        }
      }
    }

    rec.rememberFace(uid, face);
    if (!st.danmuPersons[uid]) st.danmuPersons[uid] = uname || ("UID " + uid);
    rec.bumpRank(st.danmuRank, uid, uname, rec.face(uid), 1);
  }

  function isBlindBox(data) {
    if (data.blind_gift && typeof data.blind_gift === "object" && !Array.isArray(data.blind_gift)) return true;
    if (data.blind_box_gift_id != null && Number(data.blind_box_gift_id) > 0) return true;
    var name = String(data.giftName || data.gift_name || "");
    return name.indexOf("盲盒") !== -1;
  }

  // 金额缺失与真实的 0 必须区分，避免不完整消息被算作持平或全额亏损。
  function giftCoinAmount(value) {
    if (value == null || (typeof value !== "number" && typeof value !== "string") ||
        (typeof value === "string" && !value.trim())) return null;
    var amount = Number(value);
    return Number.isFinite(amount) && amount >= 0 ? amount : null;
  }

  function handleGift(rec, v) {
    var data = v.data;
    if (!data || typeof data !== "object") {
      countGift(rec, "invalidV1");
      console.warn("[直播报告] 礼物事件缺少 data，未计入收益");
      return;
    }
    var num = data.num == null ? 1 : Number(data.num);
    if (!Number.isSafeInteger(num) || num <= 0) {
      countGift(rec, "invalidQuantity");
      return;
    }
    // tid 是上游交易标识；缺少标识时保留同秒同内容的真实连送。
    var tid = stableEventId(data.tid);
    var giftKey = tid ? "gift:" + tid + ":" + (data.giftId || data.gift_id || "") +
      ":" + num + ":" + (data.timestamp || "") : "";
    const isDuplicate = () => {
      if (!duplicateEvent(rec, giftKey)) return false;
      countGift(rec, "duplicate");
      return true;
    };
    var user = extractUser(rec, data, data.sender_uinfo, data.user_info);
    if (!user.uid) {
      countGift(rec, "missingUid");
      console.warn("[直播报告] 礼物事件缺少发送者 UID：仍计入金额，跳过送礼人数和排行");
    }
    var senderName = user.uid ? displayName(user.uid, user.uname) : "匿名用户";
    var coinType = String(data.coin_type || "");
    var st = rec.state;
    var giftName = String(data.giftName || data.gift_name || "") || "未知礼物";

    if (isBlindBox(data)) {
      if (isDuplicate()) return;
      countGift(rec, "blind");
      // 盲盒：数量统计 + 盈亏。内含价格字段缺失时不计盈亏（盈亏贡献为 0，
      // 避免把整笔实付金额记成虚构的"全额亏损"），只统计数量。
      st.boxCount += num;
      if (user.uid) {
        st.boxPersons[user.uid] = true;
        rec.bumpRank(st.boxRank, user.uid, user.uname, rec.face(user.uid), num);
      }
      // 曲线权重与 boxCount 口径一致（按个数而非事件数）
      rec.pushDiagram(st.diagrams.box, rec.eventTs, num, LIMITS.diagram);
      // SEND_GIFT 原始结构用 blind_gift 标识盲盒，discount_price 是开出礼物
      // 的单价，total_coin 是整批实付。兼容此前的 flat blind_box_gift_* 结构。
      var nestedBlind = data.blind_gift && typeof data.blind_gift === "object" && !Array.isArray(data.blind_gift);
      var innerPrice = giftCoinAmount(nestedBlind ? data.discount_price : data.blind_box_gift_price);
      var paid = giftCoinAmount(data.total_coin);
      if (!nestedBlind && paid === null) {
        var paidPrice = giftCoinAmount(data.price);
        if (paidPrice !== null) paid = paidPrice * num;
      }
      if (coinType === "gold" && innerPrice !== null && paid !== null && Number.isFinite(innerPrice * num)) {
        var profit = (innerPrice * num - paid) / 1000; // 元
        st.boxProfitTotal += profit;
        if (st.boxProfitDiagram.length < LIMITS.boxProfitDiagram) {
          st.boxProfitDiagram.push(Math.round(st.boxProfitTotal * 100) / 100);
        }
        if (user.uid) rec.bumpRank(st.boxProfitRank, user.uid, user.uname, rec.face(user.uid), profit);
        logLiveEvent(rec, "盲盒 " + senderName + " 投喂 " + giftName +
          " ×" + num +
          (data.blind_box_gift_name ? "（内含 " + data.blind_box_gift_name + "）" : "") +
          "，本场盈亏 " + fmtYuan(profit) + " 元，累计 " + fmtYuan(st.boxProfitTotal) + " 元");
      } else {
        countGift(rec, coinType === "gold" ? "missingPrice" : coinType === "silver" ? "silver" : "unknownCoin");
        logLiveEvent(rec, "盲盒 " + senderName + " 投喂 " + giftName + " ×" + num +
          "（本场盲盒 " + st.boxCount + " 个）");
      }
      return;
    }

    // 普通礼物：只统计金瓜子（人民币），银瓜子（辣条等）不计收益
    if (coinType !== "gold") {
      countGift(rec, coinType === "silver" ? "silver" : "unknownCoin");
      logLiveEvent(rec, "礼物 " + senderName + " 投喂 " + giftName + " ×" + num +
        (coinType === "silver" ? "（银瓜子礼物，不计入收益）" : "（币种缺失或未知，不计入收益）"));
      return;
    }
    // V1/V2 使用同一金额口径：实付单价，其次整笔金额，最后旧消息的标价。
    // 保留明确的 0，不能把免费/折扣礼物补成标价。
    var discount = giftCoinAmount(data.discount_price);
    var total = giftCoinAmount(data.total_coin);
    var price = giftCoinAmount(data.price);
    var coin = total === 0 ? 0 : discount !== null ? discount * num : total !== null ? total :
      price !== null ? price * num : null;
    if (coin === null || !Number.isFinite(coin)) {
      countGift(rec, "missingPrice");
      console.warn("[直播报告] 金瓜子礼物金额缺失，未计入收益（礼物 " + giftName + " ×" + num + "）");
      return;
    }
    // 不完整包不能抢占交易标识。明确的免费礼物仍然要去重。
    if (isDuplicate()) return;
    if (coin === 0) {
      countGift(rec, "zeroValue");
      return;
    }
    countGift(rec, "counted");
    var yuan = coin / 1000;
    st.giftProfit += yuan;
    if (user.uid) {
      st.giftPersons[user.uid] = true;
      rec.bumpRank(st.giftRank, user.uid, user.uname, rec.face(user.uid), yuan);
    }
    rec.pushDiagram(st.diagrams.gift, rec.eventTs, yuan, LIMITS.diagram);
    logLiveEvent(rec, "礼物 " + senderName + " 投喂 " + giftName + " ×" + num +
      "（" + fmtYuan(yuan) + " 元，本场礼物累计 " + fmtYuan(st.giftProfit) + " 元）");
  }

  /**
   * 新版礼物事件（SEND_GIFT_V2，protobuf 载荷）→ 还原为旧版 SEND_GIFT 结构后复用 handleGift。
   * 与原版 StarBot 的换算一致：
   * - 普通礼物收益取实付单价 discount_price × num（金瓜子）；
   * - 盲盒（携带 blind）的 discount_price 为内含礼物单价，blind_price 为盲盒单价，
   *   缺失盲盒单价时回退到实付总额 total_coin；金额不完整时只统计数量。
   */
  function handleGiftV2(rec, v) {
    var payload = (v.data && v.data.data && v.data.data.pb) || (v.data && v.data.pb);
    if (!payload || typeof payload !== "string") {
      countGift(rec, "invalidV2");
      console.warn("[直播报告] SEND_GIFT_V2 缺少 protobuf 载荷，未计入收益");
      return;
    }
    var decoded = decodeSendGiftV2(payload);
    if (!decoded || !decoded.gifts || !decoded.gifts.length) {
      countGift(rec, "invalidV2");
      console.warn("[直播报告] SEND_GIFT_V2 解析失败或礼物列表为空，未计入收益");
      return;
    }
    var uid = safeNumber((decoded.sender && decoded.sender.uid) || decoded.uid, 0);
    var uname = String(decoded.uname || (decoded.sender && decoded.sender.base && decoded.sender.base.uname) || "");
    var face = String(decoded.face || "");
    if (face) rec.rememberFace(uid, face);
    var blind = decoded.blind && (decoded.blind.original_gift_id > 0 ||
      decoded.blind.original_gift_name || decoded.blind.blind_price > 0) ? decoded.blind : null;

    for (var i = 0; i < decoded.gifts.length; i++) {
      var g = decoded.gifts[i];
      if (!acceptEventTime(rec, eventTimestamp(g.timestamp), false)) continue;
      var num = g.num;
      var legacy = {
        uid: uid,
        uname: uname,
        face: face,
        giftId: safeNumber(g.gift_id, 0),
        giftName: String(g.gift_name || ""),
        giftType: safeNumber(g.gift_type, 0),
        num: num,
        timestamp: g.timestamp,
        coin_type: String(g.coin_type || "")
      };
      if (blind) {
        // 与 V1 原始 blind_gift 结构统一；blind_price 是单价，不是开出价值。
        var blindPrice = giftCoinAmount(blind.blind_price);
        legacy.blind_gift = blind;
        legacy.discount_price = giftCoinAmount(g.discount_price);
        legacy.total_coin = blindPrice > 0 ? blindPrice * num : giftCoinAmount(g.total_coin);
        legacy.blind_box_gift_name = legacy.giftName;
      } else {
        legacy.price = g.price;
        legacy.discount_price = g.discount_price;
        legacy.total_coin = g.total_coin;
      }
      handleGift(rec, { cmd: "SEND_GIFT", data: legacy });
    }
  }

  function handleSuperChat(rec, v) {
    var data = v.data;
    if (!data || typeof data !== "object") return;
    var user = extractUser(rec, data, data.sender_uinfo, data.user_info);
    if (!user.uid) return;
    var st = rec.state;
    const price = giftCoinAmount(data.price);
    if (!price) return;
    // SUPER_CHAT_MESSAGE 与 SUPER_CHAT_MESSAGE_JPN 是同一条 SC 的两条推送，
    // 按 data.id 短窗口去重，否则 SC 收益与排行会整体翻倍
    var nowMs = Date.now();
    for (var sk in st.scSeen) {
      if (nowMs - st.scSeen[sk] > SC_DEDUP_MS) delete st.scSeen[sk];
    }
    var scId = stableEventId(data.id);
    if (scId) {
      if (st.scSeen[scId]) return;
      st.scSeen[scId] = nowMs;
    }
    st.scProfit += price;
    st.scPersons[user.uid] = true;
    rec.bumpRank(st.scRank, user.uid, user.uname, rec.face(user.uid), price);
    var ts = rec.eventTs;
    rec.pushDiagram(st.diagrams.sc, ts, price, LIMITS.diagram);
    logLiveEvent(rec, "SC " + displayName(user.uid, user.uname) + "（" + fmtYuan(price) +
      " 元，本场SC累计 " + fmtYuan(st.scProfit) + " 元）：" + briefEventText(data.message, 100));
  }

  function handleGuardBuy(rec, v) {
    const parsed = parseGuard(v);
    if (!parsed?.event.uid) return;
    const { uid, guardLevel, username, num, startTime } = parsed.event;
    const st = rec.state;
    if (username) resolveViewer?.(parsed.event, st.roomId);
    const tier = GUARD_TIER_FIELD[guardLevel];
    const now = Date.now();
    const prefix = uid + ":" + guardLevel + ":";
    const key = prefix + startTime;
    let match;
    // 精确时间沿用 5 分钟去重。任一包缺时间时只在同一个短窗口内合并。
    for (const [other, saved] of Object.entries(st.guardSeen)) {
      const at = typeof saved === "number" ? saved : saved?.at; // 兼容旧快照
      if (!Number.isFinite(at) || now - at > GUARD_DEDUP_MS) {
        delete st.guardSeen[other];
        continue;
      }
      if (!other.startsWith(prefix)) continue;
      const time = Number(other.slice(prefix.length)) || 0;
      if (time === startTime && time) match = other;
      else if (match !== key && (!time || !startTime) && now - at <= MATCH_WINDOW) match = other;
    }
    rec.rememberFace(uid, parsed.face);
    let entry = st.guardInfos[tier][uid];
    if (match) {
      const saved = st.guardSeen[match];
      if (startTime && match !== key) {
        st.guardSeen[key] = saved;
        delete st.guardSeen[match];
      }
      if (!entry) return;
      if (username && (!entry.n || entry.n === "未知用户" || entry.n === "UID " + uid)) entry.n = username;
      entry.f ||= rec.face(uid);
      // 首包没有月数时已暂计 1 个月。后续明确的数值仅补差额。
      if (parsed.hasMonths && typeof saved === "object" && saved.missingMonths) {
        entry.m += num - 1;
        const point = st.diagrams.guard[saved.index];
        if (point) point[1] = num;
        saved.missingMonths = false;
      }
      rec.touch();
      return;
    }
    st.guardSeen[key] = { at: now, missingMonths: !parsed.hasMonths, index: st.diagrams.guard.length };
    st.guardCounts[tier]++;
    st.guardPersons[uid] = true;
    if (!entry) entry = st.guardInfos[tier][uid] = { n: "UID " + uid, f: "", m: 0 };
    entry.m += num;
    if (username) entry.n = username;
    else if (resolveViewer && entry.n === "UID " + uid) {
      resolveViewer(parsed.event, st.roomId).then(profile => {
        // 快速重开后旧场次的请求不得写到新场次。
        if (!profile || st.guardInfos[tier][uid] !== entry || entry.n !== "UID " + uid) return;
        entry.n = profile.username;
        rec.rememberFace(uid, profile.face);
        entry.f ||= rec.face(uid);
        rec.touch();
      });
    }
    entry.f ||= rec.face(uid);
    rec.pushDiagram(st.diagrams.guard, rec.eventTs, num, LIMITS.diagram);
    rec.touch();
    logLiveEvent(rec, "上舰 " + displayName(uid, username) + "：" +
      GUARD_NAME[guardLevel] + " ×" + num + " 个月（本场" +
      GUARD_NAME[guardLevel] + " " + st.guardCounts[tier] + " 人次）");
  }

  // ---- param 构建 / 报告生成 ----

  /** 生成报告并按对象开关逐群发送；成功后清理采集数据 */
  function finalizeAndSend(rec, expectedEndToken) {
    if (deliveryGate) return deliveryGate.then(function () { return finalizeAndSend(rec, expectedEndToken); });
    var job = finalizeReport(rec, expectedEndToken);
    activeFinalizations.add(job);
    function clearJob() { activeFinalizations.delete(job); }
    job.then(clearJob, clearJob);
    return job;
  }

  async function drainForRestart(restart) {
    var release;
    deliveryGate = new Promise(function (resolve) { release = resolve; });
    try {
      await Promise.allSettled(Array.from(activeFinalizations));
      return await restart();
    } finally {
      deliveryGate = null;
      release();
    }
  }

  async function finalizeReport(rec, expectedEndToken) {
    var uid = rec.state.uid;
    if (expectedEndToken && rec.endToken !== expectedEndToken) return;
    if (rec.state.live || !rec.state.endTs || (rec.state.finalized && !rec.state.reportPending)) return;
    var endToken = rec.endToken || (rec.endToken = {});
    var jobs = generating[uid] || (generating[uid] = new Set());
    if (jobs.has(endToken)) return;
    jobs.add(endToken);
    var originalState = rec.state;
    var sessionToken = rec.sessionToken;
    var baselinePromise = rec.baselinePromise;
    // 在第一个 await 前封存累计数据。所有群用同一个快照，图片生成期间的
    // 新 LIVE 和新场消息也不能改写上一场，或被上一场收尾删除。
    var frozen = new Recorder(rec.serialize());
    originalState.finalized = true;
    originalState.reportPending = true;
    rec.touch();
    saveDataFile(recorders);
    function isOriginalSession() {
      return recorders[uid] === rec && rec.state === originalState &&
        rec.sessionToken === sessionToken && rec.endToken === endToken && !rec.state.live;
    }
    try {
      var config = configLoader();
      var cachedStatus = config && config.runtime && config.runtime.status && config.runtime.status[uid];
      if (cachedStatus && cachedStatus.uname) {
        frozen.state.uname = getStreamerName({ uid: uid }, config, cachedStatus);
      }
      var fallbackFace = await ensureFaceFallback();
      if (baselinePromise) {
        var baseline = await baselinePromise;
        if (baseline) frozen.state.baseline = baseline;
      }

      // 收尾数据快照（粉丝/大航海）
      try {
        frozen.state.after = await fetchSnapshot(frozen.state.roomId, frozen.state.uid);
      } catch (e) { /* 保持无收尾数据 */ }

      var summaryOptions = Object.assign(cloneDefaults(), config.liveReportOptions || {});
      var param = buildParam(frozen, summaryOptions, fallbackFace);
      console.log("[直播报告] " + frozen.state.uname + " 弹幕采集：收到 " +
        safeNumber(frozen.state.danmuEventCount, 0) + " 个事件，计入 " + param.danmu_count +
        " 条有效文本，缺少 UID " + safeNumber(frozen.state.danmuMissingUidCount, 0) +
        " 条，重复 " + frozen.state.danmuDuplicateCount + " 条，场外事件 " + frozen.state.outOfSessionCount + " 项");
      var giftDiag = frozen.state.giftDiagnostics;
      console.log("[直播报告] " + frozen.state.uname + " 礼物采集：源事件 V1 " + giftDiag.receivedV1 +
        " / V2 " + giftDiag.receivedV2 + "，普通礼物 " + giftDiag.counted + " 项，盲盒 " + giftDiag.blind +
        " 项，缺 UID " + giftDiag.missingUid + " 项（金额照计），缺金额 " + giftDiag.missingPrice +
        " 项，零金额 " + giftDiag.zeroValue + " 项，重复 " + giftDiag.duplicate +
        " 项，解析失败 " + (giftDiag.invalidV1 + giftDiag.invalidV2) + " 个事件");
      if (hub && typeof hub.status === "function") {
        var connection = hub.status().find(function (s) { return Number(s.roomId) === Number(frozen.state.roomId); });
        if (connection) console.log("[直播报告] " + frozen.state.uname + " 连接诊断：" + connection.status +
          "，身份 " + connection.authMode + "，连接累计断线 " + safeNumber(connection.disconnectCount, 0) +
          " 次 / " + Math.round(safeNumber(connection.disconnectedMs, 0) / 1000) +
          " 秒，解码异常 " + safeNumber(connection.decodeErrors, 0) + " 次");
      }
      // 本场统计摘要（与报告数据同口径）
      console.log("[直播报告] " + frozen.state.uname + "（房间 " + frozen.state.roomId + "）本场统计：" +
        "弹幕 " + param.danmu_count + " 条/" + param.danmu_person_count + " 人，" +
        "礼物 " + fmtYuan(param.gift_profit) + " 元，" +
        "盲盒 " + param.box_count + " 个（盈亏 " + fmtYuan(param.box_profit) + " 元），" +
        "SC " + fmtYuan(param.sc_profit) + " 元，" +
        "舰长 " + param.captain_count + "/提督 " + param.commander_count + "/总督 " + param.governor_count);

      // 空报告保护：整场直播完全没有采集到任何事件（弹幕/礼物/盲盒/SC/大航海）
      // 时不生成、不发送，直接丢弃（机器人重启后误恢复的陈旧采集等场景）
      var noActivity = param.danmu_count === 0 &&
        param.gift_profit === 0 && param.sc_profit === 0 && param.box_count === 0 &&
        param.captain_count === 0 && param.commander_count === 0 && param.governor_count === 0;
      if (noActivity) {
        console.log("[直播报告] " + frozen.state.uname + " 本场无任何采集到的事件，跳过报告");
        if (isOriginalSession()) delete recorders[uid];
        saveDataFile(recorders);
        return;
      }

      var durationText = "";
      var totalSec = Math.max(0, frozen.state.endTs - (frozen.state.startTs || 0));
      var h = Math.floor(totalSec / 3600), m = Math.floor((totalSec % 3600) / 60);
      durationText = (h > 0 ? h + "小时" : "") + m + "分钟";

      var retryTargets = Array.isArray(originalState.reportRetryTargets) ? new Set(originalState.reportRetryTargets) : null;
      var targets = findTargetsForUid(uid, config).filter(room => !retryTargets || retryTargets.has(String(room.groupId)));
      var unfinished = [];
      var endedAt = frozen.state.endTs * 1000;
      var expiresAt = endedAt + 5 * 60_000;
      if (!targets.length) {
        console.log("[直播报告] 没有开启直播报告的监听对象，跳过生成和发送");
      }
      for (var i = 0; i < targets.length; i++) {
        var room = targets[i];
        try {
          // 每个监听对象可展示不同的报告内容，因此分别按目标配置构建参数并生成图片。
          var opts = reportOptionsForRoom(room, config);
          var targetParam = buildParam(frozen, opts, fallbackFace);
          targetParam.uname = getStreamerName(room, config, frozen.state);
          var base64 = await generateLiveReport(targetParam, opts);
          var tpl = config.liveReportTemplate || DEFAULT_LIVE_REPORT_TEMPLATE;
          var message = buildLiveReportMessage(tpl, {
            name: getStreamerName(room, config, frozen.state),
            roomId: frozen.state.roomId,
            duration: durationText
          }, base64);
          var delivery = await onebotClient.sendGroupMsg(room.groupId, message, {
            source: "live-report", room, eventId: ["live-report", uid, frozen.state.startTs || frozen.state.endTs],
            occurredAt: endedAt, expiresAt
          });
          if (!delivery?.duplicate) console.info("[直播报告] 已发送直播报告到群 " + room.groupId);
        } catch (e) {
          if (e?.code === "QQ_CAPACITY") unfinished.push(String(room.groupId));
          if (!["QQ_PAUSED", "QQ_EXPIRED", "QQ_UNAUTHORIZED", "QQ_STOPPED"].includes(e?.code)) {
            console.warn("[直播报告] 群 %s 投递未确认 [%s]", room.groupId, e?.code || "UNKNOWN");
          }
        }
      }

      if (unfinished.length && isOriginalSession() && Date.now() + 15_000 < expiresAt) {
        originalState.reportRetryTargets = unfinished;
        rec.touch();
        saveDataFile(recorders);
        var retryTimer = setTimeout(function () {
          if (finalizeTimers[uid] === retryTimer) delete finalizeTimers[uid];
          finalizeAndSend(rec, endToken).catch(() => console.error("[直播报告] 重试生成失败"));
        }, 15_000);
        finalizeTimers[uid] = retryTimer;
        return;
      }

      // 新场即使在旧场出图期间又下播，也不能被旧场收尾删除。
      if (isOriginalSession()) {
        delete recorders[uid];
      }
      saveDataFile(recorders);
    } finally {
      jobs.delete(endToken);
      if (!jobs.size && generating[uid] === jobs) delete generating[uid];
    }
  }

  // 按主播 UID 匹配开启直播报告的对象（ finalize 时房间可能已断开会话别名）
  function findTargetsForUid(uid, config) {
    var rooms = (config && Array.isArray(config.rooms)) ? config.rooms : [];
    var out = [];
    for (var i = 0; i < rooms.length; i++) {
      var room = rooms[i];
      if (!isReportEnabled(room, config)) continue;
      if (room.uid && String(room.uid) === String(uid)) out.push(room);
      else if (!room.uid && room.roomId) {
        // 旧配置仅房间号：无法可靠匹配 UID，跳过（_uid 映射由轮询层补全后再用）
      }
    }
    return out;
  }

  // ---- 持久化恢复 ----

  function restoreFromDisk() {
    var saved = loadDataFile();
    if (!saved) return;
    var now = Date.now();
    var restored = 0;
    for (var uid in saved.recorders) {
      if (!Object.prototype.hasOwnProperty.call(saved.recorders, uid)) continue;
      var st = saved.recorders[uid];
      if (!st || typeof st !== "object" || !st.uid) continue;
      // 过期数据清理。注意 savedAt 在文件顶层（saveDataFile 写入），
      // 各采集器状态里没有该字段——读取层级写错会让保留期检查永不生效
      var lastActivity = st.endTs ? st.endTs * 1000 : (saved.savedAt || now);
      if (now - lastActivity > RECORDER_RETENTION_MS) continue;
      var rec = new Recorder(st);
      recorders[String(st.uid)] = rec;
      restored++;
      // 已下播但未完成生成的（进程中断场景）：短暂延迟后继续生成
      if (st.endTs && (st.finalized === false || st.reportPending === true)) {
        (function (r) {
          var endToken = r.endToken = {};
          var restoreTimer = setTimeout(function () {
            if (finalizeTimers[r.state.uid] === restoreTimer) delete finalizeTimers[r.state.uid];
            finalizeAndSend(r, endToken).catch(function (e) {
              console.error("[直播报告] 恢复生成失败：" + (e && e.message ? e.message : ""));
              if (r.endToken === endToken && !r.state.live) {
                r.state.finalized = true;
                saveDataFile(recorders);
              }
            });
          }, 15 * 1000);
          finalizeTimers[r.state.uid] = restoreTimer;
        })(rec);
      } else if (st.live) {
        // 仍在直播：交给 seedLiveState 维持；若轮询显示已下播则补收尾
        (function (r) {
          setTimeout(function () {
            var config = configLoader();
            var stt = config && config.runtime && config.runtime.status && config.runtime.status[r.state.uid];
            if (r.state.live && (!stt || Number(stt.liveStatus) !== 1)) {
              endLive(r, Math.floor(Date.now() / 1000));
            }
          }, 30 * 1000);
        })(rec);
      }
    }
    if (restored) console.log("[直播报告] 已恢复 " + restored + " 个直播间的采集数据");
  }

  // ---- 定时保存与状态对账 ----

  function reconcilePollStatus() {
    var config = configLoader();
    var pollStatus = config && config.runtime && config.runtime.status;
    if (!pollStatus || typeof pollStatus !== "object") return;

    // WebSocket 在主播开播前断线时不会补发 LIVE。用已轮询的直播状态
    // 为所有启用报告的直播间建立采集器，避免依赖收到弹幕才能开始采集。
    var rooms = config && Array.isArray(config.rooms) ? config.rooms : [];
    for (var i = 0; i < rooms.length; i++) {
      var room = rooms[i];
      var uid = String(room && room.uid || "");
      if (!uid || !isReportEnabled(room, config)) continue;
      var status = pollStatus[uid];
      if (!status || Number(status.liveStatus) !== 1 || recorders[uid]) continue;
      var actualRoomId = Number(status.roomId || room.roomId) || 0;
      if (!actualRoomId) continue;
      var aliases = new Set([String(actualRoomId)]);
      if (room.roomId) aliases.add(String(room.roomId));
      getOrCreateRecorder({
        actualRoomId: actualRoomId,
        meta: { uid: uid, uname: getStreamerName(room, config, status) },
        aliases: aliases
      });
    }

    // 与轮询状态双向对账：补开播状态，也补弹幕连接错过的下播事件。
    for (var uid2 in recorders) {
      var rec = recorders[uid2];
      if (!rec.state.uid) continue;
      var ps = pollStatus[rec.state.uid];
      if (!ps || typeof ps.liveStatus === "undefined") continue;
      if (ps.uname) {
        var streamerName = getStreamerName({ uid: rec.state.uid }, config, ps);
        if (rec.state.uname !== streamerName) {
          rec.state.uname = streamerName;
          rec.touch();
        }
      }
      if (Number(ps.liveStatus) === 1) {
        seedLiveState(rec, config);
      } else if (rec.state.live) {
        console.log("[直播报告] 轮询确认 " + rec.state.uname +
          " 已下播（弹幕连接未收到下播事件），补一次收尾");
        var observedAt = Number(ps.offlineObservedAt) || Date.now();
        endLive(rec, Math.floor(observedAt / 1000));
      }
    }
  }

  var saveTimer = setInterval(function () {
    var dirty = false;
    for (var uid in recorders) {
      if (recorders[uid].dirty) { dirty = true; break; }
    }
    if (dirty) {
      saveDataFile(recorders);
      for (var uid2 in recorders) recorders[uid2].dirty = false;
    }
    // 清理早已结束的残留数据。
    // 以"最近一次事件时间"为准：仅靠 endTs 判断会漏掉从未开播的残留采集器
    // （下播后的尾部事件、轮询状态未更新前的首条事件都会在非直播状态下创建采集器，
    // 这类采集器 endTs 恒为 0，永久占用 50 个采集器上限，导致采集静默停摆）。
    var now = Date.now();
    for (var uid3 in recorders) {
      var st = recorders[uid3].state;
      if (!st.live && now - (Number(st.lastEventMs) || 0) > RECORDER_RETENTION_MS) {
        delete recorders[uid3];
      }
    }
    // 与直播轮询状态对账：若轮询已确认下播而弹幕连接错过了 PREPARING
    // （断线重连期间下播的场景），在此兜底结束采集并触发生成
    reconcilePollStatus();
  }, AUTOSAVE_MS);
  if (saveTimer.unref) saveTimer.unref();

  // ---- 事件订阅 ----

  if (hub && typeof hub.on === "function") {
    hub.on("cmd", function (session, msg) {
      try {
        handleCmd(session, msg);
      } catch (e) {
        console.error("[直播报告] 消息处理失败：" + (e && e.message ? e.message : ""));
      }
    });
  }

  // ---- 对外接口 ----

  function status() {
    var config = configLoader();
    var rooms = (config && Array.isArray(config.rooms)) ? config.rooms : [];
    var enabledRooms = rooms.filter(function (r) { return isReportEnabled(r, config); })
      .map(function (r) {
        return { uid: r.uid || "", roomId: r.roomId || "", name: r.name || "", groupId: r.groupId || null };
      });
    var recList = [];
    for (var uid in recorders) {
      var st = recorders[uid].state;
      recList.push({
        uid: st.uid,
        roomId: st.roomId,
        uname: st.uname,
        live: st.live,
        startTs: st.startTs,
        endTs: st.endTs,
        danmuEventCount: safeNumber(st.danmuEventCount, 0),
        danmuMissingUidCount: safeNumber(st.danmuMissingUidCount, 0),
        danmuDuplicateCount: safeNumber(st.danmuDuplicateCount, 0),
        outOfSessionCount: safeNumber(st.outOfSessionCount, 0),
        danmuCount: st.danmuCount,
        giftProfit: Math.round(st.giftProfit * 100) / 100,
        giftDiagnostics: Object.assign({}, st.giftDiagnostics),
        scProfit: Math.round(st.scProfit * 100) / 100,
        boxCount: st.boxCount
      });
    }
    return {
      globalEnabled: config.liveReportEnabled === true,
      enabledRooms: enabledRooms,
      sessions: hub && typeof hub.status === "function" ? hub.status() : [],
      recorders: recList
    };
  }

  /** 预览：有采集数据用真实数据（不结束直播）；否则返回 null 由调用方构造模拟数据 */
  async function preview(uid, roomOptions) {
    var rec = recorders[String(uid)];
    if (!rec) return null;
    var config = configLoader();
    var opts = Object.assign(cloneDefaults(), config.liveReportOptions || {});
    if (roomOptions && typeof roomOptions === "object" && !Array.isArray(roomOptions)) {
      opts = sanitizeLiveReportOptions(roomOptions, opts);
    }
    var fallbackFace = await ensureFaceFallback();
    if (rec.baselinePromise) await rec.baselinePromise;
    var st = rec.state;
    var view = {
      live: st.live,
      startTs: st.startTs,
      endTs: st.endTs || Math.floor(Date.now() / 1000),
      state: JSON.parse(JSON.stringify(st))
    };
    // 直播中预览读取当前快照；保留开播基线，不写入正式收尾数据。
    if (view.live) view.state.after = await fetchSnapshot(view.state.roomId, view.state.uid);
    var param = buildParam({
      state: Object.assign({}, view.state, { startTs: view.startTs, endTs: view.endTs })
    }, opts, fallbackFace);
    var base64 = await generateLiveReport(param, opts);
    return { base64: base64, param: param, recorder: view };
  }

  function stop() {
    if (saveTimer) clearInterval(saveTimer);
    for (var uid in finalizeTimers) {
      clearTimeout(finalizeTimers[uid]);
      delete finalizeTimers[uid];
    }
    saveDataFile(recorders);
  }

  restoreFromDisk();
  // 进程启动后先对账一次，避免必须等到下一分钟的保存周期才恢复采集。
  reconcilePollStatus();

  return {
    handleCmd: handleCmd,
    buildLiveReportMessage: buildLiveReportMessage,
    status: status,
    preview: preview,
    getGuardCount: getGuardCount,
    fetchSnapshot: fetchSnapshot,
    buildParam: buildParam,
    drainForRestart: drainForRestart,
    stop: stop,
    _recorders: recorders
  };
}

module.exports = {
  createLiveReportModule: createLiveReportModule,
  buildLiveReportMessage: buildLiveReportMessage,
  buildParam: buildParam,
  formatStamp: formatStamp,
  newRecorderState: newRecorderState,
  getFansMedalCount: getFansMedalCount,
  decodeSendGiftV2: decodeSendGiftV2,
  LIMITS: LIMITS
};
