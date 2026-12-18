"use strict";

const https = require("https");
const http = require("http");

// 复用 HTTP Agent（连接池）
const _httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 5, maxFreeSockets: 2, timeout: 30000 });
const _httpAgent = new http.Agent({ keepAlive: true, maxSockets: 5, maxFreeSockets: 2, timeout: 30000 });

const COMMON_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "Referer": "https://live.bilibili.com/"
};

// 响应体最大限制 1MB
const MAX_RESPONSE_SIZE = 1024 * 1024;
// B站 CDN 白名单域名
const BILI_DOMAINS = ["hdslb.com", "bilibili.com", "bilivideo.com", "bilivideo.cn"];
// B站 API 白名单域名（fetchJson 只允许请求这些域名，防止 SSRF）
const BILI_API_DOMAINS = ["api.bilibili.com", "api.live.bilibili.com"];
// 最大批量处理房间数（与 WebUI 监听对象上限 200 一致；低于上限会造成超出部分被静默跳过）
const MAX_BATCH_ROOMS = 200;
// 简单请求节流：同一时间戳窗口内最多 N 次请求
var _requestTimes = [];
const REQ_RATE_WINDOW_MS = 1000;
const REQ_RATE_MAX = 10;

/**
 * 简单的请求速率限制（全局节流）
 * 返回 true 表示允许请求，false 表示需要等待
 */
function allowRequest() {
  var now = Date.now();
  // 清除过期记录
  _requestTimes = _requestTimes.filter(function (t) { return now - t < REQ_RATE_WINDOW_MS; });
  if (_requestTimes.length >= REQ_RATE_MAX) {
    return false;
  }
  _requestTimes.push(now);
  return true;
}

/**
 * 校验 ID 是否为合法的数字字符串（B站房间号主要为数字，允许短号含字母）
 */
function isValidId(id) {
  if (!id) return false;
  var str = String(id).trim();
  if (str.length === 0 || str.length > 32) return false;
  return /^[a-zA-Z0-9]+$/.test(str);
}

/**
 * 校验 URL 是否属于 B站白名单域名（防止 SSRF）
 */
function isBiliUrl(url) {
  if (!url || typeof url !== "string") return false;
  try {
    var parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    var hostname = parsed.hostname.toLowerCase();
    if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname)) return false;
    if (hostname.startsWith("[") || hostname.includes(":")) return false;
    for (var i = 0; i < BILI_DOMAINS.length; i++) {
      if (hostname === BILI_DOMAINS[i] || hostname.endsWith("." + BILI_DOMAINS[i])) {
        return true;
      }
    }
    return false;
  } catch (e) {
    return false;
  }
}

/**
 * 将 B 站 CDN 图片地址统一为可由 WebUI 安全代理加载的 HTTPS 地址。
 * 部分接口仍会返回 http:// 或协议相对（//）地址，而图片代理仅允许 HTTPS。
 */
function normalizeBiliImageUrl(url) {
  if (!url || typeof url !== "string") return "";
  var value = url.trim();
  if (value.indexOf("//") === 0) value = "https:" + value;
  if (!isBiliUrl(value)) return "";
  try {
    var parsed = new URL(value);
    parsed.protocol = "https:";
    return parsed.toString();
  } catch (e) {
    return "";
  }
}

/**
 * 发起 HTTP(S) GET 请求并返回 JSON 数据
 * - 阻止重定向（防止重定向到内部 IP 的 SSRF）
 * - 响应大小限制（防止内存耗尽）
 * - 请求速率限制
 * - 安全的错误处理
 */
