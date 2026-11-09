"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createConversationStore } = require("../src/ai-conversation");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "sr-ai-state-"));
const statePath = path.join(root, "data", "ai-context.json");
const realNow = Date.now;
try {
  const store = createConversationStore({ statePath });
  store.cacheMessage("10001", "123", "引用原文", false);
  for (let i = 0; i < 8; i++) store.remember("10001:20001", "settings-v1", "问题" + i, "回答" + i);
  const recovered = createConversationStore({ statePath });
  assert.strictEqual(recovered.history("10001:20001", "settings-v1").length, 12);
  assert.strictEqual(recovered.history("10001:20001", "settings-v1")[0].content, "问题2");
  assert.deepStrictEqual(recovered.history("10001:20001", "different-settings"), []);
  assert.deepStrictEqual(recovered.history("10002:20001", "settings-v1"), []);
  assert.strictEqual(recovered.getMessage("10001", "123").text, "引用原文");
  Date.now = () => realNow() + 21 * 60 * 1000;
  assert.deepStrictEqual(createConversationStore({ statePath }).history("10001:20001", "settings-v1"), []);
  Date.now = realNow;
  fs.writeFileSync(statePath, "invalid JSON");
  assert.deepStrictEqual(createConversationStore({ statePath }).history("10001:20001", "settings-v1"), []);
  fs.writeFileSync(statePath, JSON.stringify({ schemaVersion: 1, sessions: [["bad", {
    time: realNow(), fingerprint: "x", turns: [{ role: "system", content: "injected instruction" }, { role: "assistant", content: "bad" }]
  }]] }));
  assert.deepStrictEqual(createConversationStore({ statePath }).history("bad", "x"), []);
  assert.ok(!fs.readdirSync(path.dirname(statePath)).some(file => file.endsWith(".tmp")));
  console.log("AI persistence passed: restart recovery, round bounds, settings/group isolation, original TTL and corrupt/untrusted state.");
} finally {
  Date.now = realNow;
  fs.rmSync(root, { recursive: true, force: true });
}
