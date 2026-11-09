"use strict";

const assert = require("assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const source = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
function section(start, end) {
  const first = source.indexOf(start), last = source.indexOf(end, first);
  assert(first >= 0 && last > first, "exercise actual WebUI functions");
  return source.slice(first, last);
}

// Minimal DOM boundary; run the actual global and per-room editor logic.
class Element {
  constructor(tag) {
    this.tag = tag;
    this.value = "";
    this.children = [];
    this.listeners = {};
    this.classList = { add() {} };
  }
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
const expected = {
  openai: "https://api.openai.com/v1",
  deepseek: "https://api.deepseek.com",
  qwen: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  zhipu: "https://open.bigmodel.cn/api/paas/v4",
  moonshot: "https://api.moonshot.cn/v1",
  openrouter: "https://openrouter.ai/api/v1"
};
const select = document.getElementById("select-ai-provider");
for (const provider of ["cloudflare", ...Object.keys(expected), "custom"]) {
  const option = new Element("option");
  option.value = option.textContent = provider;
  select.appendChild(option);
}
const requests = [];
const context = vm.createContext({
  document, currentConfig: {}, showToast() {},
  api: async (url, method, body) => {
    requests.push({ url, method, body });
    return { config: body };
  }
});
vm.runInContext(section("var AI_PROVIDER_BASE_URLS =", "function moveDefaultTemplatesIntoSettings()"), context);
vm.runInContext(section("function createRoomAiProviderEditor(", "function setPersonalSectionEnabled("), context);
const binding = source.match(/document\.getElementById\("select-ai-provider"\)\.addEventListener\("change", [^;]+;/);
assert(binding, "global provider change must be wired");
vm.runInContext(binding[0], context);

function room(settings) {
  const editor = context.createRoomAiProviderEditor(settings);
  const controls = {};
  function visit(element) {
    if (element.id) controls[element.id.replace("room-ai-", "")] = element;
    element.children.forEach(visit);
  }
  visit(editor.element);
  return { editor, controls };
}

async function main() {
  const url = document.getElementById("input-ai-base-url");
  for (const [provider, address] of Object.entries(expected)) {
    context.loadAiProviderFields({ provider, baseUrl: "  " });
    assert.equal(url.value, address, provider + " fills a blank config");
    context.loadAiProviderFields({ provider, baseUrl: "https://gateway.example/v1" });
    assert.equal(url.value, "https://gateway.example/v1", "keep saved override on load");
    select.change(provider);
    assert.equal(url.value, address, "switch replaces previous brand or override");
    document.getElementById("input-ai-provider-model").value = "test-model";
    await context.saveAiProvider();
    assert.equal(requests.at(-1).body.aiProviderConfig.baseUrl, address);
    assert.equal(url.value, address, "saved address survives reload");
  }
  select.change("cloudflare");
  assert.equal(url.value, "");
  select.change("custom");
  assert.equal(url.value, "", "local deployment has no default");
  context.loadAiProviderFields({ provider: "custom", baseUrl: "http://127.0.0.1:11434/v1" });
  assert.equal(url.value, "http://127.0.0.1:11434/v1");

  const { editor, controls } = room({ aiProviderConfig: {
    provider: "custom", baseUrl: "http://127.0.0.1:11434/v1", model: "local-model"
  } });
  assert.equal(controls.baseUrl.value, "http://127.0.0.1:11434/v1");
  for (const [provider, address] of Object.entries(expected)) {
    controls.provider.change(provider);
    assert.equal(controls.baseUrl.value, address, "room switch: " + provider);
    const saved = editor.collect();
    assert.equal(saved.baseUrl, address, "room save: " + provider);
    assert.equal(room({ aiProviderConfig: saved }).controls.baseUrl.value, address);
    assert.equal(room({ aiProviderConfig: { provider } }).controls.baseUrl.value, address);
  }
  controls.mode.change("global");
  assert.equal(editor.collect(), null);
  controls.mode.change("independent");
  assert.equal(controls.baseUrl.value, expected.openrouter);
  controls.provider.change("cloudflare");
  assert.equal(controls.baseUrl.value, "");
  assert.equal(editor.collect().baseUrl, undefined);
  controls.provider.change("custom");
  assert.equal(controls.baseUrl.value, "");
  assert.throws(() => editor.collect(), /Base URL/);
  controls.baseUrl.value = "http://localhost:8080/v1";
  assert.equal(editor.collect().baseUrl, controls.baseUrl.value);
  assert.equal(room({}).editor.collect(), null);
  console.log("ai-provider-defaults-ui tests passed (global and independent configuration)");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
