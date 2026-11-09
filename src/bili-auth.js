"use strict";

// Protocol notes: https://github.com/pskdje/bilibili-API-collect/blob/main/docs/login/cookie_refresh.md
// and docs/login/login_action/QR.md. Upstream responses and credentials must never be logged.
const https = require("https");
const crypto = require("crypto");

const PASSPORT = "https://passport.bilibili.com";
const NAV = "https://api.bilibili.com/x/web-interface/nav";
const DAY = 24 * 60 * 60 * 1000;
const MAX_BODY = 1024 * 1024;
const CONFIRM_RECOVERED_MESSAGE = "新凭证已验证并保留；旧会话确认无法继续，已结束确认重试。";
const ALLOWED_HOSTS = new Set(["passport.bilibili.com", "www.bilibili.com", "api.bilibili.com"]);
const AUTH_COOKIE_NAMES = ["SESSDATA", "bili_jct", "DedeUserID", "DedeUserID__ckMd5", "sid"];
const REFRESH_KEY = crypto.createPublicKey({ key: {
  kty: "RSA", e: "AQAB",
  n: "y4HdjgJHBlbaBN04VERG4qNBIFHP6a3GozCl75AihQloSWCXC5HDNgyinEnhaQ_4-gaMud_GF50elYXLlCToR9se9Z8z433U3KjM-3Yx7ptKkmQNAMggQwAVKgq3zYAoidNEWuxpkY_mAitTSRLnsJW-NCTa0bqBFF6Wm1MxgfE"
}, format: "jwk" });

class BiliAuthError extends Error {
  constructor(code, message, statusCode = 502, authState = "error", retryable = true) {
    super(message);
    this.name = "BiliAuthError";
    this.code = code;
    this.statusCode = statusCode;
    this.authState = authState;
    this.retryable = retryable;
  }
}
function failure(code = "UPSTREAM", message = "B站认证服务暂时不可用，请稍后重试。") {
  return new BiliAuthError(code, message);
}
function safeError(error) {
  return error instanceof BiliAuthError ? error : failure();
}
function staleError() {
  return new BiliAuthError("STALE", "凭证已变更，请重新操作。", 409, "unknown", false);
}
function cleanToken(value) {
  if (typeof value !== "string" || value.length > 4096 || /[^\x21-\x7e]/.test(value)) {
    throw new BiliAuthError("INVALID_TOKEN", "刷新凭证格式无效。", 400, "unknown", false);
  }
  return value;
}
function cookieMap(value) {
  const result = new Map();
  for (const item of String(value || "").split(";")) {
    const index = item.indexOf("=");
    if (index <= 0) continue;
    const name = item.slice(0, index).trim();
    const content = item.slice(index + 1).trim();
    if (/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) && !/[\x00-\x20\x7f;]/.test(content)) result.set(name, content);
  }
  return result;
}
function normalizeCookie(value) {
  if (typeof value !== "string" || value.length > 16000 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new BiliAuthError("INVALID_COOKIE", "Cookie 格式无效，请粘贴 Cookie 请求头的值。", 400, "unknown", false);
  }
  let cookie = value.trim().replace(/^Cookie:\s*/i, "");
  if (!cookie) return "";
  if (!cookie.includes("=")) cookie = "SESSDATA=" + cookie;
  const fields = cookieMap(cookie);
  if (!fields.get("SESSDATA")) throw new BiliAuthError("INVALID_COOKIE", "Cookie 缺少 SESSDATA。", 400, "unknown", false);
  return Array.from(fields, ([key, content]) => key + "=" + content).join("; ");
}
function fromSetCookie(headers, baseCookie = "") {
  const fields = cookieMap(baseCookie);
  const supplied = new Map();
  let values = headers && (headers["set-cookie"] || headers["Set-Cookie"]);
  if (typeof values === "string") values = [values];
  for (const raw of Array.isArray(values) ? values : []) {
    if (typeof raw !== "string" || raw.length > 8192 || /[\r\n]/.test(raw)) continue;
    const parts = raw.split(";");
    const pair = cookieMap(parts.shift());
    if (pair.size !== 1) continue;
    let allowed = true;
    let deleted = false;
    for (const attribute of parts) {
      const index = attribute.indexOf("=");
      const key = (index < 0 ? attribute : attribute.slice(0, index)).trim().toLowerCase();
      const value = index < 0 ? "" : attribute.slice(index + 1).trim();
      if (key === "domain" && !["bilibili.com", "passport.bilibili.com"].includes(value.toLowerCase().replace(/^\./, ""))) allowed = false;
      if (key === "max-age" && Number(value) <= 0) deleted = true;
    }
    if (!allowed) continue;
    for (const [key, value] of pair) {
      if (!AUTH_COOKIE_NAMES.includes(key) && baseCookie) continue;
      if (deleted || !value) fields.delete(key);
      else { fields.set(key, value); supplied.set(key, value); }
    }
  }
  // The session and CSRF must both come from this exact successful response.
  if (!supplied.get("SESSDATA") || !supplied.get("bili_jct")) throw failure("INCOMPLETE_COOKIE", "B站未返回完整登录凭证，请重新登录。");
  return Array.from(fields, ([key, value]) => key + "=" + value).join("; ");
}
function validateUrl(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.port || url.username || url.password || !ALLOWED_HOSTS.has(url.hostname)) throw failure();
  return url;
}

