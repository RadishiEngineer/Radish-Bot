"use strict";

const { bindingKey } = require("./room-match");

const { qqId, messageId, parseAnchorQQs } = require("./ai-conversation");
const { roomSetting } = require("./config");
const { LOG_PAGE_WINDOW_MS } = require("./bot-log");
const { version } = require("../package.json");

const MAX_EVENT_AGE_SEC = 120;
const HELP = [
  "Bot 管理员指令（在本群 @ 机器人）",
  "/show log [页码] · 私发近 24 小时 Notification、Warning 和 Error 日志",
  "/show error [页码] · 私发近 24 小时 Warning 和 Error 日志",
  "/reboot · 重启 Bot",
  "/status · 查看 Bot 与本群监听状态",
  "/help · 查看指令列表"
].join("\n");
const statusClock = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "medium", hourCycle: "h23"
});

function parseAdminCommand(segments) {
  if (!Array.isArray(segments)) return null;
  let text = "";
  for (const segment of segments) {
    if (!segment || !["text", "at", "reply"].includes(segment.type)) return null;
    if (segment.type === "text") text += segment.data?.text || "";
    if (text.length > 120) return null;
  }
  text = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (["/reboot", "/status", "/help"].includes(text)) return { name: text };
  const match = /^\/show (log|error)(?: (\d{1,6}))?$/.exec(text);
  if (!match) return null;
  const page = match[2] === undefined ? 1 : Number(match[2]);
  return { name: "/show " + match[1], page };
}

function formatStatus(config, room, uptime, checkInterval) {
  const record = config.runtime?.status?.__checks?.[String(room.groupId)];
  const observed = record?.uid === String(room.uid || "") && record?.roomId === String(room.roomId || "") ? record : undefined;
  const liveCode = observed?.liveStatus;
  const live = (Number.isInteger(liveCode) && ["未开播", "直播中", "轮播中"][liveCode]) || "未知";
  const lastSuccess = Number.isSafeInteger(observed?.liveCheckedAt) && observed.liveCheckedAt > 0 &&
    observed.liveCheckedAt <= Date.now() ? statusClock.format(observed.liveCheckedAt) : "";
  const liveDetail = (observed?.liveCheckFailed ? "最新检查失败 · " : "") +
    (lastSuccess ? "上次成功 " + lastSuccess + "（北京时间） · " + live : "最近记录 " + live) +
    (room.uid ? "" : " · 等待解析主播 UID");
  const enabled = key => roomSetting(room, key, config) === true;
  const state = value => value ? "开启" : "关闭";
  const minutes = Math.floor(uptime / 60);
  const roomName = room.name || (room.uid ? "UID " + room.uid : "房间 " + room.roomId);
  const dynamicState = key => enabled(key) && !config.dynamicCookie ? "等待 B 站登录或 Cookie" : state(enabled(key));
  return [
    "RadishBot v" + version + " 运行中 · 已运行 " + minutes + " 分 " + Math.floor(uptime % 60) + " 秒",
    "监听对象 " + roomName + (room.roomId ? "（直播间 " + room.roomId + "）" : ""),
    "直播轮询 " + (config.enabled === false ? "暂停" : "开启，每 " + checkInterval / 1000 + " 秒") + " · " + liveDetail,
    "开播提醒 " + state(enabled("liveNotify")) + " · 下播提醒 " + state(enabled("offlineNotify")),
    "图文动态 " + dynamicState("dynamicNotify") + " · 投稿视频 " + dynamicState("videoNotify"),
    "上舰监控 " + state(enabled("guardMonitorEnabled")) + " · 直播报告 " + state(enabled("liveReportEnabled")) +
      " · 弹幕 AI " + state(enabled("danmuAiEnabled"))
  ].join("\n");
}

function textMessage(text) {
  return [{ type: "text", data: { text } }];
}

function isRoomAdmin(room, sender) {
  return room?.settings?.adminModeEnabled === true &&
    (parseAnchorQQs(room.settings.adminQQs) || []).includes(sender);
}