function fetchJson(url, extraHeaders) {
  var headers = COMMON_HEADERS;
  if (extraHeaders) {
    headers = {};
    for (var hk in COMMON_HEADERS) headers[hk] = COMMON_HEADERS[hk];
    for (var ek in extraHeaders) headers[ek] = extraHeaders[ek];
  }
  return new Promise(function (resolve, reject) {
    // 请求速率限制
    if (!allowRequest()) {
      reject(new Error("请求过于频繁"));
      return;
    }

    // 初始 URL 白名单校验：只允许请求 B站 API 域名（防 SSRF）
    var initialHost;
    try {
      var initialUrl = new URL(url);
      if (initialUrl.protocol !== "https:" && initialUrl.protocol !== "http:") {
        reject(new Error("协议不支持"));
        return;
      }
      initialHost = initialUrl.hostname.toLowerCase();
      var allowInitial = false;
      for (var ai = 0; ai < BILI_API_DOMAINS.length; ai++) {
        if (initialHost === BILI_API_DOMAINS[ai]) {
          allowInitial = true;
          break;
        }
      }
      if (!allowInitial) {
        reject(new Error("域名不在白名单内"));
        return;
      }
    } catch (e) {
      reject(new Error("无效的 URL"));
      return;
    }

    var mod = url.startsWith("https") ? https : http;
    var agent = url.startsWith("https") ? _httpsAgent : _httpAgent;

    var req = mod.request(url, {
      method: "GET",
      headers: headers,
      timeout: 10000,
      // Socket inactivity alone doesn't cover a queued request or a slow trickle.
      signal: AbortSignal.timeout(15000),
      agent: agent,
      // Node 的 http.request 本身不跟随重定向（maxRedirects 是 follow-redirects
      // 库的选项，此处传了也无效果）；下方 3xx 分支显式拒绝，才是真正的防护
      maxRedirects: 0
    }, function (res) {
      res.on("error", () => reject(new Error("B站响应中断")));
      res.on("close", () => {
        if (!res.complete) reject(new Error("B站响应中断"));
      });
      // 收到 3xx 重定向响应：一律拒绝（B站 API 正常不应重定向；
      // 跟随重定向会带来被引向内网地址的 SSRF 风险）
      if (res.statusCode >= 300 && res.statusCode < 400) {
        res.resume();
        reject(new Error("请求被重定向，已阻止"));
        return;
      }

      var data = "";
      var receivedBytes = 0;
      var tooLarge = false;
      var isError = false;

      // 非 200 状态（如 412 风控 / 403）：仍尝试读取响应体，
      // 若为 JSON（含 code/message）则交给调用方判断，否则按请求失败处理
      if (res.statusCode !== 200) {
        isError = true;
      }

      // 显式按 UTF-8 解码（Node 内部处理跨包的多字节边界），
      // 避免 "data += Buffer" 把中文截断成替换符
      res.setEncoding("utf8");
      res.on("data", function (chunk) {
        if (tooLarge) return;
        receivedBytes += Buffer.byteLength(chunk);
        if (receivedBytes > MAX_RESPONSE_SIZE) {
          tooLarge = true;
          req.destroy();
          reject(new Error("响应体过大"));
          return;
        }
        data += chunk;
      });
      res.on("end", function () {
        if (tooLarge) return;
        var trimmed = data.trim();
        try {
          var json = JSON.parse(trimmed);
          // 错误状态码但仍是 JSON：原样返回，让调用方根据 code 判断
          resolve(json);
        } catch (e) {
          if (isError) {
            reject(new Error("请求失败，B 站返回 HTTP " + res.statusCode));
          } else {
            reject(new Error("JSON 解析失败"));
          }
        }
      });
    });

    req.on("error", function () {
      reject(new Error("请求失败"));
    });
    req.on("timeout", function () {
      req.destroy();
      reject(new Error("请求超时"));
    });
    req.end();
  });
}

function liveStatusValue(raw) {
  if (typeof raw === "string" && /^[012]$/.test(raw.trim())) raw = Number(raw);
  if (![0, 1, 2].includes(raw)) throw new Error("直播状态格式异常");
  return raw;
}

/**
 * 获取直播间信息
 */
