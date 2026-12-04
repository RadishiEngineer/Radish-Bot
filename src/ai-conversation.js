"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const TTL_MS = 20 * 60 * 1000;
const MAX_ROUNDS = 6;
const persistentStores = new Set();

function flushConversationStores() {
  for (const flush of persistentStores) flush();
}

function qqId(value) {
  if (typeof value === "number" && !Number.isSafeInteger(value)) return "";
  if (typeof value !== "number" && typeof value !== "string") return "";
  var text = String(value).trim();
  return /^[1-9]\d{4,10}$/.test(text) ? text : "";
}

// 保留旧的单账号字符串格式；多账号支持中英文逗号、分号和空白分隔。
// 任一账号无效时整体拒绝，避免误保存一个不完整的身份列表。
function parseAnchorQQs(value) {
  if (typeof value !== "string" || value.length > 1000) return null;
  var parts = value.trim() ? value.trim().split(/[,，;；\s]+/).filter(Boolean) : [];
  if (parts.some(function (part) { return !qqId(part); })) return null;
  var unique = Array.from(new Set(parts));
  return unique.length <= 20 ? unique : null;
}

function messageId(value) {
  if (typeof value === "number" && !Number.isSafeInteger(value)) return "";
  if (typeof value !== "number" && typeof value !== "string") return "";
  var text = String(value).trim();
  return /^-?\d{1,20}$/.test(text) ? text : "";
}

function senderIdentity(payload, anchorQQ) {
  var sender = qqId(payload && payload.user_id);
  var anchors = parseAnchorQQs(anchorQQ) || [];
  if (!sender || payload.sub_type === "anonymous") return "unknown";
  return anchors.indexOf(sender) !== -1 ? "anchor" : "member";
}

// 只提取可见文本与媒体占位符；不读取转发作者、嵌套引用、昵称或媒体 URL。
function messageText(message) {
  if (typeof message === "string") {
    return message.slice(0, 6000).replace(/\[CQ:[^\]]*\]/g, "[消息附件]").slice(0, 2000);
  }
  if (!Array.isArray(message)) return "";
  return message.slice(0, 100).map(function (seg) {
    if (!seg) return "";
    if (seg.type === "text") return String(seg.data && seg.data.text || "").slice(0, 2000);
    return ({ image: "[图片]", record: "[语音]", video: "[视频]", file: "[文件]", forward: "[合并转发，内容未读取]" })[seg.type] || "";
  }).join("").trim().slice(0, 2000);
}

function buildUserContent(text, quotedMessage) {
  // JSON 的字段边界不会被正文中的伪造标签破坏，内容始终属于 user 角色。
  var data = { message: String(text || "").slice(0, 2000) };
  if (quotedMessage) data.quoted_message = String(quotedMessage).slice(0, 2000);
  return JSON.stringify(data);
}

