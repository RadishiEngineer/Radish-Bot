"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const { createHmac } = require("node:crypto");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const data = fs.mkdtempSync(path.join(os.tmpdir(), "stream-robot-admin-"));
process.env.STREAM_ROBOT_DATA_DIR = data;
const configStore = require("../src/config");
const { createWebApp } = require("../src/web");
const { createAdminCommands } = require("../src/admin-commands");
const { createEventHandler } = require("../src/events");
const { createBotLog } = require("../src/bot-log");
const { createBotRestart } = require("../src/bot-restart");

const token = "test-only-event-signing-value";
const hour = 60 * 60 * 1000;
let clock = Date.parse("2026-07-29T12:30:00Z");
const logDirectory = path.join(data, "admin", "log");
const logger = createBotLog(logDirectory, { now: () => clock, getSecrets: () => [token] });
const readOnlyLog = createBotLog(logDirectory, { now: () => clock });
const savedAt = clock;
clock -= 24 * hour + 1;
logger.write("Error", "outside time window");
clock += 1;
logger.write("Warning", "at time boundary");
clock = savedAt - hour;
logger.write("Notification", "notice " + token);
logger.write("Warning", "warning");
logger.write("Error", "error");
clock = savedAt;
assert.match(readOnlyLog.page("Notification", 1, "/show log"), /notice \[密钥已隐藏\]/);
assert.match(readOnlyLog.page("Warning", 1, "/show error"), /at time boundary/);
assert.doesNotMatch(readOnlyLog.page("Warning", 1, "/show error"), /outside time window|notice|test-only/);

const pages = createBotLog(path.join(data, "pages"), { now: () => clock });
for (let n = 0; n < 12; n++) pages.write("Warning", "message " + n + ": " + "x".repeat(270));
assert.match(pages.page("Warning", 1, "/show error"), /第 1\/3 页/);
assert.match(pages.page("Warning", 2, "/show error"), /message 7:/);
assert.match(pages.page("Warning", 4, "/show error"), /共 3 页/);
const oldPage = pages.page("Warning", 2, "/show error", clock);
const through = clock++;
pages.write("Warning", "new warning " + "x".repeat(270));
assert.equal(pages.page("Warning", 2, "/show error", through), oldPage);
for (let n = 0; n < 900; n++) pages.write("Notification", "n".repeat(300));
pages.write("Error", "recorded after the notification limit");
assert.match(pages.page("Warning", 1, "/show error"), /recorded after the notification limit/);
assert.doesNotMatch(pages.page("Warning", 1, "/show error"), /日志已达到存储上限/);
assert.match(pages.page("Notification", 1, "/show log"), /Notification 日志已达到存储上限/);
clock = savedAt;

let restartCount = 0;
const reboot = createBotRestart({
  directory: path.join(data, "admin"), supervised: true,
  now: () => clock, cooldownMs: 151000,
  runExclusive: configStore.withConfigLock,
  shutdown: () => { restartCount++; }
});
const outgoing = [];
const removed = [];
let privateFails = false;
let botId = 10001;
const napcatClient = {
  getLoginInfo: async () => ({ user_id: botId }),
  deleteMessage: async id => { removed.push(String(id)); },
  sendGroupMsg: async (id, message) => { outgoing.push(["group", id, message.at(-1).data.text]); },
  sendPrivateMsg: async (id, message) => {
    if (privateFails) throw new Error("private message blocked");
    outgoing.push(["private", id, message.at(-1).data.text]);
  }
};
const adminCommands = createAdminCommands({
  napcatClient, log: logger, reboot, getConfig: configStore.loadConfig,
  now: () => clock, uptime: () => 120, getCheckInterval: () => 120000
});
const testDashboardPassword = "admin-commands-test-dashboard";
const testDashboardAuth = "Basic " + Buffer.from("admin:" + testDashboardPassword).toString("base64");
const server = createWebApp(napcatClient, { eventToken: token, adminCommands, dashboardPassword: testDashboardPassword }).app.listen(0, "127.0.0.1");
let messageId = 30000;

