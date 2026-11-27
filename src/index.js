"use strict";

var path = require("path");
var fs = require("fs");

var nodeMajor = Number(process.versions.node.split(".")[0]);
if (nodeMajor < 22 || nodeMajor >= 25) {
  console.error("Stream-Robot 需要 Node.js 22 或 24 LTS（>=22 <25）。");
  process.exit(1);
}

// Do not load configuration or write data until the supervisor has durably recorded this child.
// This closes the crash window between spawning Node and saving session.json.
if (process.env.STREAM_ROBOT_MANAGED === "1") {
  var gateDeadline = Date.now() + 10000;
  var gateReady = false;
  var gateSleep = new Int32Array(new SharedArrayBuffer(4));
  var gateManagerPid = Number(process.env.STREAM_ROBOT_MANAGER_PID);
  var gatePath = path.join(__dirname, "..", "data", "update-control", "session.json");
  while (Date.now() < gateDeadline) {
    try {
      if (!Number.isSafeInteger(gateManagerPid) || gateManagerPid <= 1 || gateManagerPid !== process.ppid) throw new Error("Invalid manager");
      process.kill(gateManagerPid, 0);
    } catch (_) {
      console.error("托管器未存活，机器人停止启动。");
      process.exit(1);
    }
    try {
      var gateSession = JSON.parse(fs.readFileSync(gatePath, "utf8"));
      if (gateSession.pid === process.pid && gateSession.instance === process.env.STREAM_ROBOT_INSTANCE_ID &&
          gateSession.managerId === process.env.STREAM_ROBOT_MANAGER_ID) { gateReady = true; break; }
    } catch (_) { /* The supervisor publishes the session atomically after spawn. */ }
    Atomics.wait(gateSleep, 0, 0, 50);
  }
  if (!gateReady) {
    console.error("未收到托管器的持久启动记录，机器人停止启动。");
    process.exit(1);
  }
}

// 危险的环境变量键（在 loadEnv 之前定义，var 提升不赋值，必须先于 IIFE 初始化）
var DANGEROUS_ENV_KEYS = ["__proto__", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty"];
function isSafeKey(key) {
  return typeof key === "string" && DANGEROUS_ENV_KEYS.indexOf(key) === -1;
}

// ===== 加载 .env =====
var launchEnvironment = { ...process.env };
(function loadEnv() {
  var envPath = path.join(__dirname, "..", ".env");
  try {
    var content = fs.readFileSync(envPath, "utf-8");
    var lines = content.split("\n");
    for (var i = 0; i < lines.length; i++) {
      var trimmed = lines[i].trim();
      if (!trimmed || trimmed.charAt(0) === "#") continue;
      var eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) continue;
      var key = trimmed.slice(0, eqIdx).trim();
      var value = trimmed.slice(eqIdx + 1).trim();
      // 兼容 dotenv 书写习惯：剥离成对的首尾引号，否则 token 会带着引号参与比对
      if (value.length >= 2 && ((value.charAt(0) === '"' && value.charAt(value.length - 1) === '"') || (value.charAt(0) === "'" && value.charAt(value.length - 1) === "'"))) {
        value = value.slice(1, -1);
      }
      // 只在环境变量尚未设置时写入（避免覆盖宿主注入的系统变量）
      if (key && isSafeKey(key) && typeof process.env[key] === "undefined") {
        process.env[key] = value;
      }
    }
  } catch (e) { /* .env 不存在或读取失败时忽略 */ }
})();

// 安全解析整数，无效值返回默认值
function safeParseInt(value, defaultValue, min, max) {
  var n = parseInt(value, 10);
  if (isNaN(n)) n = defaultValue;
  if (typeof min === "number" && n < min) n = min;
  if (typeof max === "number" && n > max) n = max;
  return n;
}

var createWebApp = require("./web").createWebApp;
var NapCatClient = require("./napcat").NapCatClient;
var checkLiveStatus = require("./notifier").checkLiveStatus;
var checkFollowers = require("./followers").checkFollowers;
var { createDynamicsMonitor } = require("./dynamics");
var { DanmuHub } = require("./danmu-ws");
var { createGuardMonitor } = require("./guard-monitor");
var { createLiveReportModule } = require("./live-report");
var { createDanmuAi } = require("./danmu-ai");
var { getRoomInfoByUid } = require("./bilibili");
var loadConfig = require("./config").loadConfig;
var saveConfig = require("./config").saveConfig;
var withConfigLock = require("./config").withConfigLock;
var roomSetting = require("./config").roomSetting;
var { CONFIG_PATH, qqTestGroups } = require("./config");
var { createBotLog } = require("./bot-log");
var { createBotRestart, RESTART_EXIT_CODE } = require("./bot-restart");
var { createAdminCommands, isRoomAdmin, MAX_EVENT_AGE_SEC } = require("./admin-commands");
var { createOneBotSettings } = require("./onebot-settings");
var { createNapCatManagement } = require("./napcat-management");