function createAdminCommands({ onebotClient, log, reboot, getConfig, now = Date.now, uptime = process.uptime,
  getCheckInterval = config => config.checkInterval || 30000 }) {
  let rebootPending = false;
  const seen = new Map();
  const logWindows = new Map();

  function logWindow(groupId, sender, command) {
    const time = now();
    const key = groupId + ":" + sender + ":" + command.name;
    const previous = logWindows.get(key);
    if (command.page > 1 && previous !== undefined && time - previous <= LOG_PAGE_WINDOW_MS && time >= previous) {
      return previous;
    }
    logWindows.delete(key);
    if (logWindows.size >= 1000) logWindows.delete(logWindows.keys().next().value);
    // Complete the current millisecond before fixing the query's upper bound.
    logWindows.set(key, time - 1);
    return time - 1;
  }

  async function handle({ payload, command, selfId, config, room, authenticated }) {
    // Revalidate the original sender and mention against the bot's own login.
    // Reported group roles and display names have no bearing on this allowlist.
    const sender = qqId(payload.user_id);
    const time = now();
    const age = Math.floor(time / 1000) - payload.time;
    const id = messageId(payload.message_id);
    if (!authenticated || config.adminCommandsEnabled === false || !selfId || qqId(payload.self_id) !== selfId || sender === selfId ||
        !isRoomAdmin(room, sender) || !id || !Number.isSafeInteger(payload.time) || age < -30 || age > MAX_EVENT_AGE_SEC) return;
    if (!payload.message.some(segment => segment.type === "at" && qqId(segment.data?.qq) === selfId)) return;
    const delivery = String(payload.group_id) + ":" + id;
    for (const [key, received] of seen) {
      if (time - received <= (MAX_EVENT_AGE_SEC + 30) * 1000) break;
      seen.delete(key);
    }
    if (seen.has(delivery)) return true;
    if (seen.size >= 1000) seen.delete(seen.keys().next().value);
    seen.set(delivery, time);
    await execute(payload.group_id, sender, command, config, room, selfId, id, payload.time * 1000);
    return true;
  }

  async function execute(groupId, sender, command, config, room, selfId, id, occurredAt) {
    const expiresAt = occurredAt + MAX_EVENT_AGE_SEC * 1000;
    const expectedBinding = bindingKey(room);
    function allowed() {
      const latest = getConfig();
      const targets = latest?.rooms?.filter(item => String(item.groupId) === String(groupId)) || [];
      return latest?.adminCommandsEnabled !== false && targets.length === 1 &&
        bindingKey(targets[0]) === expectedBinding && isRoomAdmin(targets[0], sender);
    }
    let replyAttempts = 0;
    const reply = text => onebotClient.sendGroupMsg(groupId, textMessage(text), {
      source: "admin-reply", room, allowed, eventId: ["admin-reply", id, replyAttempts++], occurredAt, expiresAt, dedupeMs: 300_000
    });
    try {
      if (command.name === "/help") return await reply(HELP);
      if (command.name === "/status") return await reply(formatStatus(config, room, uptime(), getCheckInterval(config)));
      if (command.name === "/reboot") {
        if (config.adminRebootEnabled === false) return await reply("全局设置已关闭 QQ 指令重启。");
        if (rebootPending) return;
        rebootPending = true;
        try {
          const request = await reboot.prepare();
          if (!request) return await reply("Bot 最近已收到重启请求，请稍候再试。");
          await reply("已接受重启请求。当前任务保存完成后，Bot 即将重新启动。").catch(() => {});
          const started = await request(async () => {
            const login = await onebotClient.getLoginInfo().catch(() => null);
            return qqId(login?.user_id) === selfId && getConfig()?.adminRebootEnabled !== false && allowed();
          });
          if (!started) await reply("重启已取消。管理员权限、全局设置或 Bot 登录状态已变化。");
        } catch (_) {
          await reply("启动重启流程失败，请检查 Bot 本机日志。").catch(() => {});
          console.error("[管理员模式] Bot 重启失败");
        } finally {
          rebootPending = false;
        }
        return;
      }
      if (room.settings.adminLogsEnabled === false) return await reply("当前监听对象已关闭 QQ 日志查询。");
      if (!command.page) return await reply("请输入有效页码，例如 " + command.name + " 2。");
      let contents;
      try {
        contents = log.page(command.name === "/show error" ? "Warning" : "Notification",
          command.page, command.name, logWindow(groupId, sender, command));
      } catch (_) {
        return await reply("Bot 日志暂时无法读取，请检查本机日志目录。");
      }
      try {
        const result = await onebotClient.sendPrivateMsg(sender, textMessage(contents), {
          source: "admin-logs", groupId, allowed, eventId: ["admin-logs", groupId, command.name, command.page],
          occurredAt, expiresAt, dedupeMs: 60_000
        });
        if (result?.duplicate) return await reply("该页日志近期已私发给发令账号。");
      } catch (error) {
        if (error?.code === "QQ_UNKNOWN") return await reply("日志私发结果待核对，请先查看私聊记录。");
        return await reply("日志私发失败，请确认发令账号可以接收机器人的私聊消息。");
      }
      await reply("日志已私发给发令账号。");
    } catch (_) {
      console.error("[管理员模式] 指令回复发送失败");
    }
  }

  return { handle };
}

module.exports = { createAdminCommands, parseAdminCommand, isRoomAdmin, MAX_EVENT_AGE_SEC };
