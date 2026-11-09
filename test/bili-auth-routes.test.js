"use strict";

// Real HTTP routing and isolated credential storage; no Bilibili or NapCat calls.
const assert = require("assert/strict");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sr-bili-auth-routes-"));
process.env.STREAM_ROBOT_DATA_DIR = dataDir;
const config = require("../src/config");
const COOKIE_SECRET = "synthetic-bili-session-secret";
const TOKEN_SECRET = "synthetic-bili-refresh-secret";
const PENDING_SECRET = "synthetic-old-refresh-secret";
const COOKIE = "SESSDATA=" + COOKIE_SECRET + "; bili_jct=synthetic-csrf; DedeUserID=12345";
const ROTATED_COOKIE = COOKIE.replace(COOKIE_SECRET, COOKIE_SECRET + "-new");

function seed() {
  const value = JSON.parse(JSON.stringify(config.DEFAULT_CONFIG));
  value.dynamicCookie = COOKIE;
  value.biliAuth = config.sanitizeBiliAuth({ refreshToken: TOKEN_SECRET, pendingConfirmToken: PENDING_SECRET,
    source: "manual", autoRefresh: true, state: "valid", account: { uid: "12345", name: "测试账号" } });
  config.saveConfig(value);
  return value;
}

function verifyConfigSaveFailures() {
  const initial = seed();
  const initialDisk = fs.readFileSync(config.CONFIG_PATH, "utf8");
  const write = fs.writeFileSync;
  const rename = fs.renameSync;
  const realSetTimeout = global.setTimeout;
  const realClearTimeout = global.clearTimeout;
  const scheduled = [];
  let failing = true;
  let renameFailing = false;
  fs.writeFileSync = function (file, ...args) {
    if (failing && [config.CONFIG_PATH, config.CONFIG_PATH + ".tmp"].includes(String(file))) {
      throw new Error("synthetic disk failure");
    }
    return write.call(this, file, ...args);
  };
  fs.renameSync = function (from, to) {
    if (renameFailing && String(to) === config.CONFIG_PATH) throw new Error("synthetic rename failure");
    return rename.call(this, from, to);
  };
  global.setTimeout = function (callback) {
    const timer = { callback, cleared: false, unref() {} };
    scheduled.push(timer);
    return timer;
  };
  global.clearTimeout = function (timer) { timer.cleared = true; };
  try {
    const rejected = Object.assign({}, initial, { dynamicCookie: "SESSDATA=not-persisted" });
    assert.throws(() => config.saveConfig(rejected, { strict: true }), /配置保存失败/);
    assert.equal(config.loadConfig(), initial, "Strict failure replaced the last persisted in-memory config");
    assert.equal(fs.readFileSync(config.CONFIG_PATH, "utf8"), initialDisk);
    assert.equal(scheduled.length, 0, "A failed credential commit scheduled an uncommitted retry");
    failing = false;
    renameFailing = true;
    assert.throws(() => config.saveConfig(rejected, { strict: true }), /配置保存失败/);
    assert.equal(fs.readFileSync(config.CONFIG_PATH, "utf8"), initialDisk,
      "A failed atomic credential replacement fell back to overwriting the active file");
    assert.equal(config.loadConfig(), initial);
    assert.equal(fs.existsSync(config.CONFIG_PATH + ".tmp"), false);
    assert.equal(scheduled.length, 0);
    renameFailing = false;
    failing = true;

    const first = Object.assign({}, initial, { messageTemplate: "first failed save" });
    const latest = Object.assign({}, initial, { messageTemplate: "latest failed save" });
    assert.equal(config.saveConfig(first), false);
    assert.equal(config.saveConfig(latest), false);
    assert.equal(scheduled.length, 1, "Concurrent failures should share one retry");
    failing = false;
    scheduled[0].callback();
    assert.equal(JSON.parse(fs.readFileSync(config.CONFIG_PATH, "utf8")).messageTemplate, "latest failed save",
      "A delayed retry overwrote the latest state using its old captured object");

    failing = true;
    assert.equal(config.saveConfig(first), false);
    assert.equal(scheduled.length, 2);
    failing = false;
    assert.equal(config.saveConfig(latest, { strict: true }), true);
    assert.equal(scheduled[1].cleared, true, "A successful save left a stale retry queued");
  } finally {
    fs.writeFileSync = write;
    fs.renameSync = rename;
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
  }
}