var WEB_PORT = safeParseInt(process.env.WEB_PORT || "3001", 3001, 1, 65535);
var WEB_HOST = process.env.WEB_HOST || "127.0.0.1";
var ENV_CHECK_INTERVAL = safeParseInt(process.env.CHECK_INTERVAL || "30000", 30000, 10000, 3600000);
var dockerSupervised = process.env.STREAM_ROBOT_UPDATE_MODE === "image" &&
  ["bot", "combined"].includes(process.env.STREAM_ROBOT_SERVICE);
var dashboardPassword = String(process.env.STREAM_ROBOT_WEBUI_PASSWORD || "");
var oneBotSettings;
try {
  oneBotSettings = createOneBotSettings({
    filename: path.join(path.dirname(CONFIG_PATH), "onebot-settings.json"),
    webPort: WEB_PORT, environment: process.env, managed: dockerSupervised
  });
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
var { httpUrl: NAPCAT_HTTP_URL, token: NAPCAT_TOKEN, eventToken: ONEBOT_EVENT_TOKEN,
  eventPort: ONEBOT_EVENT_PORT } = oneBotSettings.active;
if (!Number.isSafeInteger(ONEBOT_EVENT_PORT) || ONEBOT_EVENT_PORT < 0 || ONEBOT_EVENT_PORT > 65535 ||
    ONEBOT_EVENT_PORT === WEB_PORT) {
  console.error("ONEBOT_EVENT_PORT 必须使用与 WEB_PORT 不同的有效端口，或留空。");
  process.exit(1);
}

function effectiveCheckInterval(config) {
  return config?.checkInterval || ENV_CHECK_INTERVAL;
}

function isLoopbackHost(host) {
  var normalized = String(host || "").trim().toLowerCase();
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

// 此服务持有 QQ 与第三方凭据，直接以 HTTP 暴露到网络会泄露令牌。
// 如需远程管理，请让受控的 HTTPS 反向代理连接到本机回环地址。
if (!isLoopbackHost(WEB_HOST) && !(dockerSupervised && WEB_HOST === "0.0.0.0")) {
  console.error("WEB_HOST 只能绑定回环地址。远程管理请使用 HTTPS 反向代理连接到 127.0.0.1。");
  process.exit(1);
}
if (dockerSupervised && dashboardPassword.length < 24) {
  console.error("Docker Bot 缺少后台登录口令，请使用发布包中的 Docker 托管器启动。");
  process.exit(1);
}
if (!dockerSupervised && dashboardPassword && dashboardPassword.length < 24) {
  console.error("STREAM_ROBOT_WEBUI_PASSWORD 必须至少 24 个字符。");
  process.exit(1);
}
if (dockerSupervised && ONEBOT_EVENT_TOKEN.length < 16) {
  console.error("Docker Bot 缺少事件签名令牌，请检查发布包中的 Docker 托管器配置。");
  process.exit(1);
}
if (NAPCAT_TOKEN.length < 16 && (dockerSupervised || !dashboardPassword)) {
  console.error("请设置有效的 NAPCAT_TOKEN，或通过已设密码的 Bot WebUI 完成 OneBot 配置。");
  process.exit(1);
}

// 对 URL 脱敏（去除可能包含的 token 查询参数）
function sanitizeUrl(url) {
  try {
    var parsed = new URL(url);
    parsed.search = "";
    parsed.hash = "";
    parsed.username = "";
    parsed.password = "";
    return parsed.toString().replace(/\/+$/, "");
  } catch (e) {
    return "[invalid url]";
  }
}

// 校验 NapCat URL：只允许 http/https，且建议仅本机回环地址
var napcatBaseUrl = NAPCAT_HTTP_URL;
try {
  var napcatUrl = new URL(NAPCAT_HTTP_URL);
  if (napcatUrl.protocol !== "http:" && napcatUrl.protocol !== "https:") {
    napcatBaseUrl = "http://127.0.0.1:3000";
  }
} catch (e) {
  napcatBaseUrl = "http://127.0.0.1:3000";
}

var testGroups = qqTestGroups();
var qqStateDirectory = path.dirname(CONFIG_PATH);
function qqUpdateState() {
  try {
    fs.statSync(path.join(qqStateDirectory, ".qq-update-hold"));
    return { held: true };
  } catch (error) {
    if (error.code !== "ENOENT") return { held: true };
  }
  var resumedAt = 0;
  try {
    resumedAt = Number(fs.readFileSync(path.join(qqStateDirectory, ".qq-update-resumed"), "utf8"));
    if (!Number.isSafeInteger(resumedAt) || resumedAt <= 0) return { held: true };
  } catch (error) {
    if (error.code !== "ENOENT") return { held: true };
  }
  if (process.env.STREAM_ROBOT_MANAGED !== "1") return { resumedAt };
  try {
    var controlPath = path.join(__dirname, "..", "data", "update-control");
    var status = JSON.parse(fs.readFileSync(path.join(controlPath, "status.json"), "utf8"));
    if (["stopping", "updating", "rolling-back"].includes(status?.state)) return { resumedAt, held: true };
  } catch (error) {
    if (error.code !== "ENOENT") return { resumedAt, held: true };
  }
  try {
    var transactionFile = path.join(controlPath, "transaction.json");
    var transaction = JSON.parse(fs.readFileSync(transactionFile, "utf8"));
    if (["committed", "rolled-back"].includes(transaction?.phase)) {
      return { resumedAt: Math.max(resumedAt, Date.parse(transaction.updatedAt) || 0) };
    }
    return { resumedAt, held: true };
  } catch (error) {
    return { resumedAt, held: error.code !== "ENOENT" };
  }
}
var napcatClient = new NapCatClient({
  baseUrl: napcatBaseUrl,
  token: NAPCAT_TOKEN,
  requireToken: true,
  qqOutbox: {
    statePath: path.join(qqStateDirectory, "qq-outbox.json"),
    forcePause: process.env.QQ_SEND_PAUSED === "1",
    updateState: qqUpdateState,
    authorize: function ({ target, source, message, roomIdentity, groupId: adminGroup }) {
      var config = safeLoadConfig();
      if (target.startsWith("private:")) {
        var candidates = config?.rooms.filter(room => String(room.groupId) === String(adminGroup)) || [];
        return source === "admin-logs" && config?.adminCommandsEnabled !== false && candidates.length === 1 &&
          candidates[0].settings?.adminLogsEnabled !== false && isRoomAdmin(candidates[0], target.slice("private:".length));
      }
      var groupId = target.slice("group:".length);
      if (source === "web-test" && testGroups.has(groupId)) return true;
      var rooms = config?.rooms.filter(function (room) { return String(room.groupId) === groupId; }) || [];
      if (roomIdentity) {
        rooms = rooms.filter(room =>
          (!roomIdentity.uid || String(room.uid || "") === roomIdentity.uid) &&
          (!roomIdentity.roomId || String(room.roomId || "") === roomIdentity.roomId));
      }
      var proactive = ["live", "offline", "dynamic", "follower", "guard", "live-report", "birthday"].includes(source);
      if (proactive) rooms = rooms.filter(function (room) { return room.settings?.qqNotificationsEnabled === true; });
      var feature = { live: "liveNotify", offline: "offlineNotify", guard: "guardMonitorEnabled", "live-report": "liveReportEnabled" }[source];
      if (feature) rooms = rooms.filter(room => source === "live" ? roomSetting(room, feature, config) !== false
        : roomSetting(room, feature, config) === true);
      if (source === "follower") rooms = rooms.filter(room => roomSetting(room, "followerBoardEnabled", config) === true ||
        roomSetting(room, "followerChampagneEnabled", config) === true);
      var atAll = Array.isArray(message) && message.some(segment => segment?.type === "at" && segment.data?.qq === "all");
      if (atAll) {
        var setting = source === "offline" || source === "web-offline" ? "atAllOffline" : "atAllLive";
        rooms = rooms.filter(room => room.settings?.[setting] === true);
      }
      return rooms.length > 0;
    }
  }
});

// loadConfig 存在同步抛错路径（如 data 目录创建失败）。
// 定时器回调与锁外路径里的调用必须走本函数兜底，否则异常会以
// unhandled rejection 的形式直接终止进程（runCheck 里的降级逻辑
// 也会因 scheduleNextRun -> nextPollDelay 再次 loadConfig 而复现同一异常）。
function safeLoadConfig() {
  try {
    return loadConfig();
  } catch (e) {
    console.error("[Config] 配置读取失败：" + (e && e.message ? e.message : "未知错误"));
    return null;
  }
}

var adminDataDirectory = path.join(path.dirname(CONFIG_PATH), "admin");
var botLog = createBotLog(path.join(adminDataDirectory, "log"), {
  getSecrets: function () {
    var config = safeLoadConfig();
    var secrets = [NAPCAT_TOKEN, dashboardPassword, ONEBOT_EVENT_TOKEN, process.env.STREAM_ROBOT_UPDATE_ADMIN_TOKEN,
      process.env.NAPCAT_WEBUI_TOKEN, process.env.WEBUI_TOKEN];
    if (config) {
      var cookie = config.dynamicCookie || "";
      secrets.push(cookie, config.biliAuth?.refreshToken);
      secrets.push(...cookie.split(";").map(function (part) { return part.trim().split(/=(.*)/s)[1]; })
        .filter(function (value) { return value && value.length >= 8; }));
      var providers = [config.aiProviderConfig, config.danmuAiProviderConfig];
      for (var room of config.rooms) providers.push(room.settings?.aiProviderConfig, room.settings?.danmuAiProviderConfig);
      for (var provider of providers) if (provider) secrets.push(provider.apiKey, provider.token);
    }
    return secrets;
  }
});
botLog.captureConsole();
var foregroundLauncher = process.env.STREAM_ROBOT_LAUNCHER_PID === String(process.ppid) &&
  process.env.STREAM_ROBOT_MANAGED !== "1" && !dockerSupervised;
var botRestart = createBotRestart({
  directory: adminDataDirectory,
  environment: launchEnvironment,
  supervised: foregroundLauncher || process.env.STREAM_ROBOT_MANAGED === "1" || dockerSupervised,
  runExclusive: function (task) {
    return liveReportModule.drainForRestart(function () {
      return withConfigLock(function () { return shuttingDown ? false : task(); });
    });
  },
  shutdown: function () { return shutdown(true, foregroundLauncher ? RESTART_EXIT_CODE : 0); },
  cooldownMs: (MAX_EVENT_AGE_SEC + 31) * 1000
});
var adminCommands = createAdminCommands({
  napcatClient: napcatClient, log: botLog, reboot: botRestart, getConfig: safeLoadConfig, getCheckInterval: effectiveCheckInterval
});

console.log("========================================");
console.log("  Stream-Robot 哔哩哔哩开播提醒机器人");
console.log("  基于 NapCat (OneBot 11) 框架");
console.log("========================================");
console.log("NapCat HTTP: " + sanitizeUrl(NAPCAT_HTTP_URL));
console.log("WebUI 端口:  " + WEB_PORT);
console.log("轮询间隔:    " + (ENV_CHECK_INTERVAL / 1000) + "秒");
console.log("========================================\n");

// ===== 共享弹幕连接（上舰监控 / 直播报告 / 直播间 AI 回复） =====
var danmuHub = new DanmuHub({
  getCookie: function () {
    var config = safeLoadConfig();
    return (config && config.dynamicCookie) || "";
  },
  debug: process.env.BILI_DEBUG === "1"
});
danmuHub.on("log", function (level, msg) {
  var line = "[" + new Date().toLocaleTimeString("zh-CN") + "] [弹幕] " + msg;
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
});

var guardMonitor = createGuardMonitor(napcatClient, loadConfig, danmuHub);
var liveReportModule = createLiveReportModule(napcatClient, loadConfig, danmuHub);
var danmuAi = createDanmuAi(loadConfig, danmuHub);

// 群通知功能需要 QQ 群；直播间 AI 回复也可独立维持弹幕连接。
function isDanmuTarget(room, config) {
  if (!room) return false;
  var guardOn = room.groupId && roomSetting(room, "guardMonitorEnabled", config) === true;
  var reportOn = room.groupId && roomSetting(room, "liveReportEnabled", config) === true;
  var aiOn = roomSetting(room, "danmuAiEnabled", config) === true;
  return guardOn || reportOn || aiOn;
}

// 计算弹幕连接目标：开启功能的监听对象 -> [{ configuredId, uid }]
async function computeDanmuTargets() {
  var config = loadConfig();
  var rooms = (config && Array.isArray(config.rooms)) ? config.rooms : [];
  var targets = [];
  var configDirty = false;
  var resolvedRooms = [];
  for (var i = 0; i < rooms.length; i++) {
    var room = rooms[i];
    if (!isDanmuTarget(room, config)) continue;
    // 旧配置缺少房间号时按 UID 反查补全（与直播轮询的行为一致）
    if (!room.roomId && room.uid) {
      try {
        var info = await getRoomInfoByUid(String(room.uid));
        if (info && info.roomId) {
          room.roomId = String(info.roomId);
          configDirty = true;
          resolvedRooms.push({ uid: String(room.uid), groupId: String(room.groupId || ""), roomId: room.roomId });
        }
      } catch (e) { /* 反查失败则跳过该对象 */ }
    }
    if (room.roomId) {
      targets.push({ configuredId: String(room.roomId), uid: String(room.uid || "") });
    }
  }
  if (configDirty) {
    // 与直播轮询等"读-改-写"任务串行落盘，避免与进行中的检查周期交错
    withConfigLock(function () {
      var latest = loadConfig();
      resolvedRooms.forEach(function (resolved) {
        var current = latest.rooms.find(function (room) {
          return String(room.uid) === resolved.uid && String(room.groupId || "") === resolved.groupId;
        });
        if (current && !current.roomId) current.roomId = resolved.roomId;
      });
      saveConfig(latest);
    })
      .catch(function () { /* 持久化失败不阻塞 */ });
  }
  return targets;
}

var reconcileTimer = null;
var isReconciling = false;
var pendingReconcile = false;

// 同步弹幕连接与会话（配置变化 / 定期校准都会调用）
async function reconcileDanmuTargets() {
  if (shuttingDown) return;
  if (isReconciling) { pendingReconcile = true; return; }
  isReconciling = true;
  try {
    var targets = await computeDanmuTargets();
    if (!shuttingDown) await danmuHub.setTargets(targets);
  } catch (e) {
    console.error("[弹幕] 连接同步失败：" + (e && e.message ? e.message : "未知错误"));
  } finally {
    isReconciling = false;
    if (pendingReconcile) {
      pendingReconcile = false;
      scheduleDanmuReconcile(2000);
    }
  }
}

// 防抖：配置保存可能连续触发，合并为一次同步
function scheduleDanmuReconcile(delayMs) {
  if (shuttingDown) return;
  if (reconcileTimer) clearTimeout(reconcileTimer);
  reconcileTimer = setTimeout(function () {
    reconcileTimer = null;
    reconcileDanmuTargets();
  }, delayMs != null ? delayMs : 2000);
}

var dynamicsMonitor = createDynamicsMonitor(napcatClient, loadConfig);
var eventBindFailed = false;
var webApp = createWebApp(napcatClient, {
  port: WEB_PORT,
  eventPort: ONEBOT_EVENT_PORT,
  eventToken: ONEBOT_EVENT_TOKEN,
  eventBindFailed: function () { return eventBindFailed; },
  dashboardPassword: dashboardPassword,
  oneBotSettings: oneBotSettings,
  napcatManagement: createNapCatManagement(),
  botRestart: botRestart,
  dynamicsMonitor: dynamicsMonitor,
  testGroups: testGroups,
  adminCommands: adminCommands,
  guardMonitor: guardMonitor,
  liveReport: liveReportModule,
  danmuAi: danmuAi,
  onConfigChange: function () {
    danmuAi.refresh();
    restartPolling();
    restartDynamicsTimer();
    scheduleDanmuReconcile();
  }
});
if (ONEBOT_EVENT_TOKEN.length < 16) {
  console.warn("[OneBot] QQ 事件回调已停用，请配置 ONEBOT_EVENT_TOKEN 和 NapCat HTTP 客户端签名密钥");
}
webApp.biliAuth.start();

var webServer = webApp.app.listen(webApp.port, WEB_HOST, function () {
  console.info("WebUI 已启动: http://" + WEB_HOST + ":" + webApp.port);

  // 启动时测试 NapCat 连接（带完整错误处理）
  napcatClient.checkRoot().then(function (rootCheck) {
    if (!rootCheck.ok) {
      console.warn("NapCat 连接失败");
      console.warn("请在 NapCat WebUI 的网络配置中添加 HTTP 服务器适配器。");
      return;
    }
    console.log("NapCat OneBot HTTP Server 检测正常: " + rootCheck.message);
    return napcatClient.ping().then(function (result) {
      if (result.ok) {
        console.log("NapCat 连接正常，机器人QQ: " + (result.data.user_id || "未知"));
      } else {
        console.warn("NapCat API 调用失败: " + result.error);
      }
    });
  }).catch(function () {
    console.warn("NapCat 连接检查异常");
  });
});
var eventServer = ONEBOT_EVENT_PORT ? require("node:http").createServer(function (req, res) {
  if (/^\/onebot\/event\/?(?:\?|$)/i.test(req.url)) return webApp.app(req, res);
  res.writeHead(404).end();
}).listen(ONEBOT_EVENT_PORT, WEB_HOST) : null;
eventServer?.on("error", function (error) {
  eventBindFailed = true;
  console.error("[OneBot] 回调端口 %d 启动失败 [%s]，可在 WebUI 修改端口。", ONEBOT_EVENT_PORT, error.code || "UNKNOWN");
});

// ===== 轮询（绝对时间对齐，修正累积时间偏移） =====
// 使用递归 setTimeout 对齐到固定时刻（如每 30 秒的整点边界），
// 每次执行完成后基于"当前时间的下一个边界"重新调度，
// 天然补偿执行耗时，避免 setInterval 的累积漂移。
var pollTimer = null;
var isChecking = false;

// 计算到下一个轮询边界的延迟（毫秒）
// CHECK_INTERVAL=30000 时对齐到 0s/30s/60s 的整点刻度
function nextPollDelay() {
  var config = safeLoadConfig();
  var checkInterval = effectiveCheckInterval(config);
  var now = Date.now();
  var boundary = Math.ceil(now / checkInterval) * checkInterval;
  var delay = boundary - now;
  // 边界恰好已过（极端情况），顺延一个完整周期
  if (delay < 100) delay = checkInterval;
  return delay;
}

function scheduleNextRun() {
  if (shuttingDown) return;
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = setTimeout(runCheck, nextPollDelay());
}

function restartPolling() {
  if (pollTimer) clearTimeout(pollTimer);
  scheduleNextRun();
  var config = safeLoadConfig();
  var interval = effectiveCheckInterval(config);
  console.log("直播轮询间隔已更新（每 " + (interval / 1000) + " 秒）");
}

async function runCheck() {
  var config;
  try {
    config = loadConfig();
  } catch (e) {
    console.error("[轮询] 配置读取失败");
    scheduleNextRun();
    return;
  }
  if (!config.enabled) {
    // 未启用：仍然按边界调度，一旦开启立即恢复
    scheduleNextRun();
    return;
  }
  if (isChecking) {
    // 上一轮尚未结束：跳过本轮，但继续按边界调度，避免堆积与漂移
    scheduleNextRun();
    return;
  }
  isChecking = true;
  try {
    var result = await checkLiveStatus(napcatClient);
    if (result.checked > 0) {
      var logCheck = result.errors ? console.warn : console.log;
      logCheck("[" + new Date().toLocaleTimeString("zh-CN") + "] 检查" + result.checked + "个房间, 通知" + result.notified + "次" + (result.errors ? ", 错误" + result.errors : ""));
    }
    // 周日直播结束时立即刷新一次粉丝数，让动态板随下播发送；常规采样仍保持低频。
    if (result.liveEnded && result.liveEnded.length) {
      await runFollowerCheckNow();
    }
  } catch (e) {
    console.error("[轮询] 发生错误");
  } finally {
    isChecking = false;
    // 无论耗时多少，都基于当前时间的下一边界重新对齐调度
    scheduleNextRun();
  }
}

function startPolling() {
  scheduleNextRun();
  var config = safeLoadConfig();
  var interval = effectiveCheckInterval(config);
  console.log("直播状态轮询已启动（每 " + (interval / 1000) + " 秒，对齐到固定时刻）");
}

startPolling();

// ===== 主播动态转发监测 =====
var dynTimer = null;
var isDynChecking = false;

// 动态监测使用递归 setTimeout：每次调度时重新读取最新间隔，
// 这样在 WebUI 修改 dynamicIntervalSec 后无需重启即可生效
// 重建动态定时器：WebUI 保存配置后调用，使间隔修改即时生效
function restartDynamicsTimer() {
  if (dynTimer) clearTimeout(dynTimer);
  var cfg = safeLoadConfig();
  var interval = (cfg && cfg.dynamicIntervalSec > 0) ? cfg.dynamicIntervalSec * 1000 : 60000;
  dynTimer = setTimeout(runDynamicCheck, interval);
  console.log("动态监测间隔已更新（每 " + (interval / 1000) + " 秒检查一次）");
}

function scheduleDynamicsNext() {
  if (shuttingDown) return;
  var cfg = safeLoadConfig();
  var interval = (cfg && cfg.dynamicIntervalSec > 0) ? cfg.dynamicIntervalSec * 1000 : 60000;
  if (dynTimer) clearTimeout(dynTimer);
  dynTimer = setTimeout(runDynamicCheck, interval);
}

function startDynamics() {
  var cfg = safeLoadConfig();
  var interval = (cfg && cfg.dynamicIntervalSec > 0) ? cfg.dynamicIntervalSec * 1000 : 60000;
  if (dynTimer) clearTimeout(dynTimer);
  dynTimer = setTimeout(runDynamicCheck, interval);
  console.log("动态监测已启动（每 " + (interval / 1000) + " 秒检查一次）");
}

async function runDynamicCheck() {
  if (isDynChecking) return; // 防重入
  isDynChecking = true;
  try {
    var res = await dynamicsMonitor.checkAndForward();
    if (!res) return;
    var ts = "[" + new Date().toLocaleTimeString("zh-CN") + "] ";
    if (res.skipped === "no_config") {
      console.warn(ts + "动态轮询: 配置读取失败");
    } else if (res.skipped === "disabled") {
      console.log(ts + "动态轮询: 跳过（未开启图文动态/投稿视频转发）");
    } else if (res.skipped === "no_cookie") {
      console.warn(ts + "动态轮询: 跳过（未配置B站Cookie）");
    } else {
      var logCheck = res.errors ? console.warn : console.log;
      logCheck(ts + "动态轮询: 图文对象" + res.dynChecked + "个/投稿对象" + res.videoChecked + "个, 转发图文" + res.forwardedDynamic + "条, 转发投稿" + res.forwardedVideo + "条" + (res.errors ? ", 错误" + res.errors : ""));
    }
  } catch (e) {
    console.error("[动态] 检查失败");
  } finally {
    isDynChecking = false;
    // 重新调度下一次，读取最新的 dynamicIntervalSec
    scheduleDynamicsNext();
  }
}

startDynamics();

// ===== 粉丝数监测 =====
// 粉丝接口不宜随直播状态的秒级轮询频率请求；固定每 5 分钟采样一次即可覆盖
// 涨粉提醒与周报，同时避免对 B 站接口造成不必要压力。
var followerTimer = null;
var isFollowerChecking = false;
var FOLLOWER_CHECK_INTERVAL = 5 * 60 * 1000;

function scheduleFollowersNext() {
  if (shuttingDown) return;
  if (followerTimer) clearTimeout(followerTimer);
  followerTimer = setTimeout(runFollowerCheck, FOLLOWER_CHECK_INTERVAL);
}

async function runFollowerCheck() {
  try {
    await runFollowerCheckNow();
  } finally {
    scheduleFollowersNext();
  }
}

async function runFollowerCheckNow() {
  if (shuttingDown || isFollowerChecking) return null;
  isFollowerChecking = true;
  try {
    var result = await checkFollowers(napcatClient);
    if (result.checked > 0 || result.errors) {
      var logCheck = result.errors ? console.warn : console.log;
      logCheck("[" + new Date().toLocaleTimeString("zh-CN") + "] 粉丝监测 " + result.checked + " 个对象，通知 " + result.notified + " 次" + (result.errors ? ", 错误 " + result.errors : ""));
    }
    return result;
  } catch (e) {
    console.error("[粉丝监测] 检查失败");
    return null;
  } finally {
    isFollowerChecking = false;
  }
}

function startFollowers() {
  // 启动时立即建立基线；首次采样不会发涨粉或周报消息。
  runFollowerCheck();
  console.log("粉丝监测已启动（每 5 分钟采样一次）");
}

startFollowers();

// ===== 生日祝福彩蛋 =====
// 每年 4 月 23 日上海时间 09:00 起，在各配置通知群发送一次并 @ 指定账号。
var birthdayTimer = null;
var isBirthdayChecking = false;
var BIRTHDAY_QQ = "3236064867";
var BIRTHDAY_ROOM_ID = "9308312";

function getShanghaiDateParts(date) {
  var parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    hourCycle: "h23"
  }).formatToParts(date);
  var values = {};
  for (var i = 0; i < parts.length; i++) {
    if (parts[i].type !== "literal") values[parts[i].type] = Number(parts[i].value);
  }
  return values;
}

