"use strict";

const http = require("http");
const https = require("https");
const { safeImageUrl, safeImageFile } = require("./moderation");
const { createQQOutbox, QQSendError } = require("./qq-outbox");

const _httpAgent = new http.Agent({ keepAlive: true, maxSockets: 3, maxFreeSockets: 2, timeout: 30000 });
const _httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 3, maxFreeSockets: 2, timeout: 30000 });

// 最大响应体限制 256KB
const MAX_RESPONSE_SIZE = 256 * 1024;

// 请求速率限制：同一秒内最多 10 次请求（防止淹没 OneBot 服务）
var _reqTimes = [];
const REQ_WINDOW_MS = 1000;
const REQ_MAX = 10;

function allowRequest() {
  var now = Date.now();
  _reqTimes = _reqTimes.filter(function (t) { return now - t < REQ_WINDOW_MS; });
  if (_reqTimes.length >= REQ_MAX) return false;
  _reqTimes.push(now);
  return true;
}

// 深度清理嵌套对象中的危险键（防止原型污染）
function sanitizeParams(obj) {
  if (!obj || typeof obj !== "object") return obj;
  var DANGEROUS = ["__proto__", "constructor", "prototype"];
  if (Array.isArray(obj)) {
    return obj.map(sanitizeParams);
  }
  var clean = {};
  for (var k in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, k) && DANGEROUS.indexOf(k) === -1) {
      clean[k] = obj[k] && typeof obj[k] === "object" ? sanitizeParams(obj[k]) : obj[k];
    }
  }
  return clean;
}

/**
 * OneBot 11 HTTP API 客户端
 */
class OneBotClient {
  constructor(opts) {
    opts = opts || {};
    var rawUrl = (opts.baseUrl || "http://127.0.0.1:3000").replace(/\/+$/, "");
    this.token = opts.token || "";

    // 解析并校验 baseUrl
    try {
      this._parsed = new URL(rawUrl);
    } catch (e) {
      this._parsed = new URL("http://127.0.0.1:3000");
    }

    // 限制协议只能是 http 或 https
    if (this._parsed.protocol !== "http:" && this._parsed.protocol !== "https:") {
      this._parsed = new URL("http://127.0.0.1:3000");
    }

    this._isHttps = this._parsed.protocol === "https:";
    this._mod = this._isHttps ? https : http;
    this._agent = this._isHttps ? _httpsAgent : _httpAgent;
    this._defaultPort = this._parsed.port || (this._isHttps ? 443 : 80);
    this._hostname = this._parsed.hostname;
    this._basePath = this._parsed.pathname.replace(/\/+$/, "");
    this._authHeader = this.token ? "Bearer " + this.token : "";
    this.qqOutbox = createQQOutbox(opts.qqOutbox);
  }