function verifyStaleCredentialSaves() {
  const stale = seed();
  config.saveConfig(Object.assign({}, stale, {
    dynamicCookie: ROTATED_COOKIE,
    biliAuth: Object.assign({}, stale.biliAuth, {
      refreshToken: TOKEN_SECRET + "-new", pendingConfirmToken: PENDING_SECRET + "-new"
    })
  }), { strict: true });
  stale.runtime.status = { "12345": { liveStatus: 1 } };
  config.saveConfig(stale);
  assert.equal(config.loadConfig().dynamicCookie, ROTATED_COOKIE,
    "Saving a tracked stale runtime snapshot restored the old Cookie");
  assert.equal(config.loadConfig().biliAuth.refreshToken, TOKEN_SECRET + "-new");
  assert.equal(config.loadConfig().biliAuth.pendingConfirmToken, PENDING_SECRET + "-new",
    "Saving an unrelated snapshot dropped pending refresh confirmation recovery");

  const beforeClear = config.loadConfig();
  config.saveConfig(Object.assign({}, beforeClear, {
    dynamicCookie: "", biliAuth: config.sanitizeBiliAuth()
  }), { strict: true });
  beforeClear.runtime.status = { "54321": { liveStatus: 0 } };
  config.saveConfig(beforeClear);
  assert.equal(config.loadConfig().dynamicCookie, "", "A stale save resurrected explicitly cleared credentials");
  assert.equal(config.loadConfig().biliAuth.refreshToken, "");
  assert.equal(config.loadConfig().biliAuth.pendingConfirmToken, "");
  const persisted = JSON.parse(fs.readFileSync(config.CONFIG_PATH, "utf8"));
  assert.equal(persisted.dynamicCookie, "");
  assert.equal(persisted.biliAuth.refreshToken, "");
}

const calls = [];
const lookups = new Map();
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function holdLookup(kind, value) {
  const gate = { entered: deferred(), release: deferred() };
  lookups.set(kind + ":" + value, gate);
  return gate;
}
async function lookup(kind, value) {
  const gate = lookups.get(kind + ":" + value);
  if (gate) {
    gate.entered.resolve();
    await gate.release.promise;
    lookups.delete(kind + ":" + value);
  }
  const uid = kind === "uid" ? String(value) : String(value).slice(0, -1);
  return { uid, roomId: uid + "0", uname: "主播 " + uid, liveStatus: 0, title: "测试直播间",
    cover: "", face: "", liveTime: "", url: "https://live.bilibili.com/" + uid + "0" };
}
async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Credential-race lookup did not start")), 5000);
    })]);
  } finally { clearTimeout(timer); }
}
function rotateCredentials() {
  const latest = config.loadConfig();
  config.saveConfig(Object.assign({}, latest, {
    dynamicCookie: ROTATED_COOKIE,
    biliAuth: Object.assign({}, latest.biliAuth, { refreshToken: TOKEN_SECRET + "-new" })
  }), { strict: true });
}
let failCheck = false;
let qrSucceeded = false;
const publicStatus = {
  cookieConfigured: true, refreshTokenConfigured: true, autoRefresh: true,
  source: "manual", account: { uid: "12345", name: "测试账号" }, state: "valid",
  message: "", lastCheckedAt: 0, lastRefreshAt: 0, updatedAt: 0, busy: false
};
function record(method, value) { calls.push({ method, value }); }
const manager = {
  getStatus() { record("getStatus"); return Object.assign({}, publicStatus, { cookie: COOKIE, refreshToken: TOKEN_SECRET }); },
  async importCredentials(value) { record("importCredentials", value); return Object.assign({}, publicStatus); },
  async check() {
    record("check");
    if (failCheck) throw new Error(COOKIE_SECRET + " " + TOKEN_SECRET);
    return Object.assign({}, publicStatus, { busy: true });
  },
  async refresh() { record("refresh"); return Object.assign({}, publicStatus); },
  async setAutoRefresh(value) { record("setAutoRefresh", value); return Object.assign({}, publicStatus); },
  async createQr() {
    record("createQr");
    return { id: "synthetic-qr-id", url: "https://passport.bilibili.com/h5-app/passport/login/scan?key=synthetic", expiresAt: Date.now() + 180000 };
  },
  async pollQr(id) {
    record("pollQr", id);
    return qrSucceeded ? { state: "success", status: Object.assign({}, publicStatus, { busy: true }) } : { state: "waiting" };
  },
  async cancelQr(id) { record("cancelQr", id); return { state: "cancelled" }; },
  noteConfigChange() { record("noteConfigChange"); },
  start() { assert.fail("Creating a WebUI must not start background auth requests"); },
  stop() {}
};

