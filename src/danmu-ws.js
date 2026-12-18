"use strict";

/**
 * B站直播弹幕 WebSocket 连接层（集成自 bili-guard-monitor-nodejs）
 *
 * 协议要点（与原版一致）：
 * 1. getDanmuInfo 需要 WBI 签名（nav 接口取 wbi key -> MD5 计算 w_rid），否则 -352 风控；
 * 2. 连接 wss://{host}:443/sub 后发 op=7 认证包，每 30 秒发 op=2 心跳（服务器 op=3 回复人气值）；
 * 3. 服务器 op=5 推送（brotli/zlib 压缩），解压后是若干 16 字节头的子包，body 为 JSON；
 * 4. 包头（16 字节，大端）：包长(u32) | 头长(u16) | 协议版本(u16) | 操作码(u32) | 序号(u32)。
 *
 * 在原版基础上改造为多房间会话管理（DanmuHub）：
 * - 每个实际房间号一个常驻会话，自动重连（指数退避 2s -> 60s）；
 * - 短号/别名房间号自动解析为实际房间号并建立别名映射（同一主播多个监听对象共享一条连接）；
 * - 解析后的 CMD 消息通过 'cmd' 事件分发给上层（上舰监控 / 直播报告采集）。
 */

const crypto = require("crypto");
const zlib = require("zlib");
const WebSocket = require("ws");
const { EventEmitter } = require("events");
const { fetchJson, getMasterInfo } = require("./bilibili");

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

// 操作码
const OP_HEARTBEAT = 2; // 客户端 -> 服务器：心跳
const OP_MESSAGE = 5; // 服务器推送的消息（可能压缩）
const OP_AUTH = 7; // 客户端 -> 服务器：认证

const HEARTBEAT_INTERVAL = 30 * 1000;
const READ_TIMEOUT = 75 * 1000;
const AUTH_TIMEOUT = 15 * 1000;
const WBI_KEY_TTL = (11 * 3600 + 59 * 60 + 30) * 1000;
// 稳定连接超过该时长后重置重连退避
const STABLE_CONNECTION_MS = 180 * 1000;
// 单条解压后消息的大小上限（防解压炸弹）
const MAX_DECOMPRESSED_SIZE = 8 * 1024 * 1024;
// 会话数量上限：弹幕连接是常驻 WebSocket（心跳 + 常驻解压），刻意低于监听对象
// 上限 200 以控制资源占用；超出部分跳过并记录告警，不影响直播状态轮询。
const MAX_SESSIONS = 50;

/** 配置既可填写完整 Cookie，也可只填写 SESSDATA 的值。 */
function normalizeDanmuCookie(value) {
  var raw = String(value || "").trim().replace(/;+$/, "");
  if (!raw) return "";
  return /^[A-Za-z_][A-Za-z0-9_-]*=/.test(raw) ? raw : "SESSDATA=" + raw;
}

// wbi 密码表（bilibili-API-collect 定义）
const WBI_KEY_INDEX_TABLE = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
];

function md5(s) {
  return crypto.createHash("md5").update(s, "utf8").digest("hex");
}

function sleep(ms) {
  return new Promise(function (r) { setTimeout(r, ms); });
}

// ---------------------------------------------------------------------------
// 弹幕协议：打包 / 切包 / 解压
// ---------------------------------------------------------------------------

function encodePacket(op, proto, body) {
  var header = Buffer.alloc(16);
  header.writeUInt32BE(16 + body.length, 0); // 包长
  header.writeUInt16BE(16, 4); // 头长，固定 16
  header.writeUInt16BE(proto, 6); // 协议版本
  header.writeUInt32BE(op, 8); // 操作码
  header.writeUInt32BE(1, 12); // 序号，固定 1
  return Buffer.concat([header, body]);
}

function* frames(buf) {
  var off = 0;
  while (off < buf.length) {
    if (off + 16 > buf.length) throw new Error("消息包头被截断");
    var total = buf.readUInt32BE(off);
    var headerLength = buf.readUInt16BE(off + 4);
    if (headerLength < 16 || total < headerLength || off + total > buf.length) {
      throw new Error("消息包长度异常");
    }
    var proto = buf.readUInt16BE(off + 6);
    var op = buf.readUInt32BE(off + 8);
    yield { op: op, proto: proto, body: buf.subarray(off + headerLength, off + total) };
    off += total;
  }
}

