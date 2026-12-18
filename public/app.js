"use strict";

// ===== 工具函数 =====
// Production serves the WebUI below /admin/robot/ through the main site. Keep
// direct localhost development working without introducing a second API base.
var ROBOT_BASE_PATH = window.location.pathname.indexOf("/admin/robot/") === 0 ? "/admin/robot" : "";

function robotUrl(path) {
  return ROBOT_BASE_PATH + path;
}

async function api(url, method, body) {
  method = method || "GET";
  var headers = { "Content-Type": "application/json" };
  var opts = { method: method, headers: headers };
  if (body) opts.body = JSON.stringify(body);
  var res = await fetch(robotUrl(url), opts);
  var data = await res.json();
  if (!res.ok && !data.ok) {
    var error = new Error(data.error || "HTTP " + res.status);
    error.code = data.code || "";
    throw error;
  }
  return data;
}

var toastTimer = null;
function showToast(msg, type) {
  var toast = document.getElementById("toast");
  if (!toast) return;
  toast.textContent = msg;
  toast.className = "toast show " + (type || "");
  // 连续提示时先清除上一条的超时，否则前一条的定时器会提前隐藏后一条
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { toast.className = "toast"; }, 3000);
}

// ===== SVG 图标常量 =====
function createIcon(pathData, extraChildren) {
  var svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  for (var i = 0; i < pathData.length; i++) {
    var item = pathData[i];
    var el = document.createElementNS("http://www.w3.org/2000/svg", item.tag);
    for (var attr in item.attrs) {
      if (Object.prototype.hasOwnProperty.call(item.attrs, attr)) {
        el.setAttribute(attr, item.attrs[attr]);
      }
    }
    svg.appendChild(el);
  }
  if (extraChildren) {
    for (var j = 0; j < extraChildren.length; j++) {
      svg.appendChild(extraChildren[j]);
    }
  }
  return svg;
}

var ICON_BUILDERS = {
  eye: function () {
    return createIcon([
      { tag: "path", attrs: { d: "M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" } }
    ], [
      (function () {
        var c = document.createElementNS("http://www.w3.org/2000/svg", "circle");
        c.setAttribute("cx", "12"); c.setAttribute("cy", "12"); c.setAttribute("r", "3");
        return c;
      })()
    ]);
  },
  send: function () {
    return createIcon([
      { tag: "line", attrs: { x1: "22", y1: "2", x2: "11", y2: "13" } },
      { tag: "polygon", attrs: { points: "22 2 15 22 11 13 2 9 22 2" } }
    ]);
  },
  test: function () {
    return createIcon([
      { tag: "path", attrs: { d: "M22 11.08V12a10 10 0 1 1-5.93-9.14" } },
      { tag: "polyline", attrs: { points: "22 4 12 14.01 9 11.01" } }
    ]);
  },
  trash: function () {
    return createIcon([
      { tag: "polyline", attrs: { points: "3 6 5 6 21 6" } },
      { tag: "path", attrs: { d: "M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" } }
    ]);
  },
  edit: function () {
    return createIcon([
      { tag: "path", attrs: { d: "M12 20H4V4h8M16 3l5 5-10 10-6 1 1-6L16 3zM14 5l5 5" } }
    ]);
  },
  gear: function () {
    return createIcon([
      { tag: "circle", attrs: { cx: "12", cy: "12", r: "3" } },
      { tag: "path", attrs: { d: "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.6 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" } }
    ]);
  }
};

function createIconButton(iconKey, label, onclickFn, btnClass, title) {
  var btn = document.createElement("button");
  btn.className = btnClass || "btn btn-sm btn-secondary";
  if (title) btn.title = title;
  btn.setAttribute("aria-label", title || label);
  if (ICON_BUILDERS[iconKey]) {
    btn.appendChild(ICON_BUILDERS[iconKey]());
  }
  btn.appendChild(document.createTextNode(" " + label));
  if (onclickFn) btn.addEventListener("click", onclickFn);
  return btn;
}

var LIVE_STATUS_MAP = {
  0: { label: "未开播", class: "offline" },
  1: { label: "直播中", class: "live" },
  2: { label: "轮播中", class: "replay" }
};

// ===== 全局状态 =====
var currentConfig = { moderationEnabled: false, moderationOcrEnabled: true, moderationOcrMinConfidence: 0.8, moderationAiFallbackEnabled: true, moderationBlockedWords: [], moderationWarningTemplate: "", moderationWarningCooldownSec: 10, rooms: [], atAllLive: false, atAllOffline: false, enabled: true, liveNotify: true, offlineNotify: false, aiEnabled: false, aiAtReply: "", aiPokeReply: "", aiRolePrompt: "", aiCooldownSec: 60, todayMealEnabled: true, todayMealCooldownSec: 3, todayMealTemplate: "", todayMealMenus: {}, todayMealArtStyles: [], todayDrinkEnabled: true, todayDrinkCooldownSec: 3, todayDrinkTemplate: "", todayDrinkMenus: [], todayDrinkArtStyles: [], followerChampagneEnabled: false, followerChampagneStep: 100, followerChampagneTemplate: "", followerMilestones: [], followerMilestoneTemplate: "", followerBoardEnabled: false, followerBoardTemplate: "", followerBoardPositiveTemplate: "", followerBoardNegativeTemplate: "", aiRules: [], aiStatusQueryEnabled: true, aiDynamicQueryEnabled: true, aiVideoQueryEnabled: true, aiLiveStatusTemplate: "", aiDynamicTemplate: "", dynamicNotify: false, videoNotify: false, showVideoDuration: true, showVideoDesc: true, showVideoCover: true, videoCoverInline: true, showDynamicText: true, showDynamicPic: true, showDynamicOriginal: true, dynamicPicInline: true, dynamicCookieConfigured: false, dynamicIntervalSec: 60, checkInterval: 30000, aiProviderConfig: {}, liveReportOptions: {}, messageTemplate: "", offlineTemplate: "" };
// 手动获取的数值只供当前页面预览使用，不能改写自动监测的通知基线。
var fetchedFollowerCounts = Object.create(null);
var defaultTemplate = "";
var defaultOfflineTemplate = "";
var pendingMessageAction = { idx: null, mode: "preview" };
var activeRoomSettingsIndex = null;
var activeRoomSettingsSnapshot = null;
var activeRoomSettingsRows = [];
var activeRoomEdit = null;
var globalDanmuAiProviderEditor = null;
var DANMU_AI_DEFAULTS = {
  danmuAiEnabled: false, danmuAiTriggerMode: "all", danmuAiTriggerKeywords: ["问问小助手"],
  danmuAiRolePrompt: "", danmuAiCooldownSec: 15, danmuAiUserCooldownSec: 60, danmuAiMaxReplyLength: 20,
  danmuAiContextWindowSec: 300, danmuAiContextMaxMessages: 40, danmuAiMemoryTtlSec: 1800, danmuAiHistoryRounds: 8
};
var DANMU_AI_NUMBER_LIMITS = {
  danmuAiCooldownSec: [5, 3600, "弹幕回复冷却（秒）"],
  danmuAiUserCooldownSec: [5, 3600, "同一观众冷却（秒）"],
  danmuAiMaxReplyLength: [1, 100, "弹幕回复最大字数"],
  danmuAiContextWindowSec: [30, 1800, "最近上下文时长（秒）"],
  danmuAiContextMaxMessages: [8, 100, "最近上下文条数"],
  danmuAiMemoryTtlSec: [60, 3600, "记忆保留时长（秒）"],
  danmuAiHistoryRounds: [0, 12, "同一观众对话轮数"]
};
var roomEditSaving = false;
var liveReportPreviewUrl = null;
var liveReportPreviewPending = false;