async function main() {
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const rooms = [
    { uid: "701", roomId: "7010", groupId: 22001, name: "主监听", settings: { adminModeEnabled: true, adminQQs: "12345,67890" } },
    { uid: "702", roomId: "7020", groupId: 22002, name: "其他监听", settings: { adminModeEnabled: true, adminQQs: "99887" } }
  ];
  async function api(route, method = "GET", body) {
    if (route === "/config" && method === "POST" && Array.isArray(body?.rooms) && !Object.hasOwn(body, "adminConfigRevision")) {
      body = { ...body, adminConfigRevision: (await api("/config")).json.adminConfigRevision };
    }
    if (route === "/config" && method === "POST" && !Array.isArray(body?.rooms) &&
        (typeof body?.adminCommandsEnabled === "boolean" || typeof body?.adminRebootEnabled === "boolean") &&
        !Object.hasOwn(body, "expectedAdminSettings")) {
      const { adminCommandsEnabled, adminRebootEnabled } = (await api("/config")).json;
      body = { ...body, expectedAdminSettings: { adminCommandsEnabled, adminRebootEnabled } };
    }
    if (route.startsWith("/rooms/") && method === "PUT" && body?.settings && !Object.hasOwn(body, "expectedRoom")) {
      const existing = (await api("/config")).json.rooms[Number(route.split("/").at(-1))];
      body = { ...body, expectedRoom: {
        uid: existing.uid, roomId: existing.roomId, name: existing.name, groupId: existing.groupId,
        adminModeEnabled: existing.settings.adminModeEnabled === true,
        adminLogsEnabled: existing.settings.adminLogsEnabled !== false, adminQQs: existing.settings.adminQQs || ""
      } };
    }
    const response = await fetch(origin + "/api" + route, {
      method, headers: { "Content-Type": "application/json", Origin: origin, Authorization: testDashboardAuth }, body: JSON.stringify(body)
    });
    return { status: response.status, json: await response.json() };
  }
  async function event(text, changes = {}, { signed = true, mutate = false, at = 10001, route = "/onebot/event" } = {}) {
    const body = JSON.stringify({
      time: Math.floor(clock / 1000), post_type: "message", message_type: "group", user_id: 12345, self_id: 10001,
      group_id: 22001, message_id: ++messageId,
      message: [...(at === null ? [] : [{ type: "at", data: { qq: at } }]), { type: "text", data: { text } }],
      ...changes
    });
    const headers = { "Content-Type": "application/json" };
    if (signed) headers["X-Signature"] = "sha1=" + createHmac("sha1", token).update(body).digest("hex");
    const response = await fetch(origin + route, { method: "POST", headers, body: mutate ? body + " " : body });
    const valid = signed && !mutate;
    assert.equal(response.status, valid ? 200 : 403);
    assert.deepEqual(await response.json(), { status: valid ? "ok" : "invalid_signature" });
  }

  assert.equal((await api("/rooms", "POST", { settings: { adminModeEnabled: true } })).status, 400);
  assert.equal((await api("/config", "POST", { rooms })).status, 200);
  const beforeRevocation = (await api("/config")).json;
  await verifyRuntimeSavePreservesAdminSettings(rooms[0]);
  assert.equal((await api("/config", "POST", {
    rooms: beforeRevocation.rooms, adminConfigRevision: beforeRevocation.adminConfigRevision
  })).status, 409);
  assert.equal((await api("/config", "POST", { rooms: [], adminConfigRevision: beforeRevocation.adminConfigRevision })).status, 409);
  assert.equal((await api("/config", "POST", { rooms: [], adminConfigRevision: undefined })).status, 409);
  assert.equal(configStore.loadConfig().rooms.length, 2);
  assert.equal((await api("/rooms/0", "PUT", {
    settings: beforeRevocation.rooms[0].settings, expectedRoom: beforeRevocation.rooms[0]
  })).status, 409);
  assert.equal((await api("/rooms/0", "PUT", {
    settings: { liveNotify: false }, expectedRoom: undefined
  })).status, 200);
  assert.equal(configStore.loadConfig().rooms[0].settings.adminQQs, "12345");
  assert.equal((await api("/rooms/0", "DELETE")).status, 409);
  assert.equal((await api("/config", "POST", { rooms, adminRebootEnabled: true })).status, 200);
  assert.equal((await api("/config", "POST", { rooms, adminConfigRevision: null })).status, 409);
  assert.equal((await api("/rooms/0", "PUT", { settings: { adminModeEnabled: true, adminQQs: "" } })).status, 400);
  assert.equal((await api("/rooms/0", "PUT", { settings: { adminModeEnabled: true, adminQQs: "12345,abc" } })).status, 400);
  assert.equal((await api("/config", "POST", { rooms: [{ ...rooms[0], groupId: null }] })).status, 400);
  assert.equal((await api("/config", "POST", { rooms: [rooms[0], { ...rooms[1], groupId: rooms[0].groupId }] })).status, 400);
  assert.equal((await api("/config", "POST", { rooms: [], adminCommandsEnabled: false, checkInterval: 1 })).status, 400);
  const settings = await api("/config");
  assert.equal(settings.json.adminEventAuthConfigured, true);
  assert.equal(settings.json.adminCommandsEnabled, true);
  assert.equal(settings.json.rooms.length, 2);
  assert.ok(!JSON.stringify(settings.json).includes(token));
  assert.equal(configStore.sanitizeSettings({ adminModeEnabled: true }).adminModeEnabled, false);
  assert.equal((await api("/rooms/0", "DELETE", { expectedRoom: rooms[1] })).status, 409);
  assert.equal(configStore.loadConfig().rooms.length, 2);

  const helpId = 43210;
  await event(" /HeLp ", { message_id: helpId }, { signed: false });
  await event("/help", { sender: { role: "owner" }, user_id: 68765 });
  await event("/help", { group_id: 22002 });
  await event("/help", {}, { at: 99887 });
  await event("/help", {}, { at: null });
  await event("/help", {}, { mutate: true });
  await event("/help", { time: Math.floor(clock / 1000) - 121 });
  await event("/help", { message_id: helpId }, { route: "/onebot/event/" });
  await event("/help", { message_id: helpId });
  assert.equal(outgoing.length, 1);
  assert.match(outgoing[0][2], /\/show log.*\n.*\/show error.*\n.*\/reboot.*\n.*\/status.*\n.*\/help/);

  await event("/status");
  assert.equal(outgoing.at(-1)[1], 22001);
  assert.ok(outgoing.at(-1)[2].startsWith("Stream Robot v" + require("../package.json").version + " "));
  assert.match(outgoing.at(-1)[2], /运行中.*2 分.*\n监听对象 主监听/);
  assert.match(outgoing.at(-1)[2], /每 120 秒/);
  assert.doesNotMatch(outgoing.at(-1)[2], /其他监听/);
  const statusConfig = configStore.loadConfig();
  statusConfig.runtime.status.__checks = { "22001": {
    uid: rooms[0].uid, roomId: rooms[0].roomId, liveStatus: 1, liveCheckedAt: savedAt - hour, liveCheckFailed: true
  } };
  configStore.saveConfig(statusConfig);
  await event("/status");
  assert.match(outgoing.at(-1)[2], /最新检查失败.*上次成功.*直播中/);
  const replayConfig = configStore.loadConfig();
  replayConfig.runtime.status.__checks["22001"].liveStatus = 2;
  replayConfig.runtime.status.__checks["22001"].liveCheckFailed = false;
  configStore.saveConfig(replayConfig);
  await event("/status");
  assert.match(outgoing.at(-1)[2], /轮播中/);
  await event("/show log");
  await event("/show error");
  const privateMessages = outgoing.filter(message => message[0] === "private");
  assert.equal(privateMessages.length, 2);
  assert.equal(privateMessages[0][1], "12345");
  assert.match(privateMessages[0][2], /notice/);
  assert.doesNotMatch(privateMessages[1][2], /notice/);
  assert.ok(outgoing.filter(message => message[0] === "group").every(message => !message[2].includes("at time boundary")));
  privateFails = true;
  await event("/show error");
  assert.match(outgoing.at(-1)[2], /日志私发失败/);
  await event("/show log 0");
  assert.match(outgoing.at(-1)[2], /有效页码/);
  await api("/rooms/0", "PUT", { settings: { ...rooms[0].settings, adminLogsEnabled: false } });
  await event("/show error");
  assert.match(outgoing.at(-1)[2], /关闭 QQ 日志查询/);
  await api("/rooms/0", "PUT", { settings: {
    ...rooms[0].settings, moderationEnabled: true, moderationBlockedWords: ["blocked-word"]
  } });
  await event("/show log blocked-word", { user_id: 68765, message_id: 50000 });
  await event("/show log blocked-word", { message_id: 50001 }, { at: 99887 });
  await event("/show log blocked-word", { message_id: 50002 });
  assert.deepEqual(removed, ["50000", "50001", "50002"]);

  assert.equal((await api("/config", "POST", { adminRebootEnabled: false })).json.config.adminRebootEnabled, false);
  assert.equal((await api("/config", "POST", { adminRebootEnabled: true, expectedAdminSettings: undefined })).status, 409);
  assert.equal((await api("/config", "POST", {
    adminCommandsEnabled: false, adminRebootEnabled: true,
    expectedAdminSettings: { adminCommandsEnabled: true, adminRebootEnabled: true }
  })).status, 409);
  await event("/reboot");
  assert.equal(restartCount, 0);
  assert.match(outgoing.at(-1)[2], /全局设置已关闭/);
  await api("/config", "POST", { adminRebootEnabled: true });
  let unblock;
  const delay = new Promise(resolve => { unblock = resolve; });
  const activeWrite = configStore.withConfigLock(() => delay);
  const revoke = configStore.withConfigLock(() => {
    configStore.saveConfig({ ...configStore.loadConfig(), adminRebootEnabled: false }, { strict: true });
  });
  try { await event("/reboot"); }
  finally { unblock(); await activeWrite; await revoke; }
  await eventually(() => outgoing.at(-1)[2].includes("重启已取消"));
  assert.equal(restartCount, 0);
  await api("/config", "POST", { adminRebootEnabled: true });
  let releaseWrite;
  const pendingWrite = new Promise(resolve => { releaseWrite = resolve; });
  const write = configStore.withConfigLock(() => pendingWrite);
  try {
    await event("/reboot");
    assert.equal(restartCount, 0);
    assert.match(outgoing.at(-1)[2], /当前任务保存完成后/);
  } finally {
    releaseWrite();
    await write;
  }
  await eventually(() => restartCount === 1);
  assert.equal(restartCount, 1);
  assert.match(outgoing.at(-1)[2], /即将重新启动/);
  const afterRestart = createBotRestart({
    directory: path.join(data, "admin"), supervised: true, now: () => clock,
    cooldownMs: 151000, shutdown: () => { restartCount++; }
  });
  assert.equal(afterRestart.prepare(), null);
  await event("/reboot");
  assert.equal(restartCount, 1);
  assert.match(outgoing.at(-1)[2], /最近已收到重启请求/);

  await api("/config", "POST", { adminCommandsEnabled: false });
  const before = outgoing.length;
  await event("/help");
  assert.equal(outgoing.length, before);

  await api("/config", "POST", { adminCommandsEnabled: true });
  const legacy = { ...configStore.loadConfig(), rooms: [rooms[0], { ...rooms[1], groupId: rooms[0].groupId }] };
  configStore.saveConfig(legacy, { strict: true });
  assert.equal((await api("/rooms/1", "PUT", { settings: rooms[1].settings })).status, 400);
  await event("/help");
  assert.equal(outgoing.length, before);
  const collided = { ...rooms[0], uid: null, roomId: rooms[1].uid };
  await api("/config", "POST", { rooms: [collided, rooms[1]] });
  const cache = configStore.loadConfig();
  cache.runtime.status[rooms[1].uid] = { liveStatus: 1, liveCheckedAt: savedAt - hour };
  configStore.saveConfig(cache);
  await event("/status");
  assert.match(outgoing.pop()[2], /等待解析主播 UID/);
  await api("/config", "POST", { rooms });
  botId = 10002;
  await event("/reboot", { self_id: 10001 }, { at: 10001 });
  assert.equal(outgoing.length, before, "a signed command mentioning the previous Bot must be ignored");
  assert.equal(restartCount, 1);
  await event("/help", { self_id: botId }, { at: botId });
  assert.equal(outgoing.length, before + 1);
  await event("/help", { self_id: 99887 }, { at: botId });
  assert.equal(outgoing.length, before + 1);
  let rateLimited = false;
  for (let offset = 0; offset < 600 && !rateLimited; offset += 30) {
    const statuses = await Promise.all(Array.from({ length: 30 }, async () => {
      const body = '{"post_type":"meta_event"}';
      const signature = "sha1=" + createHmac("sha1", token).update(body).digest("hex");
      const response = await fetch(origin + "/onebot/event", {
        method: "POST", headers: { "Content-Type": "application/json", "X-Signature": signature }, body
      });
      await response.json();
      return response.status;
    }));
    rateLimited = statuses.includes(429);
  }
  assert.ok(rateLimited, "ordinary traffic should reach its rate limit");
  await event("/help", { self_id: botId }, { at: botId });
  assert.equal(outgoing.length, before + 2);
  await api("/rooms/0", "PUT", { settings: {} });
  assert.equal((await api("/rooms/0", "PUT", { settings: rooms[0].settings, expectedRoom: {
    ...rooms[0], ...rooms[0].settings
  } })).status, 409);
  assert.equal(configStore.loadConfig().rooms[0].settings.adminModeEnabled, undefined);

  await verifyStandaloneRestart(rooms[0]);
  await verifyStandaloneRestart(rooms[0], null, true);
  await verifyStandaloneRestart(rooms[0], "combined");
}