async function getRoomInfo(roomId) {
  if (!isValidId(roomId)) {
    throw new Error("无效的房间号");
  }
  var apiUrl = "https://api.live.bilibili.com/room/v1/Room/get_info?room_id=" + encodeURIComponent(String(roomId));
  var res = await fetchJson(apiUrl);

  if (!res || typeof res.code === "undefined") {
    throw new Error("API 响应格式异常");
  }
  if (res.code !== 0) {
    throw new Error("获取直播间信息失败");
  }
  var info = res.data;
  if (!info || typeof info !== "object") {
    throw new Error("API 返回数据为空");
  }

  var cover = normalizeBiliImageUrl(info.user_cover || info.cover_from_user || info.keyframe || "");

  var liveTime = String(info.live_time || "");
  if (liveTime === "0000-00-00 00:00:00" || liveTime === "0000-00-00 00:00:00.0") {
    liveTime = "";
  }

  return {
    liveStatus: liveStatusValue(info.live_status),
    roomId: /^[1-9]\d*$/.test(String(info.room_id)) ? String(info.room_id) : String(roomId),
    // 直播间当前在线人数（B站页面显示的“人气”）。未返回时统一按 0 处理，
    // 方便 WebUI 直接显示且避免将异常值透出。
    online: Math.max(0, Number(info.online) || 0),
    uid: info.uid || 0,
    title: String(info.title || "未知标题"),
    cover: cover,
    liveTime: liveTime,
    url: "https://live.bilibili.com/" + encodeURIComponent(String(roomId))
  };
}

/**
 * 获取主播用户信息
 */
async function getMasterInfo(uid, { requireMatchingUid = false } = {}) {
  var uidStr = String(uid || "").trim();
  if (!/^[0-9]+$/.test(uidStr) || uidStr.length > 20) {
    throw new Error("无效的主播 UID");
  }
  var apiUrl = "https://api.live.bilibili.com/live_user/v1/Master/info?uid=" + encodeURIComponent(uidStr);
  var res = await fetchJson(apiUrl);

  if (!res || typeof res.code === "undefined") {
    throw new Error("API 响应格式异常");
  }
  if (res.code !== 0) {
    throw new Error("获取主播信息失败");
  }
  var info = (res.data && res.data.info) || {};
  if (requireMatchingUid && (String(info.uid) !== uidStr || typeof info.uname !== "string")) {
    throw new Error("公开用户资料未能核对");
  }
  var face = normalizeBiliImageUrl(info.face || "");

  return {
    uid: info.uid || Number(uidStr),
    uname: String(info.uname || ""),
    face: face
  };
}

// 管理页可复用最近 30 秒的成功查询。轮询只能复用本轮开始后发起的查询，
// 或者仍在等待网络的请求，避免同一次观测被算作连续两次开播或下播。
let lookupSequence = 0;
function cachedRoomLookup(lookup) {
  const cache = new Map();
  async function read(id, after = 0) {
    const key = String(id);
    const cached = cache.get(key);
    if (cached?.pending) return cached.pending;
    if (cached && cached.sequence > after && Date.now() < cached.expiresAt) return cached.info;
    const entry = { sequence: ++lookupSequence };
    cache.delete(key);
    cache.set(key, entry);
    if (cache.size > MAX_BATCH_ROOMS * 2) cache.delete(cache.keys().next().value);
    try {
      entry.pending = retryOnRateLimit(() => lookup(key));
      entry.info = await entry.pending;
      entry.expiresAt = Date.now() + 30000;
      return entry.info;
    } catch (error) {
      if (cache.get(key) === entry) cache.delete(key);
      throw error;
    } finally {
      delete entry.pending;
    }
  }
  read.invalidate = id => cache.delete(String(id));
  read.fresh = id => read(id, Infinity);
  return read;
}
const getCachedRoomInfo = cachedRoomLookup(getRoomInfo);
const getCachedRoomInfoByUid = cachedRoomLookup(getRoomInfoByUid);

const masterProfiles = new Map();
const MASTER_PROFILE_TTL = 5 * 60 * 1000;

function getPollingMasterInfo(uid) {
  const key = String(uid);
  const cached = masterProfiles.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.profile;
  const entry = { expiresAt: Infinity };
  entry.profile = retryOnRateLimit(() => getMasterInfo(uid)).then(info => {
    if (info.uname) entry.expiresAt = Date.now() + MASTER_PROFILE_TTL;
    else if (masterProfiles.get(key) === entry) masterProfiles.delete(key);
    return info;
  }, error => {
    if (masterProfiles.get(key) === entry) masterProfiles.delete(key);
    throw error;
  });
  masterProfiles.delete(key);
  masterProfiles.set(key, entry);
  if (masterProfiles.size > MAX_BATCH_ROOMS * 2) masterProfiles.delete(masterProfiles.keys().next().value);
  return entry.profile;
}

