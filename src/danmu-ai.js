"use strict";

const crypto = require("crypto");
const { roomSetting, resolveDanmuAiProviderConfig, sanitizeDanmuAiSettings } = require("./config");
const { getDanmuAiReply, buildDanmuUserContent } = require("./ai");
const { createDanmuContextStore } = require("./danmu-context");
const { sendDanmu, parseBiliCredentials, DanmuSendError } = require("./danmu-send");
const { safeErrorDetail } = require("./ai-diagnostics");

const EVENT_TTL = 45000;
const MAX_ROOMS = 200;

function positiveId(value) {
  if (typeof value === "number" && !Number.isSafeInteger(value)) return "";
  var id = String(value == null ? "" : value);
  return /^[1-9]\d{0,19}$/.test(id) ? id : "";
}

function extractDanmu(message) {
  if (!message || !/^DANMU_MSG(?::|$)/.test(String(message.cmd || ""))) return null;
  var info = message.info;
  if (!Array.isArray(info) || typeof info[1] !== "string" || !Array.isArray(info[2])) return null;
  var uid = positiveId(info[2][0]);
  var text = info[1].replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (!uid || !text || Array.from(text).length > 500) return null;
  var header = Array.isArray(info[0]) ? info[0] : [];
  var stamp = Number(header[4]) || 0;
  if (stamp && stamp < 100000000000) stamp *= 1000;
  return { uid, text, username: String(info[2][1] || "观众").slice(0, 100), timestamp: stamp,
    key: JSON.stringify([uid, text, stamp, header[5] || ""]) };
}

function findTarget(session, config) {
  return (config.rooms || []).find(function (room) {
    if (roomSetting(room, "danmuAiEnabled", config) !== true) return false;
    if (room.roomId) return !!(session.aliases && session.aliases.has(String(room.roomId)));
    return positiveId(room.uid) && session.meta && String(session.meta.uid) === String(room.uid);
  });
}

function effectiveSettings(room, config) {
  var fields = ["danmuAiEnabled", "danmuAiTriggerMode", "danmuAiTriggerKeywords", "danmuAiRolePrompt",
    "danmuAiCooldownSec", "danmuAiUserCooldownSec", "danmuAiMaxReplyLength", "danmuAiContextWindowSec",
    "danmuAiContextMaxMessages", "danmuAiMemoryTtlSec", "danmuAiHistoryRounds"];
  var raw = {};
  fields.forEach(function (key) { raw[key] = roomSetting(room, key, config); });
  var settings = sanitizeDanmuAiSettings(raw);
  settings.danmuAiProviderConfig = resolveDanmuAiProviderConfig(room, config);
  // Preserve the established environment fallback only when following the global connection.
  var independent = (room.settings && room.settings.danmuAiProviderConfig) || config.danmuAiProviderConfig;
  var provider = settings.danmuAiProviderConfig;
  if (!independent && provider.provider === "cloudflare") {
    provider.accountId = provider.accountId || process.env.CLOUDFLARE_ACCOUNT_ID || "";
    provider.token = provider.token || process.env.CLOUDFLARE_AI_TOKEN || "";
    provider.model = provider.model || process.env.CLOUDFLARE_AI_MODEL || "@cf/zai-org/glm-4.7-flash";
  }
  return settings;
}

function fingerprint(room, settings, cookie) {
  return crypto.createHash("sha256").update(JSON.stringify([room.uid, room.groupId, settings, cookie])).digest("hex");
}

function cleanReply(reply, limit) {
  if (typeof reply !== "string") return "";
  // Do not send hidden reasoning or credential-shaped model output to a public room.
  if (/<(?:think|analysis)\b|SESSDATA\s*=|bili_jct\s*=|Bearer\s+\S+|\bsk-[A-Za-z0-9_-]{8,}/i.test(reply)) return "";
  var text = reply.replace(/```[\s\S]*?```/g, "").replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ").trim();
  return Array.from(text).slice(0, limit).join("");
}

