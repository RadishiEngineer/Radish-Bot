"use strict";

// 同时知道双方 UID 时不允许仅凭短房号把事件分配给另一位主播。
function matchesRoom(room, session) {
  if (room.uid && session.meta?.uid && String(session.meta.uid) !== "0") {
    return String(room.uid) === String(session.meta.uid);
  }
  return Boolean(room.roomId && session.aliases?.has(String(room.roomId)));
}

// 只跟踪当前配置中的绑定。删除后再添加、改绑后再改回都要使旧队列失效。
// 代号只在进程内使用，配置文件不需要新增字段。
let generations = new Map();
let sequence = 0;

function bindingIdentity(room) {
  return JSON.stringify([room.recordId, String(room.uid || ""), String(room.roomId || ""), String(room.groupId || "")]);
}

function trackBindings(rooms) {
  const next = new Map();
  for (const room of rooms || []) {
    const key = bindingIdentity(room);
    next.set(key, generations.get(key) ?? ++sequence);
  }
  generations = next;
}

function bindingKey(room) {
  const key = bindingIdentity(room);
  return key + ":" + (generations.get(key) || 0);
}

module.exports = { matchesRoom, bindingKey, trackBindings };
