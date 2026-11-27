"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { createHash, createHmac, randomBytes } = require("node:crypto");
const { problem, httpUrl, readPort, readToken } = require("./onebot-settings");

const groups = ["httpServers", "httpClients"];
const managedNames = ["stream-robot-http", "stream-robot-events"];

async function readReply(response) {
  const reader = response.body?.getReader();
  if (!reader) throw problem("NapCat 返回了空响应。", 502);
  const chunks = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 512 * 1024) {
      await reader.cancel();
      throw problem("NapCat 响应超出大小限制。", 502);
    }
    chunks.push(value);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch (_) { throw problem("NapCat 返回了无法识别的 WebUI 响应。", 502); }
}

function safeQr(value) {
  if (typeof value !== "string" || value.length > 1800) return "";
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && (url.hostname === "qq.com" || url.hostname.endsWith(".qq.com")) &&
        !url.username && !url.password && !url.port) return url.href;
  } catch (_) {}
  return "";
}

function nativeLauncher(env, platform) {
  const file = env.NAPCAT_LAUNCH_FILE;
  if (!file) return null;
  if (!path.isAbsolute(file)) throw problem("NAPCAT_LAUNCH_FILE 必须使用绝对路径。", 503);
  let args;
  try { args = JSON.parse(env.NAPCAT_LAUNCH_ARGS || "[]"); } catch (_) {}
  if (!Array.isArray(args) || args.length > 32 || args.some(arg => typeof arg !== "string" || arg.includes("\0"))) {
    throw problem("NAPCAT_LAUNCH_ARGS 必须是字符串数组。", 503);
  }
  const childEnv = { ...env };
  for (const key of Object.keys(childEnv)) {
    if (/^STREAM_ROBOT_|^(NAPCAT_TOKEN|NAPCAT_WEBUI_TOKEN|ONEBOT_EVENT_TOKEN)$/i.test(key)) delete childEnv[key];
  }
  const options = { cwd: path.dirname(file), detached: true, stdio: "ignore", windowsHide: true, env: childEnv };
  if (platform === "win32" && /\.(bat|cmd)$/i.test(file)) {
    if (/[%!^&|<>"\r\n]/.test(file) || args.some(arg => !/^[-a-zA-Z0-9_.]+$/.test(arg))) {
      throw problem("Windows 批处理启动路径或参数中有不支持的字符。", 503);
    }
    return {
      file: env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", '""' + file + '"' + (args.length ? " " + args.join(" ") : "") + '"'],
      options: { ...options, windowsVerbatimArguments: true }
    };
  }
  return { file, args, options };
}

function createNapCatManagement({ env = process.env, http = fetch, launch = spawn, platform = process.platform } = {}) {
  const docker = ["bot", "combined"].includes(env.STREAM_ROBOT_SERVICE) && env.STREAM_ROBOT_UPDATE_MODE === "image";
  const manual = docker && env.NAPCAT_START_MODE === "manual" && Boolean(env.NAPCAT_CONTROL_DIR);
  const revisionKey = randomBytes(32);
  let session;
  let authenticating;
  let authRetryAt = 0;
  let authFailure;
  let starting;
  let startUntil = 0;
  let startFailed = false;
  let saving = false;

  function base() {
    return httpUrl(env.NAPCAT_WEBUI_URL || "http://127.0.0.1:6099").replace(/(?:\/webui)?\/?$/, "/");
  }
  function password() {
    try {
      if (env.NAPCAT_WEBUI_CONFIG) {
        return JSON.parse(fs.readFileSync(env.NAPCAT_WEBUI_CONFIG, "utf8").replace(/^\uFEFF/, "")).token || "";
      }
    } catch (_) {
      throw problem("无法读取 NapCat WebUI 配置文件。", 503);
    }
    return env.NAPCAT_WEBUI_TOKEN || "";
  }
  function info() {
    return {
      deployment: docker ? "compose" : platform === "win32" ? "windows" : platform === "linux" ? "linux" : "external",
      canStart: manual || (!docker && Boolean(env.NAPCAT_LAUNCH_FILE) && ["win32", "linux"].includes(platform)),
      managedAdapters: docker
    };
  }

  async function request(endpoint, body = {}, credential = "") {
    try {
      const headers = { "Content-Type": "application/json" };
      if (credential) headers.Authorization = "Bearer " + credential;
      const response = await http(base() + "api/" + endpoint, {
        method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(6500)
      });
      if ([401, 403].includes(response.status) && credential) return { unauthorized: true };
      if (!response.ok) throw problem("NapCat WebUI 接口暂不可用。", 502);
      return await readReply(response);
    } catch (error) {
      if (error.status) throw error;
      throw problem("无法连接 NapCat WebUI。", 503);
    }
  }

  async function authenticate(totpCode) {
    const token = password();
    if (typeof token !== "string" || !token) throw problem("请在 Bot 部署配置中设置 NapCat WebUI 令牌或配置文件路径。", 503);
    const hash = createHash("sha256").update(token + ".napcat").digest("hex");
    if (session?.hash === hash) return session.credential;
    if (authenticating) return authenticating;
    if (!totpCode && Date.now() < authRetryAt && authFailure?.hash === hash) throw authFailure.error;
    authenticating = (async () => {
      const result = await request("auth/login", { hash, ...(totpCode && { totpCode }) });
      const credential = result.data?.Credential;
      if (result.code !== 0 || typeof credential !== "string" || !/^[A-Za-z0-9+/=]{1,4096}$/.test(credential)) {
        authRetryAt = Date.now() + 25_000;
        const requiresCode = result.data?.need2FA || result.data?.require2FA || /2fa|expired code|二次/i.test(result.message || "");
        const error = requiresCode ? problem(totpCode ? "二次验证码无效或已过期。" : "NapCat WebUI 需要二次验证码。", 428)
          : problem("NapCat WebUI 登录失败，请检查令牌或验证码。", 502);
        authFailure = { hash, error };
        throw error;
      }
      session = { hash, credential };
      authRetryAt = 0;
      authFailure = undefined;
      return credential;
    })();
    try { return await authenticating; }
    finally { authenticating = undefined; }
  }

  async function call(endpoint, data) {
    let credential = await authenticate();
    let result = await request(endpoint, data, credential);
    if (result.unauthorized || /^(Authorization Failed|Token has been revoked)$/i.test(result.message || "")) {
      if (session?.credential === credential) session = undefined;
      credential = await authenticate();
      result = await request(endpoint, data, credential);
    }
    if (result.code !== 0) {
      if (/^Not Login$/i.test(result.message || "")) throw problem("请先扫码登录 QQ，再管理 NapCat OneBot 适配器。", 409);
      throw problem("NapCat 拒绝了此操作，请检查登录和网络配置。", 502);
    }
    return result.data;
  }

  async function loginStatus() {
    let data;
    try { data = await call("QQLogin/CheckLoginStatus"); }
    catch (error) {
      if (error.status === 503 && (starting || Date.now() < startUntil)) return { state: "starting" };
      if (error.status === 503 && startFailed) return { state: "failed" };
      throw error;
    }
    startUntil = 0;
    startFailed = false;
    if (data?.isLogin === true) return { state: "online" };
    if (data?.qrLoginAccepted || ["initializing", "qrcode_scanned"].includes(data?.loginPhase)) return { state: "confirming" };
    if (data?.loginPhase === "reconnecting") return { state: "starting" };
    if (/过期|expired/i.test(data?.loginError || "")) return { state: "expired" };
    const qrcode = safeQr(data?.qrcodeurl);
    return qrcode ? { state: "scan", qrcode } : { state: "waiting" };
  }

  async function refreshQr() {
    const data = await call("QQLogin/RefreshQRcode");
    const qrcode = safeQr(data?.qrcodeurl);
    return qrcode ? { state: "scan", qrcode } : { state: "waiting" };
  }

  async function startNapCat() {
    try {
      const response = await http(base() + "webui/", { redirect: "manual", signal: AbortSignal.timeout(1800) });
      await response.body?.cancel();
      if (response.ok || [301, 302, 307, 308].includes(response.status)) return { state: "ready" };
    } catch (_) {}
    if (Date.now() < startUntil) return { state: "starting" };
    if (!info().canStart) throw problem(docker
      ? "NapCat 由 Compose 自动启动，请检查容器状态。"
      : "请先在 Bot 部署配置中指定 NapCat 启动器。", 409);
    if (manual) {
      const heartbeat = path.join(env.NAPCAT_CONTROL_DIR, "waiting");
      let waiting;
      try { waiting = Date.now() - fs.statSync(heartbeat).mtimeMs < 10_000; } catch (_) {}
      if (!waiting) throw problem("NapCat 容器当前未等待启动，请检查 Compose 容器状态。", 503);
      try { fs.writeFileSync(path.join(env.NAPCAT_CONTROL_DIR, "enabled"), "", { flag: "wx", mode: 0o600 }); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    } else {
      const spec = nativeLauncher(env, platform);
      const child = launch(spec.file, spec.args, spec.options);
      await new Promise((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", () => reject(problem("NapCat 启动失败，请检查启动器路径和权限。", 503)));
      });
      child.once("exit", code => {
        if (code && code !== 0) { startFailed = true; startUntil = 0; }
      });
      child.unref();
    }
    startUntil = Date.now() + 90_000;
    startFailed = false;
    return { state: "starting" };
  }

  async function start() {
    if (!starting) starting = startNapCat().finally(() => { starting = undefined; });
    return await starting;
  }

  async function getConfig() {
    const config = await call("OB11Config/GetConfig");
    if (!config?.network || groups.some(key => !Array.isArray(config.network[key]) ||
      config.network[key].some(item => !item || typeof item.name !== "string"))) {
      throw problem("NapCat 返回了无法识别的 OneBot 配置。", 502);
    }
    return config;
  }

  function publicConfig(config) {
    const network = config.network;
    const revision = createHmac("sha256", revisionKey).update(JSON.stringify(config)).digest("hex");
    function summarize(key, managedName) {
      return network[key].map(item => ({
        name: item.name,
        enabled: item.enable === true,
        host: key === "httpServers" ? item.host : undefined,
        port: key === "httpServers" ? item.port : undefined,
        url: key === "httpClients" ? (item.url || "").split(/[?#]/, 1)[0].replace(/\/\/[^/]*@/, "//") : undefined,
        tokenConfigured: Boolean(item.token),
        managed: docker && item.name === managedName
      }));
    }
    return { revision, servers: summarize(groups[0], managedNames[0]), clients: summarize(groups[1], managedNames[1]) };
  }

  function updateAdapter(config, key, managedName, input) {
    if (!input || typeof input.name !== "string" || !input.name.trim() || input.name.length > 80 ||
        typeof input.enabled !== "boolean") throw problem("请填写有效的适配器名称，并选择是否启用。");
    const name = input.name.trim();
    const known = input.originalName !== null;
    const adapters = config.network[key];
    const matches = adapters.filter(item => item.name === input.originalName);
    if (known && matches.length !== 1) throw problem("适配器名称重复或已变化，请刷新后重试。", 409);
    const existing = matches[0];
    if (docker && (name === managedName || existing?.name === managedName)) throw problem("此适配器由 Compose 托管。", 409);
    if (adapters.some(item => item !== existing && item.name === name)) throw problem("适配器名称已存在。");
    const token = readToken(input.token, existing?.token || "");
    if (input.enabled && !token) throw problem("启用适配器时需要填写令牌。");
    const settings = { ...existing, name, enable: input.enabled, token, messagePostFormat: "array" };
    if (key === "httpServers") {
      if (typeof input.host !== "string" || !/^[A-Za-z0-9:._-]{1,253}$/.test(input.host)) throw problem("HTTP 服务端监听地址无效。");
      settings.host = input.host;
      settings.port = readPort(input.port);
      if (settings.enable && [...adapters, ...(config.network.httpSseServers || []),
        ...(config.network.websocketServers || [])].some(item =>
        item !== existing && item.enable && Number(item.port) === settings.port)) throw problem("该端口已被其他 NapCat 适配器使用。");
    } else {
      settings.url = httpUrl(input.url);
      settings.reportSelfMessage = existing?.reportSelfMessage ?? false;
    }
    if (existing) adapters[adapters.indexOf(existing)] = settings;
    else adapters.push(settings);
  }

  async function saveAdapters(body) {
    if (saving) throw problem("正在保存 NapCat 配置，请稍后重试。", 409);
    saving = true;
    try {
      const config = await getConfig();
      if (body?.revision !== publicConfig(config).revision) throw problem("NapCat 配置已变化，请刷新后再保存。", 409);
      if (!body.server && !body.client) throw problem("请选择要保存的 OneBot 适配器。");
      if (body.server) updateAdapter(config, groups[0], managedNames[0], body.server);
      if (body.client) updateAdapter(config, groups[1], managedNames[1], body.client);
      await call("OB11Config/SetConfig", { config: JSON.stringify(config) });
      return publicConfig(await getConfig());
    } finally { saving = false; }
  }

  return {
    info, start, loginStatus, refreshQr,
    unlock: async code => {
      if (typeof code !== "string" || !/^\d{6}$/.test(code)) throw problem("请输入 6 位二次验证码。");
      await authenticate(code);
    },
    adapters: async () => publicConfig(await getConfig()),
    saveAdapters
  };
}

module.exports = { createNapCatManagement };