/** One in-flight answer per actual room. Busy/cooldown events are discarded, never queued. */
function createDanmuAi(getConfig, hub, options) {
  options = options || {};
  var generate = options.generateReply || getDanmuAiReply;
  var send = options.sendDanmu || sendDanmu;
  var now = options.now || Date.now;
  var states = new Map();
  var contextStore = createDanmuContextStore({ now });
  var knownOwnUids = new Set();
  var stopped = false;
  var revision = 0;
  var accountNextAt = 0;
  var accountBusy = false;

  function settingsFor(session) {
    var config = getConfig();
    var room = config && findTarget(session, config);
    if (!room) return null;
    var settings = effectiveSettings(room, config);
    var cookie = String(config.dynamicCookie || "");
    var memorySettings = { rolePrompt: settings.danmuAiRolePrompt, provider: settings.danmuAiProviderConfig };
    return { config, room, settings, cookie, signature: fingerprint(room, settings, cookie),
      memorySignature: fingerprint(room, memorySettings, cookie) };
  }

  function getState(session) {
    var id = String(session.actualRoomId);
    var state = states.get(id);
    if (!state) {
      if (states.size >= MAX_ROOMS) {
        var idle = Array.from(states).find(function (pair) { return !pair[1].busy; });
        if (!idle) return null;
        contextStore.clearRoom(idle[0]);
        states.delete(idle[0]);
      }
      state = { roomId: id, session, signature: "", memorySignature: "", state: "ready", lastError: "", lastReplyAt: 0,
        sentCount: 0, duplicateRepliesSkipped: 0, busy: false, blocked: false, nextAt: 0, userNext: new Map(), seen: new Map() };
      states.set(id, state);
    }
    state.session = session;
    return state;
  }

  function syncState(state, current) {
    var signature = current ? current.signature : "";
    if (state.signature !== signature) {
      state.signature = signature;
      state.blocked = false;
      state.lastError = "";
      state.state = current ? "ready" : "disabled";
    }
    var memorySignature = current ? current.memorySignature : "";
    if (state.memorySignature !== memorySignature) {
      state.memorySignature = memorySignature;
      contextStore.clearRoom(state.roomId);
    }
  }

  function credentials(session, current) {
    var parsed = parseBiliCredentials(current.cookie);
    var uid = positiveId(session.authenticatedUid && session.authenticatedUid(current.cookie));
    if (!uid || (parsed.uid && parsed.uid !== uid)) throw new Error("等待使用当前 B站账号完成弹幕连接认证，确认登录有效后再回复。");
    knownOwnUids.add(uid);
    if (knownOwnUids.size > 10) knownOwnUids.delete(knownOwnUids.values().next().value);
    return uid;
  }

  function prune(state, time) {
    for (var pair of state.seen) if (time - pair[1] > 120000) state.seen.delete(pair[0]);
    while (state.seen.size > 2000) state.seen.delete(state.seen.keys().next().value);
    for (var user of state.userNext) if (user[1] <= time) state.userNext.delete(user[0]);
  }

  async function handleCmd(session, message) {
    var event = extractDanmu(message);
    if (stopped || !event || !positiveId(session && session.actualRoomId)) return;
    var state = getState(session);
    if (!state) return;
    var current = settingsFor(session);
    syncState(state, current);
    if (!current || state.blocked) return;
    var start = now();
    if (event.timestamp && (start - event.timestamp > EVENT_TTL || event.timestamp - start > 10000)) return;
    var settings = current.settings;
    var ownUid;
    try { ownUid = credentials(session, current); }
    catch (error) { state.state = "waiting-login"; state.lastError = "需要完整 Cookie（含 SESSDATA、bili_jct）及有效的登录弹幕连接。"; return; }
    if (event.uid === ownUid || knownOwnUids.has(event.uid)) return;
    prune(state, start);
    if (state.seen.has(event.key)) return;
    state.seen.set(event.key, start);
    var currentEntry = contextStore.recordViewer(state.roomId, event, settings);
    if (settings.danmuAiTriggerMode !== "all" && !settings.danmuAiTriggerKeywords.some(function (word) { return event.text.includes(word); })) return;
    if (state.busy || start < state.nextAt || start < (state.userNext.get(event.uid) || 0)) return;
    state.busy = true;
    state.state = "generating";
    state.lastError = "";
    state.nextAt = start + settings.danmuAiCooldownSec * 1000;
    state.userNext.set(event.uid, start + settings.danmuAiUserCooldownSec * 1000);
    var signature = current.signature;
    var startedRevision = revision;
    var context = Object.assign({ aiProviderConfig: settings.danmuAiProviderConfig, rolePrompt: settings.danmuAiRolePrompt,
      maxReplyLength: settings.danmuAiMaxReplyLength, username: event.username,
      autoChat: settings.danmuAiTriggerMode === "all" }, contextStore.snapshot(state.roomId, event.uid, settings, currentEntry && currentEntry.id));
    var phase = "model";
    try {
      // Bound the entire generation, including DNS lookup before the transport starts.
      var generation = generate(event.text, context);
      var generationTimer;
      var generated;
      try {
        generated = await Promise.race([generation, new Promise(function (_, reject) {
          generationTimer = setTimeout(function () { reject(new Error("弹幕回复生成超时，请稍后重试。")); }, 30000);
        })]);
      } finally { clearTimeout(generationTimer); }
      if (settings.danmuAiTriggerMode === "all" && typeof generated === "string" && generated.trim() === "[[SKIP]]") {
        state.state = "ready";
        return;
      }
      var text = cleanReply(generated, settings.danmuAiMaxReplyLength);
      var secretValues = [current.cookie, settings.danmuAiProviderConfig.apiKey, settings.danmuAiProviderConfig.token].filter(Boolean);
      if (!text || secretValues.some(function (value) { return value.length >= 6 && String(generated).includes(value); })) throw new Error("模型回复为空或不适合发送，请检查角色设定。");
      var latest = settingsFor(session);
      if (stopped || revision !== startedRevision || !latest || latest.signature !== signature || now() - start > EVENT_TTL) {
        state.state = latest ? "ready" : "disabled";
        return;
      }
      if (credentials(session, latest) !== ownUid) return;
      if (contextStore.isRepeatedReply(state.roomId, text, settings)) {
        state.duplicateRepliesSkipped++;
        state.state = "ready";
        return;
      }
      // All rooms share one Bilibili account. Reserve a global gap as well as each room's cooldown.
      if (accountBusy || now() < accountNextAt) { state.state = "cooldown"; return; }
      accountBusy = true;
      accountNextAt = now() + 5000;
      phase = "send";
      try { await send({ roomId: state.roomId, text, cookie: latest.cookie, replyUid: event.uid }); }
      finally { accountBusy = false; }
      state.lastReplyAt = now();
      state.sentCount++;
      state.nextAt = Math.max(state.nextAt, now() + settings.danmuAiCooldownSec * 1000);
      state.userNext.set(event.uid, now() + settings.danmuAiUserCooldownSec * 1000);
      state.state = "ready";
      state.lastError = "";
      if (!stopped && revision === startedRevision && settingsFor(session)?.signature === signature) {
        contextStore.recordAssistant(state.roomId, text, currentEntry, settings);
        contextStore.rememberTurn(state.roomId, event.uid, buildDanmuUserContent(event.text, context), text, settings);
        prune(state, now());
      }
    } catch (error) {
      // A stale model result cannot change the status of newly saved settings.
      if (stopped || revision !== startedRevision || settingsFor(session)?.signature !== signature) return;
      state.blocked = phase === "send" && error instanceof DanmuSendError && error.block === true;
      state.state = state.blocked ? "blocked" : "error";
      var provider = settings.danmuAiProviderConfig;
      state.lastError = phase === "send"
        ? (error instanceof DanmuSendError ? error.message : "弹幕发送失败，请检查 B站账号状态。")
        : safeErrorDetail(error && error.message, [current.cookie, provider.apiKey, provider.token, provider.accountId]);
      state.nextAt = Math.max(state.nextAt, now() + 60000);
    } finally {
      state.busy = false;
      if (state.state === "generating") state.state = "ready";
    }
  }

  var listener = function (session, message) {
    handleCmd(session, message).catch(function () { /* Configuration I/O failure must not break the shared hub. */ });
  };
  if (hub && hub.on) hub.on("cmd", listener);

  function refresh() {
    revision++;
    for (var state of states.values()) syncState(state, settingsFor(state.session));
  }

  function status() {
    var result = [];
    var ids = new Set();
    var config = getConfig();
    for (var state of states.values()) {
      var current = settingsFor(state.session);
      syncState(state, current);
      if (!current) continue;
      ids.add(String(current.room.roomId));
      var displayState = state.state;
      var error = state.lastError;
      if (!state.blocked && !state.busy) {
        try { credentials(state.session, current); }
        catch (_) { displayState = "waiting-login"; error = "需要完整 Cookie 及有效的登录弹幕连接。"; }
      }
      result.push(Object.assign({ roomId: state.roomId, state: displayState, lastError: error,
        lastReplyAt: state.lastReplyAt, sentCount: state.sentCount, duplicateRepliesSkipped: state.duplicateRepliesSkipped },
      contextStore.stats(state.roomId, current.settings)));
    }
    for (var room of config.rooms || []) {
      var id = positiveId(room.roomId);
      if (!id || ids.has(id) || roomSetting(room, "danmuAiEnabled", config) !== true) continue;
      ids.add(id);
      result.push({ roomId: id, state: "waiting", lastError: "等待弹幕连接或首条触发弹幕。", lastReplyAt: 0, sentCount: 0,
        contextMessages: 0, memoryMessages: 0, viewerConversations: 0, duplicateRepliesSkipped: 0 });
    }
    return result;
  }

  function stop() {
    stopped = true;
    revision++;
    if (hub && hub.off) hub.off("cmd", listener);
    contextStore.clear();
  }
  return { handleCmd, refresh, status, stop };
}

module.exports = { createDanmuAi, extractDanmu, cleanReply, findTarget };