function decompress(proto, body) {
  if (proto === 0 || proto === 1) return body;
  // 限制解压输出上限：否则解压炸弹会在调用方检查大小之前就把内存打爆
  if (proto === 2) return zlib.inflateSync(body, { maxOutputLength: MAX_DECOMPRESSED_SIZE });
  if (proto === 3) return zlib.brotliDecompressSync(body, { maxOutputLength: MAX_DECOMPRESSED_SIZE });
  throw new Error("未知消息压缩格式 proto=" + proto);
}

// ---------------------------------------------------------------------------
// B站 HTTP 接口（访客身份 / WBI / 房间信息 / 弹幕服务器）
// ---------------------------------------------------------------------------

/** 访问主站让 B 站签发 buvid3（Set-Cookie）；失败则退回 spi 接口。 */
async function fetchBuvid3() {
  var buvid3 = "";
  try {
    var r = await fetch("https://www.bilibili.com/", {
      headers: { "user-agent": UA }, signal: AbortSignal.timeout(10000)
    });
    var cookies =
      typeof r.headers.getSetCookie === "function"
        ? r.headers.getSetCookie()
        : String(r.headers.get("set-cookie") || "").split(/,(?=\s*[^;=\s]+=)/);
    for (var i = 0; i < cookies.length; i++) {
      var t = cookies[i].trim();
      if (t.indexOf("buvid3=") === 0) buvid3 = t.slice(7).split(";")[0];
    }
  } catch (e) { /* 网络失败时尝试 spi */ }
  if (!buvid3) {
    try {
      var v = await fetchJson("https://api.bilibili.com/x/frontend/finger/spi");
      buvid3 = (v && v.data && v.data.b_3) || "";
    } catch (e) { /* 保留空值，由调用方报错 */ }
  }
  if (!buvid3) throw new Error("未能获取访客 buvid3");
  return buvid3;
}

class BiliApi {
  constructor() {
    this._wbiKey = "";
    this._wbiKeyAt = 0;
    this._uidCacheCookie = "";
    this._uidCacheValue = 0;
    this._uidCacheAt = 0;
  }

  /** 登录态对应的用户 UID；访客或失效 Cookie 返回 0。 */
  async userUid(cookie) {
    if (!/(?:^|;\s*)SESSDATA=/i.test(cookie)) return 0;
    // 未登录结果只短暂合并多房间请求；瞬时风控/异常响应不得缓存成十分钟的访客身份。
    var ttl = this._uidCacheValue ? 10 * 60 * 1000 : 30 * 1000;
    if (cookie === this._uidCacheCookie && Date.now() - this._uidCacheAt < ttl) {
      return this._uidCacheValue;
    }
    var v = await fetchJson("https://api.bilibili.com/x/web-interface/nav", { Cookie: cookie });
    if (!v || (v.code !== 0 && v.code !== -101) ||
        (v.code === 0 && (!v.data || typeof v.data.isLogin !== "boolean"))) {
      throw new Error("B站登录检查失败（code=" + (v && v.code != null ? v.code : "未知") + "）");
    }
    var uid = v && v.code === 0 && v.data && v.data.isLogin
      ? Number(v.data.mid) || 0 : 0;
    if (v.code === 0 && v.data.isLogin && (!Number.isSafeInteger(uid) || uid <= 0)) {
      throw new Error("B站登录检查返回异常 UID");
    }
    this._uidCacheCookie = cookie;
    this._uidCacheValue = uid;
    this._uidCacheAt = Date.now();
    return uid;
  }