// ===== 页面结构与弹层 =====
function switchView(viewName, activeNavName) {
  var views = document.querySelectorAll("[data-view]");
  var navItems = document.querySelectorAll("[data-view-target]");
  for (var i = 0; i < views.length; i++) {
    var active = views[i].getAttribute("data-view") === viewName;
    views[i].hidden = !active;
    views[i].classList.toggle("is-active", active);
  }
  for (var j = 0; j < navItems.length; j++) {
    var navActive = navItems[j].getAttribute("data-view-target") === (activeNavName || viewName);
    navItems[j].classList.toggle("is-active", navActive);
    if (navActive) navItems[j].setAttribute("aria-current", "page");
    else navItems[j].removeAttribute("aria-current");
  }
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function openAddRoomModal() {
  var modal = document.getElementById("add-room-modal");
  modal.style.display = "flex";
  document.body.classList.add("modal-open");
  setTimeout(function () { document.getElementById("input-uid").focus(); }, 0);
}

function closeAddRoomModal() {
  document.getElementById("add-room-modal").style.display = "none";
  document.body.classList.remove("modal-open");
}

function roomBasicInfoSnapshot(room) {
  var snapshot = {};
  ["uid", "roomId", "groupId", "name"].forEach(function (key) {
    snapshot[key] = room[key] === undefined || room[key] === null ? "" : String(room[key]);
  });
  return snapshot;
}

function roomSettingsSnapshot(room) {
  var snapshot = roomBasicInfoSnapshot(room);
  snapshot.adminModeEnabled = room.settings?.adminModeEnabled === true;
  snapshot.adminLogsEnabled = room.settings?.adminLogsEnabled !== false;
  snapshot.adminQQs = room.settings?.adminQQs || "";
  return snapshot;
}

function setRoomEditSaving(saving) {
  roomEditSaving = saving;
  var modal = document.getElementById("edit-room-modal");
  modal.setAttribute("aria-busy", saving ? "true" : "false");
  var controls = modal.querySelectorAll("input, button");
  for (var i = 0; i < controls.length; i++) controls[i].disabled = saving;
  document.getElementById("btn-save-edit-room").textContent = saving ? "保存中..." : "保存修改";
}

function setRoomEditError(message) {
  var error = document.getElementById("edit-room-error");
  error.textContent = message || "";
  error.hidden = !message;
}

function openEditRoomModal(idx) {
  if (roomEditSaving) return;
  var room = currentConfig.rooms[idx];
  if (!room) return;
  var edit = {
    index: idx,
    expectedRoom: roomBasicInfoSnapshot(room),
    returnFocus: document.activeElement
  };
  activeRoomEdit = edit;
  document.getElementById("edit-room-uid").value = edit.expectedRoom.uid;
  document.getElementById("edit-room-roomid").value = edit.expectedRoom.roomId;
  document.getElementById("edit-room-groupid").value = edit.expectedRoom.groupId;
  document.getElementById("edit-room-name").value = edit.expectedRoom.name;
  setRoomEditError("");
  setRoomEditSaving(false);
  document.getElementById("edit-room-modal").style.display = "flex";
  document.body.classList.add("modal-open");
  setTimeout(function () {
    if (activeRoomEdit === edit && !roomEditSaving) document.getElementById("edit-room-uid").focus();
  }, 0);
}

function closeEditRoomModal() {
  if (roomEditSaving || !activeRoomEdit) return;
  var returnFocus = activeRoomEdit.returnFocus;
  document.getElementById("edit-room-modal").style.display = "none";
  activeRoomEdit = null;
  setRoomEditError("");
  document.body.classList.remove("modal-open");
  if (returnFocus && document.contains(returnFocus)) returnFocus.focus();
}

function openMessageTypeModal(idx, mode) {
  pendingMessageAction.idx = idx;
  pendingMessageAction.mode = mode;
  var isSend = mode === "send";
  document.getElementById("message-type-title").textContent = isSend ? "选择发送内容" : "选择预览内容";
  document.getElementById("message-type-description").textContent = isSend
    ? "下一步会显示最终发送确认，不会直接发到 QQ 群。"
    : "选择要预览的通知内容，不会发送消息。";
  document.getElementById("btn-confirm-message-type").textContent = isSend ? "下一步" : "预览";
  document.getElementById("message-type-modal").style.display = "flex";
  document.body.classList.add("modal-open");
}

function closeMessageTypeModal() {
  document.getElementById("message-type-modal").style.display = "none";
  pendingMessageAction.idx = null;
  document.body.classList.remove("modal-open");
}

function closePreview() {
  document.getElementById("preview-section").style.display = "none";
  document.getElementById("preview-title").textContent = "消息预览";
  document.body.classList.remove("modal-open");
  if (liveReportPreviewUrl) {
    URL.revokeObjectURL(liveReportPreviewUrl);
    liveReportPreviewUrl = null;
  }
}

function switchTemplateTab(tabName) {
  var tabs = document.querySelectorAll("[data-template-target]");
  var panels = document.querySelectorAll("[data-template-panel]");
  for (var i = 0; i < tabs.length; i++) {
    var tabActive = tabs[i].getAttribute("data-template-target") === tabName;
    tabs[i].classList.toggle("is-active", tabActive);
    tabs[i].setAttribute("aria-selected", tabActive ? "true" : "false");
  }
  for (var j = 0; j < panels.length; j++) {
    var panelActive = panels[j].getAttribute("data-template-panel") === tabName;
    panels[j].hidden = !panelActive;
    panels[j].classList.toggle("is-active", panelActive);
  }
}

function switchSettingsTab(tabName) {
  var tabs = document.querySelectorAll("[data-settings-tab]");
  var panels = document.querySelectorAll("[data-settings-panel]");
  for (var i = 0; i < tabs.length; i++) {
    var active = tabs[i].getAttribute("data-settings-tab") === tabName;
    tabs[i].classList.toggle("is-active", active);
    tabs[i].setAttribute("aria-selected", active ? "true" : "false");
  }
  for (var j = 0; j < panels.length; j++) panels[j].hidden = panels[j].getAttribute("data-settings-panel") !== tabName;
}

// Official OpenAI-compatible endpoints; sources: docs/ai-provider-defaults.md.
// Cloudflare builds its endpoint from Account ID and model on the server.
var AI_PROVIDER_BASE_URLS = {
  openai: "https://api.openai.com/v1",
  deepseek: "https://api.deepseek.com",
  qwen: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  zhipu: "https://open.bigmodel.cn/api/paas/v4",
  moonshot: "https://api.moonshot.cn/v1",
  openrouter: "https://openrouter.ai/api/v1"
};

function fillAiProviderBaseUrl(provider, input, providerChanged) {
  input.placeholder = AI_PROVIDER_BASE_URLS[provider] || "例如：http://127.0.0.1:11434/v1";
  // Loading keeps saved overrides; switching must not reuse another brand's URL.
  if (providerChanged || !input.value.trim()) input.value = AI_PROVIDER_BASE_URLS[provider] || "";
}

function changeAiProvider() {
  fillAiProviderBaseUrl(document.getElementById("select-ai-provider").value,
    document.getElementById("input-ai-base-url"), true);
  updateAiProviderFields();
}

function updateAiProviderFields() {
  var isCloudflare = document.getElementById("select-ai-provider").value === "cloudflare";
  var cloudflareFields = document.querySelectorAll(".ai-cloudflare-field");
  var compatibleFields = document.querySelectorAll(".ai-compatible-field");
  for (var i = 0; i < cloudflareFields.length; i++) cloudflareFields[i].hidden = !isCloudflare;
  for (var j = 0; j < compatibleFields.length; j++) compatibleFields[j].hidden = isCloudflare;
}

async function saveCheckInterval() {
  var value = Number(document.getElementById("input-check-interval").value);
  if (!isFinite(value) || value < 10 || value > 3600) return showToast("轮询间隔必须在 10 秒到 1 小时之间", "error");
  var res = await api("/api/config", "POST", { checkInterval: Math.round(value * 1000) });
  currentConfig = res.config || currentConfig;
  document.getElementById("input-check-interval").value = Math.round((currentConfig.checkInterval || 30000) / 1000);
  showToast("轮询间隔已保存并立即生效", "success");
}

async function saveAiProvider() {
  var provider = document.getElementById("select-ai-provider").value;
  var apiKey = document.getElementById("input-ai-api-key").value.trim();
  var token = document.getElementById("input-ai-token").value.trim();
  var body = { aiProviderConfig: {
    provider: provider,
    model: document.getElementById("input-ai-provider-model").value.trim(),
    baseUrl: document.getElementById("input-ai-base-url").value.trim(),
    accountId: document.getElementById("input-ai-account-id").value.trim()
  }};
  if (apiKey) body.aiProviderConfig.apiKey = apiKey;
  if (token) body.aiProviderConfig.token = token;
  var res = await api("/api/config", "POST", body);
  currentConfig = res.config || currentConfig;
  document.getElementById("input-ai-api-key").value = "";
  document.getElementById("input-ai-token").value = "";
  showToast("大模型配置已保存", "success");
  loadAiProviderFields(currentConfig.aiProviderConfig || {});
}

function loadAiProviderFields(provider) {
  document.getElementById("select-ai-provider").value = provider.provider || "cloudflare";
  document.getElementById("input-ai-provider-model").value = provider.model || "";
  document.getElementById("input-ai-base-url").value = provider.baseUrl || "";
  fillAiProviderBaseUrl(document.getElementById("select-ai-provider").value,
    document.getElementById("input-ai-base-url"), false);
  document.getElementById("input-ai-account-id").value = provider.accountId || "";
  document.getElementById("input-ai-api-key").placeholder = provider.apiKeyConfigured ? "已配置（留空保持不变）" : "输入 API Key";
  document.getElementById("input-ai-token").placeholder = provider.tokenConfigured ? "已配置（留空保持不变）" : "输入 Cloudflare API Token";
  updateAiProviderFields();
}

function moveDefaultTemplatesIntoSettings() {
  var source = document.querySelector('[data-view="templates"]');
  var settingsStack = document.querySelector('[data-view="settings"] .settings-stack');
  if (!source || !settingsStack) return;

  var section = document.createElement("section");
  section.className = "content-card settings-section default-template-settings";
  var heading = document.createElement("div");
  heading.className = "section-heading";
  var headingCopy = document.createElement("div");
  var title = document.createElement("h2");
  title.textContent = "默认通知模板";
  var description = document.createElement("p");
  description.textContent = "作为尚未个性化的监听对象的默认通知内容。";
  headingCopy.appendChild(title);
  headingCopy.appendChild(description);
  heading.appendChild(headingCopy);

  var tabs = source.querySelector(".segmented-tabs");
  if (tabs) {
    tabs.classList.add("default-template-tabs");
    heading.appendChild(tabs);
  }
  section.appendChild(heading);
  var panels = source.querySelectorAll(".template-panel");
  for (var i = 0; i < panels.length; i++) {
    var panel = panels[i];
    var panelHeading = panel.querySelector(":scope > .section-heading");
    if (panelHeading) panelHeading.classList.add("default-template-panel-heading");
    var previewSelect = panel.querySelector("select[id^='preview-']");
    if (previewSelect) {
      var previewLabel = panel.querySelector("label[for='" + previewSelect.id + "']");
      if (previewLabel) previewLabel.remove();
      previewSelect.remove();
    }
    var previewButton = panel.querySelector("button[id^='btn-preview-']");
    if (previewButton) previewButton.remove();
    panel.classList.remove("content-card");
    panel.classList.add("default-template-panel");
    section.appendChild(panel);
  }
  settingsStack.appendChild(section);
  source.remove();
}

// 每对象个性化设置字段定义
var ROOM_SETTING_FIELDS = [
  // ===== 直播监测 =====
  { key: "atAllLive", label: "@全体成员(开播)", type: "bool", group: "直播监测" },
  { key: "atAllOffline", label: "@全体成员(下播)", type: "bool", group: "直播监测" },
  { key: "liveNotify", label: "开播通知", type: "bool", group: "直播监测" },
  { key: "offlineNotify", label: "下播通知", type: "bool", group: "直播监测" },
  // ===== AI托管 =====
  { key: "aiEnabled", label: "AI托管", type: "bool", group: "AI托管" },
  { key: "aiRolePrompt", label: "AI角色设定", type: "textarea", group: "AI托管" },
  { key: "aiAnchorQQ", label: "主播 QQ（可填写多个）", type: "textarea", group: "AI托管" },
  { key: "qqNotificationsEnabled", label: "授权 QQ 主动通知", type: "bool", group: "通知" },
  { key: "aiAnchorAutoReply", label: "主播免 @ 回复", type: "bool", group: "AI托管" },
  { key: "aiPokeEnabled", label: "启用戳一戳回复", type: "bool", group: "AI托管" },
  { key: "aiAtReply", label: "@时回复", type: "text", group: "AI托管" },
  { key: "aiPokeReply", label: "戳一戳回复", type: "text", group: "AI托管" },
  { key: "aiRules", label: "预设回复", type: "aiRules", group: "AI托管" },
  { key: "aiCooldownSec", label: "回复冷却(秒)", type: "number", group: "AI托管" },
  { key: "danmuAiEnabled", label: "启用直播间 AI 回复", type: "bool", group: "直播间 AI 回复" },
  { key: "danmuAiTriggerMode", label: "触发方式", type: "danmuTriggerMode", group: "直播间 AI 回复" },
  { key: "danmuAiTriggerKeywords", label: "触发关键词（每行一个）", type: "danmuKeywords", group: "直播间 AI 回复" },
  { key: "danmuAiRolePrompt", label: "聊天风格（可选，留空使用默认风格）", type: "textarea", group: "直播间 AI 回复" },
  { key: "danmuAiCooldownSec", label: "房间回复冷却（秒）", type: "number", group: "直播间 AI 回复" },
  { key: "danmuAiUserCooldownSec", label: "同一观众冷却（秒）", type: "number", group: "直播间 AI 回复" },
  { key: "danmuAiMaxReplyLength", label: "回复最大字数", type: "number", group: "直播间 AI 回复" },
  { key: "danmuAiContextWindowSec", label: "最近上下文时长（秒）", type: "number", group: "直播间 AI 回复" },
  { key: "danmuAiContextMaxMessages", label: "最近上下文条数", type: "number", group: "直播间 AI 回复" },
  { key: "danmuAiMemoryTtlSec", label: "记忆保留时长（秒）", type: "number", group: "直播间 AI 回复" },
  { key: "danmuAiHistoryRounds", label: "同一观众对话轮数", type: "number", group: "直播间 AI 回复" },
  { key: "todayMealEnabled", label: "启用今日三餐", type: "bool", group: "今日三餐" },
  { key: "todayMealCooldownSec", label: "今日三餐冷却(秒)", type: "number", group: "今日三餐" },
  { key: "todayMealTemplate", label: "今日三餐回复模板", type: "textarea", group: "今日三餐" },
  { key: "todayMealMenus", label: "今日三餐本地预设菜单", type: "todayMealMenus", group: "今日三餐" },
  { key: "moderationEnabled", label: "启用自动群管理", type: "bool", group: "自动群管理" },
  { key: "adminModeEnabled", label: "启用管理员模式", type: "bool", group: "管理员模式" },
  { key: "adminLogsEnabled", label: "允许查询整个 Bot 的日志", type: "bool", group: "管理员模式" },
  { key: "adminQQs", label: "管理员 QQ", type: "textarea", group: "管理员模式" },
  { key: "moderationOcrEnabled", label: "识别图片中的文字", type: "bool", group: "自动群管理" },
  { key: "moderationOcrMinConfidence", label: "OCR 置信度阈值（0～1）", type: "number", group: "自动群管理" },
  { key: "moderationAiFallbackEnabled", label: "OCR 识别不可靠时使用 AI 识图", type: "bool", group: "自动群管理" },
  { key: "moderationBlockedWords", label: "屏蔽词库（每行一个词）", type: "blockedWords", group: "自动群管理" },
  { key: "moderationWarningTemplate", label: "警告文案", type: "textarea", group: "自动群管理" },
  { key: "moderationWarningCooldownSec", label: "同一成员警告冷却（秒）", type: "number", group: "自动群管理" },
  { key: "todayDrinkEnabled", label: "启用今日饮品", type: "bool", group: "今日饮品" },
  { key: "todayDrinkCooldownSec", label: "今日饮品冷却(秒)", type: "number", group: "今日饮品" },
  { key: "todayDrinkTemplate", label: "今日饮品回复模板", type: "textarea", group: "今日饮品" },
  { key: "todayDrinkMenus", label: "今日饮品本地预设菜单", type: "todayDrinkMenus", group: "今日饮品" },
  // ===== 粉丝功能 =====
  { key: "followerChampagneEnabled", label: "启用涨粉香槟", type: "bool", group: "涨粉香槟" },
  { key: "followerChampagneStep", label: "每新增粉丝数", type: "number", group: "涨粉香槟" },
  { key: "followerChampagneTemplate", label: "涨粉庆祝模板", type: "textarea", group: "涨粉香槟" },
  { key: "followerMilestones", label: "粉丝阶段", type: "milestones", group: "涨粉香槟" },
  { key: "followerMilestoneTemplate", label: "阶段庆祝模板", type: "textarea", group: "涨粉香槟" },
  { key: "followerBoardEnabled", label: "启用粉丝动态板", type: "bool", group: "粉丝动态板" },
  { key: "followerBoardTemplate", label: "周报模板", type: "textarea", group: "粉丝动态板" },
  { key: "followerBoardPositiveTemplate", label: "正向变化话语", type: "textarea", group: "粉丝动态板" },
  { key: "followerBoardNegativeTemplate", label: "负向变化话语", type: "textarea", group: "粉丝动态板" },
  // ===== AI 状态查询 =====
  { key: "aiStatusQueryEnabled", label: "启用直播状态查询", type: "bool", group: "AI状态查询" },
  { key: "aiDynamicQueryEnabled", label: "启用动态查询", type: "bool", group: "AI状态查询" },
  { key: "aiVideoQueryEnabled", label: "启用投稿视频查询", type: "bool", group: "AI状态查询" },
  { key: "aiLiveStatusTemplate", label: "直播状态回复模板", type: "textarea", group: "AI状态查询" },
  { key: "aiDynamicTemplate", label: "最新动态回复模板", type: "textarea", group: "AI状态查询" },
  // ===== 图文动态转发 =====
  { key: "dynamicNotify", label: "图文动态转发", type: "bool", group: "图文动态转发" },
  { key: "showDynamicText", label: "携带动态内容", type: "bool", group: "图文动态转发" },
  { key: "showDynamicPic", label: "携带动态图片", type: "bool", group: "图文动态转发" },
  { key: "showDynamicOriginal", label: "附带一层原动态", type: "inheritedBool", group: "图文动态转发" },
  // ===== 投稿视频转发 =====
  { key: "videoNotify", label: "投稿视频转发", type: "bool", group: "投稿视频转发" },
  { key: "showVideoDuration", label: "携带视频时长", type: "bool", group: "投稿视频转发" },
  { key: "showVideoDesc", label: "携带视频简介", type: "bool", group: "投稿视频转发" },
  { key: "showVideoCover", label: "携带视频封面", type: "bool", group: "投稿视频转发" },
  // ===== 上舰监控 =====
  { key: "guardMonitorEnabled", label: "启用上舰监控", type: "bool", group: "上舰监控" },
  { key: "guardMonitorTemplate", label: "上舰提示模板（{username} {anchor} {room} {guard} {guard_short}）", type: "textarea", group: "上舰监控" },
  // ===== 直播报告 =====
  { key: "liveReportEnabled", label: "启用直播报告", type: "bool", group: "直播报告" },
  // ===== 消息模板 =====
  { key: "messageTemplate", label: "开播模板", type: "textarea", group: "消息模板" },
  { key: "offlineTemplate", label: "下播模板", type: "textarea", group: "消息模板" }
];

function roomDisplayName(room) {
  return room.name || ("UID " + (room.uid || room.roomId || "?"));
}

function roomSelectLabel(room) {
  var id = room.uid || room.roomId || "?";
  return (room.name ? room.name + " (" : "") + id + (room.name ? ")" : "");
}

function collectBlockedWords(value) {
  var lines = String(value || "").split(/\r?\n/), words = [], seen = new Set();
  for (var line of lines) {
    var word = line.trim();
    if (word.length > 80) throw new Error("每个屏蔽词最多 80 字");
    var normalized = word.normalize("NFKC").toLowerCase().replace(/[\s\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, "");
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized); words.push(word);
  }
  if (words.length > 500) throw new Error("屏蔽词库最多支持 500 个词");
  return words;
}

var globalModerationUi = ModerationUi.mount(document.getElementById("input-moderation-words").closest("section"), {
  enabled: document.getElementById("toggle-moderation-enabled"),
  words: document.getElementById("input-moderation-words"),
  ocr: document.getElementById("toggle-moderation-ocr"),
  ai: document.getElementById("toggle-moderation-ai-fallback"),
  warning: document.getElementById("input-moderation-warning"),
  cooldown: document.getElementById("input-moderation-cooldown"),
  confidence: document.getElementById("input-moderation-confidence")
}, { parse: collectBlockedWords, notify: showToast });

function renderModerationSettings(config) {
  document.getElementById("toggle-moderation-enabled").checked = config.moderationEnabled === true;
  document.getElementById("toggle-moderation-ocr").checked = config.moderationOcrEnabled !== false;
  document.getElementById("toggle-moderation-ai-fallback").checked = config.moderationAiFallbackEnabled !== false;
  document.getElementById("input-moderation-confidence").value = config.moderationOcrMinConfidence === undefined ? 0.8 : config.moderationOcrMinConfidence;
  document.getElementById("input-moderation-words").value = (config.moderationBlockedWords || []).join("\n");
  document.getElementById("input-moderation-warning").value = config.moderationWarningTemplate || "";
  document.getElementById("input-moderation-cooldown").value = config.moderationWarningCooldownSec === undefined ? 10 : config.moderationWarningCooldownSec;
  globalModerationUi.reset();
}

document.getElementById("btn-save-moderation").addEventListener("click", async function () {
  var button = this;
  try {
    var cooldown = Number(document.getElementById("input-moderation-cooldown").value);
    var confidence = Number(document.getElementById("input-moderation-confidence").value);
    if (!isFinite(confidence) || confidence < 0 || confidence > 1) throw new Error("OCR 置信度须为 0 到 1");
    var warning = document.getElementById("input-moderation-warning").value;
    if (!isFinite(cooldown) || cooldown < 0 || cooldown > 3600) throw new Error("警告冷却时间须为 0 到 3600 秒");
    if (!warning.trim()) throw new Error("警告文案不能为空");
    var settings = {
      moderationEnabled: document.getElementById("toggle-moderation-enabled").checked,
      moderationOcrEnabled: document.getElementById("toggle-moderation-ocr").checked,
      moderationOcrMinConfidence: confidence,
      moderationAiFallbackEnabled: document.getElementById("toggle-moderation-ai-fallback").checked,
      moderationBlockedWords: collectBlockedWords(document.getElementById("input-moderation-words").value),
      moderationWarningTemplate: warning,
      moderationWarningCooldownSec: cooldown
    };
    button.disabled = true;
    var result = await api("/api/config", "POST", settings);
    Object.assign(currentConfig, settings);
    if (result.config) currentConfig.rooms = result.config.rooms;
    renderModerationSettings(currentConfig);
    showToast(settings.moderationEnabled && !settings.moderationBlockedWords.length ? "已保存：词库为空，当前不会拦截消息" : "群管理设置已保存", "success");
  } catch (error) { showToast("保存失败：" + error.message, "error"); }
  finally { button.disabled = false; }
});

// ===== 初始化 =====
async function init() {
  await loadConfig();
  await Promise.all([checkOneBotStatus(), refreshRoomStatuses()]);
}

var adminSettingsSnapshot;
function renderAdminCommandSettings(config) {
  var authStatus = document.getElementById("admin-event-auth-status");
  if (!authStatus) return;
  document.getElementById("toggle-admin-commands").checked = config.adminCommandsEnabled !== false;
  document.getElementById("toggle-admin-reboot").checked = config.adminRebootEnabled !== false;
  adminSettingsSnapshot = {
    adminCommandsEnabled: config.adminCommandsEnabled !== false,
    adminRebootEnabled: config.adminRebootEnabled !== false
  };
  authStatus.textContent = config.adminEventAuthConfigured
    ? "OneBot 回调要求签名。请在 OneBot HTTP 事件上报端使用相同的 token。"
    : "OneBot 回调已停用。请设置 ONEBOT_EVENT_TOKEN，在 OneBot HTTP 事件上报端填写相同的 token，再重启 Bot。";
}

function renderQQSendControl(config) {
  var toggle = document.getElementById("toggle-qq-send-paused");
  if (!toggle) return;
  var status = config.qqSendControl;
  var blocked = status && (status.accountBlocked || status.blockedTargets > 0);
  toggle.checked = !!status?.paused;
  toggle.disabled = !config.qqSendAdmin || !status || status.forced || status.storageFailed;
  var clear = document.getElementById("btn-clear-qq-send-blocks");
  clear.hidden = !blocked || !config.qqSendAdmin;
  clear.disabled = !status?.paused || status.storageFailed;
  var message = status?.storageFailed ? "发信状态存储不可用，已停发。" :
    status?.forced ? "QQ 发信处于强制暂停状态。" :
    status?.historyFull ? "投递记录已满，需等待旧记录到期。" :
    status?.accountBlocked ? "账号发信受限，已停止投递。请核对账号状态。" :
    status?.blockedTargets ? status.blockedTargets + " 个会话发信受限。" :
    status?.paused ? "QQ 发信已暂停。" : "主动通知需要在监听对象的设置中授权。";
  document.getElementById("qq-send-status").textContent =
    message + (status?.unknownDeliveries ? " 有 " + status.unknownDeliveries + " 条投递结果待核对。" : "") +
    (config.qqSendAdmin ? "" : " 发信管理需要登录 Bot 后台。");
}

async function updateQQSendControl(paused, clearBlocks) {
  try {
    var body = clearBlocks ? { paused: paused, clearBlocks: true } : { paused: paused };
    currentConfig.qqSendControl = await api("/api/qq-send-control", "POST", body);
  } catch (error) {
    showToast(error.message, "error");
  }
  renderQQSendControl(currentConfig);
}

document.getElementById("btn-save-admin-commands")?.addEventListener("click", async function () {
  try {
    var result = await api("/api/config", "POST", {
      adminCommandsEnabled: document.getElementById("toggle-admin-commands").checked,
      adminRebootEnabled: document.getElementById("toggle-admin-reboot").checked,
      expectedAdminSettings: adminSettingsSnapshot
    });
    Object.assign(currentConfig, result.config);
    renderAdminCommandSettings(currentConfig);
    showToast("管理员指令设置已保存", "success");
  } catch (e) {
    showToast("保存失败: " + e.message, "error");
  }
});

// ===== 加载配置 =====
async function loadConfig() {
  try {
    var config = await api("/api/config");
    currentConfig = config;
    document.getElementById("input-check-interval").value = Math.round((config.checkInterval || 30000) / 1000);
    loadAiProviderFields(config.aiProviderConfig || {});
    renderDanmuAiSettings(config);
    refreshDanmuAiStatus();
    document.getElementById("toggle-enabled").checked = config.enabled;
    document.getElementById("toggle-atall-live").checked = config.atAllLive || false;
    document.getElementById("toggle-atall-offline").checked = config.atAllOffline || false;
    document.getElementById("toggle-live-notify").checked = config.liveNotify !== false;
    document.getElementById("toggle-offline-notify").checked = config.offlineNotify || false;
    document.getElementById("toggle-ai-enabled").checked = config.aiEnabled || false;
    document.getElementById("input-ai-role-prompt").value = config.aiRolePrompt || "";
    document.getElementById("input-ai-anchor-qq").value = (config.aiAnchorQQ || "").replace(/,/g, "\n");
    renderQQSendControl(config);
    document.getElementById("input-ai-at-reply").value = config.aiAtReply || "";
    document.getElementById("input-ai-poke-reply").value = config.aiPokeReply || "";
    document.getElementById("input-ai-cooldown").value = config.aiCooldownSec !== undefined ? config.aiCooldownSec : 60;
    renderAiRules(config.aiRules || []);
    var statusQueryToggle = document.getElementById("toggle-ai-status-query-enabled");
    var dynamicQueryToggle = document.getElementById("toggle-ai-dynamic-query-enabled");
    var videoQueryToggle = document.getElementById("toggle-ai-video-query-enabled");
    var liveStatusTemplateInput = document.getElementById("input-ai-live-status-template");
    var dynamicTemplateInput = document.getElementById("input-ai-dynamic-template");
    var todayMealEnabledToggle = document.getElementById("toggle-today-meal-enabled");
    var todayMealCooldownInput = document.getElementById("input-today-meal-cooldown");
    var todayMealTemplateInput = document.getElementById("input-today-meal-template");
    var todayDrinkEnabledToggle = document.getElementById("toggle-today-drink-enabled");
    var todayDrinkCooldownInput = document.getElementById("input-today-drink-cooldown");
    var todayDrinkTemplateInput = document.getElementById("input-today-drink-template");
    // 兼容 HTML 正在被浏览器或代理缓存、但 app.js 已更新的短暂版本不一致。
    if (statusQueryToggle) statusQueryToggle.checked = config.aiStatusQueryEnabled !== false;
    if (dynamicQueryToggle) dynamicQueryToggle.checked = config.aiDynamicQueryEnabled !== false;
    if (videoQueryToggle) videoQueryToggle.checked = config.aiVideoQueryEnabled !== false;
    if (liveStatusTemplateInput) liveStatusTemplateInput.value = config.aiLiveStatusTemplate || "";
    if (dynamicTemplateInput) dynamicTemplateInput.value = config.aiDynamicTemplate || "";
    if (todayMealEnabledToggle) todayMealEnabledToggle.checked = config.todayMealEnabled !== false;
    if (todayMealCooldownInput) todayMealCooldownInput.value = config.todayMealCooldownSec !== undefined ? config.todayMealCooldownSec : 3;
    if (todayMealTemplateInput) todayMealTemplateInput.value = config.todayMealTemplate || "";
    var todayMealMenuEditor = document.getElementById("today-meal-menu-editor");
    if (todayMealMenuEditor) renderTodayMealMenuEditor(config.todayMealMenus || {}, todayMealMenuEditor);
    if (todayDrinkEnabledToggle) todayDrinkEnabledToggle.checked = config.todayDrinkEnabled !== false;
    if (todayDrinkCooldownInput) todayDrinkCooldownInput.value = config.todayDrinkCooldownSec !== undefined ? config.todayDrinkCooldownSec : 3;
    if (todayDrinkTemplateInput) todayDrinkTemplateInput.value = config.todayDrinkTemplate || "";
    renderModerationSettings(config);
    renderAdminCommandSettings(config);
    var todayDrinkMenuEditor = document.getElementById("today-drink-menu-editor");
    if (todayDrinkMenuEditor) renderTodayDrinkMenuEditor(config.todayDrinkMenus || [], todayDrinkMenuEditor);
    // ===== 上舰监控 / 直播报告 =====
    var guardToggle = document.getElementById("toggle-guard-enabled");
    var guardTemplate = document.getElementById("input-guard-template");
    if (guardToggle) guardToggle.checked = config.guardMonitorEnabled === true;
    if (guardTemplate) guardTemplate.value = config.guardMonitorTemplate || "";
    var reportToggle = document.getElementById("toggle-live-report-enabled");
    var reportTemplate = document.getElementById("input-live-report-template");
    if (reportToggle) reportToggle.checked = config.liveReportEnabled === true;
    if (reportTemplate) reportTemplate.value = config.liveReportTemplate || "";
    renderLiveReportOptions(config.liveReportOptions || {});
    refreshFeatureStatusHints();
    var champagneToggle = document.getElementById("toggle-follower-champagne-enabled");
    var boardToggle = document.getElementById("toggle-follower-board-enabled");
    if (champagneToggle) champagneToggle.checked = config.followerChampagneEnabled === true;
    if (boardToggle) boardToggle.checked = config.followerBoardEnabled === true;
    var followerFields = [
      ["input-follower-champagne-step", config.followerChampagneStep || 100],
      ["input-follower-champagne-template", config.followerChampagneTemplate || ""],
      ["input-follower-milestones", (config.followerMilestones || []).join(", ")],
      ["input-follower-milestone-template", config.followerMilestoneTemplate || ""],
      ["input-follower-board-template", config.followerBoardTemplate || ""],
      ["input-follower-board-positive-template", config.followerBoardPositiveTemplate || ""],
      ["input-follower-board-negative-template", config.followerBoardNegativeTemplate || ""]
    ];
    for (var followerFieldIndex = 0; followerFieldIndex < followerFields.length; followerFieldIndex++) {
      var followerField = document.getElementById(followerFields[followerFieldIndex][0]);
      if (followerField) followerField.value = followerFields[followerFieldIndex][1];
    }
    document.getElementById("toggle-dynamic-notify").checked = config.dynamicNotify || false;
    document.getElementById("toggle-video-notify").checked = config.videoNotify || false;
    document.getElementById("toggle-video-duration").checked = config.showVideoDuration !== false;
    document.getElementById("toggle-video-desc").checked = config.showVideoDesc !== false;
    document.getElementById("toggle-video-cover").checked = config.showVideoCover !== false;
    document.getElementById("toggle-dynamic-text").checked = config.showDynamicText !== false;
    document.getElementById("toggle-dynamic-pic").checked = config.showDynamicPic !== false;
    document.getElementById("toggle-dynamic-original").checked = config.showDynamicOriginal !== false;
    document.getElementById("input-dynamic-interval").value = config.dynamicIntervalSec !== undefined ? config.dynamicIntervalSec : 60;
    updateDynamicSettingsVisibility();
    updateVideoSettingsVisibility();
    updateAiSettingsVisibility();
    updateAiStatusQuerySettingsVisibility();
    updateTodayMealSettingsVisibility();
    updateTodayDrinkSettingsVisibility();
    renderRooms(config.rooms);
    if (config.messageTemplate) {
      document.getElementById("template-textarea").value = config.messageTemplate;
    }
    if (config.offlineTemplate) {
      document.getElementById("offline-template-textarea").value = config.offlineTemplate;
    }
    var tplInfo = await api("/api/message-template");
    if (tplInfo.ok) defaultTemplate = tplInfo.defaultTemplate;
    var offlineTplInfo = await api("/api/offline-template");
    if (offlineTplInfo.ok) defaultOfflineTemplate = offlineTplInfo.defaultTemplate;
    updatePreviewRoomSelect(config.rooms);
    updatePreviewOfflineRoomSelect(config.rooms);
    updatePreviewDynamicRoomSelect(config.rooms);
  } catch (e) {
    showToast("加载配置失败: " + e.message, "error");
  }
}

// ===== 预览房间下拉框（开播模板，值=uid） =====
function updatePreviewRoomSelect(rooms) {
  var select = document.getElementById("preview-room-select");
  if (!select) return;
  // 必须在清空选项之前取当前值：清空后 select.value 恒为 ""，恢复选中即成死代码
  var currentVal = select.value;
  while (select.firstChild) select.removeChild(select.firstChild);
  var defaultOpt = document.createElement("option");
  defaultOpt.value = "";
  defaultOpt.textContent = "选择预览对象...";
  select.appendChild(defaultOpt);
  if (rooms && rooms.length > 0) {
    for (var i = 0; i < rooms.length; i++) {
      var room = rooms[i];
      var opt = document.createElement("option");
      opt.value = room.uid || room.roomId || "";
      opt.textContent = roomSelectLabel(room);
      select.appendChild(opt);
    }
  }
  if (currentVal) select.value = currentVal;
}

// ===== 下播预览房间下拉框 =====
function updatePreviewOfflineRoomSelect(rooms) {
  var select = document.getElementById("preview-offline-room-select");
  if (!select) return;
  var currentVal = select.value;
  while (select.firstChild) select.removeChild(select.firstChild);
  var defaultOpt = document.createElement("option");
  defaultOpt.value = "";
  defaultOpt.textContent = "选择预览对象...";
  select.appendChild(defaultOpt);
  if (rooms && rooms.length > 0) {
    for (var i = 0; i < rooms.length; i++) {
      var room = rooms[i];
      var opt = document.createElement("option");
      opt.value = room.uid || room.roomId || "";
      opt.textContent = roomSelectLabel(room);
      select.appendChild(opt);
    }
  }
  if (currentVal) select.value = currentVal;
}

// ===== 插入占位符到模板 =====
function insertVar(varName) {
  var textarea = document.getElementById("template-textarea");
  var varText = "{{" + varName + "}}";
  var start = textarea.selectionStart;
  var end = textarea.selectionEnd;
  var text = textarea.value;
  textarea.value = text.substring(0, start) + varText + text.substring(end);
  textarea.focus();
  textarea.setSelectionRange(start + varText.length, start + varText.length);
}

function insertOfflineVar(varName) {
  var textarea = document.getElementById("offline-template-textarea");
  var varText = "{{" + varName + "}}";
  var start = textarea.selectionStart;
  var end = textarea.selectionEnd;
  var text = textarea.value;
  textarea.value = text.substring(0, start) + varText + text.substring(end);
  textarea.focus();
  textarea.setSelectionRange(start + varText.length, start + varText.length);
}

// ===== OneBot 连接状态 =====
async function checkOneBotStatus() {
  var badge = document.getElementById("onebot-status");
  try {
    var result = await api("/api/onebot/status");
    if (result.ok) {
      badge.className = "status-badge status-ok";
      badge.querySelector(".status-text").textContent = "OneBot 已连接";
    } else {
      badge.className = "status-badge status-error";
      badge.querySelector(".status-text").textContent = "OneBot 未连接";
      if (result.diagnostic) {
        showToast(result.diagnostic, "error");
      } else if (result.error) {
        showToast("OneBot: " + result.error, "error");
      }
    }
  } catch (e) {
    badge.className = "status-badge status-error";
    badge.querySelector(".status-text").textContent = "OneBot 未连接";
  }
}

// ===== 渲染监听对象列表 =====
var roomStatusGen = 0;
var roomAvatarStatusRetryDelays = [11000, 25000];
var roomAvatarStatusRetryTimer;

function invalidateRoomStatuses() {
  clearTimeout(roomAvatarStatusRetryTimer);
  return ++roomStatusGen;
}

function renderRooms(rooms) {
  rooms = Array.isArray(rooms) ? rooms : [];
  invalidateRoomStatuses();
  var list = document.getElementById("rooms-list");
  var count = document.getElementById("room-count");
  count.textContent = rooms.length;
  var headingCount = document.getElementById("rooms-heading-count");
  if (headingCount) headingCount.textContent = rooms.length;

  var avatars = new Map();
  list.querySelectorAll("[data-room-avatar-key]").forEach(function (img) {
    avatars.set(img.dataset.roomAvatarKey, img);
  });
  while (list.firstChild) list.removeChild(list.firstChild);

  updatePreviewRoomSelect(rooms);
  updatePreviewOfflineRoomSelect(rooms);
  updatePreviewDynamicRoomSelect(rooms);
  updateReportPreviewRoomSelect(rooms);

  if (!rooms || rooms.length === 0) {
    var empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "暂无监听对象，点击右上角按钮开始添加。";
    list.appendChild(empty);
    return;
  }

  for (var i = 0; i < rooms.length; i++) {
    var room = rooms[i];
    var avatarKey = JSON.stringify([String(room.groupId || ""), String(room.uid || ""), String(room.roomId || "")]);
    list.appendChild(createRoomItem(room, i, avatarKey, avatars.get(avatarKey)));
    avatars.delete(avatarKey);
  }
}

// 安全地创建单个监听对象列表项
function createRoomItem(room, idx, avatarKey, img) {
  var item = document.createElement("div");
  item.className = "room-item";
  item.setAttribute("data-idx", String(idx));

  // 头像
  if (!img) {
    img = document.createElement("img");
    img.className = "room-avatar";
    img.setAttribute("data-avatar", "");
    img.dataset.roomAvatarKey = avatarKey;
    initRoomAvatar(img);
  }
  item.appendChild(img);

  // 信息
  var info = document.createElement("div");
  info.className = "room-info";

  var nameDiv = document.createElement("div");
  nameDiv.className = "room-name";
  nameDiv.appendChild(document.createTextNode(roomDisplayName(room)));

  var liveTag = document.createElement("span");
  liveTag.className = "live-tag offline";
  liveTag.setAttribute("data-livetag", "");
  liveTag.textContent = "加载中";
  nameDiv.appendChild(document.createTextNode(" "));
  nameDiv.appendChild(liveTag);

  // 个性化标记
  if (room.settings && Object.keys(room.settings).length > 0) {
    var customChip = document.createElement("span");
    customChip.className = "custom-chip";
    customChip.textContent = "个性化";
    customChip.title = "该对象使用了独立设置（未跟随全局）";
    nameDiv.appendChild(document.createTextNode(" "));
    nameDiv.appendChild(customChip);
  }
  info.appendChild(nameDiv);

  var meta = document.createElement("div");
  meta.className = "room-meta";

  var uidSpan = document.createElement("span");
  uidSpan.textContent = "UID: " + (room.uid || "未设置");
  meta.appendChild(uidSpan);

  if (room.roomId) {
    var roomIdSpan = document.createElement("span");
    roomIdSpan.textContent = "房间: " + room.roomId;
    meta.appendChild(roomIdSpan);
  }

  var groupSpan = document.createElement("span");
  if (room.groupId) {
    groupSpan.textContent = "QQ群: " + room.groupId;
  } else {
    var em = document.createElement("em");
    em.style.color = "#666";
    em.textContent = "未设置";
    groupSpan.appendChild(document.createTextNode("QQ群: "));
    groupSpan.appendChild(em);
  }
  meta.appendChild(groupSpan);

  var titleSpan = document.createElement("span");
  titleSpan.setAttribute("data-title", "");
  meta.appendChild(titleSpan);
  info.appendChild(meta);
  item.appendChild(info);

  // 操作按钮：个性化设置直接显示，编辑信息及其余操作收进更多菜单
  var actions = document.createElement("div");
  actions.className = "room-actions";

  var gid = room.groupId || null;
  actions.appendChild(createIconButton("gear", "设置", function () { openRoomSettings(idx); }, "btn btn-sm btn-secondary", "打开该对象的个性化设置"));

  var more = document.createElement("details");
  more.className = "room-more";
  var summary = document.createElement("summary");
  summary.textContent = "•••";
  summary.title = "更多操作";
  summary.setAttribute("aria-label", "更多操作");
  more.appendChild(summary);

  var menu = document.createElement("div");
  menu.className = "room-menu";
  var closeMenu = function () { more.open = false; };
  menu.appendChild(createIconButton("edit", "编辑信息", function () {
    closeMenu();
    openEditRoomModal(idx);
  }, "room-menu-action", "修改该对象的主播 UID、房间号、QQ 群号和备注名称"));
  menu.appendChild(createIconButton("eye", "预览消息", function () {
    closeMenu();
    openMessageTypeModal(idx, "preview");
  }, "room-menu-action", "预览消息"));
  menu.appendChild(createIconButton("send", "发送通知", function () {
    closeMenu();
    openMessageTypeModal(idx, "send");
  }, "room-menu-action", "发送通知"));
  menu.appendChild(createIconButton("test", "发送测试消息", function () {
    closeMenu();
    testSend(gid);
  }, "room-menu-action", "发送测试消息"));
  var deleteBtn = createIconButton("trash", "删除对象", function () {
    closeMenu();
    deleteRoom(idx);
  }, "room-menu-action", "删除对象");
  deleteBtn.classList.add("menu-danger");
  menu.appendChild(deleteBtn);
  more.appendChild(menu);
  actions.appendChild(more);
  item.appendChild(actions);

  return item;
}

// ===== 个性化设置页面 =====
function openRoomSettings(idx) {
  var room = currentConfig.rooms[idx];
  if (!room) return;
  activeRoomSettingsIndex = idx;
  activeRoomSettingsSnapshot = roomSettingsSnapshot(room);
  var body = document.getElementById("room-settings-body");
  while (body.firstChild) body.removeChild(body.firstChild);
  document.getElementById("room-settings-title").textContent = "个性化设置 — " + roomDisplayName(room);
  document.getElementById("room-settings-description").textContent = "当前显示的值会先使用全站默认。保存后，该对象会使用独立设置，之后修改默认设置不会覆盖它。";
  body.appendChild(buildSettingsPanel(room, idx));
  switchView("room-settings", "rooms");
}

function returnToRooms() {
  activeRoomSettingsIndex = null;
  activeRoomSettingsSnapshot = null;
  activeRoomSettingsRows = [];
  switchView("rooms");
}

function openSyncRoomSettingsModal() {
  var idx = activeRoomSettingsIndex;
  var room = idx === null ? null : currentConfig.rooms[idx];
  if (!room) return;
  document.getElementById("sync-settings-description").textContent = "这会清除“" + roomDisplayName(room) + "”的全部个性化设置，并立即改用当前全站默认值。以后修改默认设置时，它也会随之更新。";
  document.getElementById("sync-settings-modal").style.display = "flex";
  document.body.classList.add("modal-open");
}

function closeSyncRoomSettingsModal() {
  document.getElementById("sync-settings-modal").style.display = "none";
  document.body.classList.remove("modal-open");
}

function buildLegacySettingsPanel(room, idx) {
  var panel = document.createElement("div");
  panel.className = "room-settings-panel";

  var intro = document.createElement("div");
  intro.className = "room-settings-title";
  intro.textContent = "保存会将下列项目作为该对象的独立配置。若要重新使用全站默认，请使用页面右上角的“同步为全局默认”。";
  panel.appendChild(intro);

  var settings = room.settings || {};
  var fieldRows = [];
  var lastGroup = null;

  for (var fi = 0; fi < ROOM_SETTING_FIELDS.length; fi++) {
    var field = ROOM_SETTING_FIELDS[fi];
    // 按范畴分组：遇到新分组时插入分组标题
    if (field.group && field.group !== lastGroup) {
      lastGroup = field.group;
      var gtitle = document.createElement("div");
      gtitle.className = "room-settings-group-title";
      gtitle.textContent = field.group;
      panel.appendChild(gtitle);
    }
    var isOverridden = Object.prototype.hasOwnProperty.call(settings, field.key);

    var row = document.createElement("div");
    row.className = "room-setting-row";

    var labelWrap = document.createElement("div");
    labelWrap.className = "room-setting-label-wrap";
    var lbl = document.createElement("span");
    lbl.className = "room-setting-label";
    lbl.textContent = field.label;
    labelWrap.appendChild(lbl);
    var source = document.createElement("small");
    source.className = "room-setting-source";
    source.textContent = isOverridden ? "已个性化" : "当前使用默认值";
    labelWrap.appendChild(source);
    row.appendChild(labelWrap);

    // 控件
    var ctlWrap = document.createElement("div");
    ctlWrap.className = "room-setting-ctl";
    var ctl;
    var globalVal = currentConfig[field.key];
    var overrideVal = isOverridden ? settings[field.key] : undefined;

    if (field.type === "bool") {
      var boolSel = document.createElement("select");
      boolSel.setAttribute("data-field", field.key);
      var optOn = document.createElement("option");
      optOn.value = "1";
      optOn.textContent = "开";
      var optOff = document.createElement("option");
      optOff.value = "0";
      optOff.textContent = "关";
      boolSel.appendChild(optOn);
      boolSel.appendChild(optOff);
      boolSel.value = (overrideVal !== undefined ? overrideVal : globalVal) ? "1" : "0";
      ctl = boolSel;
    } else if (field.type === "number") {
      ctl = document.createElement("input");
      ctl.type = "number";
      ctl.setAttribute("data-field", field.key);
      ctl.min = "0";
      ctl.max = "3600";
      ctl.value = (overrideVal !== undefined ? overrideVal : (globalVal !== undefined ? globalVal : 60));
    } else if (field.type === "textarea") {
      ctl = document.createElement("textarea");
      ctl.setAttribute("data-field", field.key);
      ctl.rows = 3;
      ctl.value = overrideVal !== undefined ? overrideVal : (globalVal || "");
    } else {
      ctl = document.createElement("input");
      ctl.type = "text";
      ctl.setAttribute("data-field", field.key);
      ctl.value = overrideVal !== undefined ? overrideVal : (globalVal || "");
    }
    ctl.className = "room-setting-input";
    ctlWrap.appendChild(ctl);
    row.appendChild(ctlWrap);

    if (isOverridden) {
      row.classList.add("room-setting-overridden");
    }

    panel.appendChild(row);
    fieldRows.push({ field: field, ctl: ctl });
  }

  // 操作按钮
  var btnRow = document.createElement("div");
  btnRow.className = "room-settings-actions";

  var saveBtn = createIconButton("send", "保存个性化设置", function () {
    saveRoomSettings(idx, fieldRows, roomSettingsSnapshot(room));
  }, "btn btn-primary", "保存该对象的个性化设置");
  btnRow.appendChild(saveBtn);
  panel.appendChild(btnRow);

  return panel;
}

function createRoomAiProviderEditor(settings) {
  var options = arguments[1] || {};
  var saved = settings[options.configKey || "aiProviderConfig"];
  var editor = document.createElement("div");
  editor.className = "room-ai-provider-editor";
  var controls = {};
  function field(key, labelText, type, value, placeholder) {
    var group = document.createElement("div");
    group.className = "form-group";
    var label = document.createElement("label");
    label.textContent = labelText;
    var input = document.createElement(type === "select" ? "select" : "input");
    if (type !== "select") input.type = type;
    input.id = (options.idPrefix || "room-ai-") + key;
    label.htmlFor = input.id;
    input.className = "form-control";
    input.value = value || "";
    if (placeholder) input.placeholder = placeholder;
    if (type === "password") input.autocomplete = "new-password";
    group.appendChild(label);
    group.appendChild(input);
    controls[key] = input;
    return group;
  }
  function option(select, value, label) {
    var item = document.createElement("option");
    item.value = value;
    item.textContent = label;
    select.appendChild(item);
  }
  editor.appendChild(field("mode", "AI API 配置方式", "select"));
  option(controls.mode, "global", options.followLabel || "跟随全局大模型配置");
  option(controls.mode, "independent", options.independentLabel || "使用该对象的独立 API");
  controls.mode.value = saved ? "independent" : "global";
  var hint = document.createElement("p");
  hint.className = "field-hint";
  hint.textContent = options.hint || "独立 API 仅用于该对象通知群的 AI 托管。切换服务商会自动填入官方 Base URL，可手动修改；自定义／本地部署需自行填写。切回跟随全局并保存，会移除独立配置。";
  editor.appendChild(hint);
  var fields = document.createElement("div");
  fields.className = "settings-fields room-ai-provider-fields";
  fields.appendChild(field("provider", "服务商", "select"));
  var globalOptions = document.getElementById("select-ai-provider").options;
  for (var i = 0; i < globalOptions.length; i++) option(controls.provider, globalOptions[i].value, globalOptions[i].textContent);
  controls.provider.value = saved && saved.provider || "cloudflare";
  fields.appendChild(field("model", "模型名称", "text", saved && saved.model, "服务商提供的模型 ID"));
  var baseUrlGroup = field("baseUrl", "Base URL", "url", saved && saved.baseUrl, "https://服务商地址/v1");
  fillAiProviderBaseUrl(controls.provider.value, controls.baseUrl, false);
  var apiKeyGroup = field("apiKey", "API Key", "password", "", saved && saved.apiKeyConfigured ? "已配置，留空保留原密钥" : "输入该对象的 API Key");
  var accountGroup = field("accountId", "Cloudflare Account ID", "text", saved && saved.accountId);
  var tokenGroup = field("token", "Cloudflare AI Token", "password", "", saved && saved.tokenConfigured ? "已配置，留空保留原 Token" : "输入该对象的 Token");
  fields.appendChild(baseUrlGroup);
  fields.appendChild(apiKeyGroup);
  fields.appendChild(accountGroup);
  fields.appendChild(tokenGroup);
  var clearKeyGroup = field("clearApiKey", "清除已保存的 API Key", "checkbox");
  var clearTokenGroup = field("clearToken", "清除已保存的 Token", "checkbox");
  clearKeyGroup.classList.add("room-ai-secret-clear");
  clearTokenGroup.classList.add("room-ai-secret-clear");
  fields.appendChild(clearKeyGroup);
  fields.appendChild(clearTokenGroup);
  editor.appendChild(fields);
  function update() {
    var independent = controls.mode.value === "independent";
    fields.hidden = !independent;
    var cloudflare = controls.provider.value === "cloudflare";
    baseUrlGroup.hidden = apiKeyGroup.hidden = clearKeyGroup.hidden = cloudflare;
    accountGroup.hidden = tokenGroup.hidden = clearTokenGroup.hidden = !cloudflare;
    var sameProvider = saved && saved.provider === controls.provider.value;
    controls.apiKey.placeholder = sameProvider && saved.apiKeyConfigured ? "已配置，留空保留原密钥" : "输入该对象的 API Key";
    controls.token.placeholder = sameProvider && saved.tokenConfigured ? "已配置，留空保留原 Token" : "输入该对象的 Token";
  }
  controls.mode.addEventListener("change", update);
  controls.provider.addEventListener("change", function () {
    fillAiProviderBaseUrl(controls.provider.value, controls.baseUrl, true);
    controls.apiKey.value = controls.token.value = "";
    controls.clearApiKey.checked = controls.clearToken.checked = false;
    update();
  });
  update();
  return {
    element: editor,
    collect: function () {
      if (controls.mode.value === "global") return null;
      var provider = controls.provider.value;
      var value = { provider: provider, model: controls.model.value.trim() };
      if (provider === "cloudflare") {
        value.accountId = controls.accountId.value.trim();
        if (controls.token.value.trim()) value.token = controls.token.value.trim();
        if (controls.clearToken.checked) value.clearToken = true;
      } else {
        value.baseUrl = controls.baseUrl.value.trim();
        if (!value.baseUrl || !value.model) throw new Error("独立 AI API 需要填写 Base URL 和模型名称");
        if (controls.apiKey.value.trim()) value.apiKey = controls.apiKey.value.trim();
        if (controls.clearApiKey.checked) value.clearApiKey = true;
      }
      return value;
    }
  };
}

function setPersonalSectionEnabled(section, enabled) {
  section.classList.toggle("is-disabled", !enabled);
  var controls = section.querySelectorAll("input, textarea, select, button");
  for (var i = 0; i < controls.length; i++) controls[i].disabled = !enabled;
}

function insertRoomTemplateVariable(textarea, variable) {
  var value = "{{" + variable + "}}";
  var start = textarea.selectionStart;
  var end = textarea.selectionEnd;
  textarea.value = textarea.value.substring(0, start) + value + textarea.value.substring(end);
  textarea.focus();
  textarea.setSelectionRange(start + value.length, start + value.length);
}

async function previewRoomTemplate(room, type, template, atAll) {
  if (!template.trim()) {
    showToast("模板为空，无法预览", "error");
    return;
  }
  var uid = room.uid || room.roomId || "";
  var endpoint = type === "offline" ? "/api/preview-offline-template" : "/api/preview-template";
  try {
    var result = await api(endpoint, "POST", { template: template, uid: uid, atAll: !!atAll });
    if (!result.ok) return;
    var section = document.getElementById("preview-section");
    var content = document.getElementById("preview-content");
    section.style.display = "flex";
    document.body.classList.add("modal-open");
    renderPreviewMessage(result.message, content);
    section.scrollIntoView({ behavior: "smooth" });
  } catch (e) {
    showToast("预览失败: " + e.message, "error");
  }
}

function parseFollowerMilestones(value) {
  var values = String(value || "").split(/[,，\s]+/), out = [], seen = {};
  for (var i = 0; i < values.length; i++) {
    if (!values[i]) continue;
    var n = Number(values[i]);
    if (!Number.isInteger(n) || n < 1 || n > 1000000000000) throw new Error("粉丝阶段必须是 1 到 1 万亿之间的整数");
    if (!seen[n]) { seen[n] = true; out.push(n); }
  }
  return out.sort(function (a, b) { return a - b; });
}

async function previewFollowerTemplate(room, type, template, trendTemplate) {
  if (!template || !template.trim()) { showToast("模板为空，无法预览", "error"); return; }
  try {
    var uid = String(room.uid || "");
    var result = await api("/api/preview-followers", "POST", {
      uid: uid, type: type, template: template, trendTemplate: trendTemplate || "",
      fans: fetchedFollowerCounts[uid]
    });
    var section = document.getElementById("preview-section");
    var content = document.getElementById("preview-content");
    section.style.display = "flex";
    document.body.classList.add("modal-open");
    renderPreviewMessage(result.message, content);
    section.scrollIntoView({ behavior: "smooth" });
  } catch (e) { showToast("预览失败: " + e.message, "error"); }
}

async function resetRoomTemplates(idx) {
  var room = currentConfig.rooms[idx];
  if (!room) return;
  var settings = {};
  var current = room.settings || {};
  for (var key in current) {
    if (Object.prototype.hasOwnProperty.call(current, key) && key !== "messageTemplate" && key !== "offlineTemplate") {
      settings[key] = current[key];
    }
  }
  try {
    var result = await api("/api/rooms/" + idx, "PUT", { settings: settings, expectedRoom: activeRoomSettingsSnapshot });
    currentConfig.rooms = result.rooms;
    renderRooms(result.rooms);
    openRoomSettings(idx);
    showToast("已恢复开播、下播模板为全站默认", "success");
    refreshRoomStatuses();
  } catch (e) {
    showToast("恢复失败: " + e.message, "error");
  }
}

function buildSettingsPanel(room, idx) {
  var panel = document.createElement("div");
  panel.className = "settings-stack room-settings-stack";

  var intro = document.createElement("div");
  intro.className = "room-settings-note";
  intro.textContent = "保存会将下列项目作为该对象的独立配置。若要重新使用全站默认，请使用页面右上角的“同步为全局默认”。";
  panel.appendChild(intro);

  var settings = room.settings || {};
  var fieldRows = [];
  var snapshot = roomSettingsSnapshot(room);

  function saveSettings() { saveRoomSettings(idx, fieldRows, snapshot); }

  function fieldFor(key) {
    for (var i = 0; i < ROOM_SETTING_FIELDS.length; i++) {
      if (ROOM_SETTING_FIELDS[i].key === key) return ROOM_SETTING_FIELDS[i];
    }
    return null;
  }

  function valueFor(field) {
    if (Object.prototype.hasOwnProperty.call(settings, field.key)) return settings[field.key];
    if (field.key === "adminLogsEnabled") return true;
    if (["atAllLive", "atAllOffline", "qqNotificationsEnabled", "aiPokeEnabled", "aiAnchorAutoReply"].includes(field.key)) return false;
    if (currentConfig[field.key] !== undefined) return currentConfig[field.key];
    return DANMU_AI_DEFAULTS[field.key];
  }

  function createSection(title, description) {
    var section = document.createElement("section");
    section.className = "content-card settings-section";
    var heading = document.createElement("div");
    heading.className = "section-heading";
    var copy = document.createElement("div");
    var h2 = document.createElement("h2");
    h2.textContent = title;
    var p = document.createElement("p");
    p.textContent = description;
    copy.appendChild(h2);
    copy.appendChild(p);
    heading.appendChild(copy);
    section.appendChild(heading);
    return section;
  }

  function createToggle(key, description, compact) {
    var field = fieldFor(key);
    var label = document.createElement("label");
    label.className = "setting-row" + (compact ? " compact-setting" : "");
    var copy = document.createElement("span");
    var strong = document.createElement("strong");
    strong.textContent = field.label;
    copy.appendChild(strong);
    if (description) {
      var small = document.createElement("small");
      small.textContent = description;
      copy.appendChild(small);
    }
    var toggle = document.createElement("span");
    toggle.className = "toggle";
    var ctl = document.createElement("input");
    ctl.type = "checkbox";
    ctl.checked = !!valueFor(field);
    ctl.setAttribute("data-field", key);
    var slider = document.createElement("span");
    slider.className = "toggle-slider";
    toggle.appendChild(ctl);
    toggle.appendChild(slider);
    label.appendChild(copy);
    label.appendChild(toggle);
    fieldRows.push({ field: field, ctl: ctl });
    return { element: label, ctl: ctl };
  }

  function createField(key, placeholder) {
    var field = fieldFor(key);
    var group = document.createElement("div");
    group.className = "form-group" + (field.type === "number" ? " form-group-small" : "");
    var label = document.createElement("label");
    label.textContent = field.label;
    var ctl;
    if (field.type === "inheritedBool") {
      ctl = document.createElement("select");
      ctl.className = "form-control";
      [["", "跟随全局"], ["true", "开启"], ["false", "关闭"]].forEach(function (item) {
        var option = document.createElement("option");
        option.value = item[0];
        option.textContent = item[1];
        ctl.appendChild(option);
      });
    } else if (field.type === "danmuTriggerMode") {
      ctl = document.createElement("select");
      ctl.className = "form-control";
      [["all", "自由闲聊（无需触发词）"], ["keyword", "包含关键词时回复"]].forEach(function (item) {
        var option = document.createElement("option"); option.value = item[0]; option.textContent = item[1]; ctl.appendChild(option);
      });
    } else if (field.type === "textarea" || field.type === "blockedWords" || field.type === "danmuKeywords") {
      ctl = document.createElement("textarea");
      ctl.rows = 5;
      ctl.className = "template-textarea room-template-input";
    } else {
      ctl = document.createElement("input");
      ctl.type = field.type === "number" ? "number" : "text";
      ctl.className = "form-control";
      if (field.type === "number") { ctl.min = "0"; ctl.max = "3600"; }
    }
    ctl.setAttribute("data-field", key);
    ctl.placeholder = placeholder || "";
    if (key === "aiAnchorQQ") { ctl.rows = 3; ctl.maxLength = 1000; }
    if (key === "adminQQs") { ctl.rows = 3; ctl.maxLength = 1000; }
    if (key === "aiRolePrompt" || key === "danmuAiRolePrompt") {
      ctl.rows = 6;
      ctl.maxLength = 4000;
      ctl.classList.add("ai-role-prompt");
    }
    if (key === "aiLiveStatusTemplate" || key === "aiDynamicTemplate") {
      ctl.maxLength = 5000;
    } else if (key === "todayMealTemplate" || key === "followerChampagneTemplate" || key === "followerMilestoneTemplate" || key === "followerBoardTemplate" || key === "followerBoardPositiveTemplate" || key === "followerBoardNegativeTemplate" || key === "guardMonitorTemplate") {
      ctl.maxLength = 2000;
    }
    if (key === "followerChampagneStep") { ctl.min = "1"; ctl.max = "1000000000"; }
    var value = field.type === "inheritedBool" ? settings[key] : valueFor(field);
    ctl.value = value !== undefined && value !== null ? value : "";
    if (key === "aiAnchorQQ" || key === "adminQQs") ctl.value = String(ctl.value).replace(/,/g, "\n");
    if (key === "adminQQs") {
      ctl.id = "room-settings-admin-qqs";
      label.htmlFor = ctl.id;
    }
    if (field.type === "blockedWords") { ctl.value = Array.isArray(value) ? value.join("\n") : ""; ctl.maxLength = 40500; ctl.rows = 7; }
    if (key === "moderationWarningTemplate") ctl.maxLength = 2000;
    if (key === "moderationOcrMinConfidence") { ctl.min = "0"; ctl.max = "1"; ctl.step = "0.05"; }
    if (DANMU_AI_NUMBER_LIMITS[key]) { ctl.min = String(DANMU_AI_NUMBER_LIMITS[key][0]); ctl.max = String(DANMU_AI_NUMBER_LIMITS[key][1]); ctl.step = "1"; }
    if (field.type === "danmuKeywords") { ctl.value = Array.isArray(value) ? value.join("\n") : ""; ctl.maxLength = 810; ctl.rows = 3; }
    group.appendChild(label);
    group.appendChild(ctl);
    fieldRows.push({ field: field, ctl: ctl });
    return { element: group, ctl: ctl };
  }

  // 直播监测与消息模板同属通知配置，放在模板编辑器上方以便一起调整和预览。
  var atAllLiveToggle = createToggle("atAllLive", "发送开播提醒时通知全群", false);
  var atAllOfflineToggle = createToggle("atAllOffline", "发送下播提醒时通知全群", false);
  var liveNotifyToggle = createToggle("liveNotify", "主播开播后发送通知", false);
  var offlineNotifyToggle = createToggle("offlineNotify", "主播结束直播后发送通知", false);

  var aiSection = createSection("AI 托管", "支持引用原文和最近 6 轮对话；对话记忆按群与成员隔离，20 分钟后失效。");
  aiSection.classList.add("ai-management-section");
  var aiToggle = createToggle("aiEnabled", "对该对象的通知群生效", false);
  var aiFields = document.createElement("div");
  aiFields.className = "settings-fields ai-settings";
  var rolePromptField = createField("aiRolePrompt", "定义该主播对应群里的机器人身份、语气、职责和回答范围...");
  rolePromptField.element.classList.add("ai-role-prompt-group");
  var rolePromptHint = document.createElement("p");
  rolePromptHint.className = "field-hint";
  rolePromptHint.textContent = "仅对此主播对应的 QQ 群生效；留空时会使用全局角色设定。";
  rolePromptField.element.appendChild(rolePromptHint);
  aiFields.appendChild(rolePromptField.element);
  var anchorField = createField("aiAnchorQQ", "每行一个 QQ，或用逗号分隔；留空不识别主播身份");
  var anchorHint = document.createElement("p");
  anchorHint.className = "field-hint";
  anchorHint.textContent = "该对象可配置最多 20 个主播 QQ，支持逗号、分号、空格或换行分隔，重复账号自动合并。只匹配平台发送者，名单中任一账号均视为主播；留空禁用本对象的主播识别。";
  anchorField.element.appendChild(anchorHint);
  aiFields.appendChild(anchorField.element);
  aiFields.appendChild(createToggle("aiAnchorAutoReply", "主播无须 @ 即可交流，至少间隔 5 秒，遵守保密规则", false).element);
  aiFields.appendChild(createToggle("aiPokeEnabled", "有人戳机器人时回复预设文案", false).element);
  aiFields.appendChild(createField("aiAtReply", "当群里 @ 机器人时回复的内容...").element);
  aiFields.appendChild(createField("aiPokeReply", "当被戳一戳时回复的内容...").element);
  aiFields.appendChild(createField("aiCooldownSec", "60").element);

  var ruleField = fieldFor("aiRules");
  var roomRuleEditor = document.createElement("div");
  roomRuleEditor.className = "ai-rule-editor";
  var roomRuleHeading = document.createElement("div");
  roomRuleHeading.className = "ai-rule-heading";
  var roomRuleCopy = document.createElement("div");
  var roomRuleTitle = document.createElement("strong");
  roomRuleTitle.textContent = "预设回复";
  var roomRuleDescription = document.createElement("small");
  roomRuleDescription.textContent = "仅对此主播对应的 QQ 群生效。命中后直接回复，不会调用 AI。";
  roomRuleCopy.appendChild(roomRuleTitle);
  roomRuleCopy.appendChild(roomRuleDescription);
  var addRoomRuleButton = document.createElement("button");
  addRoomRuleButton.type = "button";
  addRoomRuleButton.className = "btn btn-quiet";
  addRoomRuleButton.textContent = "添加规则";
  roomRuleHeading.appendChild(roomRuleCopy);
  roomRuleHeading.appendChild(addRoomRuleButton);
  var roomRuleList = document.createElement("div");
  roomRuleList.className = "ai-rule-list";
  renderAiRules(valueFor(ruleField) || [], roomRuleList);
  addRoomRuleButton.addEventListener("click", function () { roomRuleList.appendChild(createAiRuleRow()); });
  roomRuleEditor.appendChild(roomRuleHeading);
  roomRuleEditor.appendChild(roomRuleList);
  var roomRuleHint = document.createElement("p");
  roomRuleHint.className = "field-hint";
  roomRuleHint.textContent = "回复支持：{{status}}（机器人状态）、{{rooms}}（监听数量）、{{groupId}}（QQ群号）。";
  roomRuleEditor.appendChild(roomRuleHint);
  fieldRows.push({ field: ruleField, ctl: roomRuleList });

  var aiManagementLayout = document.createElement("div");
  aiManagementLayout.className = "ai-management-layout";
  var aiBasicsPane = document.createElement("div");
  aiBasicsPane.className = "ai-management-pane ai-management-basics";
  aiBasicsPane.appendChild(aiToggle.element);
  aiBasicsPane.appendChild(aiFields);
  var aiRulesPane = document.createElement("div");
  aiRulesPane.className = "ai-management-pane ai-management-rules";
  aiRulesPane.appendChild(roomRuleEditor);
  aiManagementLayout.appendChild(aiBasicsPane);
  aiManagementLayout.appendChild(aiRulesPane);
  aiSection.appendChild(aiManagementLayout);
  var roomAiProvider = createRoomAiProviderEditor(settings);
  aiSection.appendChild(roomAiProvider.element);
  fieldRows.push({ field: { key: "aiProviderConfig", type: "aiProviderConfig" }, ctl: roomAiProvider });

  aiToggle.ctl.addEventListener("change", function () {
    setPersonalSectionEnabled(aiFields, aiToggle.ctl.checked);
    setPersonalSectionEnabled(aiRulesPane, aiToggle.ctl.checked);
  });
  setPersonalSectionEnabled(aiFields, aiToggle.ctl.checked);
  setPersonalSectionEnabled(aiRulesPane, aiToggle.ctl.checked);

  var danmuAiSection = createSection("直播间 AI 回复", "根据最近弹幕自然接话，无需 @ 或发暗号；也会在合适的时候保持安静。");
  danmuAiSection.classList.add("danmu-ai-section", "danmu-ai-room");
  var danmuAiHeading = danmuAiSection.querySelector(".section-heading");
  danmuAiHeading.classList.add("danmu-ai-heading");
  danmuAiHeading.firstElementChild.classList.add("danmu-ai-heading-copy");
  var danmuAiIcon = document.createElement("span");
  danmuAiIcon.className = "danmu-ai-icon";
  danmuAiIcon.setAttribute("aria-hidden", "true");
  danmuAiIcon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H7l-4 3v-6a7.5 7.5 0 0 1-1-4.5A7.5 7.5 0 0 1 9.5 4H11"/><path d="m17 2 1.1 3.9L22 7l-3.9 1.1L17 12l-1.1-3.9L12 7l3.9-1.1L17 2Z"/><path d="M7 12h6M7 15h4"/></svg>';
  danmuAiHeading.insertBefore(danmuAiIcon, danmuAiHeading.firstChild);
  var danmuAiScope = document.createElement("span");
  danmuAiScope.className = "danmu-ai-badge";
  danmuAiScope.textContent = "当前直播间";
  danmuAiHeading.appendChild(danmuAiScope);
  var roomDanmuToggle = createToggle("danmuAiEnabled", "仅对当前直播间生效，保存本页设置后启用", false);
  roomDanmuToggle.element.classList.add("danmu-ai-enable-row");
  danmuAiSection.appendChild(roomDanmuToggle.element);
  var danmuAiBody = document.createElement("div");
  danmuAiBody.className = "danmu-ai-body";
  var danmuAiLayout = document.createElement("div");
  danmuAiLayout.className = "danmu-ai-layout";
  function createDanmuPanel(title, description, extraClass) {
    var panel = document.createElement("div");
    panel.className = "danmu-ai-panel " + extraClass;
    var heading = document.createElement("div");
    heading.className = "danmu-ai-panel-heading";
    var titleElement = document.createElement("h3");
    titleElement.textContent = title;
    var caption = document.createElement("p");
    caption.textContent = description;
    heading.appendChild(titleElement);
    heading.appendChild(caption);
    panel.appendChild(heading);
    return panel;
  }
  function createDanmuField(key, placeholder, hint) {
    var field = createField(key, placeholder);
    field.ctl.id = "room-danmu-setting-" + key;
    field.element.querySelector("label").htmlFor = field.ctl.id;
    if (hint) {
      var caption = document.createElement("p");
      caption.className = "field-hint";
      caption.textContent = hint;
      field.element.appendChild(caption);
    }
    return field;
  }
  var danmuAiChat = createDanmuPanel("聊天方式与风格", "自然闲聊，或只回应你设定的关键词。", "danmu-ai-chat-panel");
  var danmuAiFields = document.createElement("div");
  danmuAiFields.className = "danmu-ai-chat-fields";
  var danmuModeField = createDanmuField("danmuAiTriggerMode");
  var danmuKeywordsField = createDanmuField("danmuAiTriggerKeywords", "问问小助手", "每行一个，最多 10 个；关键词模式下留空不会触发。");
  danmuAiFields.appendChild(danmuModeField.element);
  danmuAiFields.appendChild(danmuKeywordsField.element);
  var danmuStyleField = createDanmuField("danmuAiRolePrompt", "例如：轻松幽默，偶尔吐槽，像普通观众一样聊天。", "留空即可使用默认风格，不需要编写角色设定。");
  danmuStyleField.ctl.rows = 5;
  danmuAiFields.appendChild(danmuStyleField.element);
  danmuAiChat.appendChild(danmuAiFields);
  danmuAiLayout.appendChild(danmuAiChat);
  var danmuAiPace = createDanmuPanel("回复节奏", "为直播间留出自然的聊天空间。", "danmu-ai-pace-panel");
  var danmuAiNumbers = document.createElement("div");
  danmuAiNumbers.className = "danmu-ai-number-grid";
  danmuAiNumbers.appendChild(createDanmuField("danmuAiCooldownSec", "15", "房间内两次回复的最短间隔").element);
  danmuAiNumbers.appendChild(createDanmuField("danmuAiUserCooldownSec", "60", "同一观众再次触发的间隔").element);
  danmuAiNumbers.appendChild(createDanmuField("danmuAiMaxReplyLength", "20", "默认 20 字，实际长度取决于账号权限").element);
  danmuAiPace.appendChild(danmuAiNumbers);
  danmuAiLayout.appendChild(danmuAiPace);
  function updateRoomDanmuTrigger() {
    danmuKeywordsField.ctl.disabled = danmuModeField.ctl.value !== "keyword";
    danmuKeywordsField.element.hidden = danmuKeywordsField.ctl.disabled;
  }
  danmuModeField.ctl.addEventListener("change", updateRoomDanmuTrigger);
  updateRoomDanmuTrigger();
  danmuAiBody.appendChild(danmuAiLayout);
  var roomDanmuContext = document.createElement("details");
  roomDanmuContext.className = "danmu-ai-panel danmu-ai-context";
  var roomDanmuContextTitle = document.createElement("summary");
  var roomDanmuContextLabel = document.createElement("span");
  roomDanmuContextLabel.className = "danmu-ai-context-label";
  var roomDanmuContextName = document.createElement("strong");
  roomDanmuContextName.textContent = "上下文与记忆";
  var roomDanmuContextCaption = document.createElement("small");
  roomDanmuContextCaption.textContent = "让每次接话都能跟上正在聊的话题";
  roomDanmuContextLabel.appendChild(roomDanmuContextName);
  roomDanmuContextLabel.appendChild(roomDanmuContextCaption);
  roomDanmuContextTitle.appendChild(roomDanmuContextLabel);
  roomDanmuContext.appendChild(roomDanmuContextTitle);
  var roomDanmuContextContent = document.createElement("div");
  roomDanmuContextContent.className = "danmu-ai-context-content";
  var roomDanmuContextHint = document.createElement("p");
  roomDanmuContextHint.className = "field-hint";
  roomDanmuContextHint.textContent = "结合最近弹幕、已发送回复与当前观众的连续对话。关键词模式也会参考普通聊天；记忆在重启后清空。";
  roomDanmuContextContent.appendChild(roomDanmuContextHint);
  var roomDanmuContextFields = document.createElement("div");
  roomDanmuContextFields.className = "danmu-ai-context-grid";
  [["danmuAiContextWindowSec", "只参考该时间段内的近期聊天"], ["danmuAiContextMaxMessages", "近期聊天的最大保留条数"],
    ["danmuAiMemoryTtlSec", "较早聊天与观众问答的保留时间"], ["danmuAiHistoryRounds", "设为 0，仅关闭个人多轮对话"]].forEach(function (item) {
    roomDanmuContextFields.appendChild(createDanmuField(item[0], String(DANMU_AI_DEFAULTS[item[0]]), item[1]).element);
  });
  roomDanmuContextContent.appendChild(roomDanmuContextFields);
  roomDanmuContext.appendChild(roomDanmuContextContent);
  danmuAiBody.appendChild(roomDanmuContext);
  var roomDanmuModelPanel = createDanmuPanel("模型服务", "选择用于这个直播间的聊天模型。", "danmu-ai-model-panel");
  var roomDanmuProvider = createRoomAiProviderEditor(settings, {
    configKey: "danmuAiProviderConfig", idPrefix: "room-danmu-ai-",
    followLabel: "跟随全局直播间 AI 模型", independentLabel: "使用该直播间的独立 API",
    hint: "跟随时依次使用全局直播间 AI 模型、全局大模型服务；独立 API 仅用于本直播间回复。切回跟随并保存会移除独立配置。"
  });
  var roomDanmuProviderHost = document.createElement("div");
  roomDanmuProviderHost.className = "danmu-ai-provider-host";
  roomDanmuProviderHost.appendChild(roomDanmuProvider.element);
  roomDanmuModelPanel.appendChild(roomDanmuProviderHost);
  danmuAiBody.appendChild(roomDanmuModelPanel);
  danmuAiSection.appendChild(danmuAiBody);
  fieldRows.push({ field: { key: "danmuAiProviderConfig", type: "aiProviderConfig" }, ctl: roomDanmuProvider });
  var roomDanmuFooter = document.createElement("div");
  roomDanmuFooter.className = "danmu-ai-footer danmu-ai-room-footer";
  var danmuAiHint = document.createElement("p");
  danmuAiHint.className = "field-hint";
  danmuAiHint.textContent = "使用已登录的 B站账号发言，忽略自己的弹幕。同一直播间有多个监听对象时，使用第一个开启此功能的对象配置。";
  roomDanmuFooter.appendChild(danmuAiHint);
  danmuAiSection.appendChild(roomDanmuFooter);

  var todayMealSection = createSection("今日三餐", "仅在开启时响应今日早餐、午餐、晚餐和夜宵指令；可覆盖全局开关、冷却时间和回复模板。");
  todayMealSection.classList.add("room-today-meal-section");
  var todayMealToggle = createToggle("todayMealEnabled", "对该对象的通知群生效", false);
  var todayMealFields = document.createElement("div");
  todayMealFields.className = "settings-fields room-today-meal-fields";
  var todayMealCooldownField = createField("todayMealCooldownSec", "3");
  todayMealCooldownField.element.classList.add("today-meal-cooldown-group");
  todayMealFields.appendChild(todayMealCooldownField.element);
  var todayMealTemplateEditor = createStatusQueryTemplateEditor("todayMealTemplate", "回复模板", "可用变量会替换为本次餐次和随机推荐的食物。", [
    { key: "mealType", label: "餐次" }, { key: "mealName", label: "推荐食物" }
  ], "today-meal");
  todayMealTemplateEditor.classList.add("room-today-meal-template");
  todayMealFields.appendChild(todayMealTemplateEditor);
  var todayMealMenusField = fieldFor("todayMealMenus");
  var todayMealMenusEditor = document.createElement("div");
  todayMealMenusEditor.className = "today-meal-menu-editor room-today-meal-menu-editor";
  renderTodayMealMenuEditor(valueFor(todayMealMenusField) || {}, todayMealMenusEditor);
  var todayMealMenusGroup = document.createElement("div");
  todayMealMenusGroup.className = "form-group today-meal-menu-group";
  var todayMealMenuHeading = document.createElement("div");
  todayMealMenuHeading.className = "today-meal-menu-heading";
  var todayMealMenusLabel = document.createElement("label");
  todayMealMenusLabel.textContent = "本地预设菜单";
  var todayMealRefreshButton = document.createElement("button");
  todayMealRefreshButton.type = "button";
  todayMealRefreshButton.className = "btn btn-quiet";
  todayMealRefreshButton.textContent = "一键抓取近三个月热门餐品";
  todayMealRefreshButton.addEventListener("click", function () { scrapeTodayMealMenusForEditor(todayMealMenusEditor, todayMealRefreshButton); });
  var todayMealMenusHint = document.createElement("p");
  todayMealMenusHint.className = "field-hint";
  todayMealMenusHint.textContent = "抓取结果会按餐次加入当前编辑器；点击本对象的“保存设置”后生效。";
  todayMealMenuHeading.appendChild(todayMealMenusLabel);
  todayMealMenuHeading.appendChild(todayMealRefreshButton);
  todayMealMenusGroup.appendChild(todayMealMenuHeading);
  todayMealMenusGroup.appendChild(todayMealMenusEditor);
  todayMealMenusGroup.appendChild(todayMealMenusHint);
  todayMealFields.appendChild(todayMealMenusGroup);
  fieldRows.push({ field: todayMealMenusField, ctl: todayMealMenusEditor });
  todayMealSection.appendChild(todayMealToggle.element);
  todayMealSection.appendChild(todayMealFields);
  todayMealToggle.ctl.addEventListener("change", function () { setPersonalSectionEnabled(todayMealFields, todayMealToggle.ctl.checked); });
  setPersonalSectionEnabled(todayMealFields, todayMealToggle.ctl.checked);

  var moderationSection = createSection("自动群管理", "为本群配置屏蔽词和处理方式。普通消息无需 @ 机器人即可检测。");
  moderationSection.classList.add("moderation-settings-section");
  moderationSection.appendChild(createToggle("moderationEnabled", "命中词库后撤回整条消息并 @ 发送者警告", false).element);
  moderationSection.appendChild(createToggle("moderationOcrEnabled", "优先在服务器本地 OCR；识别不可靠时可使用 AI 兜底", false).element);
  moderationSection.appendChild(createToggle("moderationAiFallbackEnabled", "OCR 失败时，向本群配置的大模型提交图片，用固定提示词提取文字与画面描述；须支持图片输入", false).element);
  var moderationFields = document.createElement("div"); moderationFields.className = "settings-fields moderation-fields";
  var blockedWordsField = createField("moderationBlockedWords", "每行一个屏蔽词；留空表示本群使用空词库");
  blockedWordsField.element.classList.add("moderation-words");
  moderationFields.appendChild(blockedWordsField.element);
  moderationFields.appendChild(createField("moderationWarningTemplate", "可用变量：{{source}}、{{result}}、{{userId}}、{{groupId}}").element);
  moderationFields.appendChild(createField("moderationWarningCooldownSec", "10").element);
  moderationFields.appendChild(createField("moderationOcrMinConfidence", "0.8").element);
  moderationSection.appendChild(moderationFields);
  var moderationHint = document.createElement("p"); moderationHint.className = "field-hint";
  moderationHint.textContent = "词库最多 500 个词，每词最多 80 字，忽略大小写、全半角、空白和零宽字符。警告冷却不影响撤回；撤回失败会明确提示。保存后这些设置仅对本群生效。";
  moderationSection.appendChild(moderationHint);
  ModerationUi.mount(moderationSection, {
    enabled: moderationSection.querySelector('[data-field="moderationEnabled"]'),
    words: blockedWordsField.ctl,
    ocr: moderationSection.querySelector('[data-field="moderationOcrEnabled"]'),
    ai: moderationSection.querySelector('[data-field="moderationAiFallbackEnabled"]'),
    warning: moderationSection.querySelector('[data-field="moderationWarningTemplate"]'),
    cooldown: moderationSection.querySelector('[data-field="moderationWarningCooldownSec"]'),
    confidence: moderationSection.querySelector('[data-field="moderationOcrMinConfidence"]')
  }, { room: true, index: idx, parse: collectBlockedWords, notify: showToast, onSave: saveSettings });

  var todayDrinkSection = createSection("今日饮品", "仅在开启时响应今日饮品、今日喝什么和今日喝啥指令；可覆盖全局开关、冷却时间、模板和本地饮品菜单。");
  todayDrinkSection.classList.add("room-today-meal-section");
  var todayDrinkToggle = createToggle("todayDrinkEnabled", "对该对象的通知群生效", false);
  var todayDrinkFields = document.createElement("div");
  todayDrinkFields.className = "settings-fields room-today-meal-fields";
  var todayDrinkCooldownField = createField("todayDrinkCooldownSec", "3");
  todayDrinkCooldownField.element.classList.add("today-meal-cooldown-group");
  todayDrinkFields.appendChild(todayDrinkCooldownField.element);
  var todayDrinkTemplateEditor = createStatusQueryTemplateEditor("todayDrinkTemplate", "回复模板", "可用变量会替换为本次随机推荐的饮品。", [{ key: "drinkName", label: "推荐饮品" }], "today-drink");
  todayDrinkTemplateEditor.classList.add("room-today-meal-template");
  todayDrinkFields.appendChild(todayDrinkTemplateEditor);
  var todayDrinkMenusField = fieldFor("todayDrinkMenus");
  var todayDrinkMenusEditor = document.createElement("div");
  todayDrinkMenusEditor.className = "today-drink-menu-editor room-today-meal-menu-editor";
  renderTodayDrinkMenuEditor(valueFor(todayDrinkMenusField) || [], todayDrinkMenusEditor);
  var todayDrinkMenusGroup = document.createElement("div");
  todayDrinkMenusGroup.className = "form-group today-meal-menu-group";
  var todayDrinkMenuHeading = document.createElement("div"); todayDrinkMenuHeading.className = "today-meal-menu-heading";
  var todayDrinkMenusLabel = document.createElement("label"); todayDrinkMenusLabel.textContent = "本地预设菜单";
  var todayDrinkRefreshButton = document.createElement("button"); todayDrinkRefreshButton.type = "button"; todayDrinkRefreshButton.className = "btn btn-quiet"; todayDrinkRefreshButton.textContent = "一键抓取近三月在售饮品";
  todayDrinkRefreshButton.addEventListener("click", function () { scrapeTodayDrinkMenusForEditor(todayDrinkMenusEditor, todayDrinkRefreshButton); });
  todayDrinkMenuHeading.appendChild(todayDrinkMenusLabel); todayDrinkMenuHeading.appendChild(todayDrinkRefreshButton);
  var todayDrinkMenusHint = document.createElement("p"); todayDrinkMenusHint.className = "field-hint"; todayDrinkMenusHint.textContent = "饮品名称须使用“饮品名（饮品品牌）”格式；机器人会自由绘制配图。";
  todayDrinkMenusGroup.appendChild(todayDrinkMenuHeading); todayDrinkMenusGroup.appendChild(todayDrinkMenusEditor); todayDrinkMenusGroup.appendChild(todayDrinkMenusHint);
  todayDrinkFields.appendChild(todayDrinkMenusGroup);
  fieldRows.push({ field: todayDrinkMenusField, ctl: todayDrinkMenusEditor });
  todayDrinkSection.appendChild(todayDrinkToggle.element); todayDrinkSection.appendChild(todayDrinkFields);
  todayDrinkToggle.ctl.addEventListener("change", function () { setPersonalSectionEnabled(todayDrinkFields, todayDrinkToggle.ctl.checked); });
  setPersonalSectionEnabled(todayDrinkFields, todayDrinkToggle.ctl.checked);

  function createFollowerTemplateEditor(key, title, hint, type, trendTemplateCtl) {
    var field = createField(key, "在此输入" + title + "...");
    field.element.classList.add("room-template-editor");
    field.element.querySelector("label").textContent = title;
    var note = document.createElement("p"); note.className = "field-hint"; note.textContent = hint;
    var actions = document.createElement("div"); actions.className = "room-template-editor-actions";
    var previewButton = document.createElement("button"); previewButton.className = "btn btn-secondary btn-sm"; previewButton.type = "button"; previewButton.textContent = "预览此对象";
    previewButton.addEventListener("click", function () { previewFollowerTemplate(room, type, field.ctl.value, trendTemplateCtl ? trendTemplateCtl.value : ""); });
    actions.appendChild(previewButton); field.element.appendChild(note); field.element.appendChild(actions);
    return field;
  }

  var champagneSection = createSection("涨粉香槟", "粉丝数按设定间隔增长或跨越粉丝阶段时发送庆祝消息；设置与模板仅对当前对象的通知群生效。");
  champagneSection.classList.add("room-template-section", "room-follower-section", "room-follower-champagne-section");
  var champagneHeading = champagneSection.querySelector(".section-heading");
  champagneHeading.classList.add("follower-section-heading");
  var champagneKicker = document.createElement("span");
  champagneKicker.className = "follower-section-kicker";
  champagneKicker.textContent = "ROOM GROWTH";
  champagneHeading.firstChild.insertBefore(champagneKicker, champagneHeading.firstChild.firstChild);
  var roomFollowerFetchButton = document.createElement("button");
  roomFollowerFetchButton.className = "btn btn-follower-fetch btn-sm";
  roomFollowerFetchButton.type = "button";
  roomFollowerFetchButton.textContent = "立即获取粉丝数";
  var roomFollowerFetchResult = document.createElement("div");
  roomFollowerFetchResult.className = "follower-fetch-result room-follower-fetch-result";
  roomFollowerFetchResult.hidden = true;
  roomFollowerFetchResult.setAttribute("aria-live", "polite");
  roomFollowerFetchButton.addEventListener("click", function () { fetchFollowers(roomFollowerFetchButton, room.uid || "", roomFollowerFetchResult); });
  champagneHeading.appendChild(roomFollowerFetchButton);
  var champagneToggle = createToggle("followerChampagneEnabled", "对该对象的通知群生效", false);
  var champagneFields = document.createElement("div"); champagneFields.className = "settings-fields room-template-fields room-follower-fields";
  var champagneStepField = createField("followerChampagneStep", "100");
  champagneStepField.element.classList.add("room-follower-number-field");
  champagneFields.appendChild(champagneStepField.element);
  var champagneTemplateField = createFollowerTemplateEditor("followerChampagneTemplate", "涨粉庆祝模板", "可用变量：{{name}}、{{fans}}、{{delta}} 或 {{change}}。", "champagne");
  champagneTemplateField.element.classList.add("room-follower-template-card");
  champagneFields.appendChild(champagneTemplateField.element);
  var milestonesField = createField("followerMilestones", "1000, 2000, 5000, 10000");
  milestonesField.element.classList.add("room-follower-milestone-field");
  var milestonesHint = document.createElement("p"); milestonesHint.className = "field-hint"; milestonesHint.textContent = "多个阶段请用逗号或空格分隔；例如 1.1w 请填写 11000。";
  milestonesField.element.appendChild(milestonesHint); champagneFields.appendChild(milestonesField.element);
  var milestoneTemplateField = createFollowerTemplateEditor("followerMilestoneTemplate", "阶段庆祝模板", "可用变量：{{name}}、{{fans}}、{{milestone}}、{{delta}}。", "milestone");
  milestoneTemplateField.element.classList.add("room-follower-template-card");
  champagneFields.appendChild(milestoneTemplateField.element);
  champagneSection.appendChild(champagneToggle.element); champagneSection.appendChild(roomFollowerFetchResult); champagneSection.appendChild(champagneFields);
  champagneToggle.ctl.addEventListener("change", function () { setPersonalSectionEnabled(champagneFields, champagneToggle.ctl.checked); });
  setPersonalSectionEnabled(champagneFields, champagneToggle.ctl.checked);

  var boardSection = createSection("粉丝动态板", "每周日有直播时在下播后发送，无直播时在 22:00 发送；直播跨到周一会在下播后补发。");
  boardSection.classList.add("room-template-section", "room-follower-section", "room-follower-board-section");
  var boardHeading = boardSection.querySelector(".section-heading");
  boardHeading.classList.add("follower-section-heading");
  var boardKicker = document.createElement("span");
  boardKicker.className = "follower-section-kicker";
  boardKicker.textContent = "ROOM WEEKLY PULSE";
  boardHeading.firstChild.insertBefore(boardKicker, boardHeading.firstChild.firstChild);
  var boardToggle = createToggle("followerBoardEnabled", "对该对象的通知群生效", false);
  var boardFields = document.createElement("div"); boardFields.className = "settings-fields room-template-fields room-follower-board-fields";
  var boardTemplateField = createField("followerBoardTemplate", "在此输入周报模板...");
  boardTemplateField.element.classList.add("room-template-editor", "room-follower-board-main-template");
  var boardHint = document.createElement("p"); boardHint.className = "field-hint"; boardHint.textContent = "可用变量：{{name}}、{{fans}}、{{change}}、{{changeSign}}、{{weekStart}}、{{weekEnd}}、{{trendMessage}}。";
  boardTemplateField.element.appendChild(boardHint);
  var positiveField = createField("followerBoardPositiveTemplate", "在此输入正向变化话语...");
  var negativeField = createField("followerBoardNegativeTemplate", "在此输入负向变化话语...");
  positiveField.element.classList.add("follower-template-card", "room-follower-trend-card", "follower-positive-template");
  negativeField.element.classList.add("follower-template-card", "room-follower-trend-card", "follower-negative-template");
  var boardActions = document.createElement("div"); boardActions.className = "room-template-editor-actions";
  var boardPreview = document.createElement("button"); boardPreview.className = "btn btn-secondary btn-sm"; boardPreview.type = "button"; boardPreview.textContent = "预览此对象";
  boardPreview.addEventListener("click", function () { previewFollowerTemplate(room, "board", boardTemplateField.ctl.value, positiveField.ctl.value); });
  boardActions.appendChild(boardPreview); boardTemplateField.element.appendChild(boardActions);
  var boardTrendFields = document.createElement("div");
  boardTrendFields.className = "room-follower-trend-grid";
  boardTrendFields.appendChild(positiveField.element); boardTrendFields.appendChild(negativeField.element);
  boardFields.appendChild(boardTemplateField.element); boardFields.appendChild(boardTrendFields);
  boardSection.appendChild(boardToggle.element); boardSection.appendChild(boardFields);
  boardToggle.ctl.addEventListener("change", function () { setPersonalSectionEnabled(boardFields, boardToggle.ctl.checked); });
  setPersonalSectionEnabled(boardFields, boardToggle.ctl.checked);

  var dynamicSection = createSection("图文动态转发", "转发该主播发布的文字、图文与转发动态。");
  var dynamicToggle = createToggle("dynamicNotify", "自动向对应通知群转发", false);
  dynamicSection.appendChild(dynamicToggle.element);
  var dynamicOptions = document.createElement("div");
  dynamicOptions.className = "option-grid dynamic-settings";
  dynamicOptions.appendChild(createToggle("showDynamicText", "", true).element);
  dynamicOptions.appendChild(createToggle("showDynamicPic", "", true).element);
  dynamicSection.appendChild(dynamicOptions);
  dynamicToggle.ctl.addEventListener("change", function () { setPersonalSectionEnabled(dynamicOptions, dynamicToggle.ctl.checked); });
  setPersonalSectionEnabled(dynamicOptions, dynamicToggle.ctl.checked);
  dynamicSection.appendChild(createField("showDynamicOriginal").element);

  var videoSection = createSection("投稿视频转发", "转发该主播发布的新视频投稿。");
  var videoToggle = createToggle("videoNotify", "自动向对应通知群转发", false);
  videoSection.appendChild(videoToggle.element);
  var videoOptions = document.createElement("div");
  videoOptions.className = "option-grid video-settings";
  videoOptions.appendChild(createToggle("showVideoDuration", "", true).element);
  videoOptions.appendChild(createToggle("showVideoDesc", "", true).element);
  videoOptions.appendChild(createToggle("showVideoCover", "", true).element);
  videoSection.appendChild(videoOptions);
  videoToggle.ctl.addEventListener("change", function () { setPersonalSectionEnabled(videoOptions, videoToggle.ctl.checked); });
  setPersonalSectionEnabled(videoOptions, videoToggle.ctl.checked);

  // ===== 上舰监控（对象级开关与提示模板） =====
  var guardSection = createSection("上舰监控", "当该主播直播间有观众开通 / 续费舰长、提督或总督时，向本对象的 QQ 群发送提示。");
  var guardToggleRoom = createToggle("guardMonitorEnabled", "对本对象的 QQ 群生效", false);
  guardSection.appendChild(guardToggleRoom.element);
  var guardRoomFields = document.createElement("div");
  guardRoomFields.className = "settings-fields room-template-fields room-guard-fields";
  var guardTplField = createField("guardMonitorTemplate", "恭喜{username}在{anchor}（房间号{room}）的直播间中上{guard_short}...");
  guardRoomFields.appendChild(guardTplField.element);
  var guardVars = document.createElement("div");
  guardVars.className = "template-vars";
  guardVars.setAttribute("aria-label", "上舰提示模板可用占位符");
  var GUARD_ROOM_VARS = [["username", "用户昵称"], ["anchor", "主播昵称"], ["room", "房间号"], ["guard", "上舰类型"], ["guard_short", "上舰类型(短)"]];
  for (var gvi = 0; gvi < GUARD_ROOM_VARS.length; gvi++) {
    (function (key, label) {
      var chip = document.createElement("button");
      chip.className = "var-chip";
      chip.type = "button";
      chip.title = "插入 {" + key + "}";
      chip.textContent = label;
      chip.addEventListener("click", function () {
        var token = "{" + key + "}";
        var start = guardTplField.ctl.selectionStart;
        var end = guardTplField.ctl.selectionEnd;
        guardTplField.ctl.value = guardTplField.ctl.value.slice(0, start) + token + guardTplField.ctl.value.slice(end);
        guardTplField.ctl.focus();
        guardTplField.ctl.selectionStart = guardTplField.ctl.selectionEnd = start + token.length;
      });
      guardVars.appendChild(chip);
    })(GUARD_ROOM_VARS[gvi][0], GUARD_ROOM_VARS[gvi][1]);
  }
  guardTplField.element.appendChild(guardVars);
  var guardRoomHint = document.createElement("p");
  guardRoomHint.className = "field-hint";
  guardRoomHint.textContent = "占位符使用单花括号；留空跟随全局模板。报告图片内容可在本对象的“直播报告”设置中单独调整。";
  guardRoomFields.appendChild(guardRoomHint);
  guardSection.appendChild(guardRoomFields);
  guardToggleRoom.ctl.addEventListener("change", function () { setPersonalSectionEnabled(guardRoomFields, guardToggleRoom.ctl.checked); });
  setPersonalSectionEnabled(guardRoomFields, guardToggleRoom.ctl.checked);

  // ===== 直播报告（对象级开关） =====
  var reportSection = createSection("直播报告", "该主播下播后自动生成整场直播数据报告图片，并发送到本对象的 QQ 群。");
  reportSection.classList.add("room-live-report-section");
  var reportToggleRoom = createToggle("liveReportEnabled", "对本对象的 QQ 群生效（消息模板使用全局设置）", false);
  reportSection.appendChild(reportToggleRoom.element);
  var reportRoomHint = document.createElement("p");
  reportRoomHint.className = "field-hint";
  reportRoomHint.classList.add("report-room-note");
  reportRoomHint.textContent = "消息模板使用全局设置；下方报告内容可为本对象单独配置。未设置时跟随全局内容选项。";
  reportSection.appendChild(reportRoomHint);
  var reportOptionsGrid = document.createElement("div");
  reportOptionsGrid.id = "room-live-report-options-grid";
  reportOptionsGrid.className = "option-grid live-report-options-grid";
  var effectiveReportOptions = Object.assign({}, currentConfig.liveReportOptions || {}, settings.liveReportOptions || {});
  renderLiveReportOptions(effectiveReportOptions, reportOptionsGrid, "room-live-report-");
  reportSection.appendChild(reportOptionsGrid);
  var reportOptionsHint = document.createElement("p");
  reportOptionsHint.className = "field-hint report-room-note";
  reportOptionsHint.textContent = "排行榜可设置前 0–10 名，0 表示不展示。粉丝团变动需要 B 站 Cookie。保存后仅影响发送到本对象 QQ 群的报告。";
  reportSection.appendChild(reportOptionsHint);
  fieldRows.push({ field: { key: "liveReportOptions", type: "liveReportOptions" }, ctl: reportOptionsGrid });
  var reportPreviewRow = document.createElement("div");
  reportPreviewRow.className = "inline-action-row report-room-actions";
  var reportPreviewButton = document.createElement("button");
  reportPreviewButton.className = "btn btn-secondary";
  reportPreviewButton.type = "button";
  reportPreviewButton.textContent = "预览已保存的对象报告";
  reportPreviewButton.addEventListener("click", function () {
    previewLiveReportImage(String(room.uid || room.roomId || ""));
  });
  reportPreviewRow.appendChild(reportPreviewButton);
  var reportPreviewHint = document.createElement("span");
  reportPreviewHint.className = "field-hint";
  reportPreviewHint.textContent = "调整内容后，请先保存本页设置再预览。";
  reportPreviewRow.appendChild(reportPreviewHint);
  reportSection.appendChild(reportPreviewRow);

  function createStatusQueryTemplateEditor(key, title, hint, variables, type) {
    var field = createField(key, "在此输入" + title + "...");
    var editor = field.element;
    editor.classList.add("room-template-editor", "room-status-template-editor", "room-template-editor-" + type);
    editor.querySelector("label").textContent = title;

    var vars = document.createElement("div");
    vars.className = "template-vars";
    vars.setAttribute("aria-label", title + "可用变量");
    for (var vi = 0; vi < variables.length; vi++) {
      (function (variable) {
        var chip = document.createElement("button");
        chip.className = "var-chip";
        chip.type = "button";
        chip.title = "插入 {{" + variable.key + "}}";
        chip.textContent = variable.label;
        chip.addEventListener("click", function () { insertRoomTemplateVariable(field.ctl, variable.key); });
        vars.appendChild(chip);
      })(variables[vi]);
    }
    editor.appendChild(vars);
    var note = document.createElement("p");
    note.className = "field-hint";
    note.textContent = hint;
    editor.appendChild(note);
    return editor;
  }

  var statusQuerySection = createSection("AI 状态查询", "群内 @ 机器人询问直播状态、直播信息或最新动态时，直接读取实时数据回复；此功能无需开启 AI 托管。");
  statusQuerySection.classList.add("ai-status-query-section");
  var statusQueryToggle = createToggle("aiStatusQueryEnabled", "对该对象的通知群生效", false);
  statusQuerySection.appendChild(statusQueryToggle.element);
  var dynamicQueryToggle = createToggle("aiDynamicQueryEnabled", "允许查询该主播的最新动态", false);
  var videoQueryToggle = createToggle("aiVideoQueryEnabled", "允许查询该主播的最新视频投稿", false);
  statusQuerySection.appendChild(dynamicQueryToggle.element);
  statusQuerySection.appendChild(videoQueryToggle.element);
  var statusQueryFields = document.createElement("div");
  statusQueryFields.className = "settings-fields room-status-query-fields";
  statusQueryFields.appendChild(createStatusQueryTemplateEditor("aiLiveStatusTemplate", "直播状态回复模板", "可用变量会替换为本次查询到的实时直播信息。", [
    { key: "name", label: "主播名称" }, { key: "status", label: "直播状态" }, { key: "title", label: "直播标题" }, { key: "url", label: "直播地址" }, { key: "roomId", label: "房间号" }
  ], "status-live"));
  statusQueryFields.appendChild(createStatusQueryTemplateEditor("aiDynamicTemplate", "最新动态回复模板", "可用变量会替换为最近一条动态；读取动态需要有效的 B 站 Cookie。", [
    { key: "name", label: "主播名称" }, { key: "type", label: "动态类型" }, { key: "time", label: "发布时间" }, { key: "text", label: "动态内容" }, { key: "url", label: "动态链接" }, { key: "id", label: "动态 ID" }
  ], "status-dynamic"));
  statusQuerySection.appendChild(statusQueryFields);
  function updateStatusQueryFields() {
    setPersonalSectionEnabled(statusQueryFields, statusQueryToggle.ctl.checked);
  }
  statusQueryToggle.ctl.addEventListener("change", updateStatusQueryFields);
  updateStatusQueryFields();

  function createTemplateEditor(key, title, hint, variables, type, atAllCtl) {
    var field = createField(key, "在此输入" + title + "...");
    var editor = field.element;
    editor.classList.add("room-template-editor");
    editor.classList.add("room-template-editor-" + type);
    editor.querySelector("label").textContent = title;

    var vars = document.createElement("div");
    vars.className = "template-vars";
    vars.setAttribute("aria-label", title + "可用变量");
    for (var vi = 0; vi < variables.length; vi++) {
      (function (variable) {
        var chip = document.createElement("button");
        chip.className = "var-chip";
        chip.type = "button";
        chip.title = "插入 {{" + variable.key + "}}";
        chip.textContent = variable.label;
        chip.addEventListener("click", function () { insertRoomTemplateVariable(field.ctl, variable.key); });
        vars.appendChild(chip);
      })(variables[vi]);
    }
    editor.appendChild(vars);
    var note = document.createElement("p");
    note.className = "field-hint";
    note.textContent = hint;
    editor.appendChild(note);
    var actions = document.createElement("div");
    actions.className = "room-template-editor-actions";
    var previewButton = document.createElement("button");
    previewButton.className = "btn btn-secondary btn-sm";
    previewButton.type = "button";
    previewButton.textContent = "预览此对象";
    previewButton.addEventListener("click", function () {
      previewRoomTemplate(room, type, field.ctl.value, atAllCtl.checked);
    });
    actions.appendChild(previewButton);
    editor.appendChild(actions);
    return editor;
  }

  var templateSection = createSection("消息模板", "变量插入与预览均只针对当前监听对象。保存后成为该对象独立模板。");
  templateSection.classList.add("room-template-section");
  var templateHeadingActions = document.createElement("div");
  templateHeadingActions.className = "room-template-heading-actions";
  var resetTemplatesButton = document.createElement("button");
  resetTemplatesButton.className = "btn btn-primary room-template-reset";
  resetTemplatesButton.type = "button";
  resetTemplatesButton.textContent = "恢复默认";
  resetTemplatesButton.title = "仅恢复开播与下播通知模板为全站默认";
  resetTemplatesButton.addEventListener("click", function () { resetRoomTemplates(idx); });
  templateHeadingActions.appendChild(resetTemplatesButton);
  templateSection.querySelector(".section-heading").appendChild(templateHeadingActions);
  var templateMonitoring = document.createElement("div");
  templateMonitoring.className = "room-template-monitoring";
  var templateMonitoringTitle = document.createElement("div");
  templateMonitoringTitle.className = "room-template-monitoring-title";
  templateMonitoringTitle.textContent = "直播监测";
  var templateMonitoringOptions = document.createElement("div");
  templateMonitoringOptions.className = "option-grid room-template-monitoring-options";
  templateMonitoringOptions.appendChild(createToggle("qqNotificationsEnabled", "允许向此群发送直播、动态及其他主动通知", false).element);
  templateMonitoringOptions.appendChild(atAllLiveToggle.element);
  templateMonitoringOptions.appendChild(atAllOfflineToggle.element);
  templateMonitoringOptions.appendChild(liveNotifyToggle.element);
  templateMonitoringOptions.appendChild(offlineNotifyToggle.element);
  templateMonitoring.appendChild(templateMonitoringTitle);
  templateMonitoring.appendChild(templateMonitoringOptions);
  templateSection.appendChild(templateMonitoring);
  var templateFields = document.createElement("div");
  templateFields.className = "settings-fields room-template-fields";
  templateFields.appendChild(createTemplateEditor("messageTemplate", "开播通知模板", "变量会自动替换为当前主播的直播标题、地址、房间号、名称与封面。", [
    { key: "title", label: "直播标题" }, { key: "url", label: "直播地址" }, { key: "roomId", label: "房间号" }, { key: "name", label: "主播名称" }, { key: "cover:image", label: "直播封面" }
  ], "live", atAllLiveToggle.ctl));
  templateFields.appendChild(createTemplateEditor("offlineTemplate", "下播通知模板", "除通用变量外，还可使用直播时长。", [
    { key: "title", label: "直播标题" }, { key: "url", label: "直播地址" }, { key: "roomId", label: "房间号" }, { key: "name", label: "主播名称" }, { key: "duration", label: "直播时长" }, { key: "cover:image", label: "直播封面" }
  ], "offline", atAllOfflineToggle.ctl));
  templateSection.appendChild(templateFields);

  // 由上至下依次组织通知、AI、状态查询；动态与视频保留并排的快捷配置。
  var adminSection = createSection("管理员模式", "授权本群指定账号查询整个 Bot 的日志、查看本群监听状态和重启 Bot。");
  var adminToggle = createToggle("adminModeEnabled", "管理员在本群 @ 机器人并发送 /help 查看指令。", false);
  var adminQQs = createField("adminQQs", "用逗号或换行分隔，最多 20 个 QQ 号");
  function updateAdminRequired() { adminQQs.ctl.required = adminToggle.ctl.checked; }
  adminToggle.ctl.addEventListener("change", updateAdminRequired);
  updateAdminRequired();
  adminSection.appendChild(adminToggle.element);
  adminSection.appendChild(createToggle("adminLogsEnabled", "日志私发给发令账号，包含其他监听对象的 Bot 日志。", false).element);
  adminSection.appendChild(adminQQs.element);
  panel.appendChild(templateSection);
  panel.appendChild(adminSection);
  panel.appendChild(aiSection);
  panel.appendChild(danmuAiSection);
  panel.appendChild(moderationSection);
  panel.appendChild(todayMealSection);
  panel.appendChild(todayDrinkSection);
  panel.appendChild(champagneSection);
  panel.appendChild(boardSection);
  panel.appendChild(statusQuerySection);
  panel.appendChild(dynamicSection);
  panel.appendChild(videoSection);
  panel.appendChild(guardSection);
  panel.appendChild(reportSection);

  var saveBar = document.createElement("div");
  saveBar.className = "room-settings-save-bar";
  var saveButton = document.createElement("button");
  saveButton.className = "btn btn-primary";
  saveButton.type = "button";
  saveButton.textContent = "保存设置";
  saveButton.addEventListener("click", saveSettings);
  saveBar.appendChild(saveButton);
  panel.appendChild(saveBar);

  activeRoomSettingsRows = fieldRows;
  return panel;
}

// 保存个性化设置
async function saveRoomSettings(idx, fieldRows, expectedRoom) {
  var settings = {};
  // 输入收集与校验可能同步抛错（AI 规则缺回复、菜单重名、阶段非法等）。
  // 必须在此捕获并提示，否则异常在异步函数里变成 unhandled rejection：
  // 页面无任何提示、面板里所有修改静默丢失，用户会以为已保存。
  try {
    for (var i = 0; i < fieldRows.length; i++) {
      var fr = fieldRows[i];
      var key = fr.field.key;
      var raw = fr.field.type === "bool" ? fr.ctl.checked : fr.ctl.value;
      if (fr.field.type === "bool") {
        settings[key] = !!raw;
      } else if (fr.field.type === "inheritedBool") {
        if (raw !== "") settings[key] = raw === "true";
      } else if (fr.field.type === "liveReportOptions") {
        settings[key] = collectLiveReportOptions(fr.ctl);
      } else if (fr.field.type === "aiRules") {
        settings[key] = collectAiRules(fr.ctl);
      } else if (fr.field.type === "aiProviderConfig") {
        var aiProviderConfig = fr.ctl.collect();
        if (aiProviderConfig) settings[key] = aiProviderConfig;
      } else if (fr.field.type === "danmuKeywords") {
        settings[key] = collectDanmuAiKeywords(raw);
      } else if (fr.field.type === "danmuTriggerMode" || key === "danmuAiRolePrompt") {
        settings[key] = String(raw || "");
      } else if (DANMU_AI_NUMBER_LIMITS[key]) {
        settings[key] = validateDanmuAiNumber(key, raw);
      } else if (fr.field.type === "todayMealMenus") {
        settings[key] = collectTodayMealMenus(fr.ctl);
      } else if (fr.field.type === "todayDrinkMenus") {
        settings[key] = collectTodayDrinkMenus(fr.ctl);
      } else if (fr.field.type === "blockedWords") {
        settings[key] = collectBlockedWords(raw);
      } else if (key === "moderationWarningTemplate") {
        if (!String(raw || "").trim()) throw new Error("群管理警告文案不能为空");
        settings[key] = raw;
      } else if (key === "moderationWarningCooldownSec") {
        var warningCooldown = Number(raw);
        if (!isFinite(warningCooldown) || warningCooldown < 0 || warningCooldown > 3600) throw new Error("警告冷却时间须为 0 到 3600 秒");
        settings[key] = warningCooldown;
      } else if (key === "moderationOcrMinConfidence") {
        var confidence = Number(raw);
        if (!isFinite(confidence) || confidence < 0 || confidence > 1) throw new Error("OCR 置信度须为 0 到 1");
        settings[key] = confidence;
      } else if (fr.field.type === "milestones") {
        settings[key] = parseFollowerMilestones(fr.ctl.value);
      } else if (fr.field.type === "number") {
        var n = Number(raw);
        if (!isNaN(n) && n >= 0) settings[key] = n;
      } else if (key === "aiAnchorQQ") {
        settings[key] = normalizeAnchorQQInput(raw);
      } else if (key === "adminQQs") {
        settings[key] = normalizeQQInput(raw, "管理员 QQ");
      } else {
        var s = String(raw || "");
        if (s.trim().length > 0) settings[key] = s;
      }
    }
    if (settings.adminModeEnabled && !settings.adminQQs) throw new Error("启用管理员模式时须填写至少一个管理员 QQ");
  } catch (collectError) {
    showToast("保存失败: " + collectError.message, "error");
    return;
  }
  try {
    var result = await api("/api/rooms/" + idx, "PUT", { settings: settings, expectedRoom: expectedRoom });
    showToast("个性化设置已保存", "success");
    currentConfig.rooms = result.rooms;
    renderRooms(result.rooms);
    returnToRooms();
    refreshRoomStatuses();
  } catch (e) {
    showToast("保存失败: " + e.message, "error");
  }
}

async function syncRoomSettingsWithGlobal() {
  var idx = activeRoomSettingsIndex;
  if (idx === null || !currentConfig.rooms[idx]) return;
  try {
    var result = await api("/api/rooms/" + idx, "PUT", { settings: {}, expectedRoom: activeRoomSettingsSnapshot });
    currentConfig.rooms = result.rooms;
    renderRooms(result.rooms);
    closeSyncRoomSettingsModal();
    openRoomSettings(idx);
    refreshRoomStatuses();
    showToast("已同步为全局默认", "success");
  } catch (e) {
    showToast("同步失败: " + e.message, "error");
  }
}

// ===== B站图片代理 =====
function proxyImageUrl(url) {
  if (!url || typeof url !== "string") return "";
  return robotUrl("/api/proxy-image?url=" + encodeURIComponent(url));
}

// 通过同源 fetch 读取图片代理，再用 Blob URL 显示；复用生产站点的登录会话。
function loadProxiedImage(img, url) {
  if (!img || !url) return;
  function showImageError(message) {
    img.removeAttribute("src");
    img.style.display = "none";
    var fallback = img.nextElementSibling;
    if (!fallback || fallback.className !== "preview-image-fallback") {
      fallback = document.createElement("div");
      fallback.className = "preview-image-fallback";
      if (img.parentNode) img.parentNode.insertBefore(fallback, img.nextSibling);
    }
    fallback.textContent = message;
    fallback.style.display = "block";
  }
  img.onerror = function () {
    showImageError("图片无法显示，请检查浏览器控制台是否有图片格式或安全策略错误");
  };
  return fetch(proxyImageUrl(url))
    .then(function (res) {
      var contentType = res.headers.get("content-type") || "";
      if (!res.ok) throw new Error("图片代理请求失败（HTTP " + res.status + "）");
      if (contentType.indexOf("image/") !== 0) throw new Error("图片代理返回了非图片内容，请检查登录状态和代理配置");
      return res.blob();
    })
    .then(function (blob) {
      if (img.dataset.proxyObjectUrl) URL.revokeObjectURL(img.dataset.proxyObjectUrl);
      var objectUrl = URL.createObjectURL(blob);
      img.dataset.proxyObjectUrl = objectUrl;
      img.src = objectUrl;
      img.style.display = "block";
      var fallback = img.nextElementSibling;
      if (fallback && fallback.className === "preview-image-fallback") fallback.style.display = "none";
    })
    .catch(function (error) {
      showImageError(error && error.message ? error.message : "图片加载失败，请检查网络连接");
    });
}

function initRoomAvatar(img) {
  img.alt = "";
  img.loading = "lazy";
  img.src = robotUrl("/avatar-placeholder.svg");
}

function updateRoomAvatar(img, url) {
  // 空结果可能只是查询失败；保留本行已经显示的头像。
  if (!url || img.dataset.avatarUrl === url) return;
  img.dataset.avatarUrl = url;
  var src = proxyImageUrl(url);
  var request = {};
  img.avatarRequest = request;

  var retryDelays = [600, 3000];
  function load(attempt) {
    var imageSrc = attempt ? src + "&retry=" + attempt : src;
    img.onload = function () {
      img.avatarLoadedSrc = imageSrc;
      img.onload = null;
      img.onerror = null;
    };
    img.onerror = function () {
      img.onload = null;
      img.onerror = null;
      img.src = img.avatarLoadedSrc || robotUrl("/avatar-placeholder.svg");
      if (attempt >= retryDelays.length) {
        delete img.dataset.avatarUrl;
        return;
      }
      setTimeout(function () {
        if (img.avatarRequest === request && img.isConnected) load(attempt + 1);
      }, retryDelays[attempt]);
    };
    img.src = imageSrc;
  }

  load(0);
}

// ===== 刷新状态 =====
async function refreshRoomStatuses() {
  if (await fetchRoomStatuses(0)) await refreshOverviewLiveRooms();
}

async function fetchRoomStatuses(attempt) {
  var gen = invalidateRoomStatuses();
  try {
    var result = await api("/api/rooms/status");
    if (gen !== roomStatusGen) return false;
    var statuses = result.ok ? result.rooms : [];
    for (var i = 0; i < statuses.length; i++) {
      var room = statuses[i];
      var configured = currentConfig.rooms[i];
      // 旧配置可能只有 UID 或房间号，服务端可在查询过程中补齐另一项。
      if (!configured || String(configured.groupId || "") !== String(room.groupId || "") ||
          (configured.uid && String(configured.uid) !== String(room.uid)) ||
          (configured.roomId && String(configured.roomId) !== String(room.roomId))) continue;
      var item = document.querySelector('#rooms-list [data-idx="' + i + '"]');
      if (!item) continue;

      var tag = item.querySelector("[data-livetag]");
      var avatar = item.querySelector("[data-avatar]");
      var titleSpan = item.querySelector("[data-title]");

      updateRoomAvatar(avatar, room.face);
      if (room.error) {
        tag.className = "live-tag offline";
        tag.textContent = "获取失败";
        titleSpan.textContent = room.error;
      } else {
        var rawStatus = room.liveStatus;
        if (rawStatus === undefined || rawStatus === null) rawStatus = room.live_status;
        var statusCode = Number(rawStatus);
        var status = LIVE_STATUS_MAP[statusCode] || { label: "状态未知", class: "offline" };
        tag.className = "live-tag " + status.class;
        tag.textContent = status.label;
        titleSpan.textContent = room.title || "";
      }
    }
  } catch (e) {
    console.error("刷新状态失败:", e);
  }
  // 资料查询失败时服务端会短暂缓存结果，等冷却结束后再补查。
  if (gen === roomStatusGen && attempt < roomAvatarStatusRetryDelays.length &&
      document.querySelector("#rooms-list [data-avatar]:not([data-avatar-url])")) {
    roomAvatarStatusRetryTimer = setTimeout(function () {
      if (gen === roomStatusGen) fetchRoomStatuses(attempt + 1);
    }, roomAvatarStatusRetryDelays[attempt]);
  }
  return gen === roomStatusGen;
}

function formatLivePopularity(value) {
  var number = Math.max(0, Number(value) || 0);
  return new Intl.NumberFormat("zh-CN").format(number);
}

// 概览页展示的是主播，不是监听配置：即使后端意外返回重复项也再按 UID 兜底。
var lastOverviewRooms = "";
var lastOverviewTime = "";
async function refreshOverviewLiveRooms() {
  var list = document.getElementById("live-rooms-list");
  var count = document.getElementById("live-room-count");
  if (!list || !count) return;
  var gen = roomStatusGen;
  var roomsKey = JSON.stringify(currentConfig.rooms.map(function (room) {
    return [room.uid, room.roomId, room.groupId, room.name];
  }));
  try {
    var result = await api("/api/overview/live-rooms");
    if (gen !== roomStatusGen) return;
    if (!result.ok) throw new Error("直播状态获取失败");
    var seen = Object.create(null);
    var liveRooms = (Array.isArray(result.liveRooms) ? result.liveRooms : []).filter(function (room) {
      var uid = String(room && room.uid || "");
      if (!uid || seen[uid]) return false;
      seen[uid] = true;
      return true;
    });
    lastOverviewRooms = roomsKey;
    lastOverviewTime = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    count.textContent = liveRooms.length + " 位主播" + (result.failedCount ? " · " + result.failedCount + " 个监听对象查询失败" : "");
    while (list.firstChild) list.removeChild(list.firstChild);
    if (!liveRooms.length) {
      var empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = result.failedCount ? "成功查询的主播均未开播，部分主播状态未知。" : "当前没有正在直播的监听主播。";
      list.appendChild(empty);
      return;
    }

    liveRooms.forEach(function (room) {
      var item = document.createElement("article");
      item.className = "live-room-item";
      var avatar = document.createElement("img");
      avatar.className = "live-room-avatar";
      initRoomAvatar(avatar);
      updateRoomAvatar(avatar, room.face);
      item.appendChild(avatar);

      var info = document.createElement("div");
      info.className = "live-room-info";
      var nameRow = document.createElement("div");
      nameRow.className = "live-room-name-row";
      var name = document.createElement(room.url ? "a" : "span");
      name.className = "live-room-name" + (room.url ? " live-room-link" : "");
      name.textContent = room.name || ("UID " + room.uid);
      if (room.url) {
        name.href = room.url;
        name.target = "_blank";
        name.rel = "noopener noreferrer";
      }
      nameRow.appendChild(name);
      var status = LIVE_STATUS_MAP[Number(room.liveStatus)] || { label: "直播中", class: "live" };
      var tag = document.createElement("span");
      tag.className = "live-tag " + status.class;
      tag.textContent = status.label;
      nameRow.appendChild(tag);
      info.appendChild(nameRow);

      var meta = document.createElement("div");
      meta.className = "live-room-meta";
      var roomId = document.createElement("span");
      roomId.textContent = room.roomId ? "房间号: " + room.roomId : "UID: " + room.uid;
      meta.appendChild(roomId);
      if (room.title) {
        var title = document.createElement("span");
        title.className = "live-room-title";
        title.textContent = room.title;
        meta.appendChild(title);
      }
      info.appendChild(meta);
      item.appendChild(info);

      var heat = document.createElement("span");
      heat.className = "live-room-heat";
      heat.textContent = "热度 " + formatLivePopularity(room.online);
      item.appendChild(heat);
      list.appendChild(item);
    });
  } catch (e) {
    if (gen !== roomStatusGen) return;
    console.error("刷新概览直播列表失败:", e);
    if (lastOverviewRooms === roomsKey && list.firstChild) {
      count.textContent = "刷新失败 · 显示 " + lastOverviewTime + " 的查询结果";
      return;
    }
    lastOverviewRooms = "";
    count.textContent = "加载失败";
    while (list.firstChild) list.removeChild(list.firstChild);
    var empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "直播状态暂时无法获取。";
    list.appendChild(empty);
  }
}

// ===== 编辑监听对象基本信息 =====
async function saveEditedRoom() {
  if (roomEditSaving || !activeRoomEdit) return;
  var edit = activeRoomEdit;
  var uid = document.getElementById("edit-room-uid").value.trim();
  var roomId = document.getElementById("edit-room-roomid").value.trim();
  var groupId = document.getElementById("edit-room-groupid").value.trim();
  var name = document.getElementById("edit-room-name").value.trim();
  if (!uid && !roomId) {
    setRoomEditError("请填写主播 UID 或直播间房间号，至少保留一项。");
    document.getElementById("edit-room-uid").focus();
    return;
  }

  if (!groupId) {
    setRoomEditError("请输入 QQ 群号。");
    document.getElementById("edit-room-groupid").focus();
    return;
  }

  var payload = { uid: uid, roomId: roomId, groupId: groupId, name: name, expectedRoom: edit.expectedRoom };
  var uidChanged = uid !== edit.expectedRoom.uid;
  var roomIdChanged = roomId !== edit.expectedRoom.roomId;
  // 单独修改一个有效标识时，让服务端重新解析另一项，避免沿用旧主播的信息。
  if (uidChanged && !roomIdChanged && uid) delete payload.roomId;
  else if (roomIdChanged && !uidChanged && roomId) delete payload.uid;

  setRoomEditError("");
  setRoomEditSaving(true);
  try {
    var result = await api("/api/rooms/" + edit.index, "PUT", payload);
    currentConfig.rooms = result.rooms;
    renderRooms(result.rooms);
    setRoomEditSaving(false);
    closeEditRoomModal();
    showToast("监听信息已更新", "success");
    refreshRoomStatuses();
  } catch (e) {
    var message = e.code === "ROOM_CHANGED"
      ? "该监听对象已被修改或删除，请刷新页面后重新编辑。"
      : "保存失败: " + e.message;
    setRoomEditError(message);
    showToast(message, "error");
  } finally {
    setRoomEditSaving(false);
  }
}

// ===== 添加监听对象 =====
async function addRoom() {
  var uid = document.getElementById("input-uid").value.trim();
  var roomId = document.getElementById("input-roomid").value.trim();
  var groupId = document.getElementById("input-groupid").value.trim();
  var name = document.getElementById("input-name").value.trim();

  if (!uid && !roomId) {
    showToast("请填写主播UID或直播间房间号", "error");
    return;
  }
  if (!groupId) {
    showToast("请输入QQ群号", "error");
    return;
  }

  try {
    var result = await api("/api/rooms", "POST", { uid: uid, roomId: roomId, groupId: groupId, name: name });
    showToast("添加成功", "success");
    document.getElementById("input-uid").value = "";
    document.getElementById("input-roomid").value = "";
    document.getElementById("input-groupid").value = "";
    document.getElementById("input-name").value = "";
    closeAddRoomModal();
    currentConfig.rooms = result.rooms;
    renderRooms(result.rooms);
    refreshRoomStatuses();
  } catch (e) {
    if (e.code === "UID_ROOM_MISMATCH") {
      document.getElementById("input-uid").value = "";
      document.getElementById("input-roomid").value = "";
      document.getElementById("input-uid").focus();
    }
    showToast("添加失败: " + e.message, "error");
  }
}

// ===== 删除监听对象 =====
async function deleteRoom(idx) {
  var room = currentConfig.rooms[idx];
  if (!room) return;
  var label = roomDisplayName(room);
  if (!confirm("确定删除监听对象 " + label + " 吗？")) return;
  try {
    var result = await api("/api/rooms/" + idx, "DELETE", { expectedRoom: roomSettingsSnapshot(room) });
    showToast("已删除", "success");
    currentConfig.rooms = result.rooms;
    renderRooms(result.rooms);
    refreshRoomStatuses();
  } catch (e) {
    showToast("删除失败: " + e.message, "error");
  }
}

// ===== 渲染消息预览 =====
function renderPreviewMessage(message, container) {
  while (container.firstChild) container.removeChild(container.firstChild);

  if (!message || message.length === 0) {
    var em = document.createElement("em");
    em.style.color = "var(--text-dim)";
    em.textContent = "（模板渲染后为空）";
    container.appendChild(em);
    return;
  }

  for (var i = 0; i < message.length; i++) {
    var seg = message[i];
    if (seg.type === "at") {
      var atDiv = document.createElement("div");
      atDiv.className = "preview-atall";
      atDiv.textContent = "@全体成员";
      container.appendChild(atDiv);
    } else if (seg.type === "text") {
      var textDiv = document.createElement("div");
      textDiv.className = "preview-text";
      var lines = seg.data.text.split("\n");
      for (var j = 0; j < lines.length; j++) {
        if (j > 0) textDiv.appendChild(document.createElement("br"));
        textDiv.appendChild(document.createTextNode(lines[j]));
      }
      container.appendChild(textDiv);
    } else if (seg.type === "image") {
      var wrap = document.createElement("div");
      wrap.className = "preview-image-wrap";
      var imgEl = document.createElement("img");
      imgEl.alt = "直播封面";
      imgEl.style.display = "none";
      imgEl.onerror = function () {
        this.style.display = "none";
        if (this.nextElementSibling) this.nextElementSibling.style.display = "block";
      };
      wrap.appendChild(imgEl);
      var fallback = document.createElement("div");
      fallback.className = "preview-image-fallback";
      fallback.style.display = "none";
      fallback.textContent = "图片加载失败";
      wrap.appendChild(fallback);
      container.appendChild(wrap);
      loadProxiedImage(imgEl, seg.data.url);
    }
  }
}

// ===== 渲染动态预览 =====
// 秒 -> mm:ss 或 h:mm:ss（前端预览用）
function formatSecondsFront(total) {
  total = Number(total) || 0;
  if (total <= 0) return "";
  var h = Math.floor(total / 3600);
  var m = Math.floor((total % 3600) / 60);
  var s = Math.floor(total % 60);
  function pad(n) { return n < 10 ? "0" + n : "" + n; }
  if (h > 0) return h + ":" + pad(m) + ":" + pad(s);
  return pad(m) + ":" + pad(s);
}

function renderDynamicPreview(result, container) {
  while (container.firstChild) container.removeChild(container.firstChild);

  if (result.skipped || !result.dynamic) {
    var tip = document.createElement("div");
    tip.className = "preview-text";
    tip.style.color = "var(--text-dim)";
    tip.textContent = result.message || "暂无动态";
    container.appendChild(tip);
    return;
  }

  var dyn = result.dynamic;
  if (typeof result.text === "string") {
    var text = document.createElement("div");
    text.className = "preview-text";
    text.textContent = result.text;
    container.appendChild(text);
    new Set([dyn.pic, dyn.original && dyn.original.pic]).forEach(function (url) {
      if (!url) return;
      var wrapper = document.createElement("div");
      wrapper.className = "preview-image-wrap";
      var image = document.createElement("img");
      image.alt = "动态配图";
      image.style.display = "none";
      image.style.maxWidth = "100%";
      image.style.maxHeight = "300px";
      wrapper.appendChild(image);
      container.appendChild(wrapper);
      loadProxiedImage(image, url);
    });
    return;
  }

  // ===== 视频投稿预览 =====
  if (dyn.type === "DYNAMIC_TYPE_AV") {
    var vTitle = document.createElement("div");
    vTitle.className = "preview-atall";
    vTitle.textContent = "最新投稿 (UID " + (result.uid || "") + ")";
    container.appendChild(vTitle);

    var vBody = document.createElement("div");
    vBody.className = "preview-text";
    vBody.appendChild(document.createTextNode(dyn.text || "（无标题）"));
    container.appendChild(vBody);

    var durText = formatSecondsFront(dyn.duration);
    if (durText) {
      var durDiv = document.createElement("div");
      durDiv.className = "preview-text";
      durDiv.style.color = "var(--text-dim)";
      durDiv.appendChild(document.createTextNode("时长：" + durText));
      container.appendChild(durDiv);
    }
    if (dyn.desc) {
      var descDiv = document.createElement("div");
      descDiv.className = "preview-text";
      descDiv.style.color = "var(--text-dim)";
      descDiv.appendChild(document.createTextNode(dyn.desc));
      container.appendChild(descDiv);
    }
    if (dyn.pic) {
      var vImgWrap = document.createElement("div");
      vImgWrap.className = "preview-image-wrap";
      var vImg = document.createElement("img");
      vImg.alt = "视频封面";
      vImg.style.display = "none";
      vImg.style.maxWidth = "100%";
      vImg.style.maxHeight = "300px";
      vImg.style.borderRadius = "8px";
      vImg.style.marginTop = "8px";
      vImgWrap.appendChild(vImg);
      container.appendChild(vImgWrap);
      loadProxiedImage(vImg, dyn.pic);
    }
    var vLink = document.createElement("div");
    vLink.className = "preview-text";
    vLink.style.marginTop = "8px";
    vLink.style.fontSize = "12px";
    vLink.style.color = "var(--text-dim)";
    var vUrl = dyn.bvid ? "https://www.bilibili.com/video/" + dyn.bvid : ("https://t.bilibili.com/" + dyn.id);
    vLink.appendChild(document.createTextNode("视频链接: " + vUrl + (dyn.time ? "  (" + dyn.time + ")" : "")));
    container.appendChild(vLink);
    return;
  }

  // ===== 普通动态预览 =====
  var title = document.createElement("div");
  title.className = "preview-atall";
  title.textContent = "最近动态 (UID " + (result.uid || "") + ")";
  container.appendChild(title);

  var body = document.createElement("div");
  body.className = "preview-text";
  body.appendChild(document.createTextNode(dyn.text || "(该动态无文字内容)"));
  container.appendChild(body);

  if (dyn.pic) {
    var imgWrap = document.createElement("div");
    imgWrap.className = "preview-image-wrap";
    var img = document.createElement("img");
    img.alt = "动态图片";
    img.style.display = "none";
    img.style.maxWidth = "100%";
    img.style.maxHeight = "300px";
    img.style.borderRadius = "8px";
    img.style.marginTop = "8px";
    imgWrap.appendChild(img);
    container.appendChild(imgWrap);
    loadProxiedImage(img, dyn.pic);
  }

  var link = document.createElement("div");
  link.className = "preview-text";
  link.style.marginTop = "8px";
  link.style.fontSize = "12px";
  link.style.color = "var(--text-dim)";
  link.appendChild(document.createTextNode("动态链接: https://t.bilibili.com/" + dyn.id + (dyn.time ? "  (" + dyn.time + ")" : "")));
  container.appendChild(link);
}

// ===== 预览消息（按对象序号 + 类型） =====
async function previewRoom(idx, type) {
  var room = currentConfig.rooms[idx];
  if (!room) return;
  try {
    var section = document.getElementById("preview-section");
    var content = document.getElementById("preview-content");
    var result = await api("/api/rooms/" + idx + "/preview?type=" + encodeURIComponent(type || "live"));
    if (!result.ok) return;
    section.style.display = "flex";
    document.body.classList.add("modal-open");
    if (type === "dynamic" || type === "video") {
      renderDynamicPreview(result, content);
    } else {
      renderPreviewMessage(result.message, content);
    }
    section.scrollIntoView({ behavior: "smooth" });
  } catch (e) {
    showToast("预览失败: " + e.message, "error");
  }
}

// ===== 立即发送（按对象序号 + 类型） =====
async function sendRoom(idx, type) {
  var room = currentConfig.rooms[idx];
  if (!room) return;
  var gid = room.groupId;
  if (!gid) {
    showToast("该对象未配置群号，无法发送", "error");
    return;
  }
  var label = roomDisplayName(room);
  var typeLabel = type === "dynamic" ? "最新动态" : (type === "video" ? "最新投稿" : (type === "offline" ? "下播通知" : "开播提醒"));
  if (!confirm("确定立即向群 " + gid + " 发送 " + label + " 的" + typeLabel + "消息吗？")) return;
  try {
    showToast("正在发送...", "");
    var result = await api("/api/rooms/" + idx + "/send", "POST",
      { type: type || "live", expectedRoom: roomSettingsSnapshot(room) });
    if (result.duplicate) {
      showToast("此消息已投递，重复请求已合并", "success");
    } else if (result.ok) {
      if (type === "dynamic") {
        showToast("最新动态已转发到群 " + result.groupId, "success");
      } else if (type === "video") {
        showToast("最新投稿已转发到群 " + result.groupId, "success");
      } else if (type === "offline") {
        showToast("下播通知已发送到群 " + result.groupId, "success");
      } else {
        showToast("开播信息已发送到群 " + result.groupId, "success");
      }
    } else {
      showToast("发送失败: " + (result.error || "未知错误"), "error");
    }
  } catch (e) {
    showToast("发送失败: " + e.message, "error");
  }
}

// ===== 测试发送 =====
async function testSend(groupId) {
  if (!groupId) {
    showToast("该对象未配置群号，无法测试发送", "error");
    return;
  }
  if (!confirm("确定向群 " + groupId + " 发送一条测试消息吗？")) return;
  try {
    var result = await api("/api/test-send", "POST", { groupId: groupId });
    showToast(result.duplicate ? "此测试消息已投递，重复请求已合并" : "测试消息已发送到群 " + groupId, "success");
  } catch (e) {
    showToast("发送失败: " + e.message, "error");
  }
}

// ===== 切换开关 =====
async function toggleEnabled() {
  var enabled = document.getElementById("toggle-enabled").checked;
  try {
    await api("/api/enabled", "POST", { enabled: enabled });
    currentConfig.enabled = enabled;
    showToast(enabled ? "已启用轮询" : "已暂停轮询", "success");
  } catch (e) {
    showToast("操作失败: " + e.message, "error");
    document.getElementById("toggle-enabled").checked = !enabled;
  }
}

async function toggleAtAllLive() {
  var atAll = document.getElementById("toggle-atall-live").checked;
  try {
    await api("/api/atAllLive", "POST", { atAll: atAll });
    currentConfig.atAllLive = atAll;
    showToast(atAll ? "开播提醒已开启@全体成员(全局默认)" : "开播提醒已关闭@全体成员(全局默认)", "success");
  } catch (e) {
    showToast("操作失败: " + e.message, "error");
    document.getElementById("toggle-atall-live").checked = !atAll;
  }
}

async function toggleAtAllOffline() {
  var atAll = document.getElementById("toggle-atall-offline").checked;
  try {
    await api("/api/atAllOffline", "POST", { atAll: atAll });
    currentConfig.atAllOffline = atAll;
    showToast(atAll ? "下播通知已开启@全体成员(全局默认)" : "下播通知已关闭@全体成员(全局默认)", "success");
  } catch (e) {
    showToast("操作失败: " + e.message, "error");
    document.getElementById("toggle-atall-offline").checked = !atAll;
  }
}

// ===== 直播间 AI 回复 =====
function collectDanmuAiKeywords(value) {
  var words = Array.from(new Set(String(value || "").split(/\r?\n/).map(function (word) { return word.trim(); }).filter(Boolean)));
  if (words.length > 10 || words.some(function (word) { return word.length > 80; })) {
    throw new Error("弹幕触发关键词最多 10 个，每个最多 80 字");
  }
  return words;
}

function validateDanmuAiNumber(key, raw) {
  var value = Number(raw);
  var limits = DANMU_AI_NUMBER_LIMITS[key];
  if (!limits) throw new Error("未知的弹幕 AI 数值设置");
  if (raw === null || raw === undefined || String(raw).trim() === "" || !Number.isInteger(value) || value < limits[0] || value > limits[1]) {
    throw new Error(limits[2] + "须为 " + limits[0] + " 到 " + limits[1] + " 的整数");
  }
  return value;
}

function updateDanmuAiTriggerFields() {
  var mode = document.getElementById("select-danmu-ai-trigger-mode");
  var keywords = document.getElementById("input-danmu-ai-keywords");
  var group = document.getElementById("danmu-ai-keywords-group");
  if (mode && keywords) {
    keywords.disabled = mode.value !== "keyword";
    if (group) group.hidden = keywords.disabled;
  }
}

function renderDanmuAiSettings(config) {
  var toggle = document.getElementById("toggle-danmu-ai-enabled");
  if (!toggle) return;
  toggle.checked = config.danmuAiEnabled === true;
  document.getElementById("select-danmu-ai-trigger-mode").value = config.danmuAiTriggerMode || "all";
  var keywords = config.danmuAiTriggerKeywords === undefined ? DANMU_AI_DEFAULTS.danmuAiTriggerKeywords : config.danmuAiTriggerKeywords;
  document.getElementById("input-danmu-ai-keywords").value = (keywords || []).join("\n");
  document.getElementById("input-danmu-ai-role-prompt").value = config.danmuAiRolePrompt || "";
  [["input-danmu-ai-cooldown", "danmuAiCooldownSec"], ["input-danmu-ai-user-cooldown", "danmuAiUserCooldownSec"], ["input-danmu-ai-max-length", "danmuAiMaxReplyLength"], ["input-danmu-ai-context-window", "danmuAiContextWindowSec"], ["input-danmu-ai-context-messages", "danmuAiContextMaxMessages"], ["input-danmu-ai-memory-ttl", "danmuAiMemoryTtlSec"], ["input-danmu-ai-history-rounds", "danmuAiHistoryRounds"]].forEach(function (item) {
    document.getElementById(item[0]).value = config[item[1]] === undefined ? DANMU_AI_DEFAULTS[item[1]] : config[item[1]];
  });
  var host = document.getElementById("danmu-ai-provider-editor");
  host.textContent = "";
  globalDanmuAiProviderEditor = createRoomAiProviderEditor(config, {
    configKey: "danmuAiProviderConfig", idPrefix: "global-danmu-ai-",
    followLabel: "跟随全局大模型服务", independentLabel: "使用直播间 AI 专用 API",
    hint: "跟随时使用设置页的全局大模型服务；专用 API 供所有未单独配置模型的直播间使用。密钥留空保留，勾选清除后保存才会删除。"
  });
  host.appendChild(globalDanmuAiProviderEditor.element);
  updateDanmuAiTriggerFields();
}

async function saveDanmuAiSettings() {
  var button = document.getElementById("btn-save-danmu-ai");
  try {
    var body = {
      danmuAiEnabled: document.getElementById("toggle-danmu-ai-enabled").checked,
      danmuAiTriggerMode: document.getElementById("select-danmu-ai-trigger-mode").value,
      danmuAiTriggerKeywords: collectDanmuAiKeywords(document.getElementById("input-danmu-ai-keywords").value),
      danmuAiRolePrompt: document.getElementById("input-danmu-ai-role-prompt").value,
      danmuAiCooldownSec: validateDanmuAiNumber("danmuAiCooldownSec", document.getElementById("input-danmu-ai-cooldown").value),
      danmuAiUserCooldownSec: validateDanmuAiNumber("danmuAiUserCooldownSec", document.getElementById("input-danmu-ai-user-cooldown").value),
      danmuAiMaxReplyLength: validateDanmuAiNumber("danmuAiMaxReplyLength", document.getElementById("input-danmu-ai-max-length").value),
      danmuAiContextWindowSec: validateDanmuAiNumber("danmuAiContextWindowSec", document.getElementById("input-danmu-ai-context-window").value),
      danmuAiContextMaxMessages: validateDanmuAiNumber("danmuAiContextMaxMessages", document.getElementById("input-danmu-ai-context-messages").value),
      danmuAiMemoryTtlSec: validateDanmuAiNumber("danmuAiMemoryTtlSec", document.getElementById("input-danmu-ai-memory-ttl").value),
      danmuAiHistoryRounds: validateDanmuAiNumber("danmuAiHistoryRounds", document.getElementById("input-danmu-ai-history-rounds").value),
      danmuAiProviderConfig: globalDanmuAiProviderEditor.collect()
    };
    if (body.danmuAiRolePrompt.length > 4000) throw new Error("直播间角色设定最多 4000 字");
    button.disabled = true;
    var result = await api("/api/config", "POST", body);
    currentConfig = result.config || Object.assign(currentConfig, body);
    renderDanmuAiSettings(currentConfig);
    showToast("直播间 AI 回复设置已保存", "success");
    refreshDanmuAiStatus();
  } catch (error) { showToast("保存失败：" + error.message, "error"); }
  finally { button.disabled = false; }
}

async function refreshDanmuAiStatus() {
  var output = document.getElementById("danmu-ai-status");
  if (!output) return;
  var button = document.getElementById("btn-refresh-danmu-ai-status");
  if (button) button.disabled = true;
  try {
    var result = await api("/api/danmu-ai/status");
    var labels = { waiting: "等待连接或弹幕", "waiting-login": "等待 B站登录", ready: "等待弹幕", disabled: "已关闭", generating: "正在生成", cooldown: "冷却中", error: "发生错误", blocked: "发送受限，需处理后重新启用" };
    output.textContent = result.rooms && result.rooms.length ? result.rooms.map(function (room) {
      var text = "房间 " + room.roomId + "：" + (labels[room.state] || room.state || "等待弹幕") + "，已发送 " + (room.sentCount || 0) + " 条";
      [["contextMessages", "最近上下文", "条"], ["memoryMessages", "较早聊天片段", "条"], ["viewerConversations", "观众对话", "组"]].forEach(function (item) {
        if (Number.isInteger(room[item[0]]) && room[item[0]] >= 0) text += "，" + item[1] + " " + room[item[0]] + " " + item[2];
      });
      if (room.lastReplyAt) {
        var time = new Date(room.lastReplyAt);
        if (!isNaN(time.getTime())) text += "，最近回复 " + time.toLocaleString("zh-CN");
      }
      if (room.lastError) text += "，原因：" + room.lastError;
      return text;
    }).join("；") : "暂无开启直播间 AI 回复的房间。";
  } catch (error) { output.textContent = "获取回复状态失败：" + error.message; }
  finally { if (button) button.disabled = false; }
}

// ===== AI托管 =====
function updateAiSettingsVisibility() {
  var on = document.getElementById("toggle-ai-enabled").checked;
  var panel = document.getElementById("ai-settings");
  panel.classList.toggle("is-disabled", !on);
  var controls = panel.querySelectorAll("input, textarea, select, button");
  for (var i = 0; i < controls.length; i++) controls[i].disabled = !on;
}

function updateAiStatusQuerySettingsVisibility() {
  var toggle = document.getElementById("toggle-ai-status-query-enabled");
  var panel = document.getElementById("ai-status-query-settings");
  if (!toggle || !panel) return;
  var on = toggle.checked;
  panel.classList.toggle("is-disabled", !on);
  var controls = panel.querySelectorAll("input, textarea, select, button");
  for (var i = 0; i < controls.length; i++) controls[i].disabled = !on;
}

function updateTodayMealSettingsVisibility() {
  var toggle = document.getElementById("toggle-today-meal-enabled");
  var panel = document.getElementById("today-meal-settings-fields");
  if (!toggle || !panel) return;
  var on = toggle.checked;
  panel.classList.toggle("is-disabled", !on);
  var controls = panel.querySelectorAll("input, textarea, select, button");
  for (var i = 0; i < controls.length; i++) controls[i].disabled = !on;
}

function updateTodayDrinkSettingsVisibility() {
  var toggle = document.getElementById("toggle-today-drink-enabled");
  var panel = document.getElementById("today-drink-settings-fields");
  if (!toggle || !panel) return;
  var on = toggle.checked;
  panel.classList.toggle("is-disabled", !on);
  var controls = panel.querySelectorAll("input, textarea, select, button");
  for (var i = 0; i < controls.length; i++) controls[i].disabled = !on;
}

function insertAiStatusQueryVar(inputId, varName) {
  var textarea = document.getElementById(inputId);
  if (!textarea || textarea.disabled) return;
  var token = "{{" + varName + "}}";
  var start = textarea.selectionStart;
  var end = textarea.selectionEnd;
  textarea.value = textarea.value.slice(0, start) + token + textarea.value.slice(end);
  textarea.focus();
  textarea.selectionStart = textarea.selectionEnd = start + token.length;
}

function createAiRuleRow(rule) {
  rule = rule || { match: "exact", keywords: [], replies: [""] };
  var row = document.createElement("div");
  row.className = "ai-rule-row";

  var matchGroup = document.createElement("div");
  matchGroup.className = "form-group";
  var matchLabel = document.createElement("label");
  matchLabel.textContent = "触发方式";
  var match = document.createElement("select");
  match.className = "form-control ai-rule-match";
  var exact = document.createElement("option");
  exact.value = "exact";
  exact.textContent = "精确匹配";
  var contains = document.createElement("option");
  contains.value = "contains";
  contains.textContent = "包含关键词";
  match.appendChild(exact);
  match.appendChild(contains);
  match.value = rule.match === "contains" ? "contains" : "exact";
  matchGroup.appendChild(matchLabel);
  matchGroup.appendChild(match);

  var keywordGroup = document.createElement("div");
  keywordGroup.className = "form-group";
  var keywordLabel = document.createElement("label");
  keywordLabel.textContent = "关键词";
  var keywords = document.createElement("input");
  keywords.type = "text";
  keywords.className = "form-control ai-rule-keywords";
  keywords.placeholder = "例如：签到, 打卡";
  keywords.value = Array.isArray(rule.keywords) ? rule.keywords.join(", ") : "";
  keywordGroup.appendChild(keywordLabel);
  keywordGroup.appendChild(keywords);

  var replyGroup = document.createElement("div");
  replyGroup.className = "form-group ai-rule-reply-group";
  var replyLabel = document.createElement("label");
  replyLabel.textContent = "直接回复（随机一条）";
  replyGroup.appendChild(replyLabel);
  var replyList = document.createElement("div");
  replyList.className = "ai-rule-reply-list";
  var initialReplies = Array.isArray(rule.replies) ? rule.replies : [rule.reply || ""];

  function addReplyInput(value) {
    if (replyList.querySelectorAll(".ai-rule-reply").length >= 20) {
      showToast("每条预设规则最多可添加 20 条直接回复", "error");
      return;
    }
    var replyItem = document.createElement("div");
    replyItem.className = "ai-rule-reply-item";
    var reply = document.createElement("textarea");
    reply.className = "form-control ai-rule-reply";
    reply.rows = 2;
    reply.maxLength = 1000;
    reply.placeholder = "命中后随机发送其中一条文本";
    reply.value = typeof value === "string" ? value : "";
    var removeReply = document.createElement("button");
    removeReply.type = "button";
    removeReply.className = "btn btn-quiet ai-rule-reply-remove";
    removeReply.textContent = "移除回复";
    removeReply.addEventListener("click", function () { replyItem.remove(); });
    replyItem.appendChild(reply);
    replyItem.appendChild(removeReply);
    replyList.appendChild(replyItem);
  }

  for (var r = 0; r < initialReplies.length; r++) addReplyInput(initialReplies[r]);
  if (!initialReplies.length) addReplyInput("");
  var addReply = document.createElement("button");
  addReply.type = "button";
  addReply.className = "btn btn-quiet ai-rule-add-reply";
  addReply.textContent = "添加回复";
  addReply.addEventListener("click", function () { addReplyInput(""); });
  replyGroup.appendChild(replyList);
  replyGroup.appendChild(addReply);

  var remove = document.createElement("button");
  remove.type = "button";
  remove.className = "btn btn-quiet ai-rule-remove";
  remove.textContent = "删除";
  remove.addEventListener("click", function () { row.remove(); });

  row.appendChild(matchGroup);
  row.appendChild(keywordGroup);
  row.appendChild(replyGroup);
  row.appendChild(remove);
  return row;
}

function renderAiRules(rules, list) {
  list = list || document.getElementById("ai-rule-list");
  list.textContent = "";
  for (var i = 0; i < rules.length; i++) list.appendChild(createAiRuleRow(rules[i]));
}

function collectAiRules(list) {
  list = list || document.getElementById("ai-rule-list");
  var rows = list.querySelectorAll(".ai-rule-row");
  var rules = [];
  for (var i = 0; i < rows.length; i++) {
    var keywords = rows[i].querySelector(".ai-rule-keywords").value
      .split(/[,，\n]/)
      .map(function (item) { return item.trim(); })
      .filter(function (item, index, items) { return item && items.indexOf(item) === index; });
    var replies = Array.prototype.map.call(rows[i].querySelectorAll(".ai-rule-reply"), function (input) {
      return input.value.trim();
    }).filter(function (reply, index, items) {
      return reply && items.indexOf(reply) === index;
    });
    if (!keywords.length && !replies.length) continue;
    if (!keywords.length || !replies.length) throw new Error("每条预设规则都需要关键词和至少一条直接回复");
    rules.push({
      match: rows[i].querySelector(".ai-rule-match").value === "contains" ? "contains" : "exact",
      keywords: keywords,
      replies: replies
    });
  }
  return rules;
}

var TODAY_MEAL_TYPES = ["早餐", "午餐", "晚餐", "夜宵"];
var TODAY_MEAL_ART_LABELS = {
  porridge: "粥碗", soyMilkYoutiao: "豆浆油条", wonton: "馄饨", sandwich: "三明治", fruitBowl: "水果碗", pumpkinPorridge: "南瓜粥",
  riceMeal: "盖饭", noodles: "牛肉面", stirFryRice: "炒菜配饭", greenNoodles: "青菜面", chickenLegRice: "鸡腿饭", friedRice: "炒饭",
  fish: "清蒸鱼", stewRice: "炖菜配饭", chickenRice: "鸡胸肉饭", tofuPot: "豆腐煲", pasta: "意面", eggplantRice: "烧茄子配饭",
  milkBread: "牛奶面包", corn: "玉米", eggSoup: "鸡蛋汤", yogurtBanana: "酸奶香蕉", sweetPotato: "红薯"
};

function todayMealArtStyles() {
  return Array.isArray(currentConfig.todayMealArtStyles) && currentConfig.todayMealArtStyles.length
    ? currentConfig.todayMealArtStyles
    : ["riceMeal"];
}

function addTodayMealMenuItem(list, mealType, item) {
  var styles = todayMealArtStyles();
  var row = document.createElement("div");
  row.className = "today-meal-menu-row";
  row.setAttribute("data-meal-type", mealType);
  var name = document.createElement("input");
  name.type = "text";
  name.maxLength = 80;
  name.className = "form-control today-meal-menu-name";
  name.placeholder = "菜品名称";
  name.value = item && typeof item.name === "string" ? item.name : "";
  var art = document.createElement("select");
  art.className = "form-control today-meal-menu-art";
  for (var i = 0; i < styles.length; i++) {
    var option = document.createElement("option");
    option.value = styles[i];
    option.textContent = TODAY_MEAL_ART_LABELS[styles[i]] || styles[i];
    art.appendChild(option);
  }
  art.value = item && styles.indexOf(item.art) !== -1 ? item.art : styles[0];
  var remove = document.createElement("button");
  remove.type = "button";
  remove.className = "btn btn-quiet today-meal-menu-remove";
  remove.textContent = "删除";
  remove.addEventListener("click", function () {
    if (list.querySelectorAll(".today-meal-menu-row").length <= 1) {
      showToast(mealType + "至少保留一道菜", "error");
      return;
    }
    row.remove();
  });
  row.appendChild(name);
  row.appendChild(art);
  row.appendChild(remove);
  list.appendChild(row);
}

function readTodayMealMenuRows(list, mealType) {
  var rows = list ? list.querySelectorAll(".today-meal-menu-row") : [];
  var entries = [];
  for (var i = 0; i < rows.length; i++) {
    entries.push({
      name: rows[i].querySelector(".today-meal-menu-name").value,
      art: rows[i].querySelector(".today-meal-menu-art").value
    });
  }
  return entries;
}

function saveVisibleTodayMealMenu(root) {
  if (!root || !root._todayMealMenus || !root._todayMealSelectedType) return;
  root._todayMealMenus[root._todayMealSelectedType] = readTodayMealMenuRows(root.querySelector(".today-meal-menu-list"), root._todayMealSelectedType);
}

function renderSelectedTodayMealMenu(root) {
  var mealType = root._todayMealSelectedType;
  var body = root.querySelector(".today-meal-menu-body");
  body.textContent = "";
  var pane = document.createElement("div");
  pane.className = "today-meal-menu-pane";
  pane.setAttribute("data-meal-type", mealType);
  var heading = document.createElement("div");
  heading.className = "today-meal-menu-heading";
  var title = document.createElement("strong");
  title.textContent = mealType + "菜单";
  var add = document.createElement("button");
  add.type = "button";
  add.className = "btn btn-quiet";
  add.textContent = "添加菜品";
  heading.appendChild(title);
  heading.appendChild(add);
  var list = document.createElement("div");
  list.className = "today-meal-menu-list";
  var entries = Array.isArray(root._todayMealMenus[mealType]) ? root._todayMealMenus[mealType] : [];
  for (var i = 0; i < entries.length; i++) addTodayMealMenuItem(list, mealType, entries[i]);
  if (!entries.length) addTodayMealMenuItem(list, mealType, null);
  add.addEventListener("click", function () {
    if (list.querySelectorAll(".today-meal-menu-row").length >= 30) {
      showToast(mealType + "最多添加 30 道菜", "error");
      return;
    }
    addTodayMealMenuItem(list, mealType, null);
  });
  pane.appendChild(heading);
  pane.appendChild(list);
  body.appendChild(pane);
}

function renderTodayMealMenuEditor(menus, root) {
  if (!root) return;
  root.textContent = "";
  menus = menus && typeof menus === "object" ? menus : {};
  root._todayMealMenus = {};
  for (var i = 0; i < TODAY_MEAL_TYPES.length; i++) {
    var mealType = TODAY_MEAL_TYPES[i];
    var entries = Array.isArray(menus[mealType]) ? menus[mealType] : [];
    root._todayMealMenus[mealType] = entries.map(function (item) {
      return { name: item && typeof item.name === "string" ? item.name : "", art: item && typeof item.art === "string" ? item.art : "" };
    });
  }
  root._todayMealSelectedType = TODAY_MEAL_TYPES[0];
  var selector = document.createElement("div");
  selector.className = "today-meal-menu-selector";
  var label = document.createElement("label");
  label.textContent = "编辑餐次";
  var select = document.createElement("select");
  select.className = "form-control today-meal-menu-select";
  for (var j = 0; j < TODAY_MEAL_TYPES.length; j++) {
    var option = document.createElement("option");
    option.value = TODAY_MEAL_TYPES[j];
    option.textContent = TODAY_MEAL_TYPES[j];
    select.appendChild(option);
  }
  select.addEventListener("change", function () {
    saveVisibleTodayMealMenu(root);
    root._todayMealSelectedType = select.value;
    renderSelectedTodayMealMenu(root);
  });
  selector.appendChild(label);
  selector.appendChild(select);
  var body = document.createElement("div");
  body.className = "today-meal-menu-body";
  root.appendChild(selector);
  root.appendChild(body);
  renderSelectedTodayMealMenu(root);
}

function collectTodayMealMenus(root) {
  if (!root || !root._todayMealMenus) throw new Error("菜单编辑器未加载");
  saveVisibleTodayMealMenu(root);
  var menus = {};
  for (var i = 0; i < TODAY_MEAL_TYPES.length; i++) {
    var mealType = TODAY_MEAL_TYPES[i];
    var rawEntries = root._todayMealMenus[mealType] || [];
    var entries = [];
    var seen = {};
    for (var j = 0; j < rawEntries.length; j++) {
      var name = String(rawEntries[j].name || "").replace(/\s+/g, " ").trim();
      var art = String(rawEntries[j].art || "");
      if (!name) throw new Error(mealType + "中的菜品名称不能为空");
      if (seen[name]) throw new Error(mealType + "中的菜品名称不能重复");
      seen[name] = true;
      entries.push({ name: name, art: art });
    }
    if (!entries.length) throw new Error(mealType + "至少需要一道菜");
    menus[mealType] = entries;
  }
  return menus;
}

function mergeTodayMealMenus(existing, additions) {
  var merged = {};
  var addedCount = 0;
  for (var i = 0; i < TODAY_MEAL_TYPES.length; i++) {
    var mealType = TODAY_MEAL_TYPES[i];
    var entries = Array.isArray(existing[mealType]) ? existing[mealType].slice() : [];
    var names = {};
    for (var j = 0; j < entries.length; j++) names[entries[j].name] = true;
    var incoming = additions && Array.isArray(additions[mealType]) ? additions[mealType] : [];
    for (var k = 0; k < incoming.length && entries.length < 30; k++) {
      var item = incoming[k];
      if (!item || !item.name || names[item.name]) continue;
      names[item.name] = true;
      entries.push({ name: item.name, art: item.art });
      addedCount++;
    }
    merged[mealType] = entries;
  }
  return { menus: merged, addedCount: addedCount };
}

var TODAY_DRINK_ART_LABELS = { latte: "咖啡", tea: "清茶", milkTea: "奶茶", fruit: "水果茶", citrus: "柑橘饮" };

function todayDrinkArtStyles() {
  return Array.isArray(currentConfig.todayDrinkArtStyles) && currentConfig.todayDrinkArtStyles.length ? currentConfig.todayDrinkArtStyles : ["tea"];
}

function addTodayDrinkMenuItem(list, item) {
  var styles = todayDrinkArtStyles();
  var row = document.createElement("div");
  row.className = "today-meal-menu-row";
  var name = document.createElement("input");
  name.type = "text"; name.maxLength = 100; name.className = "form-control today-drink-menu-name"; name.placeholder = "饮品名（饮品品牌）";
  name.value = item && typeof item.name === "string" ? item.name : "";
  var art = document.createElement("select"); art.className = "form-control today-drink-menu-art";
  for (var i = 0; i < styles.length; i++) { var option = document.createElement("option"); option.value = styles[i]; option.textContent = TODAY_DRINK_ART_LABELS[styles[i]] || styles[i]; art.appendChild(option); }
  art.value = item && styles.indexOf(item.art) !== -1 ? item.art : styles[0];
  var remove = document.createElement("button"); remove.type = "button"; remove.className = "btn btn-quiet today-meal-menu-remove"; remove.textContent = "删除";
  remove.addEventListener("click", function () { if (list.querySelectorAll(".today-meal-menu-row").length <= 1) { showToast("至少保留一款饮品", "error"); return; } row.remove(); });
  row.appendChild(name); row.appendChild(art); row.appendChild(remove); list.appendChild(row);
}

function renderTodayDrinkMenuEditor(menus, root) {
  if (!root) return;
  root.textContent = "";
  var heading = document.createElement("div"); heading.className = "today-meal-menu-heading";
  var title = document.createElement("strong"); title.textContent = "饮品菜单";
  var add = document.createElement("button"); add.type = "button"; add.className = "btn btn-quiet"; add.textContent = "添加饮品";
  heading.appendChild(title); heading.appendChild(add);
  var list = document.createElement("div"); list.className = "today-meal-menu-list today-drink-menu-list";
  var entries = Array.isArray(menus) ? menus : [];
  for (var i = 0; i < entries.length; i++) addTodayDrinkMenuItem(list, entries[i]);
  if (!entries.length) addTodayDrinkMenuItem(list, null);
  add.addEventListener("click", function () {
    if (list.querySelectorAll(".today-meal-menu-row").length >= 100) { showToast("最多添加 100 款饮品", "error"); return; }
    addTodayDrinkMenuItem(list, null);
    list.scrollTop = list.scrollHeight;
  });
  root.appendChild(heading); root.appendChild(list);
}

function collectTodayDrinkMenus(root) {
  if (!root) throw new Error("饮品菜单编辑器未加载");
  var rows = root.querySelectorAll(".today-meal-menu-row"), menus = [], seen = {};
  for (var i = 0; i < rows.length; i++) {
    var name = String(rows[i].querySelector(".today-drink-menu-name").value || "").replace(/\s+/g, " ").trim();
    var art = String(rows[i].querySelector(".today-drink-menu-art").value || "");
    if (!name) throw new Error("饮品名称不能为空");
    if (!/^.+（[^（）]{1,40}）$/.test(name)) throw new Error("饮品名称须使用“饮品名（饮品品牌）”格式");
    if (seen[name]) throw new Error("饮品名称不能重复");
    seen[name] = true; menus.push({ name: name, art: art });
  }
  if (!menus.length) throw new Error("至少需要一款饮品");
  return menus;
}

async function toggleAiEnabled() {
  var on = document.getElementById("toggle-ai-enabled").checked;
  try {
    var body = { aiEnabled: on };
    var res = await api("/api/config", "POST", body);
    if (res.ok) currentConfig.aiEnabled = on;
    updateAiSettingsVisibility();
    showToast(on ? "已开启AI托管(全局默认)" : "已关闭AI托管(全局默认)", "success");
  } catch (e) {
    showToast("操作失败: " + e.message, "error");
    document.getElementById("toggle-ai-enabled").checked = !on;
  }
}

function normalizeQQInput(value, label) {
  var raw = String(value || "");
  var accounts = raw.trim() ? raw.trim().split(/[,，;；\s]+/).filter(Boolean) : [];
  if (raw.length > 1000 || accounts.some(function (account) { return !/^[1-9]\d{4,10}$/.test(account); })) {
    throw new Error("每个" + label + "必须是 5 至 11 位数字，用逗号或换行分隔");
  }
  var unique = Array.from(new Set(accounts));
  if (unique.length > 20) throw new Error("每个监听对象最多填写 20 个" + label);
  return unique.join(",");
}

function normalizeAnchorQQInput(value) {
  return normalizeQQInput(value, "主播 QQ");
}

async function saveAiReplies() {
  var rolePrompt = document.getElementById("input-ai-role-prompt").value;
  var anchorQQ;
  try { anchorQQ = normalizeAnchorQQInput(document.getElementById("input-ai-anchor-qq").value); }
  catch (e) { showToast(e.message, "error"); return; }
  var atReply = document.getElementById("input-ai-at-reply").value;
  var pokeReply = document.getElementById("input-ai-poke-reply").value;
  var cooldown = Number(document.getElementById("input-ai-cooldown").value);
  if (isNaN(cooldown) || cooldown < 0) cooldown = 60;
  try {
    var rules = collectAiRules();
    var res = await api("/api/config", "POST", { aiRolePrompt: rolePrompt, aiAnchorQQ: anchorQQ, aiAtReply: atReply, aiPokeReply: pokeReply, aiCooldownSec: cooldown, aiRules: rules });
    if (res.ok) {
      currentConfig.aiRolePrompt = rolePrompt;
      currentConfig.aiAnchorQQ = anchorQQ;
      currentConfig.aiAtReply = atReply;
      currentConfig.aiPokeReply = pokeReply;
      currentConfig.aiCooldownSec = cooldown;
      currentConfig.aiRules = rules;
      showToast("AI 设置与预设回复已保存", "success");
    }
  } catch (e) {
    showToast("保存失败: " + e.message, "error");
  }
}

async function toggleAiStatusQueryEnabled() {
  var toggle = document.getElementById("toggle-ai-status-query-enabled");
  if (!toggle) return;
  var on = toggle.checked;
  try {
    var res = await api("/api/config", "POST", { aiStatusQueryEnabled: on });
    if (res.ok) currentConfig.aiStatusQueryEnabled = on;
    updateAiStatusQuerySettingsVisibility();
    showToast(on ? "已开启 AI 状态查询(全局默认)" : "已关闭 AI 状态查询(全局默认)", "success");
  } catch (e) {
    showToast("操作失败: " + e.message, "error");
    toggle.checked = !on;
  }
}

async function toggleAiContentQuery(key, inputId, label) {
  var toggle = document.getElementById(inputId);
  if (!toggle) return;
  var on = toggle.checked;
  try {
    var body = {};
    body[key] = on;
    var res = await api("/api/config", "POST", body);
    if (res.ok) currentConfig[key] = on;
    showToast(on ? "已开启" + label + "(全局默认)" : "已关闭" + label + "(全局默认)", "success");
  } catch (e) {
    showToast("操作失败: " + e.message, "error");
    toggle.checked = !on;
  }
}

async function saveAiStatusQuerySettings() {
  var liveTemplateInput = document.getElementById("input-ai-live-status-template");
  var dynamicTemplateInput = document.getElementById("input-ai-dynamic-template");
  if (!liveTemplateInput || !dynamicTemplateInput) return;
  var liveTemplate = liveTemplateInput.value;
  var dynamicTemplate = dynamicTemplateInput.value;
  if (!liveTemplate.trim() || !dynamicTemplate.trim()) {
    showToast("直播状态和最新动态回复模板都不能为空", "error");
    return;
  }
  try {
    var res = await api("/api/config", "POST", {
      aiLiveStatusTemplate: liveTemplate,
      aiDynamicTemplate: dynamicTemplate
    });
    if (res.ok) {
      currentConfig.aiLiveStatusTemplate = liveTemplate;
      currentConfig.aiDynamicTemplate = dynamicTemplate;
      showToast("AI 状态查询设置已保存", "success");
    }
  } catch (e) {
    showToast("保存失败: " + e.message, "error");
  }
}

async function saveTodayMealSettings() {
  var input = document.getElementById("input-today-meal-cooldown");
  var templateInput = document.getElementById("input-today-meal-template");
  if (!input || !templateInput) return;
  var cooldown = Number(input.value);
  if (!isFinite(cooldown) || cooldown < 0 || cooldown > 3600) {
    showToast("今日三餐冷却时间必须在 0 到 3600 秒之间", "error");
    return;
  }
  var template = templateInput.value;
  if (!template.trim()) {
    showToast("今日三餐回复模板不能为空", "error");
    return;
  }
  var menuEditor = document.getElementById("today-meal-menu-editor");
  var menus;
  try {
    menus = collectTodayMealMenus(menuEditor);
  } catch (error) {
    showToast("保存失败：" + error.message, "error");
    return;
  }
  try {
    var res = await api("/api/config", "POST", { todayMealCooldownSec: cooldown, todayMealTemplate: template, todayMealMenus: menus });
    if (res.ok) {
      currentConfig.todayMealCooldownSec = cooldown;
      currentConfig.todayMealTemplate = template;
      currentConfig.todayMealMenus = menus;
      showToast("今日三餐设置已保存", "success");
    }
  } catch (e) {
    showToast("保存失败: " + e.message, "error");
  }
}

async function toggleTodayMealEnabled() {
  var toggle = document.getElementById("toggle-today-meal-enabled");
  if (!toggle) return;
  var enabled = toggle.checked;
  try {
    var res = await api("/api/config", "POST", { todayMealEnabled: enabled });
    if (res.ok) currentConfig.todayMealEnabled = enabled;
    updateTodayMealSettingsVisibility();
    showToast(enabled ? "已开启今日三餐（全局默认）" : "已关闭今日三餐（全局默认）", "success");
  } catch (e) {
    showToast("操作失败: " + e.message, "error");
    toggle.checked = !enabled;
    updateTodayMealSettingsVisibility();
  }
}

async function refreshTodayMeals() {
  var button = document.getElementById("btn-refresh-today-meals");
  if (!button) return;
  button.disabled = true;
  button.textContent = "正在抓取...";
  try {
    var result = await api("/api/today-meals/refresh", "POST", {});
    if (!result.ok) throw new Error(result.error || "抓取失败");
    currentConfig.todayMealMenus = result.menus || {};
    renderTodayMealMenuEditor(currentConfig.todayMealMenus, document.getElementById("today-meal-menu-editor"));
    showToast("已从 " + (result.sources || []).join("、") + " 识别 " + result.count + " 道餐品，新增 " + (result.addedCount || 0) + " 道并保存", "success");
  } catch (e) {
    showToast("抓取失败: " + e.message, "error");
  } finally {
    button.disabled = false;
    button.textContent = "一键抓取近三个月热门餐品";
  }
}

async function scrapeTodayMealMenusForEditor(editor, button) {
  if (!editor || !button) return;
  button.disabled = true;
  button.textContent = "正在抓取...";
  try {
    var result = await api("/api/today-meals/scrape", "POST", {});
    if (!result.ok) throw new Error(result.error || "抓取失败");
    var merged = mergeTodayMealMenus(collectTodayMealMenus(editor), result.menus);
    renderTodayMealMenuEditor(merged.menus, editor);
    showToast("已识别 " + (result.count || 0) + " 道餐品，新增 " + merged.addedCount + " 道；请点击“保存设置”后生效", "success");
  } catch (e) {
    showToast("抓取失败: " + e.message, "error");
  } finally {
    button.disabled = false;
    button.textContent = "一键抓取近三个月热门餐品";
  }
}

async function saveTodayDrinkSettings() {
  var input = document.getElementById("input-today-drink-cooldown");
  var templateInput = document.getElementById("input-today-drink-template");
  if (!input || !templateInput) return;
  var cooldown = Number(input.value);
  if (!isFinite(cooldown) || cooldown < 0 || cooldown > 3600) { showToast("今日饮品冷却时间必须在 0 到 3600 秒之间", "error"); return; }
  if (!templateInput.value.trim()) { showToast("今日饮品回复模板不能为空", "error"); return; }
  var menus;
  try { menus = collectTodayDrinkMenus(document.getElementById("today-drink-menu-editor")); } catch (error) { showToast("保存失败：" + error.message, "error"); return; }
  try {
    var res = await api("/api/config", "POST", { todayDrinkCooldownSec: cooldown, todayDrinkTemplate: templateInput.value, todayDrinkMenus: menus });
    if (res.ok) { currentConfig.todayDrinkCooldownSec = cooldown; currentConfig.todayDrinkTemplate = templateInput.value; currentConfig.todayDrinkMenus = menus; showToast("今日饮品设置已保存", "success"); }
  } catch (e) { showToast("保存失败: " + e.message, "error"); }
}

async function toggleTodayDrinkEnabled() {
  var toggle = document.getElementById("toggle-today-drink-enabled");
  if (!toggle) return;
  var enabled = toggle.checked;
  try {
    var res = await api("/api/config", "POST", { todayDrinkEnabled: enabled });
    if (res.ok) currentConfig.todayDrinkEnabled = enabled;
    updateTodayDrinkSettingsVisibility();
    showToast(enabled ? "已开启今日饮品（全局默认）" : "已关闭今日饮品（全局默认）", "success");
  } catch (e) { toggle.checked = !enabled; updateTodayDrinkSettingsVisibility(); showToast("操作失败: " + e.message, "error"); }
}

async function saveFollowerChampagneSettings() {
  try {
    var step = Number(document.getElementById("input-follower-champagne-step").value);
    var template = document.getElementById("input-follower-champagne-template").value;
    var milestoneTemplate = document.getElementById("input-follower-milestone-template").value;
    if (!Number.isInteger(step) || step < 1 || step > 1000000000) throw new Error("每新增粉丝数必须是 1 到 10 亿之间的整数");
    if (!template.trim() || !milestoneTemplate.trim()) throw new Error("庆祝模板不能为空");
    var milestones = parseFollowerMilestones(document.getElementById("input-follower-milestones").value);
    var enabled = document.getElementById("toggle-follower-champagne-enabled").checked;
    var res = await api("/api/config", "POST", { followerChampagneEnabled: enabled, followerChampagneStep: step, followerChampagneTemplate: template, followerMilestones: milestones, followerMilestoneTemplate: milestoneTemplate });
    if (res.ok) {
      currentConfig.followerChampagneEnabled = enabled; currentConfig.followerChampagneStep = step;
      currentConfig.followerChampagneTemplate = template; currentConfig.followerMilestones = milestones; currentConfig.followerMilestoneTemplate = milestoneTemplate;
      showToast("涨粉香槟设置已保存", "success");
    }
  } catch (e) { showToast("保存失败: " + e.message, "error"); }
}

async function saveFollowerBoardSettings() {
  try {
    var template = document.getElementById("input-follower-board-template").value;
    var positiveTemplate = document.getElementById("input-follower-board-positive-template").value;
    var negativeTemplate = document.getElementById("input-follower-board-negative-template").value;
    if (!template.trim() || !positiveTemplate.trim() || !negativeTemplate.trim()) throw new Error("周报模板和正负变化话语不能为空");
    var enabled = document.getElementById("toggle-follower-board-enabled").checked;
    var res = await api("/api/config", "POST", { followerBoardEnabled: enabled, followerBoardTemplate: template, followerBoardPositiveTemplate: positiveTemplate, followerBoardNegativeTemplate: negativeTemplate });
    if (res.ok) {
      currentConfig.followerBoardEnabled = enabled; currentConfig.followerBoardTemplate = template;
      currentConfig.followerBoardPositiveTemplate = positiveTemplate; currentConfig.followerBoardNegativeTemplate = negativeTemplate;
      showToast("粉丝动态板设置已保存", "success");
    }
  } catch (e) { showToast("保存失败: " + e.message, "error"); }
}

function formatFollowerCount(value) {
  return Number(value || 0).toLocaleString("zh-CN");
}

function renderFetchedFollowers(result, panel) {
  panel = panel || document.getElementById("follower-fetch-result");
  if (!panel) return;
  panel.hidden = false;
  panel.textContent = "";
  var summary = document.createElement("div");
  summary.className = "follower-fetch-summary";
  var timestamp = result.fetchedAt ? new Date(result.fetchedAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) : "刚刚";
  summary.textContent = "已于 " + timestamp + " 获取 " + (result.successCount || 0) + " 个对象的公开粉丝数" + (result.failedCount ? "，" + result.failedCount + " 个暂未获取" : "");
  panel.appendChild(summary);
  var list = document.createElement("div");
  list.className = "follower-count-list";
  var items = Array.isArray(result.results) ? result.results : [];
  for (var i = 0; i < items.length; i++) {
    var item = items[i];
    var chip = document.createElement("div");
    chip.className = "follower-count-chip" + (item.ok ? "" : " is-error");
    var name = document.createElement("span");
    name.className = "follower-count-name";
    name.textContent = item.name || ("UID " + item.uid);
    var value = document.createElement("strong");
    value.textContent = item.ok ? formatFollowerCount(item.fans) : "暂未获取";
    chip.appendChild(name);
    chip.appendChild(value);
    list.appendChild(chip);
  }
  panel.appendChild(list);
}

async function fetchFollowers(button, uid, panel) {
  if (!button) return;
  var originalText = button.textContent;
  button.disabled = true;
  button.textContent = "正在获取...";
  try {
    var result = await api("/api/followers/fetch", "POST", uid ? { uid: uid } : {});
    if (!result.ok) throw new Error(result.error || "获取失败");
    var items = Array.isArray(result.results) ? result.results : [];
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (item && item.ok && Number.isSafeInteger(item.fans) && item.fans >= 0) {
        fetchedFollowerCounts[String(item.uid)] = item.fans;
      }
    }
    renderFetchedFollowers(result, panel);
    showToast("已获取 " + (result.successCount || 0) + " 个对象的粉丝数", result.failedCount ? "" : "success");
  } catch (e) {
    showToast("获取粉丝数失败: " + e.message, "error");
  } finally {
    button.disabled = false;
    button.textContent = originalText;
  }
}

