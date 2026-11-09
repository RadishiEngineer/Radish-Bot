"use strict";

const crypto = require("crypto");

const MAX_ROOMS = 200;
const MAX_EVENTS = 300;
const MAX_ROOM_CHARS = 60000;
const MAX_CONVERSATIONS = 200;
const MAX_EARLIER_MESSAGES = 12;

function bounded(value, fallback, min, max) {
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

function limits(settings) {
  settings = settings || {};
  return {
    windowMs: bounded(settings.danmuAiContextWindowSec, 300, 30, 1800) * 1000,
    recentCount: bounded(settings.danmuAiContextMaxMessages, 40, 8, 100),
    ttlMs: bounded(settings.danmuAiMemoryTtlSec, 1800, 60, 3600) * 1000,
    rounds: bounded(settings.danmuAiHistoryRounds, 8, 0, 12)
  };
}

function cleanText(value, max) {
  return typeof value === "string" ? Array.from(value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ").trim()).slice(0, max).join("") : "";
}

function normalized(value) {
  return cleanText(value, 500).normalize("NFKC").toLowerCase().replace(/[\p{P}\p{Z}\p{S}\s]/gu, "");
}

function meaningful(text) {
  var key = normalized(text);
  return key.length >= 6 && /[\p{L}\p{N}]/u.test(key) && !/^(.{1,3})\1{2,}$/u.test(key);
}

function similarReply(left, right) {
  if (!left || !right) return false;
  if (left === right) return true;
  var a = Array.from(left), b = Array.from(right);
  if (Math.min(a.length, b.length) < 8 || Math.min(a.length, b.length) / Math.max(a.length, b.length) < 0.9) return false;
  var pairsA = new Set(a.slice(1).map(function (value, i) { return a[i] + value; }));
  var pairsB = new Set(b.slice(1).map(function (value, i) { return b[i] + value; }));
  var intersection = Array.from(pairsA).filter(function (pair) { return pairsB.has(pair); }).length;
  return 2 * intersection / (pairsA.size + pairsB.size) >= 0.92;
}

/** Bounded, ephemeral memory. Stores source excerpts, never infers facts or generates summaries. */
function createDanmuContextStore(options) {
  options = options || {};
  var now = options.now || Date.now;
  var key = crypto.randomBytes(32);
  var sequence = 0;
  var rooms = new Map();
  var conversations = new Map();

  function senderId(roomId, uid) {
    return "viewer_" + crypto.createHmac("sha256", key).update(String(roomId) + ":" + String(uid)).digest("hex").slice(0, 12);
  }

  function getRoom(roomId) {
    var id = String(roomId);
    var room = rooms.get(id);
    if (!room) {
      if (rooms.size >= MAX_ROOMS) clearRoom(rooms.keys().next().value);
      room = { events: [], at: now() };
      rooms.set(id, room);
    }
    return room;
  }

  function prune(roomId, settings) {
    var id = String(roomId), time = now(), limit = limits(settings);
    var room = rooms.get(id);
    if (room) {
      var horizon = Math.max(limit.windowMs, limit.ttlMs);
      room.events = room.events.filter(function (event) { return time - event.at <= horizon && event.at <= time; }).slice(-MAX_EVENTS);
      var chars = room.events.reduce(function (total, event) { return total + event.text.length + event.username.length; }, 0);
      while (chars > MAX_ROOM_CHARS && room.events.length) {
        var removed = room.events.shift();
        chars -= removed.text.length + removed.username.length;
      }
      if (time - room.at > horizon && !room.events.length) rooms.delete(id);
    }
    for (var pair of conversations) {
      if (pair[1].roomId === id && (time - pair[1].at > limit.ttlMs || limit.rounds === 0)) conversations.delete(pair[0]);
    }
    while (conversations.size > MAX_CONVERSATIONS) conversations.delete(conversations.keys().next().value);
  }

  function recordViewer(roomId, event, settings) {
    prune(roomId, settings);
    var text = cleanText(event && event.text, 500);
    if (!text || !event || !/^[1-9]\d{0,19}$/.test(String(event.uid || ""))) return null;
    var entry = { id: "chat_" + (++sequence), senderId: senderId(roomId, event.uid), username: cleanText(event.username || "观众", 100),
      text, at: now(), kind: "viewer" };
    var room = getRoom(roomId);
    room.events.push(entry);
    room.at = now();
    prune(roomId, settings);
    return Object.assign({}, entry);
  }

  function recordAssistant(roomId, text, replyTo, settings) {
    var content = cleanText(text, 100);
    if (!content) return;
    var entry = { id: "chat_" + (++sequence), senderId: "assistant", username: "本机器人", text: content, at: now(), kind: "assistant" };
    if (replyTo && typeof replyTo.senderId === "string") entry.replyTo = {
      senderId: replyTo.senderId, username: cleanText(replyTo.username || "观众", 100), eventId: String(replyTo.id || "").slice(0, 100)
    };
    var room = getRoom(roomId);
    room.events.push(entry);
    room.at = now();
    prune(roomId, settings);
  }

  function snapshot(roomId, uid, settings, currentMessageId) {
    prune(roomId, settings);
    var time = now(), limit = limits(settings), id = String(roomId);
    var room = rooms.get(id);
    var entries = room ? room.events.filter(function (event) { return event.id !== currentMessageId; }) : [];
    var recentMessages = entries.filter(function (event) { return time - event.at <= limit.windowMs; }).slice(-limit.recentCount);
    var selected = new Set(recentMessages.map(function (event) { return event.id; }));
    var texts = new Set(recentMessages.map(function (event) { return normalized(event.text); }));
    var speakerCounts = new Map(), roomMemory = [];
    // Keep verbatim older statements, at most two per speaker. No model-generated "facts".
    for (var i = entries.length - 1; i >= 0 && roomMemory.length < MAX_EARLIER_MESSAGES; i--) {
      var event = entries[i], textKey = normalized(event.text);
      if (selected.has(event.id) || time - event.at > limit.ttlMs || !meaningful(event.text) || texts.has(textKey)) continue;
      var count = speakerCounts.get(event.senderId) || 0;
      if (count >= 2) continue;
      speakerCounts.set(event.senderId, count + 1);
      texts.add(textKey);
      roomMemory.unshift(Object.assign({}, event, { text: cleanText(event.text, 200) }));
    }
    var conversation = conversations.get(id + ":" + String(uid));
    var history = limit.rounds && conversation ? conversation.messages.slice(-limit.rounds * 2) : [];
    function clone(event) { return Object.assign({}, event, event.replyTo ? { replyTo: Object.assign({}, event.replyTo) } : {}); }
    return { now: time, senderId: senderId(roomId, uid), currentMessageId: currentMessageId || "",
      recentMessages: recentMessages.map(clone), roomMemory: roomMemory.map(clone),
      history: history.map(function (message) { return Object.assign({}, message); }) };
  }

  function rememberTurn(roomId, uid, userContent, reply, settings) {
    prune(roomId, settings);
    var limit = limits(settings);
    if (!limit.rounds || typeof userContent !== "string" || !userContent || userContent.length > 8192 || typeof reply !== "string" || !reply) return;
    var id = String(roomId) + ":" + String(uid);
    var previous = conversations.get(id);
    var messages = previous ? previous.messages.slice() : [];
    // Keep complete JSON records: slicing serialized text can cut an escape or closing quote.
    messages.push({ role: "user", content: userContent }, { role: "assistant", content: cleanText(reply, 100) });
    conversations.delete(id);
    conversations.set(id, { roomId: String(roomId), at: now(), messages: messages.slice(-limit.rounds * 2) });
    while (conversations.size > MAX_CONVERSATIONS) conversations.delete(conversations.keys().next().value);
  }

  function isRepeatedReply(roomId, text, settings) {
    prune(roomId, settings);
    var room = rooms.get(String(roomId));
    if (!room) return false;
    var result = normalized(text);
    var ttl = Math.min(10 * 60 * 1000, limits(settings).ttlMs);
    return room.events.filter(function (event) { return event.kind === "assistant" && now() - event.at <= ttl; }).slice(-12)
      .some(function (event) { return similarReply(result, normalized(event.text)); });
  }

  function stats(roomId, settings) {
    var view = snapshot(roomId, "", settings, "");
    var count = 0;
    for (var conversation of conversations.values()) if (conversation.roomId === String(roomId)) count++;
    return { contextMessages: view.recentMessages.length, memoryMessages: view.roomMemory.length, viewerConversations: count };
  }

  function clearRoom(roomId) {
    var id = String(roomId);
    rooms.delete(id);
    for (var pair of conversations) if (pair[1].roomId === id) conversations.delete(pair[0]);
  }

  function clear() { rooms.clear(); conversations.clear(); }
  return { recordViewer, recordAssistant, snapshot, rememberTurn, isRepeatedReply, stats, clearRoom, clear };
}

module.exports = { createDanmuContextStore };