  /** 取 wbi key，过期（约 12 小时）或 force 时重新获取。 */
  async wbiKey(force) {
    if (!force && this._wbiKey && Date.now() - this._wbiKeyAt < WBI_KEY_TTL) return this._wbiKey;
    // nav 接口未登录返回 -101，但 data.wbi_img 仍然可用
    var v = await fetchJson("https://api.bilibili.com/x/web-interface/nav");
    var img = v && v.data && v.data.wbi_img && v.data.wbi_img.img_url;
    var sub = v && v.data && v.data.wbi_img && v.data.wbi_img.sub_url;
    if (!img || !sub) throw new Error("nav 接口返回缺少 wbi_img");
    var takeKey = function (url) { return url.split("/").pop().split(".")[0]; };
    var shuffled = "" + takeKey(img) + takeKey(sub);
    var key = WBI_KEY_INDEX_TABLE.filter(function (i) { return i < shuffled.length; })
      .map(function (i) { return shuffled[i]; })
      .join("");
    if (key.length !== 32) throw new Error("wbi key 长度异常：" + key.length);
    this._wbiKey = key;
    this._wbiKeyAt = Date.now();
    return key;
  }

  /**
   * 房间号（可短号）-> 实际房间号 + 主播 UID + 昵称
   * 复用 RadishBot 的 fetchJson（域名白名单 + 速率限制），失败最多重试 3 次。
   */
  async roomInfo(room) {
    var lastErr = null;
    for (var attempt = 1; attempt <= 3; attempt++) {
      try {
        var v = await fetchJson(
          "https://api.live.bilibili.com/room/v1/Room/get_info?room_id=" + encodeURIComponent(String(room))
        );
        if (!v || typeof v.code === "undefined") throw new Error("API 响应格式异常");
        if (v.code !== 0) throw new Error("获取直播间信息失败：" + (v.message != null ? v.message : v.code));
        var roomId = v.data && v.data.room_id;
        if (!roomId) throw new Error("接口返回数据中缺少 room_id");
        var uid = (v.data && v.data.uid) || 0;
        var uname = "未知主播";
        if (uid) {
          try {
            var m = await getMasterInfo(uid);
            if (m && m.uname) uname = m.uname;
          } catch (e) { /* 昵称获取失败不阻塞 */ }
        }
        return { roomId: Number(roomId), uid: Number(uid) || 0, uname: uname };
      } catch (e) {
        lastErr = e;
        if (attempt < 3) await sleep(3 * attempt * 1000);
      }
    }
    throw lastErr || new Error("获取直播间信息失败");
  }

  /** 获取弹幕服务器列表与鉴权 token（自动 WBI 签名；-352 时刷新 key 重试一次）。 */
  async danmuInfo(roomId, cookie) {
    var lastMsg = "";
    for (var attempt = 0; attempt < 2; attempt++) {
      var key = await this.wbiKey(attempt > 0);
      var wts = Math.floor(Date.now() / 1000);
      // 参数按 key 字典序排列：id, type, wts；参数均为数字，无需特殊编码
      var wRid = md5("id=" + roomId + "&type=0&wts=" + wts + key);
      var v = await fetchJson(
        "https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo?id=" + roomId +
        "&type=0&wts=" + wts + "&w_rid=" + wRid,
        {
          Cookie: cookie || "",
          Referer: "https://live.bilibili.com/" + roomId,
          Origin: "https://live.bilibili.com"
        }
      );
      if (v && v.code === 0) {
        var hosts = ((v.data && v.data.host_list) || [])
          .filter(function (h) { return h && h.host && h.wss_port; })
          .map(function (h) { return [h.host, h.wss_port]; });
        if (!hosts.length) throw new Error("弹幕服务器列表为空");
        return { token: v.data.token, hosts: hosts };
      }
      lastMsg = v ? (v.message != null ? v.message : String(v.code)) : "空响应";
      if (!v || v.code !== -352 || attempt === 1) break;
    }
    throw new Error("获取弹幕服务器信息失败：" + lastMsg);
  }
}

/** 进程级共享的 buvid3 与 API 实例（所有房间复用同一访客身份与 wbi key）。 */
var _sharedBuvid3 = null;
var _sharedBuvid3Promise = null;
function getSharedBuvid3() {
  if (_sharedBuvid3) return Promise.resolve(_sharedBuvid3);
  if (!_sharedBuvid3Promise) {
    _sharedBuvid3Promise = fetchBuvid3().then(function (v) {
      _sharedBuvid3 = v;
      return v;
    }).catch(function (e) {
      _sharedBuvid3Promise = null;
      throw e;
    });
  }
  return _sharedBuvid3Promise;
}
var _sharedApi = new BiliApi();