// Injected request(url, {method, headers, body}) returns {statusCode, headers, body:string}.
// No redirect is followed, and even an inactive socket has an absolute deadline.
function requestHttps(value, options = {}) {
  return new Promise((resolve, reject) => {
    let url;
    try { url = validateUrl(value); } catch (error) { reject(safeError(error)); return; }
    let settled = false;
    let deadline;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (error) reject(safeError(error)); else resolve(result);
    };
    const request = https.request(url, { method: options.method || "GET", headers: options.headers || {} }, response => {
      // Observe stream failures even when an HTTP error is rejected before body parsing.
      response.on("aborted", () => finish(failure()));
      response.on("error", () => finish(failure()));
      if (response.statusCode < 200 || response.statusCode >= 300) {
        response.destroy();
        finish(failure("HTTP", "B站认证请求未成功，请稍后重试。"));
        return;
      }
      let size = 0;
      const chunks = [];
      response.on("data", chunk => {
        size += chunk.length;
        if (size > MAX_BODY) { response.destroy(); request.destroy(); finish(failure()); return; }
        chunks.push(chunk);
      });
      response.on("end", () => finish(null, { statusCode: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    deadline = setTimeout(() => { request.destroy(); finish(failure("TIMEOUT", "B站认证请求超时，请稍后重试。")); }, 15000);
    request.on("error", () => finish(failure()));
    if (options.body) request.write(options.body);
    request.end();
  });
}
function normalizeAuth(config) {
  const raw = config.biliAuth && typeof config.biliAuth === "object" ? config.biliAuth : {};
  return {
    refreshToken: typeof raw.refreshToken === "string" ? raw.refreshToken : "",
    source: ["manual", "qr", "legacy"].includes(raw.source) ? raw.source : "legacy",
    autoRefresh: raw.autoRefresh !== false,
    updatedAt: Number(raw.updatedAt) || 0,
    lastCheckedAt: Number(raw.lastCheckedAt) || 0,
    lastRefreshAt: Number(raw.lastRefreshAt) || 0,
    account: { uid: String(raw.account && raw.account.uid || ""), name: String(raw.account && raw.account.name || "").slice(0, 100) },
    state: ["unknown", "valid", "expired", "error", "refresh-required"].includes(raw.state) ? raw.state : "unknown",
    message: typeof raw.message === "string" ? raw.message.slice(0, 300) : "",
    pendingConfirmToken: typeof raw.pendingConfirmToken === "string" ? raw.pendingConfirmToken : ""
  };
}

function createBiliAuthManager(options) {
  const { loadConfig, saveConfig, onChange } = options;
  const withConfigLock = options.withConfigLock || (task => task());
  const request = options.request || requestHttps;
  const now = options.now || Date.now;
  let generation = 0;
  let tail = Promise.resolve();
  let busy = 0;
  let qr = null;
  let qrGeneration = 0;
  let running = false;
  let timer = null;
  let attempts = 0;

  function snapshot() {
    const config = loadConfig();
    return { generation, cookie: typeof config.dynamicCookie === "string" ? config.dynamicCookie : "", auth: normalizeAuth(config) };
  }
  function matches(ticket) {
    const current = snapshot();
    return ticket.generation === generation && current.cookie === ticket.cookie && current.auth.refreshToken === ticket.auth.refreshToken;
  }
  function assertCurrent(ticket) { if (!matches(ticket)) throw staleError(); }
  function exclusive(task) {
    const result = tail.then(async () => {
      busy++;
      try { return await task(); } finally { busy--; }
    });
    tail = result.catch(() => {});
    return result;
  }
  function invalidate() { generation++; qrGeneration++; qr = null; }
  function getStatus() {
    const current = snapshot();
    const auth = current.auth;
    return { cookieConfigured: Boolean(current.cookie), refreshTokenConfigured: Boolean(auth.refreshToken),
      autoRefresh: auth.autoRefresh, source: auth.source, account: { ...auth.account },
      state: auth.state, message: auth.message, lastCheckedAt: auth.lastCheckedAt,
      lastRefreshAt: auth.lastRefreshAt, updatedAt: auth.updatedAt, busy: busy > 0 };
  }
  async function persist(ticket, patch, newCookie, isValid) {
    let result;
    await withConfigLock(async () => {
      assertCurrent(ticket);
      if (isValid && !isValid()) throw staleError();
      const current = loadConfig();
      const next = { ...current, biliAuth: { ...normalizeAuth(current), ...patch } };
      if (newCookie !== undefined) next.dynamicCookie = newCookie;
      try {
        if (await saveConfig(next, { strict: true }) === false) throw new Error("write failed");
      } catch (error) {
        throw new BiliAuthError("PERSISTENCE", "登录凭证保存失败，请检查数据目录权限和磁盘空间后重试。", 500, "error", true);
      }
      result = snapshot();
    });
    if (newCookie !== undefined && newCookie !== ticket.cookie && typeof onChange === "function") {
      try { await onChange(); } catch (error) { /* Credentials are durable; consumer updates retry independently. */ }
    }
    return result;
  }
  async function rawRequest(url, cookie, body) {
    validateUrl(url);
    const headers = { "User-Agent": "Mozilla/5.0", "Accept": "application/json, text/html;q=0.9", "Accept-Encoding": "identity", "Referer": "https://www.bilibili.com/" };
    if (cookie) headers.Cookie = cookie;
    if (body !== undefined) headers["Content-Type"] = "application/x-www-form-urlencoded";
    let response;
    try { response = await request(url, { method: body === undefined ? "GET" : "POST", headers, body }); }
    catch (error) { throw safeError(error); }
    if (!response || response.statusCode < 200 || response.statusCode >= 300 || typeof response.body !== "string" || Buffer.byteLength(response.body) > MAX_BODY) throw failure();
    return response;
  }
  function parseJson(response) {
    try {
      const data = JSON.parse(response.body);
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("invalid");
      return data;
    } catch (error) { throw failure("RESPONSE", "B站认证响应格式异常，请稍后重试。"); }
  }
  function requireSuccess(data, refresh = false) {
    if (data.code === 0) return;
    if (data.code === -101) throw new BiliAuthError("EXPIRED", "B站登录已失效，请重新扫码或导入凭证。", 409, "expired", false);
    if (refresh && [86095, -111].includes(data.code)) throw new BiliAuthError("REFRESH_REJECTED", "刷新凭证与 Cookie 不匹配或已失效，请重新扫码或导入同一次登录的凭证。", 409, "refresh-required", false);
    throw failure("UPSTREAM_REJECTED", "B站暂未接受认证请求，可能触发风控，请稍后重试。");
  }
  async function accountFor(cookie) {
    const json = parseJson(await rawRequest(NAV, cookie));
    requireSuccess(json);
    if (!json.data || json.data.isLogin !== true) throw new BiliAuthError("EXPIRED", "B站登录已失效，请重新扫码或导入凭证。", 409, "expired", false);
    const uid = String(json.data.mid || "");
    if (!/^\d+$/.test(uid)) throw failure("RESPONSE", "B站未返回有效的账号信息。");
    const cookieUid = cookieMap(cookie).get("DedeUserID");
    if (cookieUid && cookieUid !== uid) throw failure("ACCOUNT_MISMATCH", "Cookie 中的账号信息不一致，请重新导入完整凭证。");
    return { uid, name: String(json.data.uname || "").slice(0, 100) };
  }
  async function confirm(ticket) {
    if (!ticket.auth.pendingConfirmToken) return ticket;
    assertCurrent(ticket);
    const csrf = cookieMap(ticket.cookie).get("bili_jct");
    if (!csrf) throw failure("CONFIRM", "新凭证已保存，但缺少确认所需的 CSRF，请重新登录。");
    const json = parseJson(await rawRequest(PASSPORT + "/x/passport-login/web/confirm/refresh", ticket.cookie,
      new URLSearchParams({ csrf, refresh_token: ticket.auth.pendingConfirmToken }).toString()));
    // Confirmation can succeed remotely while its response or local marker-clear is lost.
    // A later terminal rejection does not justify restoring the old pair, nor endlessly
    // blocking renewal. Verify this already-persisted replacement before retiring only
    // the cleanup marker. This does NOT assert that the old session was revoked.
    if (json.code === -400 || json.code === -111) {
      assertCurrent(ticket);
      if (!ticket.auth.lastRefreshAt || !ticket.auth.refreshToken || !ticket.auth.account.uid ||
          ticket.auth.refreshToken === ticket.auth.pendingConfirmToken) throw failure("CONFIRM_PENDING", "新凭证已保存；暂无法验证旧会话确认结果，请重新检查或登录。");
      const account = await accountFor(ticket.cookie);
      assertCurrent(ticket);
      if (account.uid !== ticket.auth.account.uid) throw failure("ACCOUNT_MISMATCH", "新凭证账号与已保存账号不一致，请重新登录。");
      const info = parseJson(await rawRequest(PASSPORT + "/x/passport-login/web/cookie/info?" + new URLSearchParams({ csrf }), ticket.cookie));
      requireSuccess(info);
      assertCurrent(ticket);
      if (!info.data || typeof info.data.refresh !== "boolean") throw failure("RESPONSE", "B站未返回有效的 Cookie 刷新状态。");
      const recovered = await persist(ticket, { pendingConfirmToken: "", account,
        lastCheckedAt: now(), state: info.data.refresh ? "refresh-required" : "valid", message: CONFIRM_RECOVERED_MESSAGE });
      return { ...recovered, confirmationRetired: true };
    }
    requireSuccess(json);
    assertCurrent(ticket);
    return persist(ticket, { pendingConfirmToken: "", state: "valid", message: "登录有效，Cookie 已更新。" });
  }
  async function renew(ticket, timestamp, account) {
    const csrf = cookieMap(ticket.cookie).get("bili_jct");
    if (!ticket.auth.refreshToken || !csrf) throw new BiliAuthError("MISSING_REFRESH", "Cookie 需要更新，请扫码登录或导入完整 Cookie 和对应的 ac_time_value。", 409, "refresh-required", false);
    const encrypted = crypto.publicEncrypt({ key: REFRESH_KEY, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from("refresh_" + timestamp)).toString("hex");
    const html = (await rawRequest("https://www.bilibili.com/correspond/1/" + encrypted, ticket.cookie)).body;
    assertCurrent(ticket);
    const match = html.match(/<div\b[^>]*\bid\s*=\s*["']1-name["'][^>]*>\s*([A-Za-z0-9_-]{8,512})\s*<\/div\s*>/i);
    if (!match) throw failure("REFRESH_CSRF", "B站未返回刷新口令，请稍后重试。");
    const response = await rawRequest(PASSPORT + "/x/passport-login/web/cookie/refresh", ticket.cookie,
      new URLSearchParams({ csrf, refresh_csrf: match[1], source: "main_web", refresh_token: ticket.auth.refreshToken }).toString());
    const json = parseJson(response);
    requireSuccess(json, true);
    assertCurrent(ticket);
    const token = cleanToken(json.data && json.data.refresh_token);
    if (!token) throw failure("INCOMPLETE_TOKEN", "B站未返回新的刷新凭证，请重新登录。");
    const cookie = fromSetCookie(response.headers, ticket.cookie);
    const uid = cookieMap(cookie).get("DedeUserID");
    if (uid && uid !== account.uid) throw failure("ACCOUNT_MISMATCH", "B站返回的刷新账号不一致，请重新登录。");
    // Commit both new credentials plus recovery information BEFORE revoking the old session.
    ticket = await persist(ticket, { refreshToken: token, pendingConfirmToken: ticket.auth.refreshToken,
      account, lastRefreshAt: now(), updatedAt: now(), state: "valid", message: "新凭证已保存，等待确认更新。" }, cookie);
    try {
      const freshAccount = await accountFor(ticket.cookie);
      assertCurrent(ticket);
      if (freshAccount.uid !== account.uid) throw failure("ACCOUNT_MISMATCH", "刷新后的账号信息不一致，请重新登录。");
      ticket = await confirm(ticket);
      return ticket;
    } catch (error) {
      error = safeError(error);
      if (matches(ticket)) await persist(ticket, { state: "error", message: "新凭证已保存；确认更新尚未完成，将自动重试。" });
      // Never restore the old pair, even if confirmation or subsequent validation fails.
      throw error.code === "STALE" ? error : failure("CONFIRM_PENDING", "新凭证已保存；确认更新尚未完成，将自动重试。");
    }
  }
  async function runCheck(force) {
    let ticket = snapshot();
    if (!ticket.cookie) return getStatus();
    try {
      const account = await accountFor(ticket.cookie);
      assertCurrent(ticket);
      if (ticket.auth.pendingConfirmToken) {
        try { ticket = await confirm(ticket); }
        catch (error) {
          if (safeError(error).code === "STALE") throw error;
          throw failure("CONFIRM_PENDING", "新凭证已保存；确认更新尚未完成，将自动重试。");
        }
      }
      const csrf = cookieMap(ticket.cookie).get("bili_jct") || "";
      const json = parseJson(await rawRequest(PASSPORT + "/x/passport-login/web/cookie/info?" + new URLSearchParams({ csrf }), ticket.cookie));
      requireSuccess(json);
      assertCurrent(ticket);
      if (!json.data || typeof json.data.refresh !== "boolean") throw failure("RESPONSE", "B站未返回有效的 Cookie 刷新状态。");
      const needed = json.data.refresh;
      ticket = await persist(ticket, { lastCheckedAt: now(), account,
        state: needed ? "refresh-required" : "valid", message: needed ? "Cookie 需要更新。" + (ticket.confirmationRetired ? CONFIRM_RECOVERED_MESSAGE : "") : (ticket.confirmationRetired ? CONFIRM_RECOVERED_MESSAGE : (ticket.auth.refreshToken ? "登录有效，Cookie 暂无需更新。" : "登录有效；未配置刷新凭证，失效后需重新登录。")) });
      if (needed && (force || ticket.auth.autoRefresh)) {
        const timestamp = Number(json.data.timestamp);
        if (!Number.isSafeInteger(timestamp) || timestamp <= 0) throw failure("RESPONSE", "B站未返回有效的刷新时间。");
        await renew(ticket, timestamp, account);
      }
      attempts = 0;
    } catch (rawError) {
      const error = safeError(rawError);
      // renew() may already have replaced the pair. Its recovery state must survive.
      if (matches(ticket)) await persist(ticket, { lastCheckedAt: now(), state: error.authState, message: error.message });
      if (error.retryable) attempts = Math.min(attempts + 1, 9); else attempts = 0;
    }
    return getStatus();
  }
  function retryDelay() { return Math.min(6 * 60 * 60 * 1000, 60000 * Math.pow(2, Math.max(0, attempts - 1))); }
  function nextCheckDelay() {
    const auth = snapshot().auth;
    return auth.pendingConfirmToken || auth.state === "error" || attempts > 0 ? retryDelay() : DAY;
  }
  function schedule(delay) {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!running) return;
    timer = setTimeout(async () => {
      timer = null;
      let nextDelay = DAY;
      try {
        const current = snapshot();
        if (current.cookie && (current.auth.autoRefresh || current.auth.pendingConfirmToken)) {
          await exclusive(() => runCheck(false));
        }
        nextDelay = nextCheckDelay();
      } catch (error) {
        attempts = Math.min(attempts + 1, 9);
        nextDelay = retryDelay();
      } finally {
        schedule(nextDelay);
      }
    }, delay);
    if (timer.unref) timer.unref();
  }
  function check(force) {
    return exclusive(() => runCheck(Boolean(force))).then(() => getStatus()).finally(() => {
      if (running) {
        let delay;
        try { delay = nextCheckDelay(); }
        catch (error) { attempts = Math.min(attempts + 1, 9); delay = retryDelay(); }
        schedule(delay);
      }
    });
  }
  async function importCredentials(input = {}) {
    const cookie = normalizeCookie(input.cookie);
    const suppliedToken = input.refreshToken === undefined ? "" : cleanToken(typeof input.refreshToken === "string" ? input.refreshToken.trim() : input.refreshToken);
    if (!cookie && suppliedToken) throw new BiliAuthError("INVALID_COOKIE", "请同时填写刷新凭证对应的 Cookie。", 400, "unknown", false);
    invalidate();
    const expectedGeneration = generation;
    return exclusive(async () => {
      if (expectedGeneration !== generation) throw staleError();
      let ticket = snapshot();
      const account = cookie ? await accountFor(cookie) : { uid: "", name: "" };
      assertCurrent(ticket);
      await persist(ticket, { refreshToken: suppliedToken, source: "manual", autoRefresh: typeof input.autoRefresh === "boolean" ? input.autoRefresh : ticket.auth.autoRefresh,
        updatedAt: now(), lastCheckedAt: cookie ? now() : 0, lastRefreshAt: 0, pendingConfirmToken: "", account,
        state: cookie ? "valid" : "unknown", message: cookie ? (suppliedToken ? "凭证已导入，登录有效。" : "Cookie 已导入；未配置刷新凭证，失效后需重新登录。") : "登录凭证已清除。" }, cookie);
      attempts = 0;
      if (running) schedule(30000);
      return getStatus();
    }).then(() => getStatus());
  }
  async function createQr() {
    const qrTicket = ++qrGeneration;
    qr = null;
    return exclusive(async () => {
      const ticket = snapshot();
      const data = parseJson(await rawRequest(PASSPORT + "/x/passport-login/web/qrcode/generate"));
      requireSuccess(data);
      assertCurrent(ticket);
      if (qrTicket !== qrGeneration) throw staleError();
      const key = data.data && data.data.qrcode_key;
      let url;
      try { url = new URL(data.data && data.data.url); } catch (error) { throw failure("QR_RESPONSE", "B站未返回有效的登录二维码。"); }
      const allowedQrPage = (url.hostname === "passport.bilibili.com" && url.pathname === "/h5-app/passport/login/scan") ||
        (url.hostname === "account.bilibili.com" && url.pathname === "/h5/account-h5/auth/scan-web");
      if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{16,128}$/.test(key) || url.protocol !== "https:" || !allowedQrPage || url.port || url.username || url.password || url.searchParams.get("qrcode_key") !== key) {
        throw failure("QR_RESPONSE", "B站未返回有效的登录二维码。");
      }
      qr = { id: crypto.randomBytes(24).toString("hex"), key, url: url.href, expiresAt: now() + 180000,
        ticket, generation: qrTicket, state: "waiting", lastPollAt: 0, pollPromise: null };
      return { id: qr.id, url: qr.url, expiresAt: qr.expiresAt };
    });
  }
  function qrCurrent(session) {
    return qr === session && session.generation === qrGeneration && matches(session.ticket) && now() < session.expiresAt;
  }
  function pollQr(id) {
    const session = qr;
    if (!session || id !== session.id || !qrCurrent(session)) return Promise.resolve({ state: "expired" });
    if (session.pollPromise) return session.pollPromise;
    if (session.lastPollAt && now() - session.lastPollAt < 1500) return Promise.resolve({ state: session.state });
    session.lastPollAt = now();
    session.pollPromise = exclusive(async () => {
      if (!qrCurrent(session)) return { state: "expired" };
      const response = await rawRequest(PASSPORT + "/x/passport-login/web/qrcode/poll?" + new URLSearchParams({ qrcode_key: session.key }));
      const json = parseJson(response);
      requireSuccess(json);
      if (!qrCurrent(session)) return { state: "expired" };
      const code = json.data && json.data.code;
      if (code === 86101 || code === 86090) {
        session.state = code === 86101 ? "waiting" : "scanned";
        return { state: session.state };
      }
      if (code === 86038) { qr = null; return { state: "expired" }; }
      if (code !== 0) throw failure("QR_RESPONSE", "B站扫码状态异常，请重新生成二维码。");
      const cookie = fromSetCookie(response.headers);
      const refreshToken = cleanToken(json.data.refresh_token);
      if (!refreshToken) throw failure("QR_RESPONSE", "B站未返回扫码刷新凭证，请重新扫码。");
      const account = await accountFor(cookie);
      if (!qrCurrent(session)) return { state: "expired" };
      await persist(session.ticket, { refreshToken, source: "qr", account, pendingConfirmToken: "", updatedAt: now(),
        lastCheckedAt: now(), lastRefreshAt: 0, state: "valid", message: "扫码登录成功，凭证已保存。" }, cookie, () => qrCurrent(session));
      qr = null;
      attempts = 0;
      if (running) schedule(30000);
      return { state: "success", status: getStatus() };
    }).then(result => result.state === "success" ? { ...result, status: getStatus() } : result)
      .finally(() => { session.pollPromise = null; });
    return session.pollPromise;
  }
  function cancelQr(id) {
    if (qr && (!id || id === qr.id)) { qrGeneration++; qr = null; }
    return { state: "expired" };
  }
  function noteConfigChange() {
    invalidate();
    attempts = 0;
    if (running) schedule(30000);
  }
  return { getStatus, importCredentials, check: () => check(false), refresh: () => check(true),
    setAutoRefresh: value => exclusive(async () => {
      if (typeof value !== "boolean") throw new BiliAuthError("INVALID_SETTING", "自动续期设置必须为布尔值。", 400, "unknown", false);
      await persist(snapshot(), { autoRefresh: value });
      if (running) schedule(30000);
      return getStatus();
    }).then(() => getStatus()),
    createQr, pollQr, cancelQr, noteConfigChange,
    start: () => {
      if (running) return;
      running = true;
      const auth = snapshot().auth;
      schedule(auth.pendingConfirmToken || auth.state === "error" ? 30000 : Math.max(30000, Math.min(DAY, auth.lastCheckedAt ? auth.lastCheckedAt + DAY - now() : 30000)));
    },
    stop: () => { running = false; if (timer) clearTimeout(timer); timer = null; invalidate(); }
  };
}

module.exports = { createBiliAuthManager, BiliAuthError };
