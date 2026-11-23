"use strict";

const assert = require("node:assert/strict");
const http = require("node:http");
const { once } = require("node:events");
const bili = require("../src/bilibili");
const { NapCatClient } = require("../src/napcat");
const { createGuardMonitor } = require("../src/guard-monitor");

async function liveStatus() {
  const start = String(Math.floor(Date.now() / 1000) - 3600);
  let live = false;
  bili.getBatchRoomInfo = async () => new Map([["88", {
    uid: "100", roomId: "88", liveStatus: Number(live),
    title: live ? "直播标题" : "离线标题",
    liveTime: live ? start : "0000-00-00 00:00:00"
  }]]);
  bili.getBatchStatusByUids = async () => new Map();
  const { checkLiveStatus, formatDuration } = require("../src/notifier");
  assert.equal(formatDuration("0000-00-00 00:00:00"), "未知");
  const config = {
    enabled: true, offlineNotify: true, offlineTemplate: "{{title}} {{duration}}",
    rooms: [1, 2].map(groupId => ({ uid: "100", roomId: "88", groupId })),
    runtime: { status: {} }
  };
  const sent = [];
  let failOffline = true;
  const run = () => checkLiveStatus({
    async sendGroupMsg(gid, msg) {
      if (!live && gid === 2 && failOffline) throw new Error("模拟下播通知失败");
      sent.push([gid, msg[0].data.text]);
    }
  }, config);
  await run();
  live = true;
  await run();
  assert.equal(sent.length, 0, "两个群不能把同一次观察算成两轮");
  live = false;
  await run();
  assert.equal(sent.length, 0, "短暂开播读数不应触发通知");
  live = true;
  await run();
  await run();
  assert.deepEqual(sent.map(([gid]) => gid), [1, 2]);
  live = false;
  const first = await run();
  assert.equal(first.liveEnded.length, 0);
  assert.equal(sent.length, 2);
  assert.equal(config.runtime.status["100"].liveTime, start);
  const second = await run();
  assert.deepEqual(second.liveEnded.map(item => item.groupId), [1, 2]);
  assert.deepEqual(sent.slice(2), [[1, "直播标题 1小时0分钟"]]);
  failOffline = false;
  const retry = await run();
  assert.equal(retry.liveEnded.length, 0, "下播事件只触发一次");
  assert.deepEqual(sent.slice(2), [[1, "直播标题 1小时0分钟"]], "未确认投递不应在下一轮补发");
}

async function guardDelivery() {
  const config = {
    guardMonitorEnabled: true, rooms: [1, 2].map(groupId => ({ groupId, roomId: "88" }))
  };
  const attempts = [];
  let fail = true;
  let entered, release;
  const inFlight = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const monitor = createGuardMonitor({
    async sendGroupMsg(gid) {
      attempts.push(gid);
      if (gid === 2 && fail) {
        entered();
        await gate;
        throw new Error("模拟发送失败");
      }
    }
  }, () => config);
  const session = { actualRoomId: 88, aliases: new Set(["88"]), meta: { uid: 100, uname: "主播" } };
  const data = { uid: 101, guard_level: 3, start_time: 1234, username: "观众" };
  const original = monitor.handleCmd(session, { cmd: "GUARD_BUY", data });
  await Promise.race([inFlight, original]);
  assert.deepEqual(attempts, [1, 2]);
  await monitor.handleCmd(session, { cmd: "USER_TOAST_MSG", data });
  assert.deepEqual(attempts, [1, 2], "同一群的发送还在进行时不能重复发");
  release();
  await original;
  fail = false;
  await monitor.handleCmd(session, { cmd: "USER_TOAST_MSG", data });
  assert.deepEqual(attempts, [1, 2, 2], "只补发未收到上舰通知的群");
}

async function slowPollingNotice() {
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  const roomId = "99";
  const uid = "220";
  let live = false;
  let start = "";
  bili.getBatchRoomInfo = async () => new Map([[roomId, {
    uid, roomId, liveStatus: Number(live), title: "定时检查", liveTime: start
  }]]);
  bili.getBatchStatusByUids = async () => new Map();
  const config = {
    enabled: true, checkInterval: 180_000, offlineNotify: true,
    rooms: [10, 11, 12, 13, 14, 15].map(groupId => ({ uid, roomId, groupId })), runtime: { status: {} }
  };
  const sent = [];
  const client = { async sendGroupMsg(group, segments, metadata) { sent.push({ ...metadata, group }); } };
  delete require.cache[require.resolve("../src/notifier")];
  const { checkLiveStatus } = require("../src/notifier");
  const run = () => checkLiveStatus(client, config);
  try {
    await run();
    live = true;
    start = String(Math.floor(clock / 1000));
    const liveObservedAt = clock;
    await run();
    clock += 180_000;
    await run();
    assert.equal(sent[0].eventId[0], "live");
    assert.ok(sent[0].occurredAt <= liveObservedAt);
    assert.equal(sent[0].expiresAt - clock, 240_000);
    assert.equal(sent.length, 5);
    clock += 180_000;
    await run();
    assert.deepEqual(sent.map(notice => notice.group), [10, 11, 12, 13, 14, 15]);
    live = false;
    const offlineObservedAt = clock;
    await run();
    clock += 180_000;
    await run();
    assert.equal(sent[6].eventId[0], "offline");
    assert.equal(sent[6].occurredAt, offlineObservedAt);
    assert.equal(sent[6].expiresAt - clock, 240_000);
    clock += 180_000;
    await run();
    assert.deepEqual(sent.slice(6).map(notice => notice.group), [10, 11, 12, 13, 14, 15]);
  } finally {
    Date.now = realNow;
  }
}

async function napcatTransport() {
  let scenario = "truncated";
  const server = http.createServer((req, res) => {
    req.resume();
    if (scenario === "truncated") {
      res.writeHead(200, { "Content-Length": 200 });
      res.write('{"retcode":');
      setTimeout(() => res.destroy(), 25);
    } else {
      res.writeHead(scenario === "http-error" ? 503 : 200);
      res.end('{"retcode":0,"data":{"message_id":123}}');
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let timer;
  try {
    const client = new NapCatClient({ baseUrl: "http://127.0.0.1:" + server.address().port });
    await assert.rejects(Promise.race([
      client.sendGroupMsg(1, "测试"),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("测试：请求未结束")), 1000); })
    ]), { code: "QQ_UNKNOWN" });
    scenario = "http-error";
    await assert.rejects(client.sendGroupMsg(1, "测试"), { code: "QQ_UNKNOWN" });
    scenario = "success";
    assert.deepEqual(await client.sendGroupMsg(1, "测试"), { message_id: 123 });
  } finally {
    clearTimeout(timer);
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

(async () => {
  const cases = { liveStatus, slowPollingNotice, guardDelivery, napcatTransport };
  for (const name of process.argv.length > 2 ? process.argv.slice(2) : Object.keys(cases)) {
    await cases[name]();
    console.log(name + " passed");
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