// ---------------------------------------------------------------------------
// 单个房间的常驻监控会话
// ---------------------------------------------------------------------------

class DanmuSession extends EventEmitter {
  /**
   * @param {number} actualRoomId 实际房间号（已由短号解析）
   * @param {object} meta { uid, uname }
   * @param {object} opts { getCookie(): string, debug: bool }
   */
  constructor(actualRoomId, meta, opts) {
    super();
    this.actualRoomId = Number(actualRoomId);
    this.meta = meta || { uid: 0, uname: "未知主播" };
    this.aliases = new Set([String(actualRoomId)]);
    this.opts = opts || {};
    this.status = "stopped"; // stopped | connecting | connected | reconnecting
    this.connectedAt = 0;
    this.lastCmdAt = 0;
    this._stopped = true;
    this._ws = null;
    this._gen = 0; // 会话代数：老连接的定时器/事件不得影响新连接
    this._cancelRetry = null;
    this._cookieFingerprint = md5(this._configuredCookie());
    this.cookieConfigured = !!this._configuredCookie();
    this.loginUid = 0;
    this.authMode = "pending"; // pending | guest | logged-in | login-unverified
    this.authAt = 0;
    this.connectionAttempts = 0;
    this.disconnectCount = 0;
    this.totalDisconnectedMs = 0;
    this._disconnectStartedAt = 0;
    this.dataPacketsReceived = 0;
    this.commandsReceived = 0;
    this.decodeErrors = 0;
    this.dispatchErrors = 0;
    this.lastError = "";
  }

  _configuredCookie() {
    return normalizeDanmuCookie(this.opts.getCookie && this.opts.getCookie());
  }

  /** Only expose an identity verified for this exact credential and active connection. */
  authenticatedUid(cookie) {
    return this.status === "connected" && this.authMode === "logged-in" &&
      this._cookieFingerprint === md5(normalizeDanmuCookie(cookie))
      ? this.loginUid : 0;
  }

  /** Cookie 变更必须重新认证；已建立的访客连接不会自动变为登录连接。 */
  refreshCookie() {
    var fingerprint = md5(this._configuredCookie());
    if (fingerprint === this._cookieFingerprint) return;
    this._cookieFingerprint = fingerprint;
    this.cookieConfigured = !!this._configuredCookie();
    this.loginUid = 0;
    this.authMode = "pending";
    this.authAt = 0;
    if (this._stopped) return;
    this._log("info", "B站 Cookie 已变更，重新认证弹幕连接");
    this.stop();
    this.start();
  }

  _log(level, msg) {
    this.emit("log", level, "[房间 " + this.actualRoomId + "] " + msg);
  }

  _setStatus(status) {
    if (this.status === status) return;
    var now = Date.now();
    if (this.status === "connected" && status !== "connected") {
      this.disconnectCount++;
      this._disconnectStartedAt = now;
    }
    this.status = status;
    if (status === "connected") {
      this.connectedAt = now;
      if (this._disconnectStartedAt) this.totalDisconnectedMs += now - this._disconnectStartedAt;
      this._disconnectStartedAt = 0;
    }
    this.emit("status", status);
  }

  start() {
    if (!this._stopped) return;
    this._stopped = false;
    if (!this._disconnectStartedAt) this._disconnectStartedAt = Date.now();
    this._runLoop();
  }

  stop() {
    if (this._stopped) return;
    this._stopped = true;
    this._gen++;
    if (this._cancelRetry) this._cancelRetry();
    this._setStatus("stopped");
    try { if (this._ws) this._ws.terminate(); } catch (e) { /* 已关闭 */ }
    this._ws = null;
  }

