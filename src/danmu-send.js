"use strict";

// The endpoint is documented by Bilibili's live web player:
// https://live.bilibili.com/p/html/bilibili-live-player/docs/player-h5.html
// Keep this destination fixed: a configured URL must never receive the login cookie.
const https = require("https");

const SEND_URL = "https://api.live.bilibili.com/msg/send";
const MAX_RESPONSE_BYTES = 64 * 1024;
const TIMEOUT_MS = 10000;

class DanmuSendError extends Error {
  constructor(code, message, { block = false, retryable = false, upstreamCode } = {}) {
    super(message);
    this.name = "DanmuSendError";
    this.code = code;
    this.block = block;
    this.retryable = retryable;
    if (Number.isSafeInteger(upstreamCode)) this.upstreamCode = upstreamCode;
  }
}

function failure(code = "NETWORK", message = "B站弹幕发送请求失败，请稍后重试。", options = { retryable: true }) {
  return new DanmuSendError(code, message, options);
}

function invalidInput(message) {
  return failure("INVALID_INPUT", message, { block: true });
}

function positiveId(value, label) {
  if (!(["string", "number"].includes(typeof value)) || !/^[0-9]+$/.test(String(value))) {
    throw invalidInput(label + "必须是有效的正整数。");
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) throw invalidInput(label + "必须是有效的正整数。");
  return String(number);
}

function parseBiliCredentials(value) {
  if (typeof value !== "string" || value.length > 16000 || /[^\x20-\x7e]/.test(value)) {
    throw failure("AUTH_REQUIRED", "直播间 AI 回复需要完整且有效的 B站 Cookie。", { block: true });
  }
  const fields = new Map();
  const input = value.trim().replace(/^Cookie:\s*/i, "");
  for (const part of input.split(";")) {
    const item = part.trim();
    if (!item) continue;
    const index = item.indexOf("=");
    const name = item.slice(0, index);
    const content = item.slice(index + 1);
    if (index <= 0 || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[\x00-\x20\x7f]/.test(content)) {
      throw failure("AUTH_REQUIRED", "直播间 AI 回复需要完整且有效的 B站 Cookie。", { block: true });
    }
    if (fields.has(name) && ["SESSDATA", "bili_jct", "DedeUserID"].includes(name)) {
      throw failure("AUTH_REQUIRED", "B站 Cookie 包含重复登录字段，请重新登录。", { block: true });
    }
    fields.set(name, content);
  }
  if (!fields.get("SESSDATA") || !fields.get("bili_jct")) {
    throw failure("AUTH_REQUIRED", "直播间 AI 回复需要包含 SESSDATA 和 bili_jct 的完整 B站 Cookie。", { block: true });
  }
  const uid = fields.get("DedeUserID") || "";
  if (uid && !/^[1-9][0-9]{0,19}$/.test(uid)) {
    throw failure("AUTH_REQUIRED", "B站 Cookie 中的账号标识无效，请重新登录。", { block: true });
  }
  return {
    cookie: Array.from(fields, ([name, content]) => name + "=" + content).join("; "),
    csrf: fields.get("bili_jct"),
    uid
  };
}

// A request adapter has the same contract as the authentication module:
// request(url, {method, headers, body}) -> {statusCode, body:string}.
// The native adapter never follows redirects and has an absolute deadline.
function requestHttps(value, options) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let request;
    let response;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (error) reject(error); else resolve(result);
    };
    const stop = error => {
      finish(error);
      if (response) response.destroy();
      if (request) request.destroy();
    };
    const deadline = setTimeout(() => stop(failure("TIMEOUT", "B站弹幕发送请求超时，请稍后重试。")), TIMEOUT_MS);
    try {
      request = https.request(value, { method: options.method, headers: options.headers }, incoming => {
        response = incoming;
        response.on("aborted", () => finish(failure()));
        response.on("error", () => finish(failure()));
        if (response.statusCode < 200 || response.statusCode >= 300) {
          finish(null, { statusCode: response.statusCode, body: "" });
          response.destroy();
          return;
        }
        const chunks = [];
        let size = 0;
        response.on("data", chunk => {
          if (settled) return;
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += bytes.length;
          if (size > MAX_RESPONSE_BYTES) {
            stop(failure("INVALID_RESPONSE", "B站弹幕发送响应过大，请稍后重试。", { retryable: true }));
            return;
          }
          chunks.push(bytes);
        });
        response.on("end", () => finish(null, { statusCode: response.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      });
      request.on("error", () => finish(failure()));
      request.end(options.body);
    } catch (_) {
      stop(failure());
    }
  });
}

