"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { createGuardLedger } = require("./guard-delivery");

const WINDOW = 60_000;
const ACCOUNT_LIMIT = 10;
const TARGET_LIMIT = 3;
const QUEUE_LIMIT = 24;
const DAY = 24 * 60 * WINDOW;
const HISTORY_LIMIT = 2 * ACCOUNT_LIMIT * 24 * 60;
const HISTORY_TTL = DAY;
const UNCONFIRMED_TTL = 7 * DAY;
const RETRY_DELAY = 1_100;

class QQSendError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function createQQOutbox({ statePath, guardStateDir, authorize = () => true, forcePause = false, updateState = () => ({}) } = {}) {
  const guards = createGuardLedger(guardStateDir || (statePath && path.dirname(statePath)));
  let state = { paused: false, resumeAfter: 0, blocked: [], attempts: [], deliveries: {} };
  let storageFailed = false;
  if (statePath) {
    try {
      const saved = JSON.parse(fs.readFileSync(statePath, "utf8"));
      if (typeof saved.paused !== "boolean" || !Number.isSafeInteger(saved.resumeAfter) ||
          !Array.isArray(saved.blocked) || !Array.isArray(saved.attempts) ||
          !saved.deliveries || typeof saved.deliveries !== "object" || Array.isArray(saved.deliveries)) {
        throw new Error("Invalid QQ outbox state");
      }
      if (saved.blocked.some(value => typeof value !== "string") ||
          saved.attempts.some(item => !Number.isSafeInteger(item?.at) || typeof item.target !== "string") ||
          Object.entries(saved.deliveries).some(([key, record]) => !/^[0-9a-f]{64}$/.test(key) ||
            !["sending", "sent", "unknown", "failed"].includes(record?.status) || !Number.isSafeInteger(record.until))) {
        throw new Error("Invalid QQ delivery record");
      }
      for (const record of Object.values(saved.deliveries)) {
        if (record.status === "sending") {
          record.status = "unknown";
          record.code = "QQ_UNKNOWN";
        }
      }
      for (const attempt of saved.attempts) {
        if (attempt.reserved) {
          attempt.at = Math.max(attempt.at, Date.now());
          delete attempt.reserved;
        }
      }
      state = saved;
    } catch (error) {
      if (error.code !== "ENOENT") storageFailed = true;
    }
  }
  if (storageFailed) console.error("[QQ 发信] 投递状态无法读取，已停发");

  const queue = [];
  const pending = new Map();
  let active = false;
  let stopping = false;
  let timer;
  let generation = 0;

