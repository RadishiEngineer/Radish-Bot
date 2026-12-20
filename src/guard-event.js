"use strict";

const GUARD_NAME = { 1: "总督", 2: "提督", 3: "舰长" };
const MATCH_WINDOW = 15_000;

function positive(value) {
  if (typeof value === "string" && /^\d+$/.test(value.trim())) value = Number(value);
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function viewerId(value) {
  if (typeof value === "string" && /^[1-9]\d{0,19}$/.test(value.trim())) return value.trim();
  return typeof value === "number" ? positive(value) : 0;
}

// V2 的用户、等级和支付信息可能分布在外层 data 和内层 data.data。
function parseGuard(message) {
  const cmd = message?.cmd;
  if (!["GUARD_BUY", "USER_TOAST_MSG", "USER_TOAST_MSG_V2"].includes(cmd)) return null;
  const outer = message.data;
  if (!outer || typeof outer !== "object") return null;
  const inner = cmd === "USER_TOAST_MSG_V2" && outer.data;
  const layers = inner && typeof inner === "object" ? [inner, outer] : [outer];
  const sources = [];
  let guardLevel = 0, months = 0, startTime = 0;
  let orderId = "";
  for (const data of layers) {
    const guard = data.guard_info;
    guardLevel ||= positive(data.guard_level) || positive(guard?.guard_level);
    months ||= positive(data.num) || positive(guard?.num) || positive(data.pay_info?.num);
    startTime ||= positive(data.start_time) || positive(guard?.start_time);
    // 只读取明确的订单字段。消息 id、礼物 id 和月数不能作为订单号。
    for (const value of [data.order_id, data.pay_info?.order_id, guard?.order_id]) {
      if (typeof value === "string" && value.trim() && value.trim() !== "0") orderId ||= value.trim();
      if (Number.isSafeInteger(value) && value > 0) orderId ||= String(value);
    }
    sources.push(data, data.sender_uinfo, data.user_info, data.uinfo);
  }
  if (!GUARD_NAME[guardLevel]) return null;
  if (startTime >= 100_000_000_000) startTime = Math.floor(startTime / 1000);

  const uid = sources.map(source => viewerId(source?.uid)).find(Boolean) || 0;
  let username = "", face = "";
  for (const source of sources) {
    if (!source) continue;
    const id = viewerId(source.uid);
    if (id && String(id) !== String(uid)) continue;
    const base = source.base;
    // 顶层 name 可能是礼物名称，只从用户对象读取 name。
    const names = [source.username, source.uname, base?.name, base?.uname];
    if (!layers.includes(source)) names.push(source.name);
    for (const value of names) {
      if (typeof value !== "string") continue;
      const name = value.trim();
      if (name && name !== "未知用户") { username ||= name; break; }
    }
    const avatar = base?.face || source.face;
    if (typeof avatar === "string" && /^https?:\/\//.test(avatar)) face ||= avatar;
  }
  return { event: { uid, username, guardLevel, num: months || 1, startTime }, orderId, face, hasMonths: !!months };
}

// 同一笔购买的报告和通知共享查询。其他房间、等级或续费不能取消这笔查询。
function createGuardLookup(fetchProfile, delay = 1500) {
  const pending = new Map();
  return function resolveViewer(event, roomId) {
    if (!event.uid) return Promise.resolve(null);
    const uid = String(event.uid);
    const key = [roomId, uid, event.guardLevel, event.startTime].join(":");
    const current = pending.get(key);
    if (event.username) {
      current?.finish(null);
      return Promise.resolve(null);
    }
    if (current) return current.result;
    if (pending.size >= 50) return Promise.resolve(null);
    const { promise: result, resolve } = Promise.withResolvers();
    function finish(profile) {
      if (pending.get(key)?.result !== result) return;
      clearTimeout(timer);
      clearTimeout(deadline);
      pending.delete(key);
      resolve(profile);
    }
    const deadline = setTimeout(() => finish(null), 12_000);
    const timer = setTimeout(async () => {
      try {
        const profile = await fetchProfile(uid);
        const name = typeof profile?.uname === "string" ? profile.uname.trim() : "";
        finish(name && name !== "未知用户" && String(profile.uid) === uid
          ? { username: name, face: profile.face } : null);
      } catch (_) { finish(null); }
    }, delay);
    pending.set(key, { result, finish });
    return result;
  };
}

module.exports = { parseGuard, createGuardLookup, GUARD_NAME, MATCH_WINDOW };
