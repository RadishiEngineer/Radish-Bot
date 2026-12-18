"use strict";

// 同时知道双方 UID 时不允许仅凭短房号把事件分配给另一位主播。
function matchesRoom(room, session) {
  if (room.uid && session.meta?.uid && String(session.meta.uid) !== "0") {
    return String(room.uid) === String(session.meta.uid);
  }
  return Boolean(room.roomId && session.aliases?.has(String(room.roomId)));
}

// 网络采样期间允许修改备注和开关，但采样不能跨对象、主播或群复用。
function bindingKey(room) {
  return JSON.stringify([room.recordId, room.uid, room.roomId, room.groupId]);
}

module.exports = { matchesRoom, bindingKey };