/**
 * 获取用户公开粉丝数。
 * 该接口不需要 Cookie；仅保存汇总数字，不读取粉丝名单。
 */
async function getFollowerCount(uid) {
  var uidStr = String(uid || "").trim();
  if (!/^[0-9]+$/.test(uidStr) || uidStr.length > 20) {
    throw new Error("无效的主播 UID");
  }
  var apiUrl = "https://api.bilibili.com/x/relation/stat?vmid=" + encodeURIComponent(uidStr);
  var res = await fetchJson(apiUrl);
  if (!res || res.code !== 0 || !res.data) {
    throw new Error("获取粉丝数失败");
  }
  var count = res.data.follower;
  if (typeof count === "string" && /^\d+$/.test(count.trim())) count = Number(count);
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error("粉丝数格式异常");
  }
  return count;
}

/**
 * 批量获取直播间状态（限制并发 + 输入数量限制）
 */
async function getBatchRoomInfo(rooms, canContinue = () => true) {
  var results = new Map();
  var MAX_CONCURRENT = 3;

  if (!Array.isArray(rooms)) return results;
  // 限制最大处理数量，防止过大输入导致 CPU 高峰
  if (rooms.length > MAX_BATCH_ROOMS) {
    console.warn("[Bilibili] 直播间数量超过单轮查询上限（" + MAX_BATCH_ROOMS + "），仅查询前 " + MAX_BATCH_ROOMS + " 个");
    rooms = rooms.slice(0, MAX_BATCH_ROOMS);
  }

  const started = lookupSequence;
  for (var i = 0; i < rooms.length && canContinue(); i += MAX_CONCURRENT) {
    var batch = rooms.slice(i, i + MAX_CONCURRENT);
    var batchPromises = batch.map(function (room) {
      return getCachedRoomInfo(room.roomId, started)
        .then(async function (info) {
          const master = await getPollingMasterInfo(info.uid).catch(() => ({}));
          results.set(String(room.roomId), { ...info, face: master.face || "", uname: master.uname || "" });
        })
        .catch(function () {
          // 错误信息泛化，不暴露内部细节
          results.set(String(room.roomId), { error: "获取失败" });
        });
    });
    await Promise.all(batchPromises);
  }

  return results;
}


/**
 * 获取指定主播发布的最近动态列表
 * B站动态接口已被风控，必须在 headers 携带 B站登录 Cookie（SESSDATA）才能访问。
 * @param {number|string} uid 主播 UID
 * @param {string} [cookie] B站 Cookie 字符串（如 "SESSDATA=xxx"）
 * @returns {Promise<Array<{id:string,type:string,text:string,pic:string,time:string}>>} 解析后的动态列表(按时间倒序/最新在前)
 */
// 进程级固定的 buvid3 设备标识（B站 WAF 需要此 Cookie 字段）
// 采用带横线的 UUID v4 大写格式 + infoc，并在单进程内保持稳定，避免 -352 风控
// ===== B站动态接口风控所需 Cookie =====
// 实测：仅 SESSDATA 会 -412 风控；SESSDATA + buvid3 + b_nut 稳定返回 code=0。
// 因此这里构建完整的设备指纹 Cookie（buvid3/buvid4 进程内稳定，b_nut 用当前时间戳）。
var _generatedBuvid3 = null;
var _generatedBuvid4 = null;

function getStableBuvid3() {
  if (_generatedBuvid3) return _generatedBuvid3;
  var s = "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (ch) {
    var r = (Math.random() * 16) | 0;
    var v = ch === "x" ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
  _generatedBuvid3 = s.toUpperCase() + "infoc";
  return _generatedBuvid3;
}