async function fetchFollowersNow() {
  return fetchFollowers(document.getElementById("btn-fetch-followers"), "", document.getElementById("follower-fetch-result"));
}

async function refreshTodayDrinks() {
  var button = document.getElementById("btn-refresh-today-drinks");
  if (!button) return;
  button.disabled = true; button.textContent = "正在抓取...";
  try {
    var result = await api("/api/today-drinks/refresh", "POST", {});
    if (!result.ok) throw new Error(result.error || "抓取失败");
    currentConfig.todayDrinkMenus = result.menus || [];
    renderTodayDrinkMenuEditor(currentConfig.todayDrinkMenus, document.getElementById("today-drink-menu-editor"));
    // scrapedCount 是本次抓取识别的数量；count 是合并去重后的本地菜单总数
    var scrapedCount = result.scrapedCount != null ? result.scrapedCount : result.count;
    showToast("已从 " + (result.sources || []).join("、") + " 抓取 " + scrapedCount + " 款饮品并保存", "success");
  } catch (e) { showToast("抓取失败: " + e.message, "error"); }
  finally { button.disabled = false; button.textContent = "一键抓取近三月在售饮品"; }
}

async function scrapeTodayDrinkMenusForEditor(editor, button) {
  if (!editor || !button) return;
  button.disabled = true;
  button.textContent = "正在抓取...";
  try {
    var result = await api("/api/today-drinks/scrape", "POST", {});
    if (!result.ok) throw new Error(result.error || "抓取失败");
    var existing = collectTodayDrinkMenus(editor);
    var merged = existing.slice();
    var names = {};
    for (var i = 0; i < existing.length; i++) names[existing[i].name] = true;
    var crawled = Array.isArray(result.menus) ? result.menus : [];
    for (var j = 0; j < crawled.length && merged.length < 100; j++) {
      if (!names[crawled[j].name]) { names[crawled[j].name] = true; merged.push(crawled[j]); }
    }
    renderTodayDrinkMenuEditor(merged, editor);
    // 展示实际新增的数量（去重后），而非抓取到的原始数量
    var addedCount = merged.length - existing.length;
    showToast("已加入 " + addedCount + " 款抓取饮品，请点击“保存设置”后生效", "success");
  } catch (e) { showToast("抓取失败: " + e.message, "error"); }
  finally { button.disabled = false; button.textContent = "一键抓取近三月在售饮品"; }
}