  /** 主循环：连接 -> 认证 -> 收消息，直到断开后按退避重连。 */
  async _runLoop() {
    var backoff = 2;
    while (!this._stopped) {
      var gen = ++this._gen;
      var startedAt = Date.now();
      this.connectionAttempts++;
      try {
        this._setStatus(this.status === "connected" ? "reconnecting" : "connecting");
        // _connectOnce 在连接存续期间挂起，断开（close/error）时只会 reject，
        // 不会 resolve；退避重置因此放在下方 catch 的稳定分支里。
        await this._connectOnce(gen);
      } catch (e) {
        if (this._stopped || gen !== this._gen) break;
        this.lastError = e && e.message ? e.message : "未知错误";
        this._log("error", "连接中断：" + (e && e.message ? e.message : "未知错误"));
        if (Date.now() - startedAt < STABLE_CONNECTION_MS) {
          backoff = Math.min(backoff * 2, 60);
        } else {
          // 连接稳定超过 STABLE_CONNECTION_MS 后才断开：视为新的网络问题，
          // 重置退避，否则一次抖动会让之后所有重连都停留在最长等待。
          backoff = 2;
        }
      }
      if (this._stopped || gen !== this._gen) break;
      this._setStatus("reconnecting");
      var waitSec = backoff;
      this._log("info", waitSec + " 秒后重连");
      if (this._stopped || gen !== this._gen) break;
      await new Promise(resolve => {
        const finish = () => {
          clearTimeout(timer);
          if (this._cancelRetry === finish) this._cancelRetry = null;
          resolve();
        };
        const timer = setTimeout(finish, waitSec * 1000);
        this._cancelRetry = finish;
      });
      if (this._stopped || gen !== this._gen) break;
    }
  }