function getStableBuvid4() {
  if (_generatedBuvid4) return _generatedBuvid4;
  var rand = (Math.random().toString(16) + Math.random().toString(16)).replace(/\./g, "");
  _generatedBuvid4 = rand.slice(0, 32).toUpperCase() + "-infoc";
  return _generatedBuvid4;
}

/**
 * 规范化用户填写的 B站 Cookie：
 * - 用户可能粘贴了 URL 编码的 SESSDATA（如 3e62c546%2C...），需要解码
 * - 用户可能只填了 SESSDATA 值（无 "SESSDATA=" 前缀），需要自动补前缀
 * 实测：编码/缺前缀的 Cookie 会被 B站判定为无效，导致动态接口 -352 风控；
 * 解码并补前缀后稳定返回 code=0。
 */
function normalizeBiliCookie(cookie) {
  if (!cookie) return "";
  var raw = String(cookie).trim();
  // 1) URL 解码（兼容用户粘贴的编码形式）
  var decoded = raw;
  try {
    var d = decodeURIComponent(raw);
    if (d !== raw) decoded = d;
  } catch (e) {
    // 含非法 % 序列时保持原样
  }
  // 2) 若解码后不含任何 "="，视为纯 SESSDATA 值，自动补前缀
  if (decoded.indexOf("=") === -1) {
    decoded = "SESSDATA=" + decoded;
  }
  return decoded.replace(/;\s*$/, "");
}

/**
 * 构建 B站动态接口所需的完整 Cookie（在用户提供的 SESSDATA 基础上补齐设备指纹）
 * - 规范化用户 Cookie（解码 + 补 SESSDATA= 前缀）
 * - 自动补充 buvid3、buvid4、b_nut（避免重复添加）
 */
function buildBiliDynamicCookie(cookie) {
  var cleaned = normalizeBiliCookie(cookie);
  var parts = [];
  if (cleaned) parts.push(cleaned);
  if (!/buvid3=/i.test(cleaned)) parts.push("buvid3=" + getStableBuvid3());
  if (!/buvid4=/i.test(cleaned)) parts.push("buvid4=" + getStableBuvid4());
  if (!/b_nut=/i.test(cleaned)) parts.push("b_nut=" + Math.floor(Date.now() / 1000));
  return parts.join("; ");
}

// 兼容旧调用名（向后兼容，避免其它模块引用报错）
function buildCookieWithBuvid3(cookie) {
  return buildBiliDynamicCookie(cookie);
}

