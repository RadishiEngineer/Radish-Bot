"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { createHmac } = require("node:crypto");
const { spawnSync } = require("child_process");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sr-moderation-"));
process.env.STREAM_ROBOT_DATA_DIR = dataDir;
const configStore = require("../src/config");
const { DEFAULT_MODERATION_WARNING, sanitizeBlockedWords, safeImageUrl } = require("../src/moderation");
const { createEventHandler } = require("../src/events");
const { createWebApp } = require("../src/web");
const { NapCatClient } = require("../src/napcat");
const imageUrl = "https://multimedia.nt.qq.com.cn/download"; // 故意无效的近似域名
const qqImage = "https://multimedia.nt.qq.com/download?appid=1407&fileid=test";

async function eventually(check) {
  for (var i = 0; i < 150; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail("群管理事件未完成");
}

async function main() {
  assert.deepStrictEqual(sanitizeBlockedWords(" ABC \nＡＢＣ\n\n屏蔽词\nconstructor\n__proto__"), ["ABC", "屏蔽词", "constructor", "__proto__"]);
  for (var url of [imageUrl, "http://127.0.0.1/x", "https://gchat.qpic.cn.evil.example/x", "https://gchat.qpic.cn@evil.example/x", "file:///C:/private", "base64://abc", "https://gchat.qpic.cn:1234/x", "https://gchat.qpic.cn/\nsecret"]) {
    assert.strictEqual(safeImageUrl(url), "");
  }
  assert.strictEqual(safeImageUrl(qqImage), qqImage);
  assert.strictEqual(safeImageUrl("http://gchat.qpic.cn/a"), "http://gchat.qpic.cn/a");
  const prototype = Object.create(NapCatClient.prototype);
  prototype._request = async (action, params) => ({ action, params });
  assert.deepStrictEqual(await prototype.deleteMessage("-123"), { action: "delete_msg", params: { message_id: -123 } });
  assert.deepStrictEqual(await prototype.ocrImage(qqImage), { action: "ocr_image", params: { image: qqImage } });
  for (var invalidId of [undefined, "abc", "9007199254740993", {}, 1.2]) await assert.rejects(prototype.deleteMessage(invalidId), /无效/);
  await assert.rejects(prototype.ocrImage("file:///C:/private"), /无效/);
  assert.strictEqual(configStore.DEFAULT_CONFIG.moderationEnabled, false);
  assert.deepStrictEqual(configStore.sanitizeSettings({ moderationBlockedWords: [], moderationEnabled: false }), { moderationEnabled: false, moderationBlockedWords: [] });

  var config = JSON.parse(JSON.stringify(configStore.DEFAULT_CONFIG));
  config.rooms = [21001, 21002].map(groupId => ({ uid: "42", groupId, settings: {} }));
  config.moderationEnabled = true;
  config.moderationAiFallbackEnabled = false;
  config.moderationBlockedWords = ["屏蔽词", "ABC"];
  config.moderationWarningCooldownSec = 0;
  var sent = [], deleted = [], ocr = [], failRecall = false, failSend = false, failOcr = false, ocrResult = "屏蔽词";
  var releaseSend, releaseOcr, ocrStarted;
  var client = {
    getLoginInfo: async () => ({ user_id: 10001 }),
    deleteMessage: async id => { deleted.push(id); if (failRecall) throw new Error("权限不足"); },
    ocrImage: async image => {
      ocr.push(image);
      if (ocrStarted) ocrStarted();
      if (releaseOcr) await new Promise(resolve => { releaseOcr = resolve; });
      if (failOcr) throw new Error("不支持 OCR");
      return { texts: [{ text: ocrResult, confidence: 0.99 }] };
    },
    sendGroupMsg: async (groupId, segments) => {
      sent.push({ groupId, segments });
      if (segments.some(seg => seg.type === "text" && seg.data.text === "慢回复")) await new Promise(resolve => { releaseSend = resolve; });
      if (failSend) throw new Error("发送失败");
    }
  };
  require("../src/local-ocr").recognizeModerationImage = async image => client.ocrImage(image);
  var nextId = 1;
  function event(text, extra = {}) {
    return Object.assign({ post_type: "message", message_type: "group", group_id: 21001, user_id: 12345, message_id: nextId++, message: [{ type: "text", data: { text } }] }, extra);
  }
  const handler = createEventHandler(client, () => config);
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  await handler.handle(event("正常消息"));
  assert.strictEqual(deleted.length, 0);
  const blocked = event("这里有屏蔽词");
  await handler.handle(blocked);
  assert.deepStrictEqual(deleted, [blocked.message_id]);
  assert.strictEqual(sent[0].segments[0].type, "at");
  assert.strictEqual(sent[0].segments[0].data.qq, "12345");
  assert.ok(sent[0].segments[1].data.text.includes("已撤回"));
  assert.ok(!sent[0].segments.some(seg => seg.type === "reply"));
  await handler.handle(blocked);
  assert.strictEqual(deleted.length, 1, "重复事件只处理一次");
  await handler.handle(event("Ａ \u200bＢ Ｃ"));
  assert.strictEqual(deleted.length, 2, "规范化匹配全半角、空格和零宽字符");
  await handler.handle(event("", { message: [{ type: "text", data: { text: "屏蔽" } }, { type: "text", data: { text: "词" } }] }));
  assert.strictEqual(deleted.length, 3, "合并文本消息段检测");
  assert.strictEqual(sent.length, 1, "同群密集违规只发送一次即时警告");
  await handler.handle(event("屏蔽词", { user_id: 10001 }));
  await handler.handle(event("屏蔽词", { group_id: 29999 }));
  await handler.handle(event("屏蔽词", { message_type: "private" }));
  assert.strictEqual(deleted.length, 3, "跳过 bot 自己、未配置群和私聊");

  config.rooms[0].settings = { moderationEnabled: false };
  await handler.handle(event("屏蔽词"));
  assert.strictEqual(deleted.length, 3);
  config.rooms[0].settings = { moderationBlockedWords: [] };
  await handler.handle(event("屏蔽词"));
  assert.strictEqual(deleted.length, 3, "空数组覆盖全局词库");
  config.moderationEnabled = false;
  config.rooms[0].settings = { moderationEnabled: true, moderationBlockedWords: ["对象专用词"], moderationWarningTemplate: "{{source}} / {{result}} / {{userId}} / {{groupId}}" };
  await handler.handle(event("屏蔽词"));
  clock += 31_000;
  await handler.handle(event("对象专用词"));
  assert.strictEqual(deleted.length, 4, "单群可独立开启并覆盖词库");
  assert.ok(sent.at(-1).segments[1].data.text.includes("文字消息 / 已撤回 / 12345 / 21001"));
  assert.ok(sent.at(-1).segments[1].data.text.includes("另有 2 条警告已合并"));
  config.moderationEnabled = true;
  config.rooms[0].settings = {};

  clock += 31_000;
  await handler.handle(event("", { message: [{ type: "image", data: { url: qqImage } }] }));
  assert.strictEqual(deleted.length, 5);
  assert.ok(sent.at(-1).segments[1].data.text.includes("图片中的文字"));
  assert.deepStrictEqual(ocr, [qqImage]);
  config.rooms[0].settings = { moderationOcrEnabled: false };
  await handler.handle(event("", { message: [{ type: "image", data: { url: qqImage } }] }));
  assert.strictEqual(ocr.length, 1);
  config.rooms[0].settings = {};
  await handler.handle(event("屏蔽词", { message: [{ type: "text", data: { text: "屏蔽词" } }, { type: "image", data: { url: qqImage } }] }));
  assert.strictEqual(deleted.length, 6);
  assert.strictEqual(ocr.length, 1, "文字命中无须等待 OCR");
  const beforeInvalid = deleted.length;
  failOcr = true;
  await handler.handle(event("", { message: [{ type: "image", data: { url: qqImage } }] }));
  failOcr = false;
  await handler.handle(event("", { message: [{ type: "image", data: { file: "file:///C:/private" } }] }));
  ocrResult = "正常文字";
  const beforeMulti = ocr.length;
  await handler.handle(event("", { message: [{ type: "image", data: { url: qqImage } }, { type: "image", data: { url: qqImage } }] }));
  assert.strictEqual(ocr.length, beforeMulti + 1, "同消息重复图片只识别一次");
  assert.strictEqual(deleted.length, beforeInvalid, "识别失败、非法地址和正常图片不撤回");
  ocrResult = "屏蔽词";
  failRecall = true;
  config.moderationWarningTemplate = "请遵守群规";
  clock += 31_000;
  await handler.handle(event("屏蔽词"));
  assert.ok(sent.at(-1).segments[1].data.text.includes("撤回失败"));
  assert.ok(!sent.at(-1).segments[1].data.text.includes("已撤回"));
  failRecall = false;
  config.moderationWarningTemplate = DEFAULT_MODERATION_WARNING;
  config.moderationWarningCooldownSec = 60;
  clock += 31_000;
  const beforeCooldown = sent.length, recallsBefore = deleted.length;
  await handler.handle(event("屏蔽词", { user_id: 55555 }));
  await handler.handle(event("屏蔽词", { user_id: 55555 }));
  await handler.handle(event("屏蔽词", { user_id: 55555, group_id: 21002 }));
  assert.strictEqual(sent.length, beforeCooldown + 2, "冷却按群和成员隔离");
  assert.strictEqual(deleted.length, recallsBefore + 3, "警告冷却不阻止继续撤回");
  failSend = true;
  clock += 31_000;
  await handler.handle(event("屏蔽词", { user_id: 66666 }));
  failSend = false;
  const beforeRetry = sent.length;
  await handler.handle(event("屏蔽词", { user_id: 66666 }));
  assert.strictEqual(sent.length, beforeRetry, "警告发送结果不明时保持群级及成员冷却");

  // 正常回复被外部调用阻塞时，群管理仍优先处理；满 AI 队列也不能漏掉文字检测。
  config.aiEnabled = true;
  config.aiCooldownSec = 0;
  config.aiRules = [{ match: "exact", keywords: ["等一下"], replies: ["慢回复"] }];
  const slow = handler.handle(event("等一下", { message: [{ type: "at", data: { qq: "10001" } }, { type: "text", data: { text: "等一下" } }] }));
  await eventually(() => releaseSend);
  var pending = Array.from({ length: 22 }, () => handler.handle(event("正常消息")));
  var beforeBusy = deleted.length;
  await handler.handle(event("屏蔽词", { user_id: 77777, message: [{ type: "at", data: { qq: "10001" } }, { type: "text", data: { text: "屏蔽词" } }] }));
  assert.strictEqual(deleted.length, beforeBusy + 1, "AI 队列阻塞不延误撤回");
  releaseSend();
  await Promise.all([slow, ...pending]);
  config.aiEnabled = false;
  config.moderationWarningCooldownSec = 0;
  releaseOcr = true;
  var imageStarted = new Promise(resolve => { ocrStarted = resolve; });
  const slowImage = handler.handle(event("", { message: [{ type: "image", data: { url: qqImage } }] }));
  await imageStarted;
  await eventually(() => typeof releaseOcr === "function");
  beforeBusy = deleted.length;
  await handler.handle(event("屏蔽词"));
  assert.strictEqual(deleted.length, beforeBusy + 1, "慢 OCR 不阻塞其它文字撤回");
  const finishOcr = releaseOcr; releaseOcr = null; ocrStarted = null; finishOcr();
  await slowImage;

  // 通过真实 HTTP 事件入口验证认证、完整文本和图片地址白名单。
  Date.now = realNow;
  configStore.saveConfig(config);
  const apiToken = "moderation-api-test-token", eventToken = "moderation-event-test-token";
  const server = http.createServer(createWebApp(client, { eventToken }).app);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  async function api(method, endpoint, body) {
    return fetch(origin + "/api" + endpoint, { method, headers: { "Content-Type": "application/json", "X-API-Token": apiToken, Origin: origin }, body: body === undefined ? undefined : JSON.stringify(body) });
  }
  async function postEvent(body, authenticated = true) {
    const raw = JSON.stringify(body);
    const signature = "sha1=" + createHmac("sha1", eventToken).update(raw).digest("hex");
    return fetch(origin + "/onebot/event", { method: "POST", headers: { "Content-Type": "application/json",
      ...(authenticated ? { "X-Signature": signature } : {}) }, body: raw });
  }
  try {
    let response = await api("POST", "/config", { moderationBlockedWords: "测试词\nＴＥＳＴ\nTEST", moderationWarningCooldownSec: 0, moderationAiFallbackEnabled: true, moderationOcrMinConfidence: 0.85 });
    assert.strictEqual(response.status, 200);
    const savedConfig = (await response.json()).config;
    assert.deepStrictEqual(savedConfig.moderationBlockedWords, ["测试词", "ＴＥＳＴ"]);
    assert.strictEqual(savedConfig.moderationAiFallbackEnabled, true);
    assert.strictEqual(savedConfig.moderationOcrMinConfidence, 0.85);
    assert.strictEqual(configStore.loadConfig().moderationOcrMinConfidence, 0.85);
    assert.deepStrictEqual((await (await api("GET", "/config")).json()).moderationBlockedWords, ["测试词", "ＴＥＳＴ"]);
    for (var invalid of [{ moderationOcrMinConfidence: -0.1 }, { moderationOcrMinConfidence: 1.1 }, { moderationOcrMinConfidence: "0.8" }, { moderationBlockedWords: [42] }, { moderationBlockedWords: ["字".repeat(81)] }, { moderationBlockedWords: Array.from({ length: 501 }, (_, i) => "词" + i) }, { moderationWarningTemplate: "" }, { moderationWarningCooldownSec: -1 }, { moderationEnabled: "true" }]) {
      assert.strictEqual((await api("POST", "/config", invalid)).status, 400);
      assert.strictEqual((await api("PUT", "/rooms/0", { settings: invalid })).status, 400);
    }
    assert.deepStrictEqual(configStore.loadConfig().moderationBlockedWords, ["测试词", "ＴＥＳＴ"], "非法配置不覆盖已存设置");
    assert.strictEqual((await api("POST", "/config", { rooms: [{ uid: "42", groupId: 21001, settings: { moderationBlockedWords: [3] } }] })).status, 400);
    assert.strictEqual((await api("PUT", "/rooms/0", { settings: { moderationBlockedWords: [], moderationEnabled: false, moderationAiFallbackEnabled: false } })).status, 200);
    assert.deepStrictEqual(configStore.loadConfig().rooms[0].settings.moderationBlockedWords, []);
    assert.strictEqual(configStore.loadConfig().rooms[0].settings.moderationAiFallbackEnabled, false);
    assert.strictEqual((await api("PUT", "/rooms/0", { settings: {} })).status, 200);
    const restart = spawnSync(process.execPath, ["-e", "const c=require('./src/config').loadConfig();process.stdout.write(JSON.stringify([c.moderationEnabled,c.moderationOcrEnabled,c.moderationBlockedWords,c.moderationWarningCooldownSec,c.rooms[0].settings]))"], { cwd: path.join(__dirname, ".."), env: process.env, encoding: "utf8" });
    assert.strictEqual(restart.status, 0, restart.stderr);
    assert.deepStrictEqual(JSON.parse(restart.stdout), [true, true, ["测试词", "ＴＥＳＴ"], 0, {}]);
    var incoming = event("正常消息", { message: [{ type: "image", data: { url: qqImage, file: "file:///C:/private" } }] });
    ocrResult = "测试词";
    const beforeHttpRecall = deleted.length;
    assert.strictEqual((await postEvent(incoming, false)).status, 403);
    assert.strictEqual(deleted.length, beforeHttpRecall);
    assert.strictEqual((await postEvent(incoming)).status, 200);
    await eventually(() => deleted.length === beforeHttpRecall + 1);
    assert.strictEqual(ocr.at(-1), qqImage, "图片 URL 通过清洗后仍可识别");
    await postEvent(incoming);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.strictEqual(deleted.length, beforeHttpRecall + 1);
    incoming = event("x".repeat(3000) + "测试词");
    await postEvent(incoming);
    await eventually(() => deleted.length === beforeHttpRecall + 2);
    incoming = event("", { message: [...Array.from({ length: 105 }, () => ({ type: "text", data: { text: "正常" } })), { type: "text", data: { text: "测试词" } }] });
    await postEvent(incoming);
    await eventually(() => deleted.length === beforeHttpRecall + 3);
    const beforeUnsafe = ocr.length;
    await postEvent(event("", { message: [{ type: "image", data: { url: "http://127.0.0.1/admin", file: "file:///C:/private" } }] }));
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.strictEqual(ocr.length, beforeUnsafe, "非法图片资源不能交给 OCR");
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  console.log("moderation tests passed");
}

main().then(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  process.exit(0);
}).catch(error => { console.error(error); process.exit(1); });