  async _connectOnce(gen) {
    var self = this;
    var extra = this._configuredCookie();
    this._cookieFingerprint = md5(extra);
    this.cookieConfigured = !!extra;
    this.authAt = 0;
    this.authMode = "pending";
    this.loginUid = 0;
    var cookieParts = extra ? [extra] : [];
    // 完整 Cookie 中已有设备身份时复用，避免两个 buvid3 与认证包 buvid 不一致。
    if (!/(?:^|;\s*)buvid3=/i.test(extra)) {
      try {
        var buvid3 = await getSharedBuvid3();
        if (buvid3) cookieParts.push("buvid3=" + buvid3);
      } catch (e) {
        this._log("warn", "获取访客 buvid3 失败：" + (e && e.message ? e.message : ""));
      }
    }
    var cookie = cookieParts.join("; ");
    if (this._stopped || gen !== this._gen) return;

    var loginUid = 0;
    var authMode = "guest";
    var loginError = "";
    try {
      loginUid = await _sharedApi.userUid(cookie);
      authMode = loginUid ? "logged-in" : "guest";
      if (extra && !loginUid) loginError = "配置的 B站 Cookie 未取得登录 UID，将以访客身份连接";
    } catch (e) {
      authMode = "login-unverified";
      loginError = "查询 B站登录 UID 失败，将以访客身份连接：" + (e && e.message ? e.message : "");
    }
    if (this._stopped || gen !== this._gen) return;
    this.loginUid = loginUid;
    this.authMode = authMode;
    this.lastError = loginError;
    if (loginError) this._log("warn", loginError);
    var danmu = await _sharedApi.danmuInfo(this.actualRoomId, cookie);

    // 依次尝试弹幕服务器列表
    var ws = null;
    var lastErr = null;
    for (var i = 0; i < danmu.hosts.length; i++) {
      var host = danmu.hosts[i];
      var url = "wss://" + host[0] + ":" + host[1] + "/sub";
      try {
        ws = await this._openWs(url, cookie);
        break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (!ws) throw new Error("无法连接任何弹幕服务器：" + (lastErr && lastErr.message ? lastErr.message : ""));
    if (this._stopped || gen !== this._gen) {
      try { ws.terminate(); } catch (e) { /* 已关闭 */ }
      return;
    }
    this._ws = ws;

    await new Promise(function (resolve, reject) {
      var authed = false;
      var finished = false;
      var lastRecv = Date.now();

      var heartbeat = setInterval(function () {
        try {
          ws.send(encodePacket(OP_HEARTBEAT, 1, Buffer.from("{}")));
        } catch (e) { /* 发送失败由 close/error 处理 */ }
      }, HEARTBEAT_INTERVAL);
      var watchdog = setInterval(function () {
        if (Date.now() - lastRecv > READ_TIMEOUT) {
          try { ws.terminate(); } catch (e) { /* 已关闭 */ }
        }
      }, 10 * 1000);

      var finish = function (err) {
        if (finished) return;
        finished = true;
        clearInterval(heartbeat);
        clearInterval(watchdog);
        clearTimeout(authTimer);
        try { ws.terminate(); } catch (e) { /* 已关闭 */ }
        if (self._ws === ws) self._ws = null;
        // 停止或替换连接也必须结束挂起的 Promise，让旧连接循环和闭包可回收。
        err ? reject(err) : resolve();
      };
      var authTimer = setTimeout(function () {
        finish(new Error("弹幕认证超时"));
      }, AUTH_TIMEOUT);

      ws.on("message", function (data) {
        if (finished || self._stopped || gen !== self._gen) return;
        lastRecv = Date.now();
        var buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
        try {
          for (var f of frames(buf)) {
            if (f.op === 8) {
              // op=8 是认证回复，需检查 body.code，不能仅凭操作码判定成功。
              var reply;
              try { reply = JSON.parse(f.body.toString("utf8")); } catch (e) { reply = null; }
              if (!reply || reply.code !== 0) {
                finish(new Error("弹幕认证失败（code=" + (reply && reply.code != null ? reply.code : "未知") + "）"));
                return;
              }
              if (!authed) {
                authed = true;
                clearTimeout(authTimer);
                self.authAt = Date.now();
                self._setStatus("connected");
                self._log("info", "已连接 " + self.meta.uname + " 的直播间弹幕服务器（" +
                  (loginUid ? "登录 UID " + loginUid : "访客身份，用户信息可能被隐私保护") + "）");
              }
            } else if (f.op === OP_MESSAGE) {
              self.dataPacketsReceived++;
              self._handleOp5(gen, f);
            }
            // op=3 心跳回复（人气值）无需处理
          }
        } catch (e) {
          self._decodeError("消息处理异常", e);
        }
      });
      ws.on("error", function (e) { finish(e || new Error("连接错误")); });
      ws.on("close", function (code) {
        finish(new Error("服务器关闭了连接（" + (authed ? "已认证" : "认证前") + "，关闭码 " + code + "）"));
      });

      // 认证包
      var auth = {
        uid: loginUid,
        roomid: self.actualRoomId,
        protover: 3,
        platform: "web",
        type: 2,
        key: danmu.token,
        buvid: (cookie.match(/(?:^|;\s*)buvid3=([^;]*)/i) || [])[1] || ""
      };
      try {
        ws.send(encodePacket(OP_AUTH, 1, Buffer.from(JSON.stringify(auth))));
      } catch (e) {
        finish(e);
      }
    });
  }

  _openWs(url, cookie) {
    return new Promise(function (resolve, reject) {
      var ws = new WebSocket(url, {
        headers: { "User-Agent": UA, Cookie: cookie }
      });
      var settled = false;
      var done = function (fn, arg) {
        if (settled) return;
        settled = true;
        fn(arg);
      };
      ws.once("unexpected-response", function (_req, res) {
        try { ws.terminate(); } catch (e) { /* 已关闭 */ }
        done(reject, new Error("握手被拒绝（HTTP " + (res && res.statusCode) + "）"));
      });
      ws.once("open", function () { done(resolve, ws); });
      ws.once("error", function (e) {
        try { ws.terminate(); } catch (err) { /* 已关闭 */ }
        done(reject, e);
      });
      // 握手超时保护
      var timer = setTimeout(function () {
        try { ws.terminate(); } catch (e) { /* 已关闭 */ }
        done(reject, new Error("握手超时"));
      }, 15000);
      var clear = function () { clearTimeout(timer); };
      ws.once("open", clear);
      ws.once("error", clear);
      ws.once("unexpected-response", clear);
      ws.once("close", function (code) {
        clear();
        done(reject, new Error("握手前连接关闭（" + code + "）"));
      });
    });
  }

  /** op=5 推送：解压并逐条解析 JSON，向订阅者分发。 */
  _handleOp5(gen, f, depth) {
    if (gen !== this._gen) return;
    depth = depth || 0;
    if (depth > 4) {
      this._decodeError("消息嵌套层数过多");
      return;
    }
    var payload;
    try {
      payload = decompress(f.proto, f.body);
    } catch (e) {
      this._decodeError("解压失败", e);
      return;
    }
    if (payload.length > MAX_DECOMPRESSED_SIZE) {
      this._decodeError("解压后消息过大，已丢弃（" + payload.length + " 字节）");
      return;
    }
    if (!payload.length) {
      this._decodeError("消息内容为空");
      return;
    }
    // 未压缩 JSON 可使用 proto=0/1；允许前导空白。压缩包也可能直接容纳 JSON。
    var text = payload.toString("utf8").trim();
    if (text.charAt(0) === "{") {
      var rawMsg;
      try { rawMsg = JSON.parse(text); } catch (e) {
        this._decodeError("消息 JSON 解析失败", e);
        return;
      }
      this._dispatchCmd(gen, rawMsg);
      return;
    }
    try {
      for (var sub of frames(payload)) {
        if (sub.op !== OP_MESSAGE) continue;
        // 每个子包单独处理，坏 JSON/压缩包不影响同批其余消息。
        this._handleOp5(gen, sub, depth + 1);
      }
    } catch (e) {
      this._decodeError("消息切包失败", e);
    }
  }

  _decodeError(context, err) {
    this.decodeErrors++;
    // JSON.parse 的异常可能包含原始消息；只记录上下文，不把用户内容写入状态。
    this._log("warn", context + (err && context !== "消息 JSON 解析失败" ? "：" + err.message : ""));
  }

  _dispatchCmd(gen, msg) {
    if (gen !== this._gen || !msg || typeof msg !== "object" || Array.isArray(msg)) return;
    this.lastCmdAt = Date.now();
    this.commandsReceived++;
    try {
      this.emit("cmd", msg);
    } catch (e) {
      this.dispatchErrors++;
      this._log("warn", "事件分发异常");
    }
  }
}

// ---------------------------------------------------------------------------
// 多房间管理（DanmuHub）
// ---------------------------------------------------------------------------

class DanmuHub extends EventEmitter {
  /**
   * @param {object} opts { getCookie(): string, debug: bool }
   */
  constructor(opts) {
    super();
    this.opts = opts || {};
    this.sessions = new Map(); // 实际房间号 -> DanmuSession
    // 已解析的房间号缓存：配置房间号 -> { roomId, uid, uname, ts }
    this._resolved = new Map();
    this._resolveTtl = 10 * 60 * 1000;
    this._reconcileSeq = 0;
  }

  /**
   * 同步目标房间集合：targets 为 [{ configuredId, uid }]（配置的房间号可短号）
   * 解析为实际房间号后，启动新会话、更新别名、停止多余会话。
   */
  async setTargets(targets) {
    const seq = ++this._reconcileSeq;
    var hub = this;
    if (!Array.isArray(targets)) targets = [];

    // 按 configuredId 去重
    var desired = new Map(); // configuredId -> uid
    for (var i = 0; i < targets.length; i++) {
      var t = targets[i];
      var id = String(t.configuredId || "").trim();
      if (!id || !/^[a-zA-Z0-9]{1,64}$/.test(id)) continue;
      desired.set(id, Number(t.uid) || 0);
    }

    // 解析实际房间号（缓存 10 分钟；失败沿用旧解析结果）
    var resolvedGroups = new Map(); // actualRoomId -> { meta, aliases:Set }
    for (var entry of desired) {
      if (seq !== this._reconcileSeq) return this.status();
      var configuredId = entry[0];
      var uid = entry[1];
      if (resolvedGroups.size >= MAX_SESSIONS) {
        this._log("warn", "弹幕连接数已达上限（" + MAX_SESSIONS + "），后续房间未连接");
        break;
      }
      var cached = this._resolved.get(configuredId);
      var info = null;
      if (cached && Date.now() - cached.ts < this._resolveTtl) {
        info = cached;
      } else {
        try {
          var ri = await _sharedApi.roomInfo(configuredId);
          if (seq !== this._reconcileSeq) return this.status();
          info = { roomId: ri.roomId, uid: ri.uid || uid, uname: ri.uname, ts: Date.now() };
          this._resolved.set(configuredId, info);
        } catch (e) {
          if (cached) {
            info = cached; // 解析失败沿用旧结果
          } else {
            this._log("warn", "房间 " + configuredId + " 解析失败：" + (e && e.message ? e.message : ""));
            continue;
          }
        }
      }
      var actualId = Number(info.roomId);
      if (!actualId) continue;
      var group = resolvedGroups.get(actualId);
      if (!group) {
        group = { meta: { uid: info.uid, uname: info.uname }, aliases: new Set() };
        resolvedGroups.set(actualId, group);
      }
      group.aliases.add(configuredId);
      if (info.uid) group.meta.uid = info.uid;
    }

    // 等待网络期间可能已有更新的配置，或引擎已经停止。
    if (seq !== this._reconcileSeq) return this.status();
    // 停止不再需要的会话；仍需要的会话更新别名与主播信息
    for (var pair of Array.from(this.sessions)) {
      var sid = pair[0];
      var session = pair[1];
      var want = resolvedGroups.get(sid);
      if (!want) {
        this._removeSession(session);
        continue;
      }
      // 更新别名时必须保留实际房间号本身（构造时已写入）：整体替换会把
      // 短号房间解析出的实际房间号抹掉，后续按实际房间号的匹配会失效
      session.aliases = new Set(want.aliases);
      session.aliases.add(String(session.actualRoomId));
      if (want.meta.uid) session.meta.uid = want.meta.uid;
      if (want.meta.uname && want.meta.uname !== "未知主播") session.meta.uname = want.meta.uname;
      session.refreshCookie();
    }

    // 启动新会话
    for (const pair2 of resolvedGroups) {
      const aid = pair2[0];
      const grp = pair2[1];
      if (this.sessions.has(aid)) continue;
      const s = new DanmuSession(aid, grp.meta, this.opts);
      for (var alias of grp.aliases) s.aliases.add(alias);
      s.on("cmd", function (msg) { hub._emitCmd(s, msg); });
      s.on("status", function (status) { hub.emit("session-status", s.actualRoomId, status, s.meta); });
      s.on("log", function (level, msg) { hub._log(level, msg); });
      this.sessions.set(aid, s);
      s.start();
      this._log("info", "开始监控 " + s.meta.uname + " 的直播间（实际房间号 " + aid + "，别名 " + Array.from(s.aliases).join("/") + "）");
    }

    return this.status();
  }

  _emitCmd(session, msg) {
    this.emit("cmd", session, msg);
  }

  _removeSession(session) {
    session.stop();
    this.sessions.delete(session.actualRoomId);
    this._log("info", "停止监控房间 " + session.actualRoomId);
  }

  /** 停止全部会话（进程退出时调用）。 */
  closeAll() {
    this._reconcileSeq++;
    for (var pair of this.sessions) {
      pair[1].stop();
    }
    this.sessions.clear();
  }

  _log(level, msg) {
    this.emit("log", level, msg);
  }

  /** 汇总当前连接状态（供 WebUI 展示）。 */
  status() {
    var out = [];
    for (var pair of this.sessions) {
      var s = pair[1];
      out.push({
        roomId: s.actualRoomId,
        uid: s.meta.uid,
        uname: s.meta.uname,
        aliases: Array.from(s.aliases),
        status: s.status,
        connectedAt: s.connectedAt || 0,
        lastCmdAt: s.lastCmdAt || 0,
        cookieConfigured: s.cookieConfigured,
        loginUid: s.loginUid,
        authMode: s.authMode,
        authAt: s.authAt,
        connectionAttempts: s.connectionAttempts,
        disconnectCount: s.disconnectCount,
        disconnectedMs: s.totalDisconnectedMs +
          (s._disconnectStartedAt && !s._stopped ? Date.now() - s._disconnectStartedAt : 0),
        dataPacketsReceived: s.dataPacketsReceived,
        commandsReceived: s.commandsReceived,
        decodeErrors: s.decodeErrors,
        dispatchErrors: s.dispatchErrors,
        lastError: s.lastError
      });
    }
    out.sort(function (a, b) { return a.roomId - b.roomId; });
    return out;
  }
}

module.exports = {
  DanmuHub: DanmuHub,
  DanmuSession: DanmuSession,
  encodePacket: encodePacket,
  frames: frames,
  decompress: decompress,
  normalizeDanmuCookie: normalizeDanmuCookie,
  GUARD_LEVEL_NAME: { 1: "总督", 2: "提督", 3: "舰长" }
};