// 简单延时
function sleepMs(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

// 并发读取按到达顺序等待本地配额，避免多个计时器反复争抢同一个空位。
// 只排队到发起请求为止。网络传输仍可并行，由 fetchJson 核对实际配额。
let rateLimitTail = Promise.resolve();
async function retryOnRateLimit(fn, maxAttempts = 10) {
  const deadline = Date.now() + maxAttempts * REQ_RATE_WINDOW_MS;
  const start = rateLimitTail.then(async () => {
    while (_requestTimes.length >= REQ_RATE_MAX) {
      const now = Date.now();
      const delay = _requestTimes[0] + REQ_RATE_WINDOW_MS - now;
      if (delay <= 0) break;
      if (now + delay > deadline) throw new Error("请求过于频繁");
      await sleepMs(delay);
    }
    return { response: fn() };
  });
  rateLimitTail = start.then(() => undefined, () => undefined);
  return (await start).response;
}

// 判断错误是否可重试（风控/网络瞬时错误）
function isRetryableError(msg) {
  if (!msg) return false;
  return msg.indexOf("风控") !== -1 ||
    msg.indexOf("请求被拦截") !== -1 ||
    msg.indexOf("请求失败") !== -1 ||
    msg.indexOf("请求超时") !== -1 ||
    msg.indexOf("响应中断") !== -1 ||
    msg.indexOf("JSON 解析失败") !== -1 ||
    msg.indexOf("响应格式异常") !== -1;
}

// 解析 duration_text（"mm:ss" / "h:mm:ss"）为秒数
function parseDurationText(text) {
  if (!text || typeof text !== "string") return 0;
  var parts = text.split(":");
  var sec = 0;
  for (var i = 0; i < parts.length; i++) {
    var n = parseInt(parts[i], 10);
    if (isNaN(n)) return 0;
    sec = sec * 60 + n;
  }
  return sec;
}

function dynamicText(value) {
  let text = typeof value === "string" ? value : value?.text;
  if (!(typeof text === "string" && text.trim()) && Array.isArray(value?.rich_text_nodes)) {
    text = value.rich_text_nodes.map(node => node?.text || node?.orig_text || "").join("");
  }
  return typeof text === "string" ? text.replace(/\r\n?/g, "\n").trim() : "";
}

function firstDynamicPicture({ archive, opus, article, draw }) {
  const sources = [
    [archive?.cover, archive?.pic], opus?.pics, article?.covers,
    Array.isArray(draw?.items) ? draw.items : [draw?.item]
  ];
  for (const list of sources) {
    if (!Array.isArray(list)) continue;
    for (const image of list) {
      const src = typeof image === "string" ? image : image?.url || image?.src || image?.img_src || image?.pictures?.[0]?.img_src;
      const url = normalizeBiliImageUrl(src);
      if (url) return url;
    }
  }
  return "";
}

// 只提取单张卡片的展示字段。原动态不进入轮询列表，也不递归读取转发链。
function parseDynamicCard(item) {
  const author = item.modules?.module_author || item.module_author || {};
  const mods = item.modules?.module_dynamic || item.module_dynamic || item;
  const major = mods.major || {};
  const { opus, archive, article } = major;
  let text = dynamicText(mods.desc);
  if (!text && opus) text = [dynamicText(opus.title), dynamicText(opus.summary)].filter(Boolean).join("\n");
  if (!text && archive) text = dynamicText(archive.title);
  if (!text && article) text = [dynamicText(article.title), dynamicText(article.desc)].filter(Boolean).join("\n");
  if (item.type === "DYNAMIC_TYPE_FORWARD") {
    // 分开 B 站引用中的双斜线和昵称，避免把整段评论当成协议相对链接。
    text = text.replace(/(?<![:/])\/\/@(?=[\p{L}\p{N}_-]{1,64}[:：])/gu, "// @");
  }
  const dyn = {
    id: String(item.id_str || ""),
    type: String(item.type || ""),
    text,
    pic: firstDynamicPicture(major),
    time: String(author.pub_time || ""),
    ts: Number(author.pub_ts) || 0
  };
  if (archive) {
    const title = dynamicText(archive.title);
    if (title && title !== dyn.text) dyn.title = title;
    if (archive.bvid) dyn.bvid = String(archive.bvid);
    if (archive.desc) dyn.desc = dynamicText(archive.desc);
    const duration = parseDurationText(archive.duration_text);
    if (duration > 0) dyn.duration = duration;
  }
  return dyn;
}

function parseOriginal(item) {
  // feed/space 把 orig 放在转发卡片顶层，兼容旧响应中只有 orig.desc 的情况。
  const orig = item.orig ?? item.modules?.module_dynamic?.orig;
  const major = (orig?.modules?.module_dynamic || orig?.module_dynamic || orig)?.major;
  if (!orig || orig.visible === false || orig.type === "DYNAMIC_TYPE_NONE" ||
      major?.type === "MAJOR_TYPE_NONE" || major?.none) return null;

  const card = parseDynamicCard(orig);
  card.author = dynamicText(orig.modules?.module_author?.name || orig.module_author?.name);
  // 中间层仅有作者和跳转地址时也可展示，不继续追溯下一层。
  const hasLink = /^BV[a-zA-Z0-9]+$/.test(card.bvid) || (card.author && /^[1-9]\d{0,19}$/.test(card.id));
  return card.text || card.pic || card.desc || hasLink ? card : null;
}

function parseDynamicsResponse(res) {
  const items = Array.isArray(res.data?.items) ? res.data.items : [];
  const result = [];
  for (const item of items) {
    if (!item?.id_str) continue;
    const dyn = parseDynamicCard(item);
    if (dyn.type === "DYNAMIC_TYPE_FORWARD") dyn.original = parseOriginal(item);
    result.push(dyn);
  }
  return result;
}

async function getUserDynamics(uid, cookie) {
  var uidStr = String(uid || "").trim();
  if (!/^[0-9]+$/.test(uidStr) || uidStr.length > 20) {
    throw new Error("无效的主播 UID");
  }
  var apiUrl = "https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space?host_mid=" + encodeURIComponent(uidStr) + "&platform=web&features=itemOpusStyle";
  var headers = { Referer: "https://space.bilibili.com/" + uidStr + "/" };

  var lastError = null;
  // 最多尝试 3 次：B站动态接口偶发 -352/-412 风控，重试并更换设备指纹(buvid4)可显著提高成功率
  for (var attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      // 风控重试：等待递增间隔后重新生成 buvid4（buvid3 保持稳定，b_nut 更新时间戳）
      await sleepMs(1000 * attempt);
      _generatedBuvid4 = null;
    }
    headers.Cookie = buildBiliDynamicCookie(cookie || "");

    var res;
    try {
      res = await retryOnRateLimit(() => fetchJson(apiUrl, headers));
    } catch (e) {
      var nmsg = e && e.message ? String(e.message) : "";
      if (nmsg === "请求过于频繁") throw new Error("动态接口暂缓：本地 B 站请求额度已用尽");
      lastError = new Error("动态接口请求失败" + (nmsg ? "（" + nmsg + "）" : ""));
      if (isRetryableError(nmsg) && attempt < 2) continue;
      throw lastError;
    }

    if (!res || res.code === undefined) {
      lastError = new Error("动态接口响应格式异常，可能是Cookie无效或已被风控");
      if (attempt < 2) continue;
      throw lastError;
    }
    if (res.code === 0) {
      var parsed = parseDynamicsResponse(res);
      // code=0 但结果为空：可能是风控返回的空响应（主播明明有动态却拿不到），
      // 也可能是主播确实无动态。为稳妥起见重试（真无动态主播代价极小），
      // 重试后仍空才视为"无动态"。
      if (parsed.length === 0 && attempt < 2) {
        lastError = new Error("动态接口返回空数据（疑似风控）");
        _generatedBuvid4 = null;
        // 此处不再额外 sleep：循环顶部会按 attempt 递增等待，双重等待只拖慢重试
        continue;
      }
      return parsed;
    }
    if (res.code === -101) {
      throw new Error("动态接口未登录，B站 Cookie 无效或已过期");
    }
    if (res.code === -412 || res.code === -352) {
      lastError = new Error("动态接口被风控拦截[" + res.code + "]，请稍后再试或更换网络/Cookie");
      if (attempt < 2) continue;
      throw lastError;
    }
    // 其它业务错误直接抛
    throw new Error("动态接口业务错误[" + String(res.code) + "]" + (res.message ? "：" + String(res.message).slice(0, 100) : ""));
  }
  throw lastError || new Error("动态接口请求失败");
}