  function persist() {
    if (storageFailed) throw new QQSendError("QQ_STORAGE", "QQ 投递状态不可用，已停发");
    if (!statePath) return;
    const temporary = statePath + ".tmp";
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
      const fd = fs.openSync(temporary, "w", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(state));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temporary, statePath);
    } catch (_) {
      storageFailed = true;
      console.error("[QQ 发信] 投递状态无法保存，已停发");
      throw new QQSendError("QQ_STORAGE", "QQ 投递状态不可用，已停发");
    }
  }

  function assertAllowed(job, now) {
    if (storageFailed) throw new QQSendError("QQ_STORAGE", "QQ 投递状态不可用，已停发");
    const update = updateState();
    if (update.held) {
      throw new QQSendError("QQ_PAUSED", "QQ 发信在更新验收期间暂停");
    }
    if (update.resumedAt > state.resumeAfter) state.resumeAfter = update.resumedAt;
    if (stopping || forcePause || state.paused || job.generation !== generation) throw new QQSendError("QQ_PAUSED", "QQ 发信已暂停");
    if (now >= job.expiresAt || job.occurredAt < state.resumeAfter) {
      throw new QQSendError("QQ_EXPIRED", "QQ 消息已过期");
    }
    if (!authorize(job) || job.allowed && !job.allowed()) {
      throw new QQSendError("QQ_UNAUTHORIZED", "此 QQ 会话未获发送授权");
    }
    if (state.blocked.includes("*") || state.blocked.includes(job.target)) {
      throw new QQSendError("QQ_STOPPED", "QQ 发送受到限制，请核对账号和目标会话状态");
    }
  }

  function settle(job, error, result) {
    if (job.key) pending.delete(job.key);
    if (error) job.reject(error);
    else job.resolve(result);
  }

  function prune(now) {
    for (const [key, record] of Object.entries(state.deliveries)) {
      if (record.until <= now) delete state.deliveries[key];
    }
  }

  function finish(job, result, error, retries) {
    if (error?.code === "QQ_ACCOUNT_REJECTED" || error?.code === "QQ_TARGET_REJECTED") {
      const blocked = error.code === "QQ_ACCOUNT_REJECTED" ? "*" : job.target;
      if (!state.blocked.includes(blocked)) state.blocked.push(blocked);
    }
    if (job.key) {
      const status = !error ? "sent" : error.code === "QQ_UNKNOWN" ? "unknown" : "failed";
      state.deliveries[job.key] = {
        status,
        code: error?.code,
        source: job.source,
        target: job.target,
        updatedAt: Date.now(),
        retries,
        until: Date.now() + (status === "unknown" ? UNCONFIRMED_TTL :
          error?.code === "QQ_TEMPORARY" ? RETRY_DELAY : job.dedupeMs)
      };
    }
    persist();
    if (error) console.warn("[QQ 发信] 来源=%s 目标=%s 状态=%s 重试=%d", job.source, job.target, error.code, retries);
    return result;
  }

  function budgetReady(job, now) {
    state.attempts = state.attempts.filter(item => item.at > now - WINDOW).sort((a, b) => a.at - b.at);
    const matching = state.attempts.filter(item => item.target === job.target);
    return Math.max(
      state.attempts.length >= ACCOUNT_LIMIT ? state.attempts[0].at + WINDOW : now,
      matching.length >= TARGET_LIMIT ? matching[0].at + WINDOW : now
    );
  }

  function beforeWrite(job, retries) {
    const now = Date.now();
    assertAllowed(job, now);
    if (budgetReady(job, now) > now) throw new QQSendError("QQ_BUDGET_WAIT", "QQ 发送预算暂未恢复");
    prune(now);
    if (job.key && !state.deliveries[job.key] && Object.keys(state.deliveries).length >= HISTORY_LIMIT) {
      throw new QQSendError("QQ_CAPACITY", "QQ 投递记录已满，已停止此类发送");
    }
    const attempt = { at: now, target: job.target, reserved: true };
    const previous = job.key && state.deliveries[job.key];
    state.attempts.push(attempt);
    if (job.key) {
      state.deliveries[job.key] = {
        status: "sending", source: job.source, target: job.target, updatedAt: now, retries, until: now + UNCONFIRMED_TTL
      };
    }
    persist();
    try {
      // The intent survives a crash before the request is written. Count a
      // successful handoff from the moment after the blocking disk write.
      state.attempts = state.attempts.filter(item => item !== attempt);
      assertAllowed(job, Date.now());
      const writeAt = Date.now();
      if (writeAt >= job.expiresAt) throw new QQSendError("QQ_EXPIRED", "QQ 消息已过期");
      if (budgetReady(job, writeAt) > writeAt) throw new QQSendError("QQ_BUDGET_WAIT", "QQ 发送预算暂未恢复");
      if (job.guardIdentity && guards) {
        let claimed;
        try {
          claimed = guards.claim(job.target, job.guardIdentity);
        } catch (error) {
          if (error.code === "EEXIST") throw new QQSendError("QQ_TEMPORARY", "上舰记录正在更新");
          throw new QQSendError("QQ_STORAGE", "无法保存上舰投递记录");
        }
        if (!claimed) throw new QQSendError("QQ_GUARD_DUPLICATE", "该群已处理同一笔上舰");
        job.guardClaimed = true;
        if (Date.now() >= job.expiresAt) throw new QQSendError("QQ_EXPIRED", "QQ 消息已过期");
      }
      state.attempts.push({ at: Date.now(), target: job.target });
    } catch (error) {
      if (previous) state.deliveries[job.key] = previous;
      else if (job.key) delete state.deliveries[job.key];
      persist();
      throw error;
    }
    job.writes++;
  }

  async function send(job) {
    let retries = job.retries;
    for (;;) {
      let result;
      let error;
      try {
        if (!job.waitForConnection) beforeWrite(job, retries);
        result = await job.dispatch(() => beforeWrite(job, retries));
      } catch (failure) {
        error = failure instanceof QQSendError ? failure : new QQSendError("QQ_UNKNOWN", "QQ 投递结果未知，请核对群消息");
      }
      if (error?.code === "QQ_GUARD_DUPLICATE") {
        settle(job, null, { duplicate: true });
        return;
      }
      // 只释放确定未发出的请求。回执不明时必须保留占用，不能自动重试。
      if (job.guardClaimed && ["QQ_TEMPORARY", "QQ_CAPACITY", "QQ_EXPIRED"].includes(error?.code)) {
        guards.release(job.target, job.guardIdentity);
        job.guardClaimed = false;
      }
      if (error?.code === "QQ_BUDGET_WAIT") {
        if (queue.length >= QUEUE_LIMIT) {
          settle(job, new QQSendError("QQ_CAPACITY", "QQ 发送队列已满"));
          return;
        }
        job.retries = retries;
        queue.unshift(job);
        return;
      }
      if (error?.code === "QQ_CAPACITY") {
        settle(job, error);
        return;
      }
      if (!job.writes && ["QQ_PAUSED", "QQ_EXPIRED", "QQ_UNAUTHORIZED", "QQ_STOPPED"].includes(error?.code)) {
        settle(job, error);
        return;
      }
      if (error?.code !== "QQ_TEMPORARY" || retries >= 1 || Date.now() + RETRY_DELAY >= job.expiresAt) {
        finish(job, result, error, retries);
        settle(job, error, result);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, RETRY_DELAY));
      try {
        assertAllowed(job, Date.now());
      } catch (failure) {
        // The first attempt was confirmed not to have dispatched a message.
        if (job.writes) finish(job, undefined, failure, retries);
        settle(job, failure);
        return;
      }
      retries++;
    }
  }

  function drain() {
    clearTimeout(timer);
    if (active) return;
    let next = Infinity;
    for (let i = 0; i < queue.length;) {
      const now = Date.now();
      const job = queue[i];
      try {
        assertAllowed(job, now);
        const ready = budgetReady(job, now);
        if (ready > now) {
          next = Math.min(next, ready, job.expiresAt);
          i++;
          continue;
        }
      } catch (error) {
        queue.splice(i, 1);
        settle(job, error);
        continue;
      }
      queue.splice(i, 1);
      active = true;
      send(job).catch(error => settle(job, error)).finally(() => {
        active = false;
        drain();
      });
      return;
    }
    if (Number.isFinite(next)) timer = setTimeout(drain, Math.max(1, next - Date.now()));
  }

  function enqueue(target, message, metadata, dispatch, waitForConnection = false) {
    const now = Date.now();
    const { source = "unspecified", eventId, groupId, room, allowed, occurredAt = now, expiresAt = now + 25_000,
      dedupeMs = HISTORY_TTL } = metadata || {};
    const key = eventId == null ? null : deliveryKey(target, eventId);
    const roomIdentity = room && { uid: String(room.uid || ""), roomId: String(room.roomId || "") };
    const job = { target, message, source, groupId, roomIdentity, allowed, occurredAt, expiresAt, dedupeMs, key,
      guardIdentity: source === "guard" && metadata.guardIdentity,
      dispatch, waitForConnection, generation, writes: 0, retries: 0 };
    try {
      assertAllowed(job, now);
      const record = key && state.deliveries[key];
      if (pending.has(key)) return pending.get(key).then(() => ({ duplicate: true }));
      if (record && record.until > now) {
        if (record.status === "sent") return Promise.resolve({ duplicate: true });
        if (record.status === "failed") throw new QQSendError(record.code, "该 QQ 消息已有发送失败记录");
        throw new QQSendError("QQ_UNKNOWN", "此前投递结果未知，请核对 QQ 消息");
      }
      if (queue.length >= QUEUE_LIMIT) throw new QQSendError("QQ_CAPACITY", "QQ 发送队列已满");
    } catch (error) {
      return Promise.reject(error);
    }
    const result = new Promise((resolve, reject) => Object.assign(job, { resolve, reject }));
    queue.push(job);
    if (key) pending.set(key, result);
    drain();
    return result;
  }

  function deliveryKey(target, eventId) {
    return createHash("sha256").update(JSON.stringify([target, eventId])).digest("hex");
  }

  function hasDelivery(target, eventId) {
    const key = deliveryKey(target, eventId);
    return pending.has(key) || state.deliveries[key]?.until > Date.now();
  }

  function control() {
    const update = updateState();
    return {
      paused: stopping || forcePause || !!update.held || state.paused || storageFailed,
      forced: forcePause || !!update.held,
      storageFailed,
      accountBlocked: state.blocked.includes("*"),
      blockedTargets: state.blocked.filter(target => target !== "*").length,
      resumeAfter: Math.max(state.resumeAfter, update.resumedAt || 0)
    };
  }

  function status() {
    const now = Date.now();
    const current = Object.values(state.deliveries).filter(record => record.until > now);
    return {
      ...control(),
      historyFull: current.length >= HISTORY_LIMIT,
      unknownDeliveries: current.filter(record => record.status === "unknown").length
    };
  }

  function setPaused(paused, clearBlocks = false) {
    if (!paused && (forcePause || updateState().held)) throw new QQSendError("QQ_PAUSED", "QQ 发信已处于强制暂停状态");
    if ((state.paused && !paused) || clearBlocks) state.resumeAfter = Date.now();
    state.paused = paused;
    if (clearBlocks) state.blocked = [];
    persist();
    if (paused || clearBlocks) {
      generation++;
      for (const job of queue.splice(0)) settle(job, new QQSendError("QQ_PAUSED", "QQ 发信队列已清空"));
    }
    drain();
    return status();
  }

  function stop() {
    stopping = true;
    clearTimeout(timer);
    for (const job of queue.splice(0)) settle(job, new QQSendError("QQ_PAUSED", "Bot 正在退出，待发消息已清空"));
  }

  // Clearing the environment override still requires an explicit resume.
  if (forcePause && !state.paused && !storageFailed) {
    state.paused = true;
    try { persist(); } catch (_) { /* persist reports the storage fault */ }
  }

  function enrichGuard(identity) {
    if (!guards) return;
    try { guards.enrich(identity); }
    catch (error) {
      // 补全元数据失败时保留原记录，不能影响其他群的发送。
      console.warn("[上舰监控] 补全投递记录失败 [%s]", error.code || "UNKNOWN");
    }
  }
  return { enqueue, control, status, setPaused, hasDelivery, stop, enrichGuard };
}

module.exports = { createQQOutbox, QQSendError };
