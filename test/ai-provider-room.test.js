"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const https = require("https");
const { EventEmitter } = require("events");
const { spawnSync } = require("child_process");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sr-room-ai-"));
process.env.STREAM_ROBOT_DATA_DIR = dataDir;
const config = require("../src/config");
const { createWebApp } = require("../src/web");
const { createEventHandler } = require("../src/events");
const { getAiReply, AI_FALLBACK_REPLY } = require("../src/ai");
const token = "room-ai-test-webui-token";

async function listen(server) {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return "http://127.0.0.1:" + server.address().port;
}
async function close(server) {
  if (server.closeAllConnections) server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}

async function main() {
  const calls = [], replies = [];
  const modelServer = http.createServer((req, res) => {
    let raw = "";
    req.on("data", chunk => { raw += chunk; });
    req.on("end", () => {
      const body = JSON.parse(raw);
      calls.push({ url: req.url, key: req.headers.authorization, body });
      res.writeHead(req.url.startsWith("/fail/") ? 503 : 200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "回复：" + body.model } }] }));
    });
  });
  const base = await listen(modelServer);
  const napcat = {
    getLoginInfo: () => Promise.resolve({ user_id: 10001 }),
    sendGroupMsg: (groupId, segments) => { replies.push({ groupId, segments }); return Promise.resolve(); }
  };
  config.saveConfig({
    rooms: [1, 2, 3].map(i => ({ uid: "42", roomId: "4200", groupId: 21000 + i, settings: {} })),
    aiEnabled: true, aiCooldownSec: 0, aiRules: [], aiStatusQueryEnabled: false,
    aiProviderConfig: { provider: "custom", baseUrl: base + "/global/v1", model: "global-model", apiKey: "global-key-secret" }
  });
  const web = http.createServer(createWebApp(napcat, { token, onebotEventToken: "room-ai-test-event-token" }).app);
  const origin = await listen(web);
  async function api(method, endpoint, body, status = 200) {
    const response = await fetch(origin + "/api" + endpoint, {
      method, headers: { "Content-Type": "application/json", "X-API-Token": token, Origin: origin },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const raw = await response.text();
    assert.strictEqual(response.status, status, raw);
    for (const secret of ["global-key-secret", "room-one-key-secret", "room-two-key-secret", "room-cf-token-secret"]) {
      assert.ok(!raw.includes(secret), "API 响应不得暴露密钥");
    }
    return JSON.parse(raw);
  }
  try {
    const p1 = { provider: "custom", baseUrl: base + "/one/v1", model: "model-one", apiKey: "room-one-key-secret" };
    const p2 = { provider: "deepseek", baseUrl: base + "/two/v1", model: "model-two", apiKey: "room-two-key-secret" };
    await api("PUT", "/rooms/0", { settings: { aiProviderConfig: p1, aiRolePrompt: "对象一角色" } });
    await api("PUT", "/rooms/1", { settings: { aiProviderConfig: p2 } });
    assert.strictEqual(config.loadConfig().aiProviderConfig.apiKey, "global-key-secret");
    const handler = createEventHandler(napcat, config.loadConfig);
    async function ask(groupId) {
      await handler.handle({ post_type: "message", message_type: "group", group_id: groupId,
        message: [{ type: "at", data: { qq: "10001" } }, { type: "text", data: { text: "你好呀" } }] });
    }
    await Promise.all([ask(21001), ask(21002), ask(21003)]);
    for (const [suffix, key, model] of [["one", p1.apiKey, p1.model], ["two", p2.apiKey, p2.model], ["global", "global-key-secret", "global-model"]]) {
      const call = calls.find(item => item.url === "/" + suffix + "/v1/chat/completions");
      assert.ok(call);
      assert.strictEqual(call.key, "Bearer " + key);
      assert.strictEqual(call.body.model, model);
      assert.strictEqual(call.body.thinking && call.body.thinking.type, suffix === "two" ? "disabled" : undefined);
    }
    assert.ok(calls.find(item => item.body.model === "model-one").body.messages[0].content.includes("对象一角色"));
    assert.strictEqual(replies.length, 3);

    // 密钥留空、掩码回传和批量配置回传均保留本对象的密钥。
    await api("PUT", "/rooms/0", { settings: { aiProviderConfig: { provider: "custom", apiKey: "" }, aiCooldownSec: 0 } });
    let publicConfig = await api("GET", "/config");
    assert.strictEqual(publicConfig.rooms[0].settings.aiProviderConfig.apiKeyConfigured, true);
    await api("PUT", "/rooms/0", { settings: publicConfig.rooms[0].settings });
    await api("POST", "/config", { rooms: publicConfig.rooms });
    assert.strictEqual(config.loadConfig().rooms[0].settings.aiProviderConfig.apiKey, p1.apiKey);
    assert.strictEqual(config.loadConfig().rooms[1].settings.aiProviderConfig.apiKey, p2.apiKey);
    const reloaded = spawnSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(require('./src/config').loadConfig().rooms))"], {
      cwd: path.join(__dirname, ".."), env: process.env, encoding: "utf8"
    });
    assert.strictEqual(reloaded.status, 0, reloaded.stderr);
    assert.strictEqual(JSON.parse(reloaded.stdout)[0].settings.aiProviderConfig.apiKey, p1.apiKey);

    // 无效配置不得落盘；独立连接失败只发送兜底，不能请求全局服务。
    await api("PUT", "/rooms/0", { settings: { aiProviderConfig: { provider: "invalid" } } }, 400);
    await api("PUT", "/rooms/0", { settings: { aiProviderConfig: { baseUrl: "http://example.com/v1" } } }, 400);
    assert.strictEqual(config.loadConfig().rooms[0].settings.aiProviderConfig.apiKey, p1.apiKey);
    await api("PUT", "/rooms/0", { settings: { aiProviderConfig: { baseUrl: base + "/fail/v1" } } });
    const beforeFailure = calls.length;
    await ask(21001);
    assert.strictEqual(calls.length, beforeFailure + 1);
    assert.strictEqual(replies.at(-1).segments.find(s => s.type === "text").data.text, AI_FALLBACK_REPLY);
    await api("PUT", "/rooms/0", { settings: { aiProviderConfig: { clearApiKey: true } } });
    assert.strictEqual(config.loadConfig().rooms[0].settings.aiProviderConfig.apiKey, "");
    await api("PUT", "/rooms/0", { settings: {} });
    assert.strictEqual(config.loadConfig().rooms[0].settings.aiProviderConfig, undefined);
    await ask(21001);
    assert.strictEqual(calls.at(-1).body.model, "global-model");

    // 切换服务商不继承之前服务商的凭据；Cloudflare 使用独立账号和 Token。
    await api("PUT", "/rooms/1", { settings: { aiProviderConfig: { provider: "cloudflare", accountId: "room-account", token: "room-cf-token-secret", model: "@cf/test/model" } } });
    const cf = config.loadConfig().rooms[1].settings.aiProviderConfig;
    assert.strictEqual(cf.apiKey, "");
    const originalRequest = https.request;
    const oldAccount = process.env.CLOUDFLARE_ACCOUNT_ID, oldToken = process.env.CLOUDFLARE_AI_TOKEN;
    process.env.CLOUDFLARE_ACCOUNT_ID = "environment-account";
    process.env.CLOUDFLARE_AI_TOKEN = "environment-token";
    const cfCalls = [];
    https.request = (options, callback) => {
      cfCalls.push(options);
      const req = new EventEmitter();
      req.write = () => {};
      req.destroy = () => {};
      req.end = () => {
        const res = new EventEmitter();
        res.statusCode = 200;
        res.setEncoding = () => {};
        callback(res);
        process.nextTick(() => { res.emit("data", JSON.stringify({ success: true, result: { response: "独立 CF 回复" } })); res.emit("end"); });
      };
      return req;
    };
    try {
      assert.strictEqual(await getAiReply("你好", { aiProviderConfig: cf }), "独立 CF 回复");
      assert.strictEqual(cfCalls[0].headers.Authorization, "Bearer room-cf-token-secret");
      assert.ok(cfCalls[0].path.includes("/accounts/room-account/ai/run/%40cf/test/model"));
      await assert.rejects(getAiReply("你好", { aiProviderConfig: { provider: "cloudflare" } }), /未配置/);
      assert.strictEqual(cfCalls.length, 1, "独立配置不能借用全局环境变量的凭据");
    } finally {
      https.request = originalRequest;
      if (oldAccount === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID; else process.env.CLOUDFLARE_ACCOUNT_ID = oldAccount;
      if (oldToken === undefined) delete process.env.CLOUDFLARE_AI_TOKEN; else process.env.CLOUDFLARE_AI_TOKEN = oldToken;
    }
    publicConfig = await api("GET", "/config");
    await api("PUT", "/rooms/1", { settings: publicConfig.rooms[1].settings });
    assert.strictEqual(config.loadConfig().rooms[1].settings.aiProviderConfig.token, "room-cf-token-secret");
    await api("PUT", "/rooms/1", { settings: { aiProviderConfig: { clearToken: true } } });
    assert.strictEqual(config.loadConfig().rooms[1].settings.aiProviderConfig.token, "");
    await api("DELETE", "/rooms/2");
    console.log("ai-provider-room tests passed");
  } finally {
    await close(web);
    await close(modelServer);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

// web.js 的缓存清理定时器会保持进程存活；服务关闭后显式退出。
main().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