/**
 * 通过主播 UID 获取直播间状态（含房间号/标题/封面/直播状态）
 * 使用 getRoomInfoOld 接口，一个 UID 一次请求即可拿到直播状态与房间号
 */
async function getRoomInfoByUid(uid) {
  var uidStr = String(uid || "").trim();
  if (!/^[0-9]+$/.test(uidStr) || uidStr.length > 20) {
    throw new Error("无效的主播 UID");
  }
  var apiUrl = "https://api.live.bilibili.com/room/v1/Room/getRoomInfoOld?mid=" + encodeURIComponent(uidStr);
  var res = await fetchJson(apiUrl);

  if (!res || typeof res.code === "undefined") {
    throw new Error("API 响应格式异常");
  }
  if (res.code !== 0) {
    throw new Error("获取直播间信息失败");
  }
  var data = res.data;
  if (!data || typeof data !== "object") {
    throw new Error("API 返回数据为空");
  }

  var roomId = data.roomid ? String(data.roomid) : "";
  var cover = data.cover || "";
  if (cover && !isBiliUrl(cover)) {
    cover = "";
  }
  var liveStatus = liveStatusValue(data.liveStatus);

  // 重要：getRoomInfoOld 在主播"未开播"（liveStatus=0）时返回的 title 是
  // 用户空间标题（如"XXX的投稿视频"），不是直播间标题。
  // 直播间标题仅在开播(1)/轮播(2)时有意义，未开播一律置空，
  // 由调用方回退到缓存的上次直播间标题（runtime.status[uid].title）。
  var result = {
    uid: uidStr,
    roomId: roomId,
    liveStatus: liveStatus,
    title: liveStatus > 0 ? String(data.title || "") : "",
    cover: cover,
    url: roomId ? "https://live.bilibili.com/" + roomId : "https://live.bilibili.com/" + uidStr,
    liveTime: ""
  };

  // 直播中：补充 live_time（开播时间，用于下播通知时长）与最新标题/封面
  if (liveStatus === 1 && roomId) {
    try {
      var detail = await getCachedRoomInfo.fresh(roomId);
      result.liveTime = detail.liveTime || "";
      if (detail.title) result.title = detail.title;
      if (detail.cover) result.cover = detail.cover;
      result.online = detail.online;
    } catch (e) {
      // 补充信息失败不影响主结果
    }
  }
  return result;
}