// ===== 动态转发 =====
function updateDynamicSettingsVisibility() {
  var on = document.getElementById("toggle-dynamic-notify").checked;
  var panel = document.getElementById("dynamic-settings");
  panel.classList.toggle("is-disabled", !on);
  var controls = panel.querySelectorAll("input");
  for (var i = 0; i < controls.length; i++) controls[i].disabled = !on;
}

async function toggleDynamicNotify() {
  var on = document.getElementById("toggle-dynamic-notify").checked;
  try {
    var res = await api("/api/config", "POST", { dynamicNotify: on });
    if (res.ok) currentConfig.dynamicNotify = on;
    updateDynamicSettingsVisibility();
    showToast(on ? "已开启动态转发(全局默认)" : "已关闭动态转发(全局默认)", "success");
  } catch (e) {
    showToast("操作失败: " + e.message, "error");
    document.getElementById("toggle-dynamic-notify").checked = !on;
  }
}

function updateVideoSettingsVisibility() {
  var on = document.getElementById("toggle-video-notify").checked;
  var panel = document.getElementById("video-settings");
  panel.classList.toggle("is-disabled", !on);
  var controls = panel.querySelectorAll("input");
  for (var i = 0; i < controls.length; i++) controls[i].disabled = !on;
}

async function toggleVideoNotify() {
  var on = document.getElementById("toggle-video-notify").checked;
  try {
    var res = await api("/api/config", "POST", { videoNotify: on });
    if (res.ok) currentConfig.videoNotify = on;
    updateVideoSettingsVisibility();
    showToast(on ? "已开启投稿视频转发(全局默认)" : "已关闭投稿视频转发(全局默认)", "success");
  } catch (e) {
    showToast("操作失败: " + e.message, "error");
    document.getElementById("toggle-video-notify").checked = !on;
  }
}