async function main() {
  verifyConfigSaveFailures();
  verifyStaleCredentialSaves();
  seed();
  const biliPath = require.resolve("../src/bilibili");
  const originalBili = require(biliPath);
  require.cache[biliPath].exports = Object.assign({}, originalBili, {
    getRoomInfo: roomId => lookup("room", roomId),
    getRoomInfoByUid: uid => lookup("uid", uid),
    getMasterInfo: async uid => ({ uname: "主播 " + uid, face: "" })
  });
  const { createWebApp } = require("../src/web");
  const server = http.createServer(createWebApp({}, { biliAuth: manager }).app);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  let requests = 0;
  async function request(method, endpoint, body, expectedStatus = 200, originHeader = origin) {
    assert.ok(++requests < 60, "Keep the route fixture below the API rate limit");
    const headers = { "Content-Type": "application/json" };
    if (originHeader !== null) headers.Origin = originHeader;
    const response = await fetch(origin + "/api" + endpoint, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body)
    });
    const raw = await response.text();
    assert.ok(![COOKIE_SECRET, TOKEN_SECRET, PENDING_SECRET].some(secret => raw.includes(secret)), "API response exposed a login secret");
    assert.equal(response.status, expectedStatus, raw);
    if (endpoint.startsWith("/bili-auth/")) {
      assert.match(response.headers.get("cache-control") || "", /no-store/, "Credential responses must not be cached");
    }
    return JSON.parse(raw);
  }
  try {
    let result = await request("GET", "/bili-auth/status");
    assert.equal(result.ok, true);
    assert.deepEqual(result.status, publicStatus);
    assert.deepEqual(calls.map(call => call.method), ["getStatus"], "Reading auth status performed a network action");

    result = await request("POST", "/bili-auth/import", { cookie: COOKIE, refreshToken: TOKEN_SECRET, autoRefresh: true });
    assert.equal(result.ok, true);
    assert.deepEqual(calls.find(call => call.method === "importCredentials").value,
      { cookie: COOKIE, refreshToken: TOKEN_SECRET, autoRefresh: true });
    result = await request("POST", "/bili-auth/check", {});
    assert.equal(result.status.busy, false, "An action response retained the manager's in-operation busy state");
    await request("POST", "/bili-auth/refresh", {});
    await request("POST", "/bili-auth/settings", { autoRefresh: false });
    assert.equal(calls.find(call => call.method === "setAutoRefresh").value, false);
    const beforeInvalidSettings = calls.length;
    result = await request("POST", "/bili-auth/settings", { autoRefresh: "false" }, 400);
    assert.equal(result.code, "INVALID_SETTINGS");
    assert.equal(calls.length, beforeInvalidSettings, "Invalid auto-refresh input reached the manager");

    result = await request("POST", "/bili-auth/qr", {});
    assert.equal(result.id, "synthetic-qr-id");
    assert.match(result.url, /^https:\/\/passport\.bilibili\.com\//);
    assert.ok(result.expiresAt > Date.now());
    result = await request("POST", "/bili-auth/qr/poll", { id: result.id });
    assert.equal(result.state, "waiting");
    assert.equal(calls.find(call => call.method === "pollQr").value, "synthetic-qr-id");
    qrSucceeded = true;
    result = await request("POST", "/bili-auth/qr/poll", { id: "synthetic-qr-id" });
    assert.equal(result.state, "success");
    assert.equal(result.status.busy, false, "Completed QR login left the browser in a busy state");
    await request("POST", "/bili-auth/qr/cancel", { id: "synthetic-qr-id" });
    assert.equal(calls.find(call => call.method === "cancelQr").value, "synthetic-qr-id");
    await request("POST", "/bili-auth/clear", {});
    const imports = calls.filter(call => call.method === "importCredentials");
    assert.equal(imports.at(-1).value.cookie, "");
    assert.equal(imports.at(-1).value.refreshToken, "");

    // All writes, including polling/cancellation, are protected before reaching the manager.
    for (const endpoint of ["import", "check", "refresh", "settings", "qr", "qr/poll", "qr/cancel", "clear"]) {
      const before = calls.length;
      await request("POST", "/bili-auth/" + endpoint, {}, 403, null);
      await request("POST", "/bili-auth/" + endpoint, {}, 403, "https://other.example");
      assert.equal(calls.length, before, "A rejected CSRF request reached the auth manager");
    }
    failCheck = true;
    await request("POST", "/bili-auth/check", {}, 502);
    failCheck = false;
    await request("GET", "/config");
    await request("POST", "/config", { dynamicIntervalSec: 65 });
    assert.equal(config.loadConfig().dynamicCookie, COOKIE, "An unrelated settings save discarded the login");
    assert.equal(config.loadConfig().biliAuth.refreshToken, TOKEN_SECRET);
    assert.equal(config.loadConfig().biliAuth.pendingConfirmToken, PENDING_SECRET);
    await request("POST", "/config", { dynamicCookie: COOKIE });
    assert.equal(config.loadConfig().biliAuth.refreshToken, TOKEN_SECRET,
      "Saving the same legacy Cookie must retain its matching refresh token");
    await request("POST", "/config", { dynamicCookie: "SESSDATA=synthetic-replacement" });
    assert.equal(config.loadConfig().biliAuth.refreshToken, "", "Legacy Cookie replacement kept a mismatched refresh token");
    assert.equal(config.loadConfig().biliAuth.pendingConfirmToken, "");
    assert.equal(config.loadConfig().biliAuth.account.uid, "", "Legacy Cookie replacement kept the old account identity");
    assert.equal(config.loadConfig().biliAuth.source, "legacy");
    assert.ok(calls.some(call => call.method === "noteConfigChange"), "Legacy Cookie replacement did not invalidate in-flight auth operations");
    seed();
    await request("POST", "/config", { clearDynamicCookie: true });
    assert.equal(config.loadConfig().dynamicCookie, "");
    assert.equal(config.loadConfig().biliAuth.refreshToken, "");
    assert.equal(config.loadConfig().biliAuth.pendingConfirmToken, "");
    const reloaded = spawnSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(require('./src/config').loadConfig()))"], {
      cwd: path.join(__dirname, ".."), env: process.env, encoding: "utf8"
    });
    assert.equal(reloaded.status, 0, reloaded.stderr);
    const persisted = JSON.parse(reloaded.stdout);
    assert.equal(persisted.dynamicCookie, "");
    assert.equal(persisted.biliAuth.refreshToken, "");
    assert.equal(persisted.biliAuth.pendingConfirmToken, "");

    // Auth commits replace the cache object. Long-running unrelated routes must
    // reload before saving, or they silently resurrect the old credential pair.
    seed();
    let gate = holdLookup("room", "7710");
    let pending = request("POST", "/rooms", { uid: "771", roomId: "7710", groupId: 21001, name: "并发新增" });
    await bounded(gate.entered.promise);
    rotateCredentials();
    gate.release.resolve();
    await pending;
    assert.equal(config.loadConfig().dynamicCookie, ROTATED_COOKIE, "Creating a room rolled back a newer Cookie");
    assert.equal(config.loadConfig().biliAuth.refreshToken, TOKEN_SECRET + "-new");
    assert.equal(config.loadConfig().rooms[0].uid, "771");

    const statusFixture = seed();
    statusFixture.rooms = [{ uid: "772", roomId: "", groupId: 21002, name: "房间号待补全", settings: {} }];
    config.saveConfig(statusFixture);
    gate = holdLookup("uid", "772");
    pending = request("GET", "/rooms/status");
    await bounded(gate.entered.promise);
    rotateCredentials();
    gate.release.resolve();
    await pending;
    assert.equal(config.loadConfig().dynamicCookie, ROTATED_COOKIE, "Resolving a room status rolled back a newer Cookie");
    assert.equal(config.loadConfig().biliAuth.refreshToken, TOKEN_SECRET + "-new");
    assert.equal(config.loadConfig().rooms[0].roomId, "7720");
    console.log("bili-auth-routes.test.js passed");
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

main().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
