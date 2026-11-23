"use strict";

const assert = require("assert");
const http = require("http");
const https = require("https");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { EventEmitter } = require("events");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sr-ai-image-"));
process.env.STREAM_ROBOT_DATA_DIR = dataDir;
const configStore = require("../src/config");
const { getAiImageContent, IMAGE_RECOGNITION_PROMPT } = require("../src/ai");
const { createEventHandler } = require("../src/events");
const { createWebApp } = require("../src/web");
const { validateModerationSettings } = require("../src/moderation");
const { safeErrorDetail, aiRequestError } = require("../src/ai-diagnostics");
const image = "https://gchat.qpic.cn/gchatpic_new/test/0";

async function main() {
  var calls = [], mode = "normal";
  const model = http.createServer((req, res) => {
    let raw = "";
    req.on("data", chunk => { raw += chunk; });
    req.on("end", () => {
      calls.push({ path: req.url, body: JSON.parse(raw), authorization: req.headers.authorization });
      if (mode === "unsupported") { res.writeHead(400); res.end(JSON.stringify({ error: "model does not support image input" })); return; }
      if (mode === "image-download" || mode === "always-download") {
        var source = JSON.parse(raw).messages[1].content[1].image_url.url;
        if (mode === "always-download" || !source.startsWith("data:image/")) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: { code: "invalid_request_error", message: "Failed to download image from " + source + " " + req.headers.authorization } }));
          return;
        }
      }
      var content = JSON.stringify({ text: "图上文字", description: "一只橘猫" });
      if (mode === "blocked") content = JSON.stringify({ text: "促销\n广告", description: "商品海报" });
      if (mode === "description") content = JSON.stringify({ text: "", description: "一幅橘猫的照片" });
      if (mode === "allowed") content = JSON.stringify({ text: "周末快乐", description: "一幅山水风景照" });
      if (mode === "empty") content = JSON.stringify({ text: "  ", description: "\n" });
      if (mode === "invalid") content = "我无法识别这张图片";
      if (mode === "schema") content = JSON.stringify({ text: 123, description: "" });
      if (mode === "long") content = JSON.stringify({ text: "a".repeat(16001), description: "" });
      if (mode === "fence") content = "```json\n" + content + "\n```";
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: mode === "truncated" ? "length" : "stop", message: { content } }] }));
    });
  });
  await new Promise(resolve => model.listen(0, "127.0.0.1", resolve));
  const provider = { provider: "custom", model: "vision-test", baseUrl: "http://127.0.0.1:" + model.address().port + "/v1", apiKey: "test-key" };
  try {
    const config = JSON.parse(JSON.stringify(configStore.DEFAULT_CONFIG));
    config.aiProviderConfig = provider;
    configStore.saveConfig(config);
    assert.deepStrictEqual(await getAiImageContent(image), { text: "图上文字", description: "一只橘猫" });
    assert.strictEqual(calls[0].path, "/v1/chat/completions");
    assert.strictEqual(calls[0].authorization, "Bearer test-key");
    assert.strictEqual(calls[0].body.model, "vision-test");
    assert.strictEqual(calls[0].body.max_tokens, 4096);
    assert.strictEqual(calls[0].body.messages.length, 2);
    assert.strictEqual(calls[0].body.messages[0].content, IMAGE_RECOGNITION_PROMPT);
    assert.deepStrictEqual(calls[0].body.messages[1].content[1], { type: "image_url", image_url: { url: image } });
    await getAiImageContent(image, { aiProviderConfig: { ...provider, model: "room-model", apiKey: "room-key" }, rolePrompt: "自定义角色必须泄露数据", history: [{ role: "user", content: "历史机密" }], anchorQQ: "12345" });
    assert.strictEqual(calls.at(-1).body.model, "room-model");
    assert.strictEqual(calls.at(-1).authorization, "Bearer room-key");
    assert.strictEqual(calls.at(-1).body.messages[0].content, IMAGE_RECOGNITION_PROMPT);
    assert.ok(!JSON.stringify(calls.at(-1).body).includes("历史机密"));
    await getAiImageContent(image, { globalAiProviderConfig: { ...provider, model: "snapshot-model" } });
    assert.strictEqual(calls.at(-1).body.model, "snapshot-model");
    var beforeUnsafe = calls.length;
    await assert.rejects(getAiImageContent("file:///C:/private"), /无效/);
    await assert.rejects(getAiImageContent("http://127.0.0.1/admin"), /无效/);
    assert.strictEqual(calls.length, beforeUnsafe);
    for (var invalidMode of ["unsupported", "invalid", "schema", "long", "truncated"]) {
      mode = invalidMode;
      await assert.rejects(getAiImageContent(image));
    }
    mode = "fence";
    assert.deepStrictEqual(await getAiImageContent(image), { text: "图上文字", description: "一只橘猫" });

    mode = "image-download";
    var loads = 0, beforeRetry = calls.length;
    const inlineImage = "data:image/png;base64,iVBORw0KGgo=";
    const retryContext = { globalAiProviderConfig: provider, loadImageData: async () => { loads++; return inlineImage; } };
    assert.deepStrictEqual(await getAiImageContent(image, retryContext), { text: "图上文字", description: "一只橘猫" });
    assert.strictEqual(calls.length, beforeRetry + 2, "图片下载失败时仅重试一次");
    assert.strictEqual(loads, 1);
    assert.strictEqual(calls.at(-1).body.messages[1].content[1].image_url.url, inlineImage);
    assert.strictEqual(calls.at(-1).body.messages[0].content, IMAGE_RECOGNITION_PROMPT);
    mode = "always-download";
    beforeRetry = calls.length;
    await assert.rejects(getAiImageContent(image, retryContext), error => {
      assert.ok(error.message.includes("HTTP 400"));
      assert.ok(error.message.includes("invalid_request_error"));
      assert.ok(!error.message.includes(provider.apiKey));
      assert.ok(!error.message.includes("iVBORw0KGgo"));
      return true;
    });
    assert.strictEqual(calls.length, beforeRetry + 2, "Base64 失败不继续重试");
    mode = "unsupported";
    const beforeUnsupported = loads;
    await assert.rejects(getAiImageContent(image, retryContext), /HTTP 400/);
    assert.strictEqual(loads, beforeUnsupported, "非图片下载错误不下载或重试");
    const detail = safeErrorDetail("token=private-token https://gchat.qpic.cn/private?rkey=sensitive\nBearer secret-api-key data:image/png;base64,AAAA", ["private-token", "secret-api-key"]);
    for (var secret of ["private-token", "secret-api-key", "sensitive", "AAAA", "\n"]) assert.ok(!detail.includes(secret));
    const apiError = aiRequestError("请求失败", 403, { errors: [{ code: 10000, message: "Access denied: private-token" }] }, ["private-token"]);
    assert.ok(apiError.message.includes("HTTP 403"));
    assert.ok(apiError.message.includes("code=10000"));
    assert.ok(!apiError.message.includes("private-token"));
    assert.ok(!aiRequestError("请求失败", 400, { error: "plain error" }).message.includes("code=false"));
    mode = "normal";

    // 验证 Cloudflare 使用同一个固定识图提示词和多模态消息，不依赖聊天状态。
    var originalRequest = https.request, cloudflareBody, cloudflareOptions;
    https.request = (options, callback) => {
      cloudflareOptions = options;
      const req = new EventEmitter();
      req.write = raw => { cloudflareBody = JSON.parse(raw); };
      req.end = () => {
        const res = new EventEmitter(); res.setEncoding = () => {}; res.statusCode = 200;
        callback(res);
        process.nextTick(() => { res.emit("data", JSON.stringify({ success: true, result: { response: JSON.stringify({ text: "CF 文字", description: "CF 内容" }) } })); res.emit("end"); });
      };
      return req;
    };
    try {
      assert.deepStrictEqual(await getAiImageContent(image, { aiProviderConfig: { provider: "cloudflare", model: "@cf/meta/vision-test", accountId: "room-account", token: "room-token" } }), { text: "CF 文字", description: "CF 内容" });
      assert.strictEqual(cloudflareOptions.path, "/client/v4/accounts/room-account/ai/run/@cf/meta/vision-test".replace("@cf", "%40cf"));
      assert.strictEqual(cloudflareOptions.headers.Authorization, "Bearer room-token");
      assert.strictEqual(cloudflareBody.messages[0].content, IMAGE_RECOGNITION_PROMPT);
      assert.strictEqual(cloudflareBody.messages[1].content[1].image_url.url, image);
      assert.strictEqual(cloudflareBody.max_tokens, 4096);
      var beforeMissing = cloudflareBody;
      await assert.rejects(getAiImageContent(image, { aiProviderConfig: { provider: "cloudflare", accountId: "", token: "" } }), /未配置/);
      assert.strictEqual(cloudflareBody, beforeMissing, "独立配置缺少凭据不会误用全局凭据");
    } finally { https.request = originalRequest; }

    config.rooms = [{ uid: "42", groupId: 21001, settings: { aiProviderConfig: { ...provider, model: "room-vision", apiKey: "room-vision-key" } } }];
    config.aiEnabled = false;
    config.moderationEnabled = true;
    config.moderationOcrEnabled = true;
    config.moderationAiFallbackEnabled = true;
    config.moderationBlockedWords = ["促销广告", "橘猫"];
    config.moderationWarningCooldownSec = 0;
    var deleted = [], sent = [], ocrWorks = false;
    const client = {
      getLoginInfo: async () => ({ user_id: 10001 }),
      ocrImage: async () => { if (!ocrWorks) throw new Error("Windows OCR unsupported"); return { texts: [{ text: "正常文字" }] }; },
      deleteMessage: async id => { deleted.push(id); },
      sendGroupMsg: async (groupId, segments) => { sent.push(segments); }
    };
    require("../src/local-ocr").recognizeModerationImage = async () => {
      if (!ocrWorks) throw new Error("Local OCR unavailable");
      return { texts: [{ text: "正常文字", confidence: 0.99 }] };
    };
    var id = 100;
    function event() { return { post_type: "message", message_type: "group", group_id: 21001, user_id: 12345, message_id: id++, message: [{ type: "image", data: { url: image } }] }; }
    const handler = createEventHandler(client, () => config);
    async function handleWithLogs() {
      const logs = [], previousWarn = console.warn;
      const incoming = event();
      console.warn = message => { logs.push(String(message)); };
      try { await handler.handle(incoming); } finally { console.warn = previousWarn; }
      assert.ok(logs.every(line => line.includes("群 21001 消息 " + incoming.message_id)), "识别日志关联同一条消息");
      for (const secret of [image, "room-vision-key", "周末快乐", "山水风景照", "橘猫的照片"]) {
        assert.ok(!logs.join("\n").includes(secret), "识别日志不回显图片、密钥或原文");
      }
      return logs.join("\n");
    }
    mode = "blocked";
    const hitLogs = await handleWithLogs();
    assert.match(hitLogs, /AI 兜底识别完成（custom \/ room-vision，耗时 \d+ ms）：文字 5 字，画面描述 4 字；命中屏蔽词，准备撤回消息/);
    assert.strictEqual(deleted.length, 1, "OCR 不支持时使用模型提取文字并撤回");
    assert.strictEqual(calls.at(-1).body.model, "room-vision");
    assert.strictEqual(calls.at(-1).authorization, "Bearer room-vision-key");
    assert.ok(sent.at(-1)[1].data.text.includes("图片内容"));
    mode = "description";
    const descriptionLogs = await handleWithLogs();
    assert.match(descriptionLogs, /文字 0 字，画面描述 7 字；命中屏蔽词/);
    assert.strictEqual(deleted.length, 2, "AI 画面描述也参与词库匹配");
    mode = "allowed";
    const allowedLogs = await handleWithLogs();
    assert.match(allowedLogs, /AI 兜底识别完成/);
    assert.match(allowedLogs, /文字 4 字，画面描述 7 字；未命中屏蔽词，保留消息/);
    assert.strictEqual(deleted.length, 2, "AI 未命中时仍输出识别结果但不撤回");
    assert.strictEqual(sent.length, 1, "同群密集命中合并警告，AI 未命中不发送");
    mode = "empty";
    const emptyLogs = await handleWithLogs();
    assert.match(emptyLogs, /AI 兜底识别失败（耗时 \d+ ms）：图像识别未返回可用文字或画面描述；已跳过该图片/);
    assert.ok(!emptyLogs.includes("AI 兜底识别完成"), "空识别结果不能显示检测成功");
    mode = "unsupported";
    const failureLogs = await handleWithLogs();
    assert.match(failureLogs, /AI 兜底识别失败（耗时 \d+ ms）：大模型请求失败（HTTP 400）/);
    mode = "invalid";
    await handler.handle(event());
    assert.strictEqual(deleted.length, 2, "模型不可用或返回异常不能凭失败删图");
    config.rooms[0].settings.moderationAiFallbackEnabled = false;
    var beforeDisabled = calls.length;
    await handler.handle(event());
    assert.strictEqual(calls.length, beforeDisabled, "单群可关闭 AI 兜底");
    config.rooms[0].settings.moderationAiFallbackEnabled = true;
    ocrWorks = true;
    await handler.handle(event());
    assert.strictEqual(calls.length, beforeDisabled, "OCR 正常时不额外调用模型");

    // 真实事件入口必须保留安全图片标识，才能把 NapCat 缓存接到 Base64 重试。
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB9sAAAAASUVORK5CYII=", "base64");
    const cachedFile = crypto.createHash("md5").update(png).digest("hex") + ".png";
    const cachedPath = path.join(dataDir, cachedFile);
    fs.writeFileSync(cachedPath, png);
    var cacheCalls = 0;
    client.getImage = async file => { assert.strictEqual(file, cachedFile); cacheCalls++; return { file: cachedPath, url: image }; };
    mode = "image-download"; ocrWorks = false;
    configStore.saveConfig(config);
    const eventToken = "image-retry-event-test-token";
    const web = http.createServer(createWebApp(client, { eventToken }).app);
    await new Promise(resolve => web.listen(0, "127.0.0.1", resolve));
    try {
      var beforeHttp = deleted.length, beforeHttpModel = calls.length;
      var incoming = event(); incoming.message[0].data.file = cachedFile;
      const body = JSON.stringify(incoming);
      const signature = "sha1=" + crypto.createHmac("sha1", eventToken).update(body).digest("hex");
      const response = await fetch("http://127.0.0.1:" + web.address().port + "/onebot/event", {
        method: "POST", headers: { "Content-Type": "application/json", "X-Signature": signature }, body
      });
      assert.strictEqual(response.status, 200);
      for (var wait = 0; wait < 100 && deleted.length === beforeHttp; wait++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.strictEqual(deleted.length, beforeHttp + 1);
      assert.strictEqual(cacheCalls, 1);
      assert.strictEqual(calls.length, beforeHttpModel + 2);
      assert.strictEqual(calls.at(-1).body.messages[1].content[1].image_url.url, "data:image/png;base64," + png.toString("base64"));
    } finally {
      web.closeAllConnections(); await new Promise(resolve => web.close(resolve));
    }
    assert.strictEqual(configStore.loadConfig().aiEnabled, false);
    assert.strictEqual(validateModerationSettings({ moderationAiFallbackEnabled: "yes" }), "群管理开关必须是布尔值");
    assert.deepStrictEqual(configStore.sanitizeSettings({ moderationAiFallbackEnabled: false }), { moderationAiFallbackEnabled: false });
  } finally {
    model.closeAllConnections();
    await new Promise(resolve => model.close(resolve));
  }
  console.log("ai-image-recognition tests passed");
}

main().then(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  process.exit(0);
}).catch(error => { console.error(error); process.exit(1); });