function scheduleBirthdayGreetingCheck() {
  if (shuttingDown) return;
  if (birthdayTimer) clearTimeout(birthdayTimer);
  birthdayTimer = setTimeout(runBirthdayGreetingCheck, 60 * 1000);
}

async function runBirthdayGreetingCheck() {
  if (isBirthdayChecking) return scheduleBirthdayGreetingCheck();
  isBirthdayChecking = true;
  try {
    var date = getShanghaiDateParts(new Date());
    if (date.month !== 4 || date.day !== 23 || date.hour < 9) return;

    var config = loadConfig();
    if (!config) return;
    var groups = Object.create(null);
    (Array.isArray(config.rooms) ? config.rooms : []).forEach(function (room) {
      if (room && String(room.roomId || "") === BIRTHDAY_ROOM_ID && room.groupId) {
        groups[String(room.groupId)] = room;
      }
    });
    var groupIds = Object.keys(groups);
    for (var i = 0; i < groupIds.length; i++) {
      var groupId = groupIds[i];
      try {
        // Keep the send and its year marker in the same restart-safe operation.
        await withConfigLock(async function () {
          var latest = loadConfig();
          var runtime = latest.runtime ||= {};
          var wishes = runtime.birthdayWishes ||= Object.create(null);
          if (Number(wishes[groupId]) === date.year || !latest.rooms.some(function (room) {
            return String(room.groupId) === groupId && String(room.roomId || "") === BIRTHDAY_ROOM_ID;
          })) return;
          await napcatClient.sendGroupMsg(groupId, [
            { type: "at", data: { qq: BIRTHDAY_QQ } },
            { type: "text", data: { text: "祝顾俟不咕咕生日快乐！" } }
          ], { source: "birthday", room: groups[groupId], eventId: "birthday:" + date.year,
            occurredAt: Date.parse(date.year + "-04-23T09:00:00+08:00"),
            expiresAt: Date.parse(date.year + "-04-24T00:00:00+08:00") });
          console.info("[生日祝福] 已发送祝福至群 " + groupId);
          wishes[groupId] = date.year;
          saveConfig(latest);
        });
      } catch (e) {
        if (!["QQ_EXPIRED", "QQ_PAUSED", "QQ_UNAUTHORIZED", "QQ_STOPPED"].includes(e?.code)) {
          console.error("[生日祝福] 群消息发送失败");
        }
      }
    }
  } catch (e) {
    console.error("[生日祝福] 定时检查失败");
  } finally {
    isBirthdayChecking = false;
    scheduleBirthdayGreetingCheck();
  }
}

