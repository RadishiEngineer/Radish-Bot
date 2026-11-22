"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { formatWithOptions } = require("node:util");
const { safeErrorDetail } = require("./ai-diagnostics");

const HOUR = 60 * 60 * 1000;
const WINDOW = 24 * HOUR;
const LOG_PAGE_WINDOW_MS = 5 * 60 * 1000;
const LIMITS = { Notification: 256 * 1024, Warning: 128 * 1024, Error: 128 * 1024 };
const LEVELS = Object.keys(LIMITS);
const timestamp = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
});

function createBotLog(directory, { now = Date.now, getSecrets = () => [] } = {}) {
  let currentHour;
  const activeFiles = new Map();

  function logPath(hour, level) {
    return path.join(directory, hour + "-" + level + ".jsonl");
  }

  function prune(time = now()) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    for (const name of fs.readdirSync(directory)) {
      const match = /^(\d+)-(Notification|Warning|Error)\.jsonl$/.exec(name);
      if (match && (Number(match[1]) + 1) * HOUR <= time - WINDOW - LOG_PAGE_WINDOW_MS) {
        fs.rmSync(path.join(directory, name), { force: true });
      }
    }
  }

  function write(level, value) {
    const time = now();
    const hour = Math.floor(time / HOUR);
    if (currentHour !== hour) {
      prune(time);
      activeFiles.clear();
      currentHour = hour;
    }
    const file = logPath(hour, level);
    const limit = LIMITS[level];
    const size = activeFiles.get(level) ?? fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    if (size > limit - 64) return;
    const message = safeErrorDetail(value, getSecrets());
    let line = JSON.stringify({ time, level, message }) + "\n";
    let bytes = Buffer.byteLength(line);
    if (size + bytes > limit - 64) {
      // Fill the reserved space to make the overflow detectable after a restart.
      line = " ".repeat(limit - size - 1) + "\n";
      bytes = Buffer.byteLength(line);
    }
    fs.appendFileSync(file, line, { encoding: "utf8", mode: 0o600 });
    activeFiles.set(level, size + bytes);
  }

  function page(minimum, requestedPage, command, through = now()) {
    const earliest = through - WINDOW;
    prune();
    const records = [];
    const limited = new Set();
    const levels = LEVELS.slice(LEVELS.indexOf(minimum));
    for (let hour = Math.floor(through / HOUR); hour >= Math.floor(earliest / HOUR); hour--) {
      for (const level of levels) {
        let content;
        try {
          content = fs.readFileSync(logPath(hour, level), "utf8");
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          continue;
        }
        if (Buffer.byteLength(content) > LIMITS[level] - 64) limited.add(level);
        for (const line of content.split("\n").reverse()) {
          if (!line.startsWith("{")) continue;
          let entry;
          try { entry = JSON.parse(line); } catch (_) { continue; }
          if (entry && entry.level === level && entry.time >= earliest && entry.time <= through &&
              typeof entry.message === "string") records.push(entry);
        }
      }
    }
    records.sort((a, b) => b.time - a.time);
    const header = "近 24 小时 " + minimum + " 及以上日志（截至 " + timestamp.format(through) + "，北京时间）";
    const notice = limited.size ? "\n部分时段的 " + Array.from(limited).join("、") + " 日志已达到存储上限。" : "";
    const pages = [];
    let lines = "";
    for (const entry of records) {
      const line = "\n" + timestamp.format(entry.time) + " [" + entry.level + "] " + entry.message;
      if (lines.length + line.length > 1300) {
        pages.push(lines);
        lines = "";
      }
      lines += line;
    }
    if (lines) pages.push(lines);
    if (!pages.length) return header + "\n没有符合条件的记录。" + notice;
    if (requestedPage > pages.length) return header + "\n页码超出范围，共 " + pages.length + " 页。" + notice;
    const next = requestedPage < pages.length ? "\n在本群 @ 机器人 " + command + " " + (requestedPage + 1) + " 查看下一页。" : "";
    return header + "\n第 " + requestedPage + "/" + pages.length + " 页（" + records.length + " 条）" +
      pages[requestedPage - 1] + notice + next;
  }

  function captureConsole(target = console) {
    const stderr = target.error.bind(target);
    let recording = false;
    let warned = false;
    function logFailure() {
      if (!warned) stderr("[Bot 日志] 管理员日志写入失败，请检查数据目录及权限。");
      warned = true;
    }
    const cleanup = () => {
      try { prune(); } catch (_) { logFailure(); }
    };
    cleanup();
    setInterval(cleanup, HOUR).unref();
    for (const [method, level] of [["info", "Notification"], ["warn", "Warning"], ["error", "Error"]]) {
      const original = target[method].bind(target);
      target[method] = (...args) => {
        original(...args);
        if (recording) return;
        recording = true;
        try {
          write(level, formatWithOptions({ colors: false, depth: 0, getters: false }, ...args));
        } catch (_) {
          logFailure();
        } finally {
          recording = false;
        }
      };
    }
  }

  return { captureConsole, page, write };
}

module.exports = { createBotLog, LOG_PAGE_WINDOW_MS };
