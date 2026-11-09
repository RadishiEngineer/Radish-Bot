"use strict";

const bilibili = require("./bilibili");

// Only platform names belong in outgoing messages; room.name is an admin remark.
const names = new Map();
const pending = new Map();
const NAME_TTL_MS = 5 * 60 * 1000;
const RETRY_TTL_MS = 30 * 1000;
const MAX_NAMES = 1000;

function uidFor(room, info) {
  return String((room && room.uid) || (info && info.uid) || "").trim();
}

function platformName(info) {
  return String((info && info.uname) || "").trim();
}

function knownName(room, config, info) {
  var uid = uidFor(room, info);
  var status = config && config.runtime && config.runtime.status;
  return platformName(info) || platformName(status && status[uid]);
}

function getStreamerName(room, config, info) {
  var uid = uidFor(room, info);
  return knownName(room, config, info) || (uid ? "UID " + uid : "未知主播");
}

function cacheName(uid, name, ttl) {
  names.delete(uid);
  names.set(uid, { name: name, expiresAt: Date.now() + ttl });
  if (names.size > MAX_NAMES) names.delete(names.keys().next().value);
}

async function resolveStreamerName(room, config, info) {
  var uid = uidFor(room, info);
  var name = knownName(room, config, info);
  if (name) {
    if (uid) cacheName(uid, name, NAME_TTL_MS);
    return name;
  }
  var fallback = getStreamerName(room, config, info);
  if (!/^[0-9]{1,20}$/.test(uid) || typeof bilibili.getMasterInfo !== "function") return fallback;
  var cached = names.get(uid);
  if (cached && Date.now() < cached.expiresAt) return cached.name || fallback;
  if (!pending.has(uid)) {
    pending.set(uid, (async function () {
      try {
        var master = await bilibili.getMasterInfo(uid);
        var fetched = platformName(master);
        cacheName(uid, fetched || (cached && cached.name) || "", fetched ? NAME_TTL_MS : RETRY_TTL_MS);
      } catch (e) {
        cacheName(uid, (cached && cached.name) || "", RETRY_TTL_MS);
      }
      return (names.get(uid) || {}).name || "";
    })());
  }
  try {
    return (await pending.get(uid)) || fallback;
  } finally {
    pending.delete(uid);
  }
}

module.exports = { getStreamerName: getStreamerName, resolveStreamerName: resolveStreamerName };
