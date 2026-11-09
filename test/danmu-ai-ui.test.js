"use strict";

const assert = require("assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const source = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
function section(start, end) {
  const first = source.indexOf(start), last = source.indexOf(end, first);
  assert(first >= 0 && last > first, "exercise actual WebUI functions: " + start);
  return source.slice(first, last);
}
class Element {
  constructor(tag) { this.tag = tag; this.value = ""; this.children = []; this.listeners = {}; this.classList = { add() {} }; }
  get options() { return this.children; }
  appendChild(child) { this.children.push(child); }
  addEventListener(type, listener) { this.listeners[type] = listener; }
  change(value) { this.value = value; this.listeners.change(); }
}
const elements = new Map();
const document = {
  getElementById(id) {
    if (!elements.has(id)) elements.set(id, new Element("input"));
    return elements.get(id);
  },
  createElement(tag) { return new Element(tag); },
  querySelectorAll() { return []; }
};
for (const provider of ["cloudflare", "openai", "deepseek", "custom"]) {
  const option = new Element("option"); option.value = option.textContent = provider;
  document.getElementById("select-ai-provider").appendChild(option);
}
const requests = [], toasts = [];
let status = { rooms: [] };
const context = vm.createContext({
  document, currentConfig: {}, globalDanmuAiProviderEditor: null,
  showToast(message) { toasts.push(message); },
  renderRooms() {}, returnToRooms() {}, refreshRoomStatuses() {},
  api: async (url, method, body) => {
    requests.push({ url, method, body });
    if (url === "/api/danmu-ai/status") return status;
    return { ok: true, config: JSON.parse(JSON.stringify(body)), rooms: [] };
  }
});
vm.runInContext(section("var DANMU_AI_DEFAULTS =", "var roomEditSaving ="), context);
vm.runInContext(section("var AI_PROVIDER_BASE_URLS =", "function moveDefaultTemplatesIntoSettings()"), context);
vm.runInContext(section("function createRoomAiProviderEditor(settings)", "function setPersonalSectionEnabled("), context);
vm.runInContext(section("// ===== 直播间 AI 回复 =====", "// ===== AI托管 ====="), context);
vm.runInContext(section("async function saveRoomSettings(", "async function syncRoomSettingsWithGlobal("), context);
function controls(editor) {
  const found = {};
  function visit(node) { if (node.id) found[node.id] = node; node.children.forEach(visit); }
  visit(editor.element);
  return found;
}
const read = id => document.getElementById(id);
const json = value => JSON.parse(JSON.stringify(value));
const contextControls = [
  ["input-danmu-ai-context-window", "danmuAiContextWindowSec", 300, 30, 1800],
  ["input-danmu-ai-context-messages", "danmuAiContextMaxMessages", 40, 8, 100],
  ["input-danmu-ai-memory-ttl", "danmuAiMemoryTtlSec", 1800, 60, 3600],
  ["input-danmu-ai-history-rounds", "danmuAiHistoryRounds", 8, 0, 12]
];

async function main() {
  context.renderDanmuAiSettings({});
  assert.equal(read("toggle-danmu-ai-enabled").checked, false);
  assert.equal(read("select-danmu-ai-trigger-mode").value, "all", "free chat needs no trigger word");
  assert.equal(read("input-danmu-ai-keywords").disabled, true);
  assert.equal(read("danmu-ai-keywords-group").hidden, true);
  assert.equal(read("input-danmu-ai-cooldown").value, 15);
  assert.equal(read("input-danmu-ai-user-cooldown").value, 60);
  assert.equal(read("input-danmu-ai-max-length").value, 20);
  assert.equal(read("input-danmu-ai-role-prompt").value, "", "style is optional");
  for (const [id, , fallback] of contextControls) assert.equal(read(id).value, fallback);
  assert.equal(requests.length, 0, "rendering must not enable the feature or send messages");

  read("toggle-danmu-ai-enabled").checked = true;
  await context.saveDanmuAiSettings();
  const saved = requests.find(item => item.method === "POST");
  assert.equal(saved.url, "/api/config");
  assert.equal(saved.body.danmuAiEnabled, true);
  assert.equal(saved.body.danmuAiTriggerMode, "all");
  assert.equal(saved.body.danmuAiProviderConfig, null, "follow the global model by default");
  for (const [, key, fallback] of contextControls) assert.equal(saved.body[key], fallback);
  assert(!Object.keys(saved.body).some(key => key.startsWith("ai")), "live chat save does not change QQ AI");
  assert.equal(read("btn-save-danmu-ai").disabled, false);
  const before = requests.length;
  read("input-danmu-ai-cooldown").value = 4;
  await context.saveDanmuAiSettings();
  assert.equal(requests.length, before, "bad cooldown is rejected before any request");
  assert(toasts.at(-1).includes("5 到 3600"));
  assert.deepEqual(json(context.collectDanmuAiKeywords(" 小助手 \n\n小助手\n 机器人 ")), ["小助手", "机器人"]);
  assert.deepEqual(json(context.collectDanmuAiKeywords("")), []);
  assert.throws(() => context.collectDanmuAiKeywords("长".repeat(81)), /80/);
  assert.throws(() => context.validateDanmuAiNumber("danmuAiMaxReplyLength", 20.5), /整数/);
  read("input-danmu-ai-cooldown").value = 15;
  for (const [id, key, fallback, min, max] of contextControls) {
    for (const value of [min - 1, max + 1, min + 0.5, ""]) {
      const count = requests.length;
      read(id).value = value;
      await context.saveDanmuAiSettings();
      assert.equal(requests.length, count, "invalid context setting is rejected before saving " + key);
      assert(toasts.at(-1).includes("整数"));
    }
    read(id).value = fallback;
    assert.equal(context.validateDanmuAiNumber(key, String(min)), min);
    assert.equal(context.validateDanmuAiNumber(key, String(max)), max);
  }
  context.renderDanmuAiSettings({ danmuAiHistoryRounds: 0 });
  assert.equal(read("input-danmu-ai-history-rounds").value, 0, "render preserves disabled viewer conversations");
  await context.saveDanmuAiSettings();
  assert.equal(requests.filter(item => item.method === "POST").at(-1).body.danmuAiHistoryRounds, 0);

  const provider = { provider: "custom", model: "test-model", baseUrl: "http://localhost:11434/v1", apiKeyConfigured: true };
  const editor = context.createRoomAiProviderEditor({ danmuAiProviderConfig: provider }, {
    configKey: "danmuAiProviderConfig", idPrefix: "test-danmu-", followLabel: "跟随直播间默认模型"
  });
  const fields = controls(editor);
  assert.equal(fields["test-danmu-apiKey"].value, "");
  assert(fields["test-danmu-apiKey"].placeholder.includes("已配置"));
  assert.equal(editor.collect().apiKey, undefined, "blank secret retains the saved value");
  fields["test-danmu-clearApiKey"].checked = true;
  assert.equal(editor.collect().clearApiKey, true);
  fields["test-danmu-provider"].change("deepseek");
  assert.equal(fields["test-danmu-apiKey"].value, "");
  assert.equal(fields["test-danmu-clearApiKey"].checked, false);
  fields["test-danmu-mode"].change("global");
  assert.equal(editor.collect(), null);

  await context.saveRoomSettings(0, [
    { field: { key: "danmuAiEnabled", type: "bool" }, ctl: { checked: true } },
    { field: { key: "danmuAiRolePrompt", type: "textarea" }, ctl: { value: "" } },
    { field: { key: "danmuAiTriggerMode", type: "danmuTriggerMode" }, ctl: { value: "all" } },
    { field: { key: "danmuAiTriggerKeywords", type: "danmuKeywords" }, ctl: { value: "" } },
    { field: { key: "danmuAiMaxReplyLength", type: "number" }, ctl: { value: "20" } },
    ...contextControls.map(([, key, , min]) => ({ field: { key, type: "number" }, ctl: { value: String(min) } })),
    { field: { key: "danmuAiProviderConfig", type: "aiProviderConfig" }, ctl: editor }
  ]);
  const roomSave = requests.find(item => item.url === "/api/rooms/0");
  assert.deepEqual(json(roomSave.body.settings), { danmuAiEnabled: true, danmuAiRolePrompt: "", danmuAiTriggerMode: "all", danmuAiTriggerKeywords: [], danmuAiMaxReplyLength: 20, danmuAiContextWindowSec: 30, danmuAiContextMaxMessages: 8, danmuAiMemoryTtlSec: 60, danmuAiHistoryRounds: 0 });
  for (const [, key, , min] of contextControls) {
    const count = requests.length;
    await context.saveRoomSettings(0, [{ field: { key, type: "number" }, ctl: { value: String(min - 1) } }]);
    assert.equal(requests.length, count, "room save also rejects invalid context settings " + key);
  }
  status = { rooms: [{ roomId: 123, state: "waiting-login", sentCount: 0 }, { roomId: 456, state: "blocked", sentCount: 3, lastError: "发送受限", contextMessages: 0, memoryMessages: 2, viewerConversations: 1, memory: "private-memory-must-not-render" }] };
  await context.refreshDanmuAiStatus();
  assert(read("danmu-ai-status").textContent.includes("等待 B站登录"));
  assert(read("danmu-ai-status").textContent.includes("已发送 3 条"));
  assert(read("danmu-ai-status").textContent.includes("发送受限"));
  assert(read("danmu-ai-status").textContent.includes("最近上下文 0 条"));
  assert(read("danmu-ai-status").textContent.includes("较早聊天片段 2 条"));
  assert(read("danmu-ai-status").textContent.includes("观众对话 1 组"));
  assert(!read("danmu-ai-status").textContent.includes("private-memory-must-not-render"), "status only shows memory counts");
  assert(!requests.some(item => /send|test-send/.test(item.url)), "UI checks never send live messages");
  assert(html.includes('id="danmu-ai-title"'), "global live chat settings are reachable in basic settings");
  assert(html.includes('value="all">自由闲聊（无需触发词）'));
  for (const [id, key, fallback, min, max] of contextControls) {
    const input = html.match(new RegExp('<input id="' + id + '"[^>]+>'));
    assert(input, "context control is reachable in the global form " + key);
    assert(input[0].includes('min="' + min + '"') && input[0].includes('max="' + max + '"') && input[0].includes('value="' + fallback + '"'));
  }
  console.log("danmu-ai-ui tests passed (free chat, independent models, bounded context, zero history, room validation, count-only status)");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
