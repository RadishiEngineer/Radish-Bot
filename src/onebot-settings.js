"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID, randomBytes, createHmac } = require("node:crypto");

function problem(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function httpUrl(value) {
  let url;
  try { url = typeof value === "string" && value.length <= 2048 && new URL(value); } catch (_) {}
  if (!url || !["http:", "https:"].includes(url.protocol) ||
      url.username || url.password || url.search || url.hash) {
    throw problem("请输入有效的 HTTP 或 HTTPS 地址，地址中不能包含凭证、查询参数或片段。");
  }
  return url.href;
}

function readToken(value, current) {
  if (value === undefined || value === "") return current;
  if (typeof value !== "string" || !/^[!-~]{16,256}$/.test(value)) {
    throw problem("令牌须为 16 至 256 个可见 ASCII 字符。");
  }
  return value;
}

function readPort(value, minimum = 1) {
  if (!Number.isInteger(value) || value < minimum || value > 65535) throw problem("端口无效。");
  return value;
}

function createOneBotSettings({ filename, webPort, environment, managed }) {
  const revisionKey = randomBytes(32);
  let configuredUrl = environment.NAPCAT_HTTP_URL || "http://127.0.0.1:3000";
  try { configuredUrl = httpUrl(configuredUrl); } catch (_) {}
  const baseline = {
    httpUrl: configuredUrl,
    token: String(environment.NAPCAT_TOKEN || "").trim(),
    eventToken: String(environment.ONEBOT_EVENT_TOKEN || "").trim(),
    eventPort: Number(environment.ONEBOT_EVENT_PORT || 0)
  };

  function read() {
    if (managed) return baseline;
    try {
      const entry = JSON.parse(fs.readFileSync(filename, "utf8"));
      if (entry.version !== 1) throw problem("OneBot 配置文件版本无效。", 500);
      return {
        httpUrl: httpUrl(entry.httpUrl),
        token: readToken(entry.token, ""),
        eventToken: readToken(entry.eventToken, ""),
        eventPort: readPort(entry.eventPort, 0)
      };
    } catch (error) {
      if (error.code === "ENOENT") return baseline;
      throw problem("无法读取 OneBot 配置，请检查数据目录中的 onebot-settings.json。", 500);
    }
  }

  const active = read();
  function revision(settings) {
    return createHmac("sha256", revisionKey).update(JSON.stringify(settings)).digest("hex");
  }
  function publicSettings(settings = read()) {
    let endpoint;
    try {
      endpoint = new URL(settings.httpUrl);
      endpoint.username = endpoint.password = endpoint.search = endpoint.hash = "";
    } catch (_) {}
    return {
      httpUrl: endpoint?.href || "",
      eventPort: settings.eventPort,
      callbackPort: settings.eventPort || webPort,
      tokenConfigured: settings.token.length >= 16,
      eventTokenConfigured: settings.eventToken.length >= 16,
      managed,
      revision: revision(settings),
      restartRequired: revision(settings) !== revision(active)
    };
  }
  function save(body) {
    if (managed) throw problem("Compose 托管当前 Bot 的 OneBot 连接和签名。", 409);
    const previous = read();
    if (!body || body.revision !== revision(previous)) throw problem("配置已经变化，请刷新后再保存。", 409);
    const nextUrl = httpUrl(body.httpUrl);
    requireTokenForNewHost(nextUrl, previous.httpUrl, body.token, previous.token);
    const next = {
      httpUrl: nextUrl,
      token: readToken(body.token, previous.token),
      eventToken: body.disableEvents === true ? "" : readToken(body.eventToken, previous.eventToken),
      eventPort: readPort(body.eventPort, 0)
    };
    if (next.eventPort === webPort) throw problem("独立回调端口必须与 WebUI 端口不同。");
    if (next.token.length < 16) throw problem("请填写 OneBot HTTP 令牌。");
    if (body.disableEvents === false && next.eventToken.length < 16) throw problem("启用事件回调时请填写签名令牌。");
    if (revision(next) === revision(previous)) return publicSettings(previous);
    const directory = path.dirname(filename);
    const temporary = path.join(directory, ".onebot-" + randomUUID() + ".tmp");
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    try {
      fs.writeFileSync(temporary, JSON.stringify({ version: 1, ...next }) + "\n", { flag: "wx", mode: 0o600, flush: true });
      fs.renameSync(temporary, filename);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    return publicSettings(next);
  }

  function probe(body = {}) {
    const stored = read();
    const httpEndpoint = httpUrl(managed || !body.httpUrl ? stored.httpUrl : body.httpUrl);
    if (!managed) requireTokenForNewHost(httpEndpoint, stored.httpUrl, body.token, stored.token);
    const token = managed ? stored.token : readToken(body.token, stored.token);
    if (token.length < 16) throw problem("请先填写 OneBot HTTP 令牌。");
    return { baseUrl: httpEndpoint, token };
  }

  return { active, publicSettings, save, probe };
}

function requireTokenForNewHost(next, previous, token, savedToken) {
  if (token || !savedToken) return;
  let previousOrigin;
  try { previousOrigin = new URL(previous).origin; } catch (_) {}
  if (new URL(next).origin !== previousOrigin) throw problem("更换 OneBot 主机或端口时，请为新地址填写 HTTP 令牌。");
}

module.exports = { createOneBotSettings, httpUrl, problem, readPort, readToken };
