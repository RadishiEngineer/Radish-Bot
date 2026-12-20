"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");

// 与上舰提醒本身的有效期一致，残缺包不能反复延长窗口。
const GUARD_TTL = 45_000;
const digest = value => createHash("sha256").update(String(value)).digest("hex");

function guardIdentity(roomId, ev, orderId, at) {
  return {
    roomId, level: ev.guardLevel, time: ev.startTime, at,
    uid: ev.uid ? digest(ev.uid) : "",
    name: ev.username ? digest(ev.username) : "",
    order: orderId ? digest(orderId) : ""
  };
}

// 明确不同的购买不能通过昵称、相同月数或缺字段的第三条消息合并。
function matchScore(a, b) {
  if (a.roomId !== b.roomId || a.level !== b.level) return 0;
  if (a.uid && b.uid) {
    if (a.uid !== b.uid) return 0;
  } else if (!a.name || a.name !== b.name) return 0;
  if (a.time && b.time && a.time !== b.time) return 0;
  if (a.order && b.order) return a.order === b.order ? 8 : 0;
  // 无时间的首包不可能属于在它到达后才开始的下一笔续费。
  if (!a.time && b.time * 1000 > a.at) return 0;
  return 1 + (a.uid && b.uid ? 2 : 0) + (a.time && b.time ? 4 : 0);
}

function complete(a, b) {
  const changed = (!a.uid && b.uid) || (!a.order && b.order) || (!a.time && b.time);
  a.uid ||= b.uid;
  a.order ||= b.order;
  a.time ||= b.time;
  return Boolean(changed);
}

function createNotice(identity, event) {
  // 完整包沿用旧版队列键，缺字段时保留同一个临时键直到所有群发送结束。
  const id = randomUUID();
  const viewer = event.uid || "name:" + event.username;
  const key = identity.order ? [viewer, identity.level, identity.time, "order", identity.order].join(":")
    : identity.time ? viewer + ":" + identity.level + ":" + identity.time : "pending:" + id;
  return { identity: { ...identity, id }, key, event, groups: new Set(), pending: 0 };
}

// 只记录即将写入 OneBot 的上舰请求。每个群独立占用，断线或重启后仍可匹配弱标识。
// 同目录中的不同引擎使用同一份记录。互斥只覆盖本地读改写，不跨网络请求持锁。
function createGuardLedger(directory) {
  if (!directory) return null;
  const file = path.join(directory, "guard-deliveries.json");
  const temp = file + ".tmp";
  function update(change) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    let fd;
    try {
      fd = fs.openSync(temp, "wx", 0o600);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      // 进程异常退出遗留的临时文件不应永久阻塞投递。
      const lock = fs.statSync(temp, { throwIfNoEntry: false });
      if (lock && new Date().getTime() - lock.mtimeMs <= GUARD_TTL) throw error;
      if (lock) fs.unlinkSync(temp);
      fd = fs.openSync(temp, "wx", 0o600);
    }
    try {
      let rows = [];
      try {
        rows = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      const now = Date.now();
      rows = rows.filter(row => now - row.at < GUARD_TTL);
      const result = change(rows);
      fs.writeFileSync(fd, JSON.stringify(rows));
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(temp, file);
      return result;
    } catch (error) {
      if (fd !== undefined) fs.closeSync(fd);
      fs.rmSync(temp, { force: true });
      throw error;
    }
  }
  function claim(target, identity) {
    return update(rows => {
      let best, score = 0;
      for (const row of rows) {
        if (row.target !== target) continue;
        const rank = matchScore(row, identity);
        if (rank && rank >= score) { best = row; score = rank; }
      }
      if (best) {
        complete(best, identity);
        complete(identity, best);
        return false;
      }
      rows.push({ ...identity, target });
      return true;
    });
  }
  function enrich(identity) {
    update(rows => {
      for (const row of rows) {
        if (row.id === identity.id) complete(row, identity);
      }
    });
  }
  function release(target, identity) {
    update(rows => {
      const index = rows.findIndex(row => row.target === target && row.id === identity.id);
      if (index >= 0) rows.splice(index, 1);
    });
  }
  return { claim, enrich, release };
}

module.exports = { GUARD_TTL, guardIdentity, matchScore, complete, createNotice, createGuardLedger };