async function verifyRuntimeSavePreservesAdminSettings(room) {
  let finishLogin;
  let loginStarted;
  const started = new Promise(resolve => { loginStarted = resolve; });
  const login = new Promise(resolve => { finishLogin = resolve; });
  const handler = createEventHandler({
    getLoginInfo() { loginStarted(); return login; },
    sendGroupMsg: async () => ({ message_id: 70002 })
  }, configStore.loadConfig, null, configStore.saveConfig);
  const event = handler.handle({
    post_type: "message", message_type: "group", user_id: 67890, group_id: room.groupId, message_id: 70001,
    message: [{ type: "at", data: { qq: 10001 } }, { type: "text", data: { text: " 今日早餐！" } }]
  });
  await started;
  const old = configStore.loadConfig();
  const allowed = { ...old.rooms[0].settings, adminQQs: "12345" };
  configStore.saveConfig({ ...old, adminRebootEnabled: false, rooms: [
    { ...old.rooms[0], settings: allowed }, ...old.rooms.slice(1)
  ] }, { strict: true });
  finishLogin({ user_id: 10001 });
  await event;
  const saved = JSON.parse(fs.readFileSync(configStore.CONFIG_PATH, "utf8"));
  assert.equal(saved.adminRebootEnabled, false);
  assert.equal(saved.rooms[0].settings.adminQQs, "12345");
  assert.ok(saved.runtime.todayMeals[String(room.groupId)]["早餐"]);
}

