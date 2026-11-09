"use strict";

const assert = require("assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawnSync } = require("child_process");

// Every fixture and credential in this test is synthetic and isolated.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sr-danmu-ai-config-"));
process.env.STREAM_ROBOT_DATA_DIR = dataDir;
const config = require("../src/config");
const bili = require("../src/bilibili");
bili.getRoomInfo = async roomId => ({ roomId: String(roomId), uid: "42", uname: "测试主播" });
bili.getRoomInfoByUid = async uid => ({ roomId: "4200", uid: String(uid), uname: "测试主播" });
bili.getMasterInfo = async () => ({ uname: "测试主播", face: "" });
const { createWebApp } = require("../src/web");
const contextFields = [
  ["danmuAiContextWindowSec", 300, 30, 1800],
  ["danmuAiContextMaxMessages", 40, 8, 100],
  ["danmuAiMemoryTtlSec", 1800, 60, 3600],
  ["danmuAiHistoryRounds", 8, 0, 12]
];
const globalContext = { danmuAiContextWindowSec: 600, danmuAiContextMaxMessages: 80, danmuAiMemoryTtlSec: 3600, danmuAiHistoryRounds: 0 };
const roomContext = { danmuAiContextWindowSec: 30, danmuAiContextMaxMessages: 8, danmuAiMemoryTtlSec: 60, danmuAiHistoryRounds: 12 };

async function listen(server) {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return "http://127.0.0.1:" + server.address().port;
}
async function close(server) {
  if (server.closeAllConnections) server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}

async function main() {
  const initial = config.loadConfig();
  assert.equal(initial.danmuAiEnabled, false);
  assert.equal(initial.danmuAiTriggerMode, "all");
  assert.deepEqual(initial.danmuAiTriggerKeywords, ["问问小助手"]);
  assert.equal(initial.danmuAiCooldownSec, 15);
  assert.equal(initial.danmuAiUserCooldownSec, 60);
  assert.equal(initial.danmuAiMaxReplyLength, 20);
  assert.equal(initial.danmuAiProviderConfig, null);
  for (const [key, fallback, min, max] of contextFields) {
    assert.equal(initial[key], fallback, "old configurations receive context defaults");
    assert(config.DANMU_AI_SETTING_KEYS.includes(key));
    for (const value of [null, String(fallback), min - 1, max + 1, min + 0.5, Infinity]) {
      assert.equal(config.sanitizeDanmuAiSettings({ [key]: value })[key], fallback);
      assert.equal(config.sanitizeSettings({ [key]: value })[key], undefined, "bad room overrides fall back to the global value");
    }
    for (const value of [min, max]) {
      assert.equal(config.sanitizeDanmuAiSettings({ [key]: value })[key], value);
      assert.equal(config.sanitizeSettings({ [key]: value })[key], value);
    }
  }
  assert.equal(config.sanitizeSettings({ danmuAiTriggerMode: "ALL" }).danmuAiTriggerMode, "keyword");
  assert.deepEqual(config.sanitizeDanmuAiKeywords([" hi ", "hi", "", 23, "你好"]), ["hi", "你好"]);
  const invalid = config.sanitizeDanmuAiSettings({ danmuAiEnabled: "true", danmuAiTriggerMode: "ALL", danmuAiCooldownSec: 0, danmuAiUserCooldownSec: Infinity, danmuAiMaxReplyLength: 200 });
  assert.equal(invalid.danmuAiEnabled, false);
  assert.equal(invalid.danmuAiTriggerMode, "keyword");
  assert.equal(invalid.danmuAiCooldownSec, 15);
  assert.equal(invalid.danmuAiUserCooldownSec, 60);
  assert.equal(invalid.danmuAiMaxReplyLength, 20);

  initial.aiProviderConfig = config.sanitizeAiProviderConfig({ provider: "custom", model: "global-qq", baseUrl: "http://127.0.0.1:1/v1", apiKey: "synthetic-global-key-secret" });
  initial.rooms = [{ uid: "42", roomId: "4200", groupId: 21001, settings: { aiProviderConfig: config.sanitizeAiProviderConfig({ provider: "deepseek", model: "room-qq", apiKey: "synthetic-qq-room-key-secret" }) } }];
  config.saveConfig(initial);
  assert.equal(config.resolveDanmuAiProviderConfig(initial.rooms[0], initial).model, "global-qq", "直播间不能借用 QQ 群的独立模型");

  const states = [{ roomId: "4200", state: "listening", contextMessages: 9, memoryMessages: 2, viewerConversations: 1 }];
  const web = http.createServer(createWebApp({}, { danmuAi: { status: () => states } }).app);
  const emptyWeb = http.createServer(createWebApp({}).app);
  const origin = await listen(web);
  const emptyOrigin = await listen(emptyWeb);
  async function api(method, endpoint, body, status = 200) {
    const response = await fetch(origin + "/api" + endpoint, {
      method, headers: { "Content-Type": "application/json", Origin: origin },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const raw = await response.text();
    assert.equal(response.status, status, raw);
    for (const secret of ["synthetic-global-key-secret", "synthetic-qq-room-key-secret", "synthetic-live-key-secret", "synthetic-room-key-secret", "synthetic-live-token-secret", "synthetic-room-token-secret"]) {
      assert.ok(!raw.includes(secret), "公开 API 不得返回完整密钥");
    }
    return JSON.parse(raw);
  }
  try {
    assert.deepEqual(await api("GET", "/danmu-ai/status"), { rooms: states });
    assert.deepEqual(await (await fetch(emptyOrigin + "/api/danmu-ai/status")).json(), { rooms: [] });
    const rejected = await fetch(origin + "/api/config", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ danmuAiEnabled: true }) });
    assert.equal(rejected.status, 403, "既有 CSRF 校验必须覆盖新增配置");
    const publicDefaults = await api("GET", "/config");
    for (const [key, fallback] of contextFields) assert.equal(publicDefaults[key], fallback);
    // Batch valid limits so this real HTTP test also stays within the normal API rate limit.
    for (const position of [2, 3]) {
      const limits = Object.fromEntries(contextFields.map(field => [field[0], field[position]]));
      const globals = (await api("POST", "/config", limits)).config;
      const roomSettings = (await api("PUT", "/rooms/0", { settings: limits })).rooms[0].settings;
      for (const [key, value] of Object.entries(limits)) {
        assert.equal(globals[key], value);
        assert.equal(roomSettings[key], value);
      }
    }
    for (const [index, [key, , min, max]] of contextFields.entries()) {
      const value = [min - 1, max + 1, null, String(min)][index];
      await api("POST", "/config", { [key]: value }, 400);
      await api("PUT", "/rooms/0", { settings: { [key]: value } }, 400);
      await api("POST", "/rooms", { uid: "42", roomId: "4200", groupId: 21003, settings: { [key]: value } }, 400);
    }
    await api("POST", "/config", globalContext);
    const saved = await api("POST", "/config", {
      danmuAiEnabled: true, danmuAiTriggerMode: "keyword", danmuAiTriggerKeywords: [" 问问小助手 ", "问问小助手", "助手"],
      danmuAiRolePrompt: "俏皮但礼貌", danmuAiCooldownSec: 5, danmuAiUserCooldownSec: 3600, danmuAiMaxReplyLength: 100,
      danmuAiProviderConfig: { provider: "custom", model: "global-live", baseUrl: "http://127.0.0.1:2/v1", apiKey: "synthetic-live-key-secret", token: "synthetic-live-token-secret" }
    });
    assert.equal(saved.config.danmuAiEnabled, true);
    assert.equal(saved.config.danmuAiProviderConfig.apiKeyConfigured, true);
    assert.deepEqual(saved.config.danmuAiTriggerKeywords, ["问问小助手", "助手"]);
    for (const [key] of contextFields) assert.equal(saved.config[key], globalContext[key], "unrelated saves retain context configuration");
    assert.equal(config.resolveDanmuAiProviderConfig(initial.rooms[0], config.loadConfig()).model, "global-live");
    await api("POST", "/config", { danmuAiProviderConfig: { apiKey: "", token: "" } });
    let publicConfig = await api("GET", "/config");
    await api("POST", "/config", { danmuAiProviderConfig: publicConfig.danmuAiProviderConfig });
    assert.equal(config.loadConfig().danmuAiProviderConfig.apiKey, "synthetic-live-key-secret");
    assert.equal(config.loadConfig().danmuAiProviderConfig.token, "synthetic-live-token-secret");

    await api("PUT", "/rooms/0", { settings: { danmuAiEnabled: false, danmuAiTriggerMode: "all", danmuAiProviderConfig: { provider: "custom", model: "room-live", apiKey: "synthetic-room-key-secret", token: "synthetic-room-token-secret" } } });
    assert.equal(config.resolveDanmuAiProviderConfig(config.loadConfig().rooms[0], config.loadConfig()).model, "room-live");
    await api("PUT", "/rooms/0", { settings: { danmuAiEnabled: false, danmuAiProviderConfig: { apiKey: "", token: "" } } });
    publicConfig = await api("GET", "/config");
    await api("PUT", "/rooms/0", { settings: publicConfig.rooms[0].settings });
    await api("POST", "/config", { rooms: publicConfig.rooms });
    assert.equal(config.loadConfig().rooms[0].settings.danmuAiProviderConfig.apiKey, "synthetic-room-key-secret");
    assert.equal(config.loadConfig().rooms[0].settings.danmuAiProviderConfig.token, "synthetic-room-token-secret");
    const room = config.loadConfig().rooms[0];
    assert.equal(config.roomSetting(room, "danmuAiEnabled", config.loadConfig()), false);
    assert.equal(config.roomSetting(room, "danmuAiCooldownSec", config.loadConfig()), 5);
    for (const [key] of contextFields) assert.equal(config.roomSetting(room, key, config.loadConfig()), globalContext[key]);

    for (const value of [{ danmuAiTriggerMode: "ALL" }, { danmuAiEnabled: "true" }, { danmuAiCooldownSec: 4 }, { danmuAiUserCooldownSec: 3601 }, { danmuAiMaxReplyLength: 0 }, { danmuAiMaxReplyLength: 1.2 }, { danmuAiTriggerKeywords: "助手" }, { danmuAiProviderConfig: [] }, { danmuAiProviderConfig: { provider: "bogus" } }, { danmuAiProviderConfig: { baseUrl: "http://example.com/v1" } }]) {
      await api("POST", "/config", value, 400);
      await api("PUT", "/rooms/0", { settings: value }, 400);
    }
    assert.equal(config.loadConfig().danmuAiTriggerMode, "keyword");
    assert.equal(config.loadConfig().danmuAiCooldownSec, 5);
    await api("POST", "/config", { danmuAiProviderConfig: { clearApiKey: true, clearToken: true } });
    assert.equal(config.loadConfig().danmuAiProviderConfig.apiKey, "");
    assert.equal(config.loadConfig().danmuAiProviderConfig.token, "");
    await api("PUT", "/rooms/0", { settings: { danmuAiProviderConfig: { clearApiKey: true, clearToken: true } } });
    assert.equal(config.loadConfig().rooms[0].settings.danmuAiProviderConfig.apiKey, "");
    assert.equal(config.loadConfig().rooms[0].settings.danmuAiProviderConfig.token, "");
    await api("PUT", "/rooms/0", { settings: { danmuAiProviderConfig: null } });
    assert.equal(config.loadConfig().rooms[0].settings.danmuAiProviderConfig, undefined);
    await api("POST", "/config", { danmuAiProviderConfig: null, danmuAiTriggerKeywords: [] });
    assert.equal(config.loadConfig().danmuAiProviderConfig, null);
    assert.equal(config.resolveDanmuAiProviderConfig(config.loadConfig().rooms[0], config.loadConfig()).model, "global-qq");
    await api("POST", "/rooms", { uid: "42", roomId: "4200", groupId: 21002, settings: { danmuAiEnabled: true, danmuAiTriggerMode: "keyword" } });
    assert.equal(config.loadConfig().rooms[1].settings.danmuAiEnabled, true);
    await api("PUT", "/rooms/1", { settings: { danmuAiProviderConfig: { provider: "deepseek", model: "new-provider" } } });
    assert.equal(config.loadConfig().rooms[1].settings.danmuAiProviderConfig.apiKey, "");
    await api("PUT", "/rooms/1", { settings: Object.assign({}, config.loadConfig().rooms[1].settings, roomContext) });
    const publicContext = await api("GET", "/config");
    for (const [key] of contextFields) {
      assert.equal(publicContext[key], globalContext[key]);
      assert.equal(publicContext.rooms[1].settings[key], roomContext[key]);
      assert.equal(config.roomSetting(config.loadConfig().rooms[1], key, config.loadConfig()), roomContext[key]);
    }

    // Verify the real disk load path adds safe defaults and retains independent connections.
    const reload = spawnSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(require('./src/config').loadConfig()))"], { cwd: path.join(__dirname, ".."), env: process.env, encoding: "utf8" });
    assert.equal(reload.status, 0, reload.stderr);
    const reloaded = JSON.parse(reload.stdout);
    assert.equal(reloaded.danmuAiEnabled, true);
    assert.deepEqual(reloaded.danmuAiTriggerKeywords, []);
    assert.equal(reloaded.danmuAiProviderConfig, null);
    assert.equal(reloaded.rooms[1].settings.danmuAiProviderConfig.model, "new-provider");
    assert.equal(reloaded.aiProviderConfig.apiKey, "synthetic-global-key-secret");
    for (const [key] of contextFields) {
      assert.equal(reloaded[key], globalContext[key]);
      assert.equal(reloaded.rooms[1].settings[key], roomContext[key]);
    }
    console.log("danmu-ai-config tests passed");
  } finally {
    await close(web);
    await close(emptyWeb);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

main().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