/**
 * 批量按 UID 查询直播间状态（输入去重 + 并发限制）
 * @param {Array<string|number>} uids
 * @returns {Promise<Map<string, object>>} key = uid 字符串
 */
async function getBatchStatusByUids(uids, canContinue = () => true) {
  var results = new Map();
  var MAX_CONCURRENT = 3;

  if (!Array.isArray(uids)) return results;
  // 去重 + 限制数量
  var unique = [];
  var seen = {};
  for (var i = 0; i < uids.length; i++) {
    if (unique.length >= MAX_BATCH_ROOMS) break;
    var u = String(uids[i] || "").trim();
    if (!u || seen[u]) continue;
    seen[u] = true;
    unique.push(u);
  }
  if (uids.length > unique.length && unique.length >= MAX_BATCH_ROOMS) {
    console.warn("[Bilibili] UID 数量超过单轮查询上限（" + MAX_BATCH_ROOMS + "），仅查询前 " + MAX_BATCH_ROOMS + " 个");
  }

  const started = lookupSequence;
  for (var i = 0; i < unique.length && canContinue(); i += MAX_CONCURRENT) {
    var batch = unique.slice(i, i + MAX_CONCURRENT);
    var batchPromises = batch.map(function (u) {
      return getCachedRoomInfoByUid(u, started)
        .then(async function (info) {
          const master = await getPollingMasterInfo(u).catch(() => ({}));
          results.set(u, { ...info, face: master.face || "", uname: master.uname || "" });
        })
        .catch(function () {
          results.set(u, { error: "获取失败" });
        });
    });
    await Promise.all(batchPromises);
  }
  return results;
}

/**
 * 兼容旧配置：通过直播间房间号反查主播 UID
 * @returns {Promise<string|null>}
 */
async function resolveUidByRoomId(roomId) {
  if (!roomId) return null;
  try {
    var info = await getCachedRoomInfo.fresh(roomId);
    return info && info.uid ? String(info.uid) : null;
  } catch (e) {
    return null;
  }
}


module.exports = {
  getCachedRoomInfo,
  getCachedRoomInfoByUid,
  getPollingMasterInfo,
  getRoomInfo: getRoomInfo,
  getMasterInfo: getMasterInfo,
  getFollowerCount: getFollowerCount,
  getBatchRoomInfo: getBatchRoomInfo,
  getUserDynamics: getUserDynamics,
  parseDynamicsResponse: parseDynamicsResponse,
  fetchJson: fetchJson,
  isValidId: isValidId,
  getRoomInfoByUid: getRoomInfoByUid,
  getBatchStatusByUids: getBatchStatusByUids,
  resolveUidByRoomId: resolveUidByRoomId,
  isBiliUrl: isBiliUrl,
  normalizeBiliImageUrl: normalizeBiliImageUrl,
  retryOnRateLimit: retryOnRateLimit
};