function createConversationStore(options) {
  options = options || {};
  var sessions = new Map();
  var messages = new Map();
  var seen = new Map();
  var statePath = options.statePath;
  var warned = false;
  function warn() {
    if (!warned) console.warn("[AI] 短期会话状态无法持久化，将继续使用内存上下文。");
    warned = true;
  }
  function safeStatePath() {
    var current = path.resolve(statePath);
    while (true) {
      try { if (fs.lstatSync(current).isSymbolicLink()) throw new Error("Symlink state path"); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      var parent = path.dirname(current);
      if (current === parent) break;
      current = parent;
    }
  }
  function fresh(item) {
    return item && Number.isFinite(item.time) && item.time <= Date.now() + 5000 && Date.now() - item.time < TTL_MS;
  }
  function restore() {
    if (!statePath) return;
    try {
      safeStatePath();
      if (!fs.existsSync(statePath)) return;
      if (fs.statSync(statePath).size > 8 * 1024 * 1024) throw new Error("Oversized state");
      var saved = JSON.parse(fs.readFileSync(statePath, "utf8"));
      if (saved.schemaVersion !== 1 || !Array.isArray(saved.sessions)) return;
      saved.sessions.slice(-200).forEach(function (entry) {
        if (!Array.isArray(entry) || entry.length !== 2) return;
        var key = entry[0], item = entry[1];
        if (typeof key !== "string" || key.length > 200 || !fresh(item) ||
            typeof item.fingerprint !== "string" || item.fingerprint.length > 128 ||
            !Array.isArray(item.turns) || item.turns.length > MAX_ROUNDS * 2 || item.turns.length % 2) return;
        if (!item.turns.every(function (turn, i) { return turn && turn.role === (i % 2 ? "assistant" : "user") &&
          typeof turn.content === "string" && turn.content.length <= 12000; }) ||
            item.turns.reduce(function (n, turn) { return n + turn.content.length; }, 0) > 16000) return;
        sessions.set(key, item);
      });
      if (Array.isArray(saved.messages)) saved.messages.slice(-1000).forEach(function (entry) {
        if (!Array.isArray(entry) || entry.length !== 2) return;
        var key = entry[0], item = entry[1];
        if (typeof key === "string" && key.length <= 100 && fresh(item) && typeof item.text === "string" && item.text.length <= 2000) {
          messages.set(key, { time: item.time, text: item.text, bot: item.bot === true });
        }
      });
    } catch (_) { warn(); }
  }
  function flush() {
    if (!statePath) return;
    var temporary;
    try {
      safeStatePath();
      fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
      var saved = { schemaVersion: 1,
        sessions: Array.from(sessions).filter(function (entry) { return fresh(entry[1]); }),
        messages: Array.from(messages).filter(function (entry) { return fresh(entry[1]); }) };
      temporary = statePath + "." + process.pid + "." + crypto.randomBytes(6).toString("hex") + ".tmp";
      var descriptor = fs.openSync(temporary, "wx", 0o600);
      try { fs.writeFileSync(descriptor, JSON.stringify(saved)); fs.fsyncSync(descriptor); }
      finally { fs.closeSync(descriptor); }
      fs.renameSync(temporary, statePath);
      temporary = undefined;
      warned = false;
    } catch (_) { warn(); }
    finally { if (temporary) { try { fs.unlinkSync(temporary); } catch (_) { /* best effort */ } } }
  }
  restore();
  if (statePath) {
    persistentStores.add(flush);
    // Expired text must also leave the on-disk snapshot while the process is idle.
    if (fs.existsSync(statePath)) flush();
    var expiryTimer = setInterval(function () {
      var changed = false;
      for (var map of [sessions, messages]) {
        for (var entry of map) {
          if (!fresh(entry[1])) { map.delete(entry[0]); changed = true; }
        }
      }
      if (changed) flush();
    }, 60000);
    expiryTimer.unref();
  }
  function read(map, key) {
    var item = map.get(key);
    if (item && Date.now() - item.time < TTL_MS) return item;
    map.delete(key);
    return null;
  }
  function write(map, key, item, limit) {
    map.delete(key);
    map.set(key, Object.assign({ time: Date.now() }, item));
    while (map.size > limit) map.delete(map.keys().next().value);
  }
  return {
    fingerprint: function (settings) { return crypto.createHash("sha256").update(JSON.stringify(settings)).digest("hex"); },
    history: function (key, fingerprint) {
      var item = key && read(sessions, key);
      return item && item.fingerprint === fingerprint ? item.turns.slice() : [];
    },
    remember: function (key, fingerprint, user, reply) {
      if (!key) return;
      var turns = this.history(key, fingerprint);
      turns.push({ role: "user", content: user }, { role: "assistant", content: String(reply).slice(0, 1000) });
      turns = turns.slice(-MAX_ROUNDS * 2);
      // 按完整轮次裁剪，避免孤立的 assistant 消息。
      while (turns.length > 2 && turns.reduce(function (n, turn) { return n + turn.content.length; }, 0) > 12000) turns.splice(0, 2);
      write(sessions, key, { fingerprint: fingerprint, turns: turns }, 200);
      // Completed rounds are durable; a restart never extends their original TTL.
      flush();
    },
    cacheMessage: function (gid, id, text, bot) {
      id = messageId(id);
      if (id) write(messages, String(gid) + ":" + id, { text: String(text).slice(0, 2000), bot: !!bot }, 1000);
    },
    getMessage: function (gid, id) { return read(messages, String(gid) + ":" + messageId(id)); },
    duplicate: function (gid, id) {
      id = messageId(id);
      if (!id) return false;
      var key = String(gid) + ":" + id;
      if (read(seen, key)) return true;
      write(seen, key, {}, 2000);
      return false;
    },
    async quote(gid, message, onebotClient) {
      var segment = message.find(function (seg) { return seg && seg.type === "reply"; });
      if (!segment) return "";
      var id = messageId(segment.data && segment.data.id);
      if (!id) return "[引用内容无法获取]";
      var cached = this.getMessage(gid, id);
      if (cached) return cached.text || "[引用消息没有可读取的文本]";
      if (typeof onebotClient.getMessage !== "function") return "[引用内容无法获取]";
      try {
        var original = await onebotClient.getMessage(id);
        // 必须核对群归属；缺少群号的旧实现只能使用已在本群收到的缓存。
        if (!original || original.message_type !== "group" || String(original.group_id) !== String(gid) ||
            (original.message_id != null && messageId(original.message_id) !== id)) return "[引用内容无法获取]";
        var text = messageText(original.message);
        this.cacheMessage(gid, id, text, false);
        return text || "[引用消息没有可读取的文本]";
      } catch (e) {
        return "[引用内容无法获取，不能猜测原文]";
      }
    }
  };
}

module.exports = { qqId, parseAnchorQQs, messageId, senderIdentity, messageText, buildUserContent, createConversationStore, flushConversationStores };