// 投稿转发选项切换（通用）：时长/简介/封面/合并
async function toggleVideoOption(key, checkboxId, onMsg, offMsg) {
  var on = document.getElementById(checkboxId).checked;
  try {
    var body = {};
    body[key] = on;
    var res = await api("/api/config", "POST", body);
    if (res.ok) currentConfig[key] = on;
    showToast(on ? onMsg : offMsg, "success");
  } catch (e) {
    showToast("操作失败: " + e.message, "error");
    document.getElementById(checkboxId).checked = !on;
  }
}

// 登录凭证由独立登录管理保存，通用设置只更新监听时间。
async function saveDynamicSettings() {
  var interval = Number(document.getElementById("input-dynamic-interval").value);
  // 无效输入回退默认 60；有效输入按范围钳制（此前低于下限被整体替换为 60，与上限的钳制行为不一致）
  if (isNaN(interval)) interval = 60;
  if (interval < 10) interval = 10;
  if (interval > 86400) interval = 86400;
  try {
    var body = { dynamicIntervalSec: interval };
    var res = await api("/api/config", "POST", body);
    if (res.ok) {
      currentConfig.dynamicIntervalSec = interval;
      showToast("动态检查间隔已保存", "success");
    }
  } catch (e) {
    showToast("保存失败: " + e.message, "error");
  }
}