scheduleBirthdayGreetingCheck();

// ===== 弹幕连接启动与定期校准 =====
// 启动后延迟数秒再建立弹幕连接，避开启动时的直播状态首轮查询高峰
setTimeout(function () {
  reconcileDanmuTargets();
}, 5000);
// 定期校准：补齐 roomId 反查结果、修正配置漂移（配置变更时也会即时触发）
var danmuReconcileTimer = setInterval(function () {
  reconcileDanmuTargets();
}, 5 * 60 * 1000);
if (danmuReconcileTimer.unref) danmuReconcileTimer.unref();

var shuttingDown = false;
var managerWatchdog = null;
async function shutdown(insideConfigLock, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  napcatClient.qqOutbox.stop();
  console.info("Bot 正在退出");
  webServer.close();
  webServer.closeAllConnections();
  if (eventServer) {
    eventServer.close();
    eventServer.closeAllConnections();
  }
  webApp.biliAuth.stop();
  if (pollTimer) clearTimeout(pollTimer);
  if (dynTimer) clearTimeout(dynTimer);
  if (followerTimer) clearTimeout(followerTimer);
  if (birthdayTimer) clearTimeout(birthdayTimer);
  if (reconcileTimer) clearTimeout(reconcileTimer);
  if (danmuReconcileTimer) clearInterval(danmuReconcileTimer);
  if (managerWatchdog) clearInterval(managerWatchdog);
  // QQ reboots already hold the lock and run after prior notification writes.
  // Signals have a grace period before the outer service manager takes over.
  if (insideConfigLock !== true) {
    var deadline;
    await Promise.race([
      withConfigLock(function () {}),
      new Promise(function (resolve) { deadline = setTimeout(resolve, 8000); })
    ]);
    clearTimeout(deadline);
  }
  try { liveReportModule.stop(); } catch (e) { /* 忽略 */ }
  try { danmuAi.stop(); } catch (e) { /* 忽略 */ }
  try { danmuHub.closeAll(); } catch (e) { /* 忽略 */ }
  try { require("./local-ocr").closeLocalOcr(); } catch (e) { console.error("本地 OCR 停止失败"); }
  try { require("./ai-conversation").flushConversationStores(); } catch (e) { console.error("会话状态保存失败"); }
  process.exit(exitCode);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

if (process.env.STREAM_ROBOT_MANAGED === "1") {
  var managerPid = Number(process.env.STREAM_ROBOT_MANAGER_PID);
  managerWatchdog = setInterval(function () {
    try {
      if (!Number.isSafeInteger(managerPid) || managerPid <= 1 || managerPid !== process.ppid) throw new Error("Invalid manager");
      process.kill(managerPid, 0);
    } catch (_) {
      console.error("更新托管进程已停止，机器人退出以避免孤立进程继续写入数据。");
      shutdown();
    }
  }, 2000);
  managerWatchdog.unref();
}