  _request(action, params, method, beforeWrite) {
    var self = this;
    return new Promise(function (resolve, reject) {
      // 校验 action 名只含字母数字下划线
      if (!/^[a-zA-Z0-9_]+$/.test(action)) {
        reject(new Error("无效的 API action"));
        return;
      }
      // 请求速率限制
      if (!allowRequest()) {
        reject(new QQSendError("QQ_TEMPORARY", "OneBot 请求过于频繁"));
        return;
      }
      // 深度清理 params 中的危险键
      if (params && typeof params === "object") {
        params = sanitizeParams(params);
      }

      var usePost = method !== "GET";
      var body = "";

      if (usePost) {
        // 优先使用 POST（避免 token 泄漏到查询参数）
        body = JSON.stringify(params || {});
        var options = {
          hostname: self._hostname,
          port: self._defaultPort,
          path: self._basePath + "/" + action,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body)
          },
          timeout: 10000,
          agent: beforeWrite ? false : self._agent
        };
        if (self._authHeader) options.headers["Authorization"] = self._authHeader;
        self._doRequest(options, body, resolve, reject, beforeWrite);
      } else {
        // GET 模式：参数放 query string，但 token 用 header 传递
        var queryPairs = [];
        if (params && typeof params === "object") {
          var DANGEROUS_KEYS = ["__proto__", "constructor", "prototype"];
          for (var k in params) {
            if (Object.prototype.hasOwnProperty.call(params, k) && DANGEROUS_KEYS.indexOf(k) === -1 && params[k] !== undefined && params[k] !== null) {
              queryPairs.push(encodeURIComponent(k) + "=" + encodeURIComponent(
                typeof params[k] === "string" ? params[k] : JSON.stringify(params[k])
              ));
            }
          }
        }
        var getOptions = {
          hostname: self._hostname,
          port: self._defaultPort,
          path: self._basePath + "/" + action + (queryPairs.length ? "?" + queryPairs.join("&") : ""),
          method: "GET",
          headers: {},
          timeout: 10000,
          agent: self._agent
        };
        if (self._authHeader) getOptions.headers["Authorization"] = self._authHeader;
        self._doRequest(getOptions, "", resolve, reject);
      }
    });
  }

  _doRequest(options, body, resolve, reject, beforeWrite) {
    var sending = /\/send_(group|private)_msg$/.test(options.path);
    function failed(message) {
      return sending ? new QQSendError("QQ_UNKNOWN", "QQ 投递结果未知，请核对消息") : new Error(message);
    }
    var req = this._mod.request(options, function (res) {
      // 响应头已收到后断线，错误会出现在响应流上，不能只监听请求。
      res.on("error", function () { reject(failed("OneBot 响应中断")); });
      res.on("close", function () {
        if (!res.complete) reject(failed("OneBot 响应中断"));
      });
      var data = "";
      var receivedBytes = 0;
      var tooLarge = false;
      // 显式按 UTF-8 解码（Node 内部处理跨包的多字节边界），避免中文被截断成替换符
      res.setEncoding("utf8");
      res.on("data", function (chunk) {
        if (tooLarge) return;
        receivedBytes += Buffer.byteLength(chunk);
        if (receivedBytes > MAX_RESPONSE_SIZE) {
          tooLarge = true;
          req.destroy();
          reject(failed("OneBot 响应过大"));
          return;
        }
        data += chunk;
      });
      res.on("end", function () {
        if (tooLarge) return;
        if (sending && [401, 403].includes(res.statusCode)) {
          reject(new QQSendError("QQ_ACCOUNT_REJECTED", "OneBot 拒绝账号发信，已停发"));
          return;
        }
        if (sending && (res.statusCode < 200 || res.statusCode >= 300)) {
          reject(failed("OneBot HTTP " + res.statusCode));
          return;
        }
        var trimmed = data.trim();

        // 检查是否为 HTML（连接到了错误的端口）
        if (trimmed.charAt(0) === "<") {
          reject(failed("OneBot 连接异常"));
          return;
        }

        try {
          var json = JSON.parse(data);
          if (typeof json !== "object" || json === null) {
            reject(failed("OneBot 响应格式异常"));
            return;
          }
          if (json.retcode !== undefined && json.retcode !== 0) {
            // 保留 OneBot 返回的具体错误码与说明，便于定位（部分实现会以 120 表示目标群不可用）
            var wording = json.wording || json.msg || json.message || "";
            if (sending) {
              var accountRejected = /账号.{0,12}(限制|冻结|封禁)|风控|account.{0,20}(restrict|ban|suspend)/i.test(String(wording));
              var targetRejected = Number(json.retcode) === 120 || /权限|禁言|不在群|permission|forbidden/i.test(String(wording));
              reject(accountRejected ? new QQSendError("QQ_ACCOUNT_REJECTED", "QQ 账号发信受限，已停发")
                : targetRejected ? new QQSendError("QQ_TARGET_REJECTED", "QQ 目标会话发信受限，已停止向该会话发信")
                  : new QQSendError("QQ_REJECTED", "OneBot 拒绝这条 QQ 消息"));
              return;
            }
            reject(new Error("OneBot API 错误 retcode=" + json.retcode + (wording ? "：" + String(wording).slice(0, 200) : "")));
            return;
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(failed("OneBot HTTP " + res.statusCode));
            return;
          }
          if (sending && (json.retcode !== 0 || (json.status !== undefined && json.status !== "ok"))) {
            reject(failed("OneBot 未确认发送"));
            return;
          }
          resolve(json.data !== undefined ? json.data : json);
        } catch (e) {
          reject(failed("OneBot 响应解析失败"));
        }
      });
    });

    req.on("error", function (error) {
      if (sending && ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(error.code)) {
        reject(new QQSendError("QQ_TEMPORARY", "OneBot 尚未建立连接"));
      } else {
        reject(failed("OneBot 连接失败"));
      }
    });
    req.on("timeout", function () {
      req.destroy();
      reject(failed("OneBot 请求超时"));
    });
    if (sending) {
      var deadline = setTimeout(function () {
        req.destroy();
        reject(failed("OneBot 请求超时"));
      }, 10000);
      req.once("close", function () { clearTimeout(deadline); });
    }

    function writeRequest() {
      try {
        if (beforeWrite) beforeWrite();
        req.end(body || undefined);
      } catch (error) {
        reject(error);
        req.destroy();
      }
    }
    if (!beforeWrite) return writeRequest();
    // A send uses a fresh connection. Check the policy again at the point
    // the request is written, after DNS, TCP and any TLS handshake.
    req.once("socket", socket => {
      if (this._isHttps) socket.once("secureConnect", writeRequest);
      else if (socket.connecting) socket.once("connect", writeRequest);
      else writeRequest();
    });
  }

  sendGroupMsg(groupId, message, metadata) {
    // 校验 groupId 为正整数
    var gid = Number(groupId);
    if (!Number.isSafeInteger(gid) || gid <= 0 || gid > 9999999999) {
      return Promise.reject(new Error("无效的群号"));
    }
    // 校验 message 为字符串或数组
    if (typeof message !== "string" && !Array.isArray(message)) {
      return Promise.reject(new Error("无效的消息格式"));
    }
    return this.qqOutbox.enqueue("group:" + gid, message, metadata,
      beforeWrite => this._request("send_group_msg", { group_id: gid, message: message }, "POST", beforeWrite), true);
  }

  sendPrivateMsg(userId, message, metadata) {
    if (!/^[1-9]\d{4,10}$/.test(String(userId)) || !Array.isArray(message)) {
      return Promise.reject(new Error("无效的私聊消息参数"));
    }
    return this.qqOutbox.enqueue("private:" + userId, message, metadata,
      beforeWrite => this._request("send_private_msg", { user_id: Number(userId), message: message }, "POST", beforeWrite), true);
  }

  getGroupList() {
    return this._request("get_group_list", {});
  }

  deleteMessage(messageId) {
    var id = String(messageId == null ? "" : messageId);
    if (!/^-?\d{1,20}$/.test(id) || !Number.isSafeInteger(Number(id))) {
      return Promise.reject(new Error("无效的消息 ID"));
    }
    return this._request("delete_msg", { message_id: Number(id) });
  }

  ocrImage(image) {
    var url = safeImageUrl(image);
    if (!url) return Promise.reject(new Error("无效的 QQ 图片地址"));
    return this._request("ocr_image", { image: url });
  }

  getImage(file) {
    var id = safeImageFile(file);
    if (!id) return Promise.reject(new Error("无效的 QQ 图片标识"));
    return this._request("get_image", { file: id });
  }

  getLoginInfo() {
    return this._request("get_login_info", {});
  }

  getMessage(messageId) {
    var id = String(messageId == null ? "" : messageId);
    if (!/^-?\d{1,20}$/.test(id) || !Number.isSafeInteger(Number(id))) {
      return Promise.reject(new Error("无效的消息 ID"));
    }
    return this._request("get_msg", { message_id: Number(id) });
  }

  async ping() {
    try {
      var info = await this.getLoginInfo();
      if (info?.user_id) return { ok: true, data: info };
    } catch (e) { /* Do not expose the upstream response to callers. */ }
    return { ok: false, error: "OneBot 连接异常，或 QQ 账号尚未登录" };
  }
}

module.exports = { OneBotClient };