// ===== 上舰监控 / 直播报告设置 =====
// 上舰提示模板使用单花括号占位符（与 bili-guard-monitor 原工具一致）
function insertGuardVar(inputId, varName) {
  var textarea = document.getElementById(inputId);
  if (!textarea || textarea.disabled) return;
  var token = "{" + varName + "}";
  var start = textarea.selectionStart;
  var end = textarea.selectionEnd;
  textarea.value = textarea.value.slice(0, start) + token + textarea.value.slice(end);
  textarea.focus();
  textarea.selectionStart = textarea.selectionEnd = start + token.length;
}

async function saveGuardSettings() {
  var enabled = document.getElementById("toggle-guard-enabled").checked;
  var template = document.getElementById("input-guard-template").value.trim();
  if (!template) {
    showToast("上舰提示模板不能为空", "error");
    return;
  }
  try {
    var res = await api("/api/config", "POST", { guardMonitorEnabled: enabled, guardMonitorTemplate: template });
    if (res.ok) {
      currentConfig.guardMonitorEnabled = enabled;
      currentConfig.guardMonitorTemplate = res.config.guardMonitorTemplate || template;
      showToast("上舰监控设置已保存", "success");
      refreshFeatureStatusHints();
    }
  } catch (e) {
    showToast("保存失败: " + e.message, "error");
  }
}

