"use strict";
const assert = require("assert");
const path = require("path");
const { createLocalOcr } = require("../src/local-ocr");
const { createModerator, validateModerationSettings } = require("../src/moderation");
const configStore = require("../src/config");
const image = "data:image/png;base64,aGVsbG8=";
const fixture = path.join(__dirname, "fixtures", "ocr-worker.js");

async function main() {
  const worker = createLocalOcr({ python: process.execPath, args: [fixture], startupTimeoutMs: 3000 });
  try {
    const results = await Promise.all(Array.from({ length: 8 }, () => worker.recognize(image)));
    assert.ok(results.every(result => result.texts[0].text === "测试文字"));
    await assert.rejects(worker.recognize("https://example.com/image"), /图片输入无效/);
    await assert.rejects(worker.recognize("data:image/png;base64," + "A".repeat(12 * 1024 * 1024)), /图片输入无效/);
  } finally { worker.close(); }
  await assert.rejects(worker.recognize(image), /已停止/);

  const restartArgs = [fixture, "hang"];
  const restart = createLocalOcr({ python: process.execPath, args: restartArgs, timeoutMs: 100, startupTimeoutMs: 3000, retryDelayMs: 0 });
  try {
    await assert.rejects(restart.recognize(image), /识别超时/);
    restartArgs[1] = "normal";
    assert.strictEqual((await restart.recognize(image)).texts[0].text, "测试文字", "超时后新请求重新启动进程");
  } finally { restart.close(); }

  for (const [mode, reason] of [["fatal", /启动失败/], ["startup-hang", /启动超时/], ["hang", /识别超时/], ["crash", /进程退出/], ["invalid", /格式无效/], ["error", /无法识别/], ["oversized", /超过限制/]]) {
    const instance = createLocalOcr({ python: process.execPath, args: [fixture, mode], timeoutMs: 100, startupTimeoutMs: mode === "startup-hang" ? 100 : 3000 });
    try { await assert.rejects(instance.recognize(image), reason); } finally { instance.close(); }
  }
  const missing = createLocalOcr({ python: "no-such-python-executable" });
  try { await assert.rejects(missing.recognize(image), /Python 不可用/); await assert.rejects(missing.recognize(image), /暂不可用/); } finally { missing.close(); }
  const saturated = createLocalOcr({ python: process.execPath, args: [fixture, "hang"], timeoutMs: 100, startupTimeoutMs: 3000 });
  const requests = Array.from({ length: 43 }, () => saturated.recognize(image));
  const settled = await Promise.allSettled(requests);
  saturated.close();
  assert.ok(settled.every(result => result.status === "rejected"));
  assert.strictEqual(settled.filter(result => /队列已满/.test(result.reason.message)).length, 3);

  // 行置信度而非平均置信度决定是否兜底。可信屏蔽词优先撤回。
  let texts = [], aiCount = 0, deleteCount = 0, aiFail = false;
  const client = {
    ocrImage: () => { throw new Error("NapCat OCR must never be called"); },
    deleteMessage: async () => { deleteCount++; }, sendGroupMsg: async () => {}
  };
  const ai = async () => { aiCount++; if (aiFail) throw new Error("AI unavailable"); return { text: "屏蔽词", description: "" }; };
  const moderator = createModerator(client, ai, async () => ({ texts }));
  const payload = { group_id: 21001, user_id: 12345, message_id: 1, message: [{ type: "image", data: { url: "https://gchat.qpic.cn/test" } }] };
  const settings = { moderationEnabled: true, moderationOcrEnabled: true, moderationBlockedWords: ["屏蔽词"], moderationOcrMinConfidence: 0.8, moderationWarningCooldownSec: 0 };
  texts = [{ text: "屏蔽词", confidence: 0.95 }, { text: "其他", confidence: 0.3 }];
  assert.strictEqual(await moderator.check(payload, settings), true);
  assert.strictEqual(aiCount, 0);
  texts = [{ text: "正常内容", confidence: 0.95 }];
  assert.strictEqual(await moderator.check(payload, settings), false);
  assert.strictEqual(aiCount, 0);
  for (const unreliable of [[], [{ text: "正常内容", confidence: 0.2 }], [{ text: "正常内容", confidence: 0.99 }, { text: "模糊行", confidence: 0.7 }], [{ text: "", confidence: 0.99 }], [{ text: "正常", confidence: NaN }]]) {
    texts = unreliable;
    const before = aiCount;
    assert.strictEqual(await moderator.check(payload, settings), true);
    assert.strictEqual(aiCount, before + 1);
  }
  texts = [{ text: "屏蔽词", confidence: 0.79 }];
  const before = aiCount;
  settings.moderationAiFallbackEnabled = false;
  assert.strictEqual(await moderator.check(payload, settings), false);
  assert.strictEqual(aiCount, before);
  settings.moderationOcrMinConfidence = 0.75;
  assert.strictEqual(await moderator.check(payload, settings), true);
  settings.moderationAiFallbackEnabled = true; texts = []; aiFail = true;
  const deletesBefore = deleteCount;
  assert.strictEqual(await moderator.check(payload, settings), false);
  assert.strictEqual(deleteCount, deletesBefore);

  // 警告冷却不能吞掉 AI 判断及实际撤回的完成日志。
  const logs = [], originalWarn = console.warn, originalLog = console.log;
  let recalled = 0, warned = 0;
  const cooldownModerator = createModerator({
    deleteMessage: async () => { recalled++; }, sendGroupMsg: async () => { warned++; }
  }, async () => ({ text: "屏蔽词", description: "海报" }), async () => ({ texts: [] }));
  try {
    console.warn = console.log = message => { logs.push(String(message)); };
    for (const messageId of [900, 901]) {
      assert.strictEqual(await cooldownModerator.check({ ...payload, message_id: messageId }, { ...settings, moderationWarningCooldownSec: 10 }), true);
      assert.ok(logs.some(line => line.includes("消息 " + messageId + "：AI 兜底识别完成")));
      assert.ok(logs.some(line => line.includes("消息 " + messageId + "：图片内容命中词库，已撤回")));
    }
    assert.strictEqual(recalled, 2);
    assert.strictEqual(warned, 1);
  } finally { console.warn = originalWarn; console.log = originalLog; }
  assert.strictEqual(validateModerationSettings({ moderationOcrMinConfidence: 0.8 }), "");
  for (const value of [-1, 1.1, "0.8", NaN]) assert.ok(validateModerationSettings({ moderationOcrMinConfidence: value }));
  assert.deepStrictEqual(configStore.sanitizeSettings({ moderationOcrMinConfidence: 0.7 }), { moderationOcrMinConfidence: 0.7 });
  console.log("local-ocr tests passed");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