function upstreamFailure(code, messages) {
  const details = { block: true, upstreamCode: code };
  if ([-101, -111, 401].includes(code) || /登录|登陆|csrf|未认证|认证失效/i.test(messages)) {
    return failure("AUTH_REJECTED", "B站登录或 CSRF 校验失败，请重新登录后再启用直播间 AI 回复。", details);
  }
  if (/频繁|过快|间隔|冷却|重复|msg\s+in\s+\d+s|rate|too\s*(?:fast|many)/i.test(messages)) {
    return failure("RATE_LIMIT", "B站限制了弹幕发送频率，直播间 AI 回复已暂停。", details);
  }
  if (/^(?:f|fire)$/i.test(messages) || /禁言|封禁|黑名单|风控|封锁|\bban(?:ned)?\b|\bmute(?:d)?\b/i.test(messages)) {
    return failure("BANNED", "B站限制了该账号在直播间发送弹幕，直播间 AI 回复已暂停。", details);
  }
  return failure("REJECTED", "B站拒绝了本次弹幕，直播间 AI 回复已暂停，请检查账号和直播间限制。", details);
}

async function sendDanmu({ roomId, text, cookie, replyUid } = {}, options = {}) {
  const room = positiveId(roomId, "直播间号");
  if (typeof text !== "string" || !text.trim() || Array.from(text.trim()).length > 100 || /[\x00-\x1f\x7f]/.test(text)) {
    throw invalidInput("弹幕必须是 1 至 100 个字符的单行文本。");
  }
  const message = text.trim();
  const credentials = parseBiliCredentials(cookie);
  const form = new URLSearchParams({
    bubble: "0", msg: message, color: "16777215", mode: "1", fontsize: "25",
    rnd: String(Math.floor((options.now || Date.now)() / 1000)), roomid: room,
    csrf: credentials.csrf, csrf_token: credentials.csrf
  });
  if (replyUid !== undefined && replyUid !== null && replyUid !== "") form.set("reply_mid", positiveId(replyUid, "回复账号"));
  const body = form.toString();
  let result;
  try {
    result = await (options.request || requestHttps)(SEND_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "Content-Length": Buffer.byteLength(body),
        Cookie: credentials.cookie,
        Origin: "https://live.bilibili.com",
        Referer: "https://live.bilibili.com/" + room,
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36"
      },
      body
    });
  } catch (error) {
    // Do not expose request-library errors: they can include Cookie headers or bodies.
    throw error instanceof DanmuSendError ? error : failure();
  }
  if (!result || !Number.isInteger(result.statusCode)) throw failure("INVALID_RESPONSE", "B站弹幕发送响应无效，请稍后重试。");
  if (result.statusCode === 401) throw upstreamFailure(-101, "");
  if (result.statusCode === 403) throw upstreamFailure(403, "禁言");
  if (result.statusCode === 429) throw upstreamFailure(429, "频繁");
  if (result.statusCode < 200 || result.statusCode >= 300) {
    throw failure("HTTP", "B站弹幕发送请求未成功，请稍后重试。", { retryable: true });
  }
  if (typeof result.body !== "string" || Buffer.byteLength(result.body) > MAX_RESPONSE_BYTES) {
    throw failure("INVALID_RESPONSE", "B站弹幕发送响应无效，请稍后重试。", { retryable: true });
  }
  let data;
  try { data = JSON.parse(result.body); } catch (_) { throw failure("INVALID_RESPONSE", "B站弹幕发送响应无效，请稍后重试。", { retryable: true }); }
  if (!data || !Number.isSafeInteger(data.code)) throw failure("INVALID_RESPONSE", "B站弹幕发送响应无效，请稍后重试。", { retryable: true });
  const messages = [data.msg, data.message].filter(value => value !== undefined && value !== null)
    .map(value => typeof value === "string" || typeof value === "number" ? String(value).trim() : "invalid")
    .filter(value => value && value !== "0");
  if (data.code !== 0 || messages.length) throw upstreamFailure(data.code, messages.join(" "));
  return { ok: true, code: 0 };
}

module.exports = { sendDanmu, parseBiliCredentials, DanmuSendError };