async function previewGuardTemplate() {
  var template = document.getElementById("input-guard-template").value.trim();
  var box = document.getElementById("guard-preview-result");
  if (!template) {
    showToast("模板为空，无法预览", "error");
    return;
  }
  try {
    var res = await api("/api/guard-monitor/preview", "POST", { template: template, guardLevel: 3 });
    if (box) {
      box.hidden = false;
      box.textContent = "示例（舰长）：" + (res.text || "");
    }
  } catch (e) {
    showToast("预览失败: " + e.message, "error");
  }
}

// 直播报告内容选项（布尔 + 排行榜前 N 名）
var LIVE_REPORT_BOOL_OPTIONS = [
  ["time", "直播时长"],
  ["fansChange", "粉丝变动"],
  ["fansMedalChange", "粉丝团变动"],
  ["guardChange", "大航海变动"],
  ["danmu", "弹幕统计"],
  ["box", "盲盒统计"],
  ["gift", "礼物统计"],
  ["sc", "SC 统计"],
  ["guard", "开通大航海数"],
  ["guardList", "大航海观众列表"],
  ["boxProfitDiagram", "盲盒盈亏曲线"],
  ["danmuDiagram", "弹幕曲线图"],
  ["boxDiagram", "盲盒曲线图"],
  ["giftDiagram", "礼物曲线图"],
  ["scDiagram", "SC 曲线图"],
  ["guardDiagram", "大航海曲线图"],
  ["danmuCloud", "弹幕词云"]
];
var LIVE_REPORT_RANKING_OPTIONS = [
  ["danmuRanking", "弹幕排行"],
  ["boxRanking", "盲盒数量排行"],
  ["boxProfitRanking", "盲盒盈亏排行"],
  ["giftRanking", "礼物排行"],
  ["scRanking", "SC 排行"]
];

var LIVE_REPORT_OPTION_GROUPS = [
  { title: "基础数据", hint: "直播时长与粉丝、大航海的变化", keys: ["time", "fansChange", "fansMedalChange", "guardChange"] },
  { title: "互动统计", hint: "弹幕、礼物与付费互动的整场汇总", keys: ["danmu", "gift", "box", "sc", "guard"] },
  { title: "榜单与观众", hint: "榜单展示前 0–10 名，0 表示隐藏", keys: ["danmuRanking", "giftRanking", "boxRanking", "boxProfitRanking", "scRanking", "guardList"] },
  { title: "趋势与词云", hint: "用曲线与词云回顾直播中的互动变化", keys: ["danmuDiagram", "giftDiagram", "boxDiagram", "boxProfitDiagram", "scDiagram", "guardDiagram", "danmuCloud"] }
];

function updateReportOptionsSummary(grid) {
  var selected = 0;
  var inputs = grid.querySelectorAll("[data-live-report-option]");
  for (var i = 0; i < inputs.length; i++) {
    if (inputs[i].type === "checkbox" ? inputs[i].checked : Number(inputs[i].value) > 0) selected++;
  }
  grid.querySelector(".report-options-summary").textContent = "已选择 " + selected + " / " + inputs.length + " 项";
  var groups = grid.querySelectorAll(".report-option-group");
  for (var j = 0; j < groups.length; j++) {
    var groupInputs = groups[j].querySelectorAll("[data-live-report-option]");
    var count = 0;
    for (var k = 0; k < groupInputs.length; k++) {
      if (groupInputs[k].type === "checkbox" ? groupInputs[k].checked : Number(groupInputs[k].value) > 0) count++;
    }
    groups[j].querySelector(".report-group-count").textContent = count + " / " + groupInputs.length;
  }
}

function renderLiveReportOptions(options, targetGrid, idPrefix) {
  var grid = targetGrid || document.getElementById("live-report-options-grid");
  var prefix = idPrefix || "";
  if (!grid) return;
  while (grid.firstChild) grid.removeChild(grid.firstChild);
  var labels = {};
  LIVE_REPORT_BOOL_OPTIONS.concat(LIVE_REPORT_RANKING_OPTIONS).forEach(function (item) { labels[item[0]] = item[1]; });
  var rankingKeys = LIVE_REPORT_RANKING_OPTIONS.map(function (item) { return item[0]; });
  var toolbar = document.createElement("div");
  toolbar.className = "report-options-toolbar";
  var summary = document.createElement("span");
  summary.className = "report-options-summary";
  summary.setAttribute("aria-live", "polite");
  toolbar.appendChild(summary);
  var bulkActions = document.createElement("div");
  bulkActions.className = "report-bulk-actions";
  [true, false].forEach(function (show) {
    var button = document.createElement("button");
    button.type = "button";
    button.className = "btn btn-sm btn-quiet";
    button.textContent = show ? "全部展示" : "全部隐藏";
    button.addEventListener("click", function () {
      var inputs = grid.querySelectorAll("[data-live-report-option]");
      for (var i = 0; i < inputs.length; i++) {
        if (inputs[i].type === "checkbox") inputs[i].checked = show;
        else inputs[i].value = show ? (Number(inputs[i].value) > 0 ? inputs[i].value : 3) : 0;
      }
      updateReportOptionsSummary(grid);
    });
    bulkActions.appendChild(button);
  });
  toolbar.appendChild(bulkActions);
  grid.appendChild(toolbar);
  LIVE_REPORT_OPTION_GROUPS.forEach(function (definition) {
    var section = document.createElement("section");
    section.className = "report-option-group";
    section.setAttribute("role", "group");
    section.setAttribute("aria-label", definition.title);
    var heading = document.createElement("div");
    heading.className = "report-block-heading";
    var title = document.createElement("h3");
    title.textContent = definition.title;
    var count = document.createElement("span");
    count.className = "report-group-count";
    heading.appendChild(title);
    heading.appendChild(count);
    section.appendChild(heading);
    var hint = document.createElement("p");
    hint.className = "report-group-hint";
    hint.textContent = definition.hint;
    section.appendChild(hint);
    var fields = document.createElement("div");
    fields.className = "report-group-fields";
    definition.keys.forEach(function (key) {
      if (rankingKeys.indexOf(key) !== -1) {
        var group = document.createElement("div");
        group.className = "form-group live-report-ranking-field";
        var lbl = document.createElement("label");
        lbl.setAttribute("for", prefix + "input-live-report-" + key);
        lbl.textContent = labels[key] + "（前 N 名）";
        var number = document.createElement("input");
        number.type = "number";
        number.id = prefix + "input-live-report-" + key;
        number.setAttribute("data-live-report-option", key);
        number.className = "form-control";
        number.min = "0";
        number.max = "10";
        number.step = "1";
        number.value = options[key] !== undefined ? options[key] : 3;
        group.appendChild(lbl);
        group.appendChild(number);
        fields.appendChild(group);
        return;
      }
      var row = document.createElement("label");
      row.className = "setting-row compact-setting";
      var text = document.createElement("span");
      var strong = document.createElement("strong");
      strong.textContent = labels[key];
      text.appendChild(strong);
      var toggle = document.createElement("span");
      toggle.className = "toggle";
      var input = document.createElement("input");
      input.type = "checkbox";
      input.id = prefix + "toggle-live-report-" + key;
      input.setAttribute("data-live-report-option", key);
      input.checked = options[key] !== false;
      toggle.appendChild(input);
      var slider = document.createElement("span");
      slider.className = "toggle-slider";
      toggle.appendChild(slider);
      row.appendChild(text);
      row.appendChild(toggle);
      fields.appendChild(row);
    });
    section.appendChild(fields);
    grid.appendChild(section);
  });
  grid.oninput = function () { updateReportOptionsSummary(grid); };
  updateReportOptionsSummary(grid);
}

function collectLiveReportOptions(targetGrid) {
  var grid = targetGrid || document.getElementById("live-report-options-grid");
  var options = {};
  for (var i = 0; i < LIVE_REPORT_BOOL_OPTIONS.length; i++) {
    var key = LIVE_REPORT_BOOL_OPTIONS[i][0];
    var input = grid ? grid.querySelector('[data-live-report-option="' + key + '"]') : null;
    options[key] = !!(input && input.checked);
  }
  for (var j = 0; j < LIVE_REPORT_RANKING_OPTIONS.length; j++) {
    var rkey = LIVE_REPORT_RANKING_OPTIONS[j][0];
    var rinput = grid ? grid.querySelector('[data-live-report-option="' + rkey + '"]') : null;
    var n = rinput ? Number(rinput.value) : 3;
    if (!Number.isInteger(n) || n < 0) n = 0;
    if (n > 10) n = 10;
    options[rkey] = n;
  }
  return options;
}

async function saveLiveReportSettings() {
  var enabled = document.getElementById("toggle-live-report-enabled").checked;
  var template = document.getElementById("input-live-report-template").value.trim();
  if (!template) {
    showToast("直播报告消息模板不能为空", "error");
    return;
  }
  try {
    var res = await api("/api/config", "POST", {
      liveReportEnabled: enabled,
      liveReportTemplate: template,
      liveReportOptions: collectLiveReportOptions()
    });
    if (res.ok) {
      currentConfig.liveReportEnabled = enabled;
      currentConfig.liveReportTemplate = res.config.liveReportTemplate || template;
      currentConfig.liveReportOptions = res.config.liveReportOptions || collectLiveReportOptions();
      showToast("直播报告设置已保存", "success");
      refreshFeatureStatusHints();
    }
  } catch (e) {
    showToast("保存失败: " + e.message, "error");
  }
}

// 预览直播报告图片：有采集数据用真实数据，否则后端自动使用示例数据
function updateReportPreviewRoomSelect(rooms) {
  var select = document.getElementById("preview-live-report-room");
  if (!select) return;
  var selected = select.value;
  while (select.firstChild) select.removeChild(select.firstChild);
  if (!rooms.length) {
    var empty = document.createElement("option");
    empty.value = "";
    empty.textContent = "暂无监听对象";
    select.appendChild(empty);
  }
  rooms.forEach(function (room) {
    var option = document.createElement("option");
    option.value = String(room.uid || room.roomId || "");
    option.textContent = roomSelectLabel(room);
    select.appendChild(option);
  });
  if (Array.from(select.options).some(function (option) { return option.value === selected; })) select.value = selected;
  select.disabled = !rooms.length;
  var previewButton = document.getElementById("btn-preview-live-report");
  if (previewButton) previewButton.disabled = !rooms.length || liveReportPreviewPending;
}

async function previewLiveReportImage(uidOverride) {
  if (liveReportPreviewPending) return;
  var rooms = currentConfig.rooms || [];
  if (!rooms.length) {
    showToast("请先添加监听对象", "error");
    return;
  }
  var isRoomPreview = typeof uidOverride === "string" && !!uidOverride;
  var select = document.getElementById("preview-live-report-room");
  var uid = isRoomPreview ? uidOverride : String((select && select.value) || rooms[0].uid || rooms[0].roomId || "");
  var button = isRoomPreview ? document.querySelector(".report-room-actions .btn") : document.getElementById("btn-preview-live-report");
  var buttonText = button && button.textContent;
  liveReportPreviewPending = true;
  if (button) { button.disabled = true; button.textContent = "正在生成…"; button.setAttribute("aria-busy", "true"); }
  showToast("正在生成报告预览...", "");
  try {
    var previewQuery = "uid=" + encodeURIComponent(uid);
    if (!isRoomPreview) previewQuery += "&global=1";
    var res = await fetch(robotUrl("/api/live-report/preview-image?" + previewQuery));
    if (!res.ok) {
      var errData = null;
      try { errData = await res.json(); } catch (e2) { /* 非 JSON */ }
      throw new Error((errData && errData.error) || "HTTP " + res.status);
    }
    var blob = await res.blob();
    if (liveReportPreviewUrl) URL.revokeObjectURL(liveReportPreviewUrl);
    var url = URL.createObjectURL(blob);
    liveReportPreviewUrl = url;
    var section = document.getElementById("preview-section");
    var content = document.getElementById("preview-content");
    while (content.firstChild) content.removeChild(content.firstChild);
    var img = document.createElement("img");
    img.src = url;
    img.alt = "直播报告预览";
    img.className = "report-preview-image";
    content.appendChild(img);
    document.getElementById("preview-title").textContent = "直播报告预览";
    section.style.display = "flex";
    document.body.classList.add("modal-open");
    showToast("预览已生成（无采集数据时使用示例数据）", "success");
  } catch (e) {
    showToast("报告预览失败: " + e.message, "error");
  } finally {
    liveReportPreviewPending = false;
    if (button) { button.disabled = false; button.textContent = buttonText; button.removeAttribute("aria-busy"); }
  }
}