async function eventually(predicate) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error("Timed out waiting for the replacement Bot");
}

async function verifyStandaloneRestart(room, dockerRole, foreground = false) {
  const restartData = path.join(data, dockerRole || (foreground ? "foreground" : "standalone"));
  fs.mkdirSync(restartData);
  fs.writeFileSync(path.join(restartData, "config.json"), JSON.stringify({
    ...configStore.DEFAULT_CONFIG, enabled: false, rooms: [room]
  }));
  const pidFile = path.join(restartData, "pids.txt");
  const preload = path.join(restartData, "startup.cjs");
  const dotEnv = path.join(restartData, ".env");
  const appDotEnv = path.join(__dirname, "..", ".env");
  const newToken = token + "-rotated";
  const dashboardPassword = "synthetic-dashboard-login-" + process.pid;
  const updateToken = "synthetic-update-token-for-docker-mode";
  fs.writeFileSync(dotEnv, "ONEBOT_EVENT_TOKEN=" + token + "\n");
  fs.writeFileSync(preload, [
    'const fs = require("node:fs");',
    'const read = fs.readFileSync;',
    'fs.readFileSync = (file, ...options) => read(file === ' + JSON.stringify(appDotEnv) + ' ? ' +
      JSON.stringify(dotEnv) + ' : file, ...options);',
    'if (!process.argv[1].endsWith("start-bot.js")) fs.appendFileSync(' + JSON.stringify(pidFile) +
      ', process.pid + ' + JSON.stringify("\n") + ');'
  ].join("\n"));
  const pids = () => fs.existsSync(pidFile) ? fs.readFileSync(pidFile, "utf8").trim().split("\n").map(Number) : [];

  const messages = [];
  const napcat = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url === "/send_group_msg") messages.push(JSON.parse(Buffer.concat(chunks)).message[0].data.text);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ retcode: 0, data: { user_id: 10001 } }));
  });
  const portProbe = http.createServer().listen(0, "127.0.0.1");
  napcat.listen(0, "127.0.0.1");
  await Promise.all([once(napcat, "listening"), once(portProbe, "listening")]);
  const port = portProbe.address().port;
  await new Promise(resolve => portProbe.close(resolve));

  const origin = "http://127.0.0.1:" + port;
  const environment = {
    ...process.env, STREAM_ROBOT_DATA_DIR: restartData, STREAM_ROBOT_MANAGED: "0",
    STREAM_ROBOT_UPDATE_MODE: dockerRole ? "image" : "", STREAM_ROBOT_SERVICE: dockerRole || "",
    STREAM_ROBOT_WEBUI_PASSWORD: dashboardPassword,
    STREAM_ROBOT_UPDATE_ADMIN_TOKEN: updateToken,
    WEB_HOST: dockerRole ? "0.0.0.0" : "127.0.0.1", WEB_PORT: String(port),
    NAPCAT_HTTP_URL: "http://127.0.0.1:" + napcat.address().port, NAPCAT_TOKEN: token
  };
  delete environment.ONEBOT_EVENT_TOKEN;
  const children = [];
  let childOutput = "";
  function startBot() {
    const entry = foreground ? path.join("scripts", "start-bot.js") : path.join("src", "index.js");
    const child = spawn(process.execPath, ["--require", preload, path.join(__dirname, "..", entry)], {
      env: environment, stdio: ["ignore", "pipe", "pipe"]
    });
    children.push(child);
    child.stdout.on("data", chunk => { childOutput += chunk; });
    child.stderr.on("data", chunk => { childOutput += chunk; });
    return child;
  }
  const child = startBot();
  async function isOnline() {
    try { return (await fetch(origin + "/onebot/event", { signal: AbortSignal.timeout(500) })).ok; }
    catch (_) { return false; }
  }
  async function send(command, key, messageId, expectedStatus = 200) {
    const body = JSON.stringify({
      time: Math.floor(Date.now() / 1000), post_type: "message", message_type: "group",
      user_id: 12345, self_id: 10001, group_id: room.groupId, message_id: messageId,
      message: [{ type: "at", data: { qq: 10001 } }, { type: "text", data: { text: command } }]
    });
    const signature = "sha1=" + createHmac("sha1", key).update(body).digest("hex");
    const response = await fetch(origin + "/onebot/event", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Signature": signature }, body
    });
    assert.equal(response.status, expectedStatus);
    await response.json();
  }
  try {
    await eventually(isOnline);
    if (dockerRole) {
      const auth = "Basic " + Buffer.from("admin:" + dashboardPassword).toString("base64");
      const login = await fetch(origin + "/api/config");
      assert.equal(login.status, 401);
      await login.text();
      const authenticatedConfig = await fetch(origin + "/api/config", { headers: { Authorization: auth } });
      assert.equal(authenticatedConfig.status, 200);
      assert.equal((await authenticatedConfig.json()).rooms[0].groupId, room.groupId);
      const bearer = { Authorization: "Bearer " + updateToken };
      const imageStatus = await fetch(origin + "/api/update/status", { headers: bearer });
      assert.equal(imageStatus.status, 200);
      assert.equal((await imageStatus.json()).mode, "image");
      const protectedConfig = await fetch(origin + "/api/config", { headers: bearer });
      assert.equal(protectedConfig.status, 401);
      await protectedConfig.text();
      const unsigned = await fetch(origin + "/onebot/event", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: '{"post_type":"meta_event"}'
      });
      assert.equal(unsigned.status, 403);
      await unsigned.json();
    }
    fs.writeFileSync(dotEnv, "ONEBOT_EVENT_TOKEN=" + newToken + "\n");
    await send("/reboot", token, 40001);
    if (dockerRole) {
      await eventually(() => child.exitCode === 0);
      assert.deepEqual(pids(), [child.pid], "the container supervisor owns relaunching the Bot");
      startBot();
    }
    await eventually(async () => child.exitCode === (foreground ? null : 0) && pids().length === 2 && await isOnline());
    assert.notEqual(pids()[0], pids()[1]);
    assert.match(messages[0], /即将重新启动/);
    const logAfterRestart = createBotLog(path.join(restartData, "admin", "log"));
    assert.match(logAfterRestart.page("Notification", 1, "/show log"), /Bot 正在退出/);
    await send("/help", token, 40002, 403);
    await send("/help", newToken, 40003);
    await eventually(() => messages.length > 1);
    assert.equal(messages.length, 2);
    assert.match(messages[1], /Bot 管理员指令/);
  } catch (error) {
    error.message += "\nOriginal exit: " + child.exitCode + ", startup PIDs: " + pids().join(", ") + "\n" + childOutput;
    throw error;
  } finally {
    for (const active of children) {
      if (active.exitCode === null && active.signalCode === null) active.kill();
    }
    const replacementPid = pids()[1];
    if (!dockerRole && Number.isSafeInteger(replacementPid)) {
      try { process.kill(replacementPid); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    await new Promise(resolve => napcat.close(resolve));
    for (const active of children) {
      if (!active.stdout.destroyed) await once(active, "close");
    }
  }
}

main().then(() => console.log("QQ 管理员指令测试通过")).catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(data, { recursive: true, force: true });
  process.exit(process.exitCode || 0);
}).catch(error => { console.error(error); process.exit(1); });