// 刷新两个功能的状态提示（弹幕连接 / 采集进度）
async function refreshFeatureStatusHints() {
  try {
    var guardStatus = await api("/api/guard-monitor/status");
    var guardHint = document.getElementById("guard-status-hint");
    if (guardHint && guardStatus) {
      var connected = (guardStatus.sessions || []).filter(function (s) { return s.status === "connected"; }).length;
      var total = (guardStatus.sessions || []).length;
      var enabledCount = (guardStatus.enabledRooms || []).length;
      guardHint.textContent = "弹幕连接状态：已连接 " + connected + " / " + total + " 个房间；" +
        "开启上舰监控的对象 " + enabledCount + " 个（全局开关" + (guardStatus.globalEnabled ? "已启用" : "未启用") + "）";
    }
  } catch (e) { /* 状态获取失败静默 */ }
  try {
    var reportStatus = await api("/api/live-report/status");
    var reportHint = document.getElementById("live-report-status-hint");
    if (reportHint && reportStatus) {
      var numberOrZero = function (value) {
        var number = Number(value);
        return Number.isFinite(number) ? number : 0;
      };
      var activeRecorders = (reportStatus.recorders || []).filter(function (r) { return r.live; });
      var liveCount = activeRecorders.length;
      var sumRecorderField = function (field) {
        return activeRecorders.reduce(function (sum, r) { return sum + numberOrZero(r[field]); }, 0);
      };
      var danmuEventCount = sumRecorderField("danmuEventCount");
      var danmuCount = sumRecorderField("danmuCount");
      var danmuMissingUidCount = sumRecorderField("danmuMissingUidCount");
      var danmuDuplicateCount = sumRecorderField("danmuDuplicateCount");
      var outOfSessionCount = sumRecorderField("outOfSessionCount");
      var giftStats = activeRecorders.reduce(function (sum, r) {
        var d = r.giftDiagnostics || {};
        Object.keys(sum).forEach(function (field) {
          if (field !== "profit") sum[field] += numberOrZero(d[field]);
        });
        sum.profit += numberOrZero(r.giftProfit);
        return sum;
      }, { receivedV1: 0, receivedV2: 0, counted: 0, blind: 0, silver: 0,
        missingPrice: 0, zeroValue: 0, missingUid: 0, duplicate: 0,
        unknownCoin: 0, invalidV1: 0, invalidV2: 0, invalidQuantity: 0, profit: 0 });
      var hasSessionStatus = Array.isArray(reportStatus.sessions);
      var sessions = hasSessionStatus ? reportStatus.sessions : [];
      var connectedSessions = sessions.filter(function (s) { return s.status === "connected"; });
      var identityCounts = { "logged-in": 0, guest: 0, "login-unverified": 0, pending: 0, unknown: 0 };
      connectedSessions.forEach(function (s) {
        var mode = Object.prototype.hasOwnProperty.call(identityCounts, s.authMode) ? s.authMode : "unknown";
        identityCounts[mode]++;
      });
      var transportStats = sessions.reduce(function (sum, s) {
        sum.disconnectCount += numberOrZero(s.disconnectCount);
        sum.disconnectedMs += numberOrZero(s.disconnectedMs);
        sum.decodeErrors += numberOrZero(s.decodeErrors);
        return sum;
      }, { disconnectCount: 0, disconnectedMs: 0, decodeErrors: 0 });
      var detailLines = [
        "采集状态：正在采集 " + liveCount + " 个直播间；开启直播报告的对象 " +
          (reportStatus.enabledRooms || []).length + " 个（全局开关" + (reportStatus.globalEnabled ? "已启用" : "未启用") + "）。",
        hasSessionStatus ? "弹幕连接：已连接 " + connectedSessions.length + " / " + sessions.length +
          " 个房间；登录认证 " + identityCounts["logged-in"] + "，访客 " + identityCounts.guest +
          "，登录态未确认 " + identityCounts["login-unverified"] + "，待认证 " + identityCounts.pending +
          "，身份未知 " + identityCounts.unknown + "；累计断线 " + transportStats.disconnectCount +
          " 次、累计离线 " + Math.floor(transportStats.disconnectedMs / 1000) + " 秒、解码失败 " + transportStats.decodeErrors + " 次。" :
          "弹幕连接信息暂未提供。",
        "弹幕源事件 " + danmuEventCount + " 条，计入 " + danmuCount + " 条，缺 UID " +
          danmuMissingUidCount + " 条，重复 " + danmuDuplicateCount + " 条；本场时间范围外事件 " + outOfSessionCount + " 条。",
        "礼物源事件 " + (giftStats.receivedV1 + giftStats.receivedV2) + " 条（V1 " + giftStats.receivedV1 +
          "、V2 " + giftStats.receivedV2 + "）；计入普通礼物 " + giftStats.counted + " 项、盲盒 " + giftStats.blind +
          " 项、银瓜子 " + giftStats.silver + " 项、金额缺失 " + giftStats.missingPrice + " 项、实付为零 " +
          giftStats.zeroValue + " 项、缺 UID " + giftStats.missingUid + " 项、重复 " + giftStats.duplicate + " 项。",
        "礼物币种未知 " + giftStats.unknownCoin + " 项、格式异常 " + (giftStats.invalidV1 + giftStats.invalidV2) +
          " 条、数量异常 " + giftStats.invalidQuantity + " 项；普通礼物金额 " + giftStats.profit.toFixed(2) + " 元。",
        "一条 V2 礼物源事件可包含多项礼物；各诊断项可能重叠。盲盒单独统计，银瓜子不计收益；缺 UID 的礼物仍计金额，仅影响送礼人数和排行。"
      ];
      if (danmuMissingUidCount) detailLines.push("部分弹幕缺少发送者 UID，弹幕总条数仍计入，人数和实名排行可能不完整。");
      var identityLabels = { "logged-in": "登录认证", guest: "访客", "login-unverified": "登录态未确认", pending: "待认证" };
      var connectionLabels = { connected: "已连接", connecting: "连接中", reconnecting: "重连中", stopped: "已停止" };
      sessions.forEach(function (s) {
        var identity = s.status === "connected" ?
          (Object.prototype.hasOwnProperty.call(identityLabels, s.authMode) ? identityLabels[s.authMode] : "身份未知") : "认证待连接";
        var connection = Object.prototype.hasOwnProperty.call(connectionLabels, s.status) ? connectionLabels[s.status] : "连接状态未知";
        var roomLine = "房间 " + String(s.roomId || "未知") + "：" + connection +
          "，" + identity + "，断线 " + numberOrZero(s.disconnectCount) + " 次、离线 " +
          Math.floor(numberOrZero(s.disconnectedMs) / 1000) + " 秒、解码失败 " + numberOrZero(s.decodeErrors) + " 次";
        if (s.cookieConfigured && (s.authMode === "guest" || s.authMode === "login-unverified")) {
          roomLine += "（已配置 Cookie，尚未确认登录认证）";
        }
        detailLines.push(roomLine + "。");
      });
      reportHint.textContent = detailLines.join("\n");
      reportHint.style.whiteSpace = "pre-line";
      var summaryValues = {
        "live-report-recording-count": liveCount,
        "live-report-enabled-count": (reportStatus.enabledRooms || []).length,
        "live-report-danmu-count": danmuCount,
        "live-report-gift-profit": giftStats.profit.toFixed(2)
      };
      Object.keys(summaryValues).forEach(function (id) {
        var element = document.getElementById(id);
        if (element) element.textContent = String(summaryValues[id]);
      });
      var state = document.getElementById("live-report-collection-state");
      if (state) {
        state.textContent = liveCount ? "正在采集" : "暂无正在采集的直播间";
        state.classList.toggle("is-recording", liveCount > 0);
      }
    }
  } catch (e2) {
    var reportState = document.getElementById("live-report-collection-state");
    if (reportState) { reportState.textContent = "状态暂时无法获取"; reportState.classList.remove("is-recording"); }
  }
}

// ===== 动态预览房间下拉 =====
function updatePreviewDynamicRoomSelect(rooms) {
  var select = document.getElementById("preview-dynamic-room-select");
  if (!select) return;
  while (select.firstChild) select.removeChild(select.firstChild);
  var defaultOpt = document.createElement("option");
  defaultOpt.value = "";
  defaultOpt.textContent = "选择对象...";
  select.appendChild(defaultOpt);
  if (rooms && rooms.length > 0) {
    for (var i = 0; i < rooms.length; i++) {
      var room = rooms[i];
      var opt = document.createElement("option");
      opt.value = String(i);
      opt.textContent = roomSelectLabel(room);
      select.appendChild(opt);
    }
  }
}

// ===== 预览监听主播的最近一条动态 =====
async function previewDynamic() {
  var select = document.getElementById("preview-dynamic-room-select");
  var index = select.value;
  if (index === "") {
    if (currentConfig.rooms && currentConfig.rooms.length > 0) {
      index = "0";
      select.value = index;
    } else {
      showToast("请先添加监听对象", "error");
      return;
    }
  }
  try {
    showToast("正在获取最近动态...", "");
    var result = await api("/api/rooms/" + encodeURIComponent(index) + "/preview?type=dynamic");
    var section = document.getElementById("preview-section");
    var content = document.getElementById("preview-content");
    section.style.display = "flex";
    document.body.classList.add("modal-open");
    renderDynamicPreview(result, content);
    section.scrollIntoView({ behavior: "smooth" });
    if (result.skipped) {
      showToast("动态预览: " + (result.message || "无动态"), "");
    }
  } catch (e) {
    showToast("动态预览失败: " + e.message, "error");
  }
}

// ===== 手动转发最新动态（全部对象） =====
async function forwardDynamics() {
  if (!confirm("确定立即向所有符合条件的通知群转发最新动态吗？")) return;
  try {
    showToast("正在转发最新动态...", "");
    var result = await api("/api/forward-dynamics", "POST", {});
    var msg = "";
    if (result.skipped === "disabled") msg = "动态转发未开启：请打开「动态转发」开关，或为对象单独开启";
    else if (result.skipped === "no_cookie") msg = "未配置B站Cookie，无法转发";
    else if (result.skipped === "no_config") msg = "无可用监听对象";
    else if (result.forwarded > 0) msg = "已转发最新动态 " + result.forwarded + " 条";
    else if (result.errors > 0) msg = "转发失败(" + result.errors + "个错误)，请查看后台日志";
    else msg = "暂无24小时内新动态可转发";
    showToast(msg, result.forwarded > 0 ? "success" : "");
  } catch (e) {
    showToast("转发失败: " + e.message, "error");
  }
}

async function toggleOfflineNotify() {
  var offlineNotify = document.getElementById("toggle-offline-notify").checked;
  try {
    await api("/api/offline-notify", "POST", { offlineNotify: offlineNotify });
    currentConfig.offlineNotify = offlineNotify;
    showToast(offlineNotify ? "已开启下播通知(全局默认)" : "已关闭下播通知(全局默认)", "success");
  } catch (e) {
    showToast("操作失败: " + e.message, "error");
    document.getElementById("toggle-offline-notify").checked = !offlineNotify;
  }
}

async function toggleLiveNotify() {
  var liveNotify = document.getElementById("toggle-live-notify").checked;
  try {
    await api("/api/live-notify", "POST", { liveNotify: liveNotify });
    currentConfig.liveNotify = liveNotify;
    showToast(liveNotify ? "已开启开播通知(全局默认)" : "已关闭开播通知(全局默认)", "success");
  } catch (e) {
    showToast("操作失败: " + e.message, "error");
    document.getElementById("toggle-live-notify").checked = !liveNotify;
  }
}

// ===== 立即检查 =====
async function checkNow() {
  try {
    showToast("正在检查...", "");
    var result = await api("/api/check", "POST");
    var msg = "检查完成: 直播" + result.checked + "个对象";
    if (result.notified > 0) msg += ", 开播提醒" + result.notified + "条";
    if (result.dynamicChecked !== undefined && result.dynamicForwarded > 0) {
      msg += ", 动态转发" + result.dynamicForwarded + "条";
    } else if (result.dynamicSkipped === "no_cookie") {
      msg += ", 动态:未配置B站Cookie";
    } else if (result.dynamicChecked !== undefined) {
      msg += ", 动态无新内容";
    }
    showToast(msg, "success");
    await refreshRoomStatuses();
  } catch (e) {
    showToast("检查失败: " + e.message, "error");
  }
}

// ===== 保存/重置消息模板 =====
async function saveTemplate() {
  var template = document.getElementById("template-textarea").value;
  if (!template.trim()) {
    showToast("消息模板不能为空", "error");
    return;
  }
  try {
    var result = await api("/api/message-template", "POST", { template: template });
    if (result.ok) {
      currentConfig.messageTemplate = result.template;
      showToast("消息模板已保存(全局默认)", "success");
    }
  } catch (e) {
    showToast("保存失败: " + e.message, "error");
  }
}

async function resetTemplate() {
  try {
    var result = await api("/api/message-template/reset", "POST", {});
    if (result.ok) {
      document.getElementById("template-textarea").value = result.template;
      currentConfig.messageTemplate = result.template;
      showToast("已恢复默认模板", "success");
    }
  } catch (e) {
    showToast("重置失败: " + e.message, "error");
  }
}

// ===== 预览模板效果 =====
async function previewTemplate() {
  var template = document.getElementById("template-textarea").value;
  var roomSelect = document.getElementById("preview-room-select");
  var uid = roomSelect.value;

  if (!template.trim()) {
    showToast("模板为空，无法预览", "error");
    return;
  }

  if (!uid) {
    if (currentConfig.rooms && currentConfig.rooms.length > 0) {
      uid = currentConfig.rooms[0].uid || currentConfig.rooms[0].roomId || "";
    } else {
      uid = "";
    }
  }

  try {
    var result = await api("/api/preview-template", "POST", { template: template, uid: uid, atAll: currentConfig.atAllLive });
    if (!result.ok) return;
    var section = document.getElementById("preview-section");
    var content = document.getElementById("preview-content");
    section.style.display = "flex";
    document.body.classList.add("modal-open");
    renderPreviewMessage(result.message, content);
    section.scrollIntoView({ behavior: "smooth" });
  } catch (e) {
    showToast("预览失败: " + e.message, "error");
  }
}

// ===== 保存/重置下播通知模板 =====
async function saveOfflineTemplate() {
  var template = document.getElementById("offline-template-textarea").value;
  if (!template.trim()) {
    showToast("下播通知模板不能为空", "error");
    return;
  }
  try {
    var result = await api("/api/offline-template", "POST", { template: template });
    if (result.ok) {
      currentConfig.offlineTemplate = result.template;
      showToast("下播通知模板已保存(全局默认)", "success");
    }
  } catch (e) {
    showToast("保存失败: " + e.message, "error");
  }
}

async function resetOfflineTemplate() {
  try {
    var result = await api("/api/offline-template/reset", "POST", {});
    if (result.ok) {
      document.getElementById("offline-template-textarea").value = result.template;
      currentConfig.offlineTemplate = result.template;
      showToast("已恢复默认下播通知模板", "success");
    }
  } catch (e) {
    showToast("重置失败: " + e.message, "error");
  }
}

// ===== 预览下播通知模板 =====
async function previewOfflineTemplate() {
  var template = document.getElementById("offline-template-textarea").value;
  var roomSelect = document.getElementById("preview-offline-room-select");
  var uid = roomSelect.value;

  if (!template.trim()) {
    showToast("模板为空，无法预览", "error");
    return;
  }

  if (!uid) {
    if (currentConfig.rooms && currentConfig.rooms.length > 0) {
      uid = currentConfig.rooms[0].uid || currentConfig.rooms[0].roomId || "";
    } else {
      uid = "";
    }
  }

  try {
    var result = await api("/api/preview-offline-template", "POST", { template: template, uid: uid, atAll: currentConfig.atAllOffline });
    if (!result.ok) return;
    var section = document.getElementById("preview-section");
    var content = document.getElementById("preview-content");
    section.style.display = "flex";
    document.body.classList.add("modal-open");
    renderPreviewMessage(result.message, content);
    section.scrollIntoView({ behavior: "smooth" });
  } catch (e) {
    showToast("预览失败: " + e.message, "error");
  }
}

// ===== 事件绑定 =====
moveDefaultTemplatesIntoSettings();

var navButtons = document.querySelectorAll("[data-view-target]");
for (var navIndex = 0; navIndex < navButtons.length; navIndex++) {
  navButtons[navIndex].addEventListener("click", function () {
    activeRoomSettingsIndex = null;
    activeRoomSettingsSnapshot = null;
    switchView(this.getAttribute("data-view-target"));
  });
}

var templateTabs = document.querySelectorAll("[data-template-target]");
for (var tabIndex = 0; tabIndex < templateTabs.length; tabIndex++) {
  templateTabs[tabIndex].addEventListener("click", function () {
    switchTemplateTab(this.getAttribute("data-template-target"));
  });
}
var settingsTabs = document.querySelectorAll("[data-settings-tab]");
for (var settingsTabIndex = 0; settingsTabIndex < settingsTabs.length; settingsTabIndex++) {
  settingsTabs[settingsTabIndex].addEventListener("click", function () {
    switchSettingsTab(this.getAttribute("data-settings-tab"));
  });
}

document.getElementById("btn-open-add-room").addEventListener("click", openAddRoomModal);
document.getElementById("btn-close-add-room").addEventListener("click", closeAddRoomModal);
document.getElementById("btn-cancel-add-room").addEventListener("click", closeAddRoomModal);
document.getElementById("btn-add-room").addEventListener("click", addRoom);
document.getElementById("btn-close-edit-room").addEventListener("click", closeEditRoomModal);
document.getElementById("btn-cancel-edit-room").addEventListener("click", closeEditRoomModal);
document.getElementById("btn-save-edit-room").addEventListener("click", saveEditedRoom);
document.getElementById("edit-room-modal").addEventListener("click", function (e) {
  if (e.target === this) closeEditRoomModal();
});
document.getElementById("btn-check-now").addEventListener("click", checkNow);
document.getElementById("btn-refresh-status").addEventListener("click", refreshRoomStatuses);
document.getElementById("btn-save-template").addEventListener("click", saveTemplate);
document.getElementById("btn-reset-template").addEventListener("click", resetTemplate);
document.getElementById("btn-save-offline-template").addEventListener("click", saveOfflineTemplate);
document.getElementById("btn-reset-offline-template").addEventListener("click", resetOfflineTemplate);
document.getElementById("toggle-enabled").addEventListener("change", toggleEnabled);
document.getElementById("toggle-qq-send-paused")?.addEventListener("change", function (event) {
  updateQQSendControl(event.target.checked, false);
});
document.getElementById("btn-clear-qq-send-blocks")?.addEventListener("click", function () {
  if (confirm("已核对 QQ 账号和会话权限，清除停发限制并保持暂停？")) updateQQSendControl(true, true);
});
document.getElementById("toggle-atall-live").addEventListener("change", toggleAtAllLive);
document.getElementById("toggle-atall-offline").addEventListener("change", toggleAtAllOffline);
document.getElementById("toggle-offline-notify").addEventListener("change", toggleOfflineNotify);
document.getElementById("toggle-live-notify").addEventListener("change", toggleLiveNotify);
document.getElementById("toggle-ai-enabled").addEventListener("change", toggleAiEnabled);
document.getElementById("btn-save-ai").addEventListener("click", saveAiReplies);
var danmuAiSaveButton = document.getElementById("btn-save-danmu-ai");
var danmuAiTriggerMode = document.getElementById("select-danmu-ai-trigger-mode");
var danmuAiRefreshButton = document.getElementById("btn-refresh-danmu-ai-status");
if (danmuAiSaveButton) danmuAiSaveButton.addEventListener("click", saveDanmuAiSettings);
if (danmuAiTriggerMode) danmuAiTriggerMode.addEventListener("change", updateDanmuAiTriggerFields);
if (danmuAiRefreshButton) danmuAiRefreshButton.addEventListener("click", refreshDanmuAiStatus);
document.getElementById("btn-save-check-interval").addEventListener("click", function () { saveCheckInterval().catch(function (e) { showToast(e.message, "error"); }); });
document.getElementById("select-ai-provider").addEventListener("change", changeAiProvider);
document.getElementById("btn-save-ai-provider").addEventListener("click", function () { saveAiProvider().catch(function (e) { showToast(e.message, "error"); }); });
  var globalStatusQueryToggle = document.getElementById("toggle-ai-status-query-enabled");
  var globalDynamicQueryToggle = document.getElementById("toggle-ai-dynamic-query-enabled");
  var globalVideoQueryToggle = document.getElementById("toggle-ai-video-query-enabled");
  var saveGlobalStatusQueryButton = document.getElementById("btn-save-ai-status-query");
  var globalTodayMealToggle = document.getElementById("toggle-today-meal-enabled");
  var saveTodayMealButton = document.getElementById("btn-save-today-meal-settings");
  var refreshTodayMealsButton = document.getElementById("btn-refresh-today-meals");
  var globalTodayDrinkToggle = document.getElementById("toggle-today-drink-enabled");
  var saveTodayDrinkButton = document.getElementById("btn-save-today-drink-settings");
  var refreshTodayDrinksButton = document.getElementById("btn-refresh-today-drinks");
  var saveFollowerChampagneButton = document.getElementById("btn-save-follower-champagne");
  var saveFollowerBoardButton = document.getElementById("btn-save-follower-board");
  var fetchFollowersButton = document.getElementById("btn-fetch-followers");
  if (globalStatusQueryToggle) globalStatusQueryToggle.addEventListener("change", toggleAiStatusQueryEnabled);
  if (globalDynamicQueryToggle) globalDynamicQueryToggle.addEventListener("change", function () { toggleAiContentQuery("aiDynamicQueryEnabled", "toggle-ai-dynamic-query-enabled", "动态查询"); });
  if (globalVideoQueryToggle) globalVideoQueryToggle.addEventListener("change", function () { toggleAiContentQuery("aiVideoQueryEnabled", "toggle-ai-video-query-enabled", "投稿视频查询"); });
  if (saveGlobalStatusQueryButton) saveGlobalStatusQueryButton.addEventListener("click", saveAiStatusQuerySettings);
  if (globalTodayMealToggle) globalTodayMealToggle.addEventListener("change", toggleTodayMealEnabled);
  if (saveTodayMealButton) saveTodayMealButton.addEventListener("click", saveTodayMealSettings);
  if (refreshTodayMealsButton) refreshTodayMealsButton.addEventListener("click", refreshTodayMeals);
  if (globalTodayDrinkToggle) globalTodayDrinkToggle.addEventListener("change", toggleTodayDrinkEnabled);
  if (saveTodayDrinkButton) saveTodayDrinkButton.addEventListener("click", saveTodayDrinkSettings);
  if (refreshTodayDrinksButton) refreshTodayDrinksButton.addEventListener("click", refreshTodayDrinks);
  if (saveFollowerChampagneButton) saveFollowerChampagneButton.addEventListener("click", saveFollowerChampagneSettings);
  if (saveFollowerBoardButton) saveFollowerBoardButton.addEventListener("click", saveFollowerBoardSettings);
  if (fetchFollowersButton) fetchFollowersButton.addEventListener("click", fetchFollowersNow);
document.getElementById("btn-add-ai-rule").addEventListener("click", function () {
  document.getElementById("ai-rule-list").appendChild(createAiRuleRow());
});
document.getElementById("toggle-dynamic-notify").addEventListener("change", toggleDynamicNotify);
document.getElementById("toggle-video-notify").addEventListener("change", toggleVideoNotify);
document.getElementById("toggle-video-duration").addEventListener("change", function () { toggleVideoOption("showVideoDuration", "toggle-video-duration", "已开启携带视频时长(全局默认)", "已关闭携带视频时长(全局默认)"); });
document.getElementById("toggle-video-desc").addEventListener("change", function () { toggleVideoOption("showVideoDesc", "toggle-video-desc", "已开启携带视频简介(全局默认)", "已关闭携带视频简介(全局默认)"); });
document.getElementById("toggle-video-cover").addEventListener("change", function () { toggleVideoOption("showVideoCover", "toggle-video-cover", "已开启携带视频封面(全局默认)", "已关闭携带视频封面(全局默认)"); });
document.getElementById("toggle-dynamic-text").addEventListener("change", function () { toggleVideoOption("showDynamicText", "toggle-dynamic-text", "已开启携带动态内容(全局默认)", "已关闭携带动态内容(全局默认)"); });
document.getElementById("toggle-dynamic-pic").addEventListener("change", function () { toggleVideoOption("showDynamicPic", "toggle-dynamic-pic", "已开启携带动态图片(全局默认)", "已关闭携带动态图片(全局默认)"); });
document.getElementById("toggle-dynamic-original").addEventListener("change", function () { toggleVideoOption("showDynamicOriginal", "toggle-dynamic-original", "已开启附带原动态(全局默认)", "已关闭附带原动态(全局默认)"); });
document.getElementById("btn-save-dynamic").addEventListener("click", saveDynamicSettings);
// ===== 上舰监控 / 直播报告事件 =====
document.getElementById("btn-save-guard").addEventListener("click", saveGuardSettings);
document.getElementById("btn-preview-guard").addEventListener("click", previewGuardTemplate);
document.getElementById("btn-save-live-report").addEventListener("click", saveLiveReportSettings);
document.getElementById("btn-preview-live-report").addEventListener("click", function () { previewLiveReportImage(); });
document.addEventListener("click", function (e) {
  var chip = e.target.closest("[data-insert-guard-target]");
  if (chip) {
    insertGuardVar(chip.dataset.insertGuardTarget, chip.dataset.insertGuardVar);
  }
});
document.getElementById("btn-preview-dynamic").addEventListener("click", previewDynamic);
document.getElementById("btn-forward-dynamic").addEventListener("click", forwardDynamics);

document.getElementById("btn-close-message-type").addEventListener("click", closeMessageTypeModal);
document.getElementById("btn-cancel-message-type").addEventListener("click", closeMessageTypeModal);
document.getElementById("btn-confirm-message-type").addEventListener("click", function () {
  var idx = pendingMessageAction.idx;
  var mode = pendingMessageAction.mode;
  var type = document.getElementById("message-type-select").value;
  closeMessageTypeModal();
  if (idx === null) return;
  if (mode === "send") sendRoom(idx, type);
  else previewRoom(idx, type);
});

document.getElementById("btn-close-preview").addEventListener("click", closePreview);

var addRoomInputs = ["input-uid", "input-roomid", "input-groupid", "input-name"];
for (var addInputIndex = 0; addInputIndex < addRoomInputs.length; addInputIndex++) {
  document.getElementById(addRoomInputs[addInputIndex]).addEventListener("keydown", function (e) {
    if (e.key === "Enter") addRoom();
  });
}

var editRoomInputs = ["edit-room-uid", "edit-room-roomid", "edit-room-groupid", "edit-room-name"];
for (var editInputIndex = 0; editInputIndex < editRoomInputs.length; editInputIndex++) {
  document.getElementById(editRoomInputs[editInputIndex]).addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      saveEditedRoom();
    }
  });
}

// ===== 个性化设置页面与同步确认 =====
document.getElementById("btn-back-to-rooms").addEventListener("click", returnToRooms);
document.getElementById("btn-sync-room-settings").addEventListener("click", openSyncRoomSettingsModal);
document.getElementById("btn-close-sync-room-settings").addEventListener("click", closeSyncRoomSettingsModal);
document.getElementById("btn-cancel-sync-room-settings").addEventListener("click", closeSyncRoomSettingsModal);
document.getElementById("btn-confirm-sync-room-settings").addEventListener("click", syncRoomSettingsWithGlobal);
document.getElementById("sync-settings-modal").addEventListener("click", function (e) {
  if (e.target === this) closeSyncRoomSettingsModal();
});
// 添加对象弹窗不响应遮罩点击，避免填写过程中误触导致内容丢失。
document.getElementById("message-type-modal").addEventListener("click", function (e) {
  if (e.target === this) closeMessageTypeModal();
});
document.getElementById("preview-section").addEventListener("click", function (e) {
  if (e.target === this) closePreview();
});
document.addEventListener("click", function (e) {
  var target = e.target.closest("[data-insert-var], [data-insert-offline-var], [data-insert-ai-target]");
  if (target) {
    if (target.dataset.insertVar) insertVar(target.dataset.insertVar);
    else if (target.dataset.insertOfflineVar) insertOfflineVar(target.dataset.insertOfflineVar);
    else insertAiStatusQueryVar(target.dataset.insertAiTarget, target.dataset.insertAiVar);
    return;
  }
  var menus = document.querySelectorAll(".room-more[open]");
  for (var i = 0; i < menus.length; i++) {
    if (!menus[i].contains(e.target)) menus[i].open = false;
  }
});
document.addEventListener("keydown", function (e) {
  if (e.key === "Escape") {
    if (activeRoomEdit) {
      closeEditRoomModal();
      return;
    }
    closeSyncRoomSettingsModal();
    closeAddRoomModal();
    closeMessageTypeModal();
    closePreview();
  }
});

// 启动
init();
