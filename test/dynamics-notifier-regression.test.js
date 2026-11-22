"use strict";

/**
 * 回归测试：动态转发不转发直播动态 & 开播通知重复发送（监听列表过多时）。
 * 覆盖：
 *  1. 直播动态（DYNAMIC_TYPE_LIVE / LIVE_RCMD）不进入自动转发，预览/手动转发也不选中；
 *  2. checkLiveStatus 并发调用被互斥锁串行化，不重复发送开播通知；
 *  3. 单轮发送预算（MAX_SENDS_PER_CYCLE=5）用尽时不再误标记"已通知"，下一轮补发；
 *  4. 动态检查与开播检查交错时，旧快照落盘不得回滚 __notified 标记 / 动态去重记录
 *     （这是"监听列表过多时重复开播通知"的根因场景）。
 * 注意：必须在 require src 模块之前设置数据目录隔离，并替换 bilibili 模块为桩。
 */

process.env.STREAM_ROBOT_DATA_DIR = require("fs").mkdtempSync(
  require("path").join(require("os").tmpdir(), "sr-regression-")
);

const assert = require("assert");
const fs = require("fs");

// ===== bilibili 模块打桩（替换网络函数，保留其余导出） =====
const bilibiliPath = require.resolve("../src/bilibili");
const realBilibili = require("../src/bilibili");
var dynamicsByUid = {};
var stubRoomInfo = {}; // roomId -> uid（场景注册）
var roomResponse = {};
var resolvedUids = {};
var uidResponse = new Map();
var bilibiliStub = Object.create(realBilibili);
bilibiliStub.getUserDynamics = function (uid) {
  return Promise.resolve(dynamicsByUid[String(uid)] || []);
};
bilibiliStub.getBatchRoomInfo = function (rooms) {
  var m = new Map();
  (rooms || []).forEach(function (r) {
    var rid = String(r.roomId);
    m.set(rid, roomResponse[rid] || {
      uid: stubRoomInfo[rid] || "0",
      roomId: rid,
      liveStatus: 1,
      title: "测试直播" + rid,
      cover: "",
      url: "https://live.bilibili.com/" + rid,
      liveTime: "2026-09-26 10:00:00"
    });
  });
  return Promise.resolve(m);
};
bilibiliStub.getBatchStatusByUids = function () { return Promise.resolve(uidResponse); };
bilibiliStub.resolveUidByRoomId = function (roomId) { return Promise.resolve(resolvedUids[roomId] || null); };
require.cache[bilibiliPath] = { id: bilibiliPath, filename: bilibiliPath, loaded: true, exports: bilibiliStub };

const { saveConfig, loadConfig, CONFIG_PATH } = require("../src/config");
const { createDynamicsMonitor } = require("../src/dynamics");
const { checkLiveStatus } = require("../src/notifier");

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

// 记录型 NapCat 客户端：按消息类型分别计数，动态发送较慢（放大交错窗口）
function mockNapcat(liveDelay, dynDelay) {
  var sent = [];
  return {
    sent: sent,
    liveSends: function () {
      return sent.filter(function (s) { return s.text.indexOf("【动态】") === -1; });
    },
    dynSends: function () {
      return sent.filter(function (s) { return s.text.indexOf("【动态】") !== -1; });
    },
    sendGroupMsg: function (gid, segments) {
      var text = segments && segments[0] && segments[0].data ? String(segments[0].data.text || "") : "";
      sent.push({ gid: gid, text: text });
      var delay = text.indexOf("【动态】") !== -1 ? dynDelay : liveDelay;
      return sleep(delay);
    }
  };
}

function readConfigFromDisk() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8"));
}

var nowSec = Math.floor(Date.now() / 1000);
var dynWord = { id: "9001", type: "DYNAMIC_TYPE_WORD", text: "今天天气不错", pic: "", ts: nowSec - 60 };
var dynLive = { id: "9002", type: "DYNAMIC_TYPE_LIVE_RCMD", text: "正在直播：测试间", pic: "", ts: nowSec - 30 };
var dynAv = { id: "9003", type: "DYNAMIC_TYPE_AV", text: "新视频标题", pic: "", bvid: "BV1xx", desc: "简介", duration: 66, ts: nowSec - 120 };

(async function run() {
  // ===== 1. 动态转发：直播动态不转发 =====
  dynamicsByUid["201"] = [dynLive, dynWord, dynAv];
  saveConfig({
    enabled: true,
    dynamicCookie: "SESSDATA=test",
    rooms: [{ uid: "201", roomId: "3001", groupId: 9002, name: "主播B", settings: { dynamicNotify: true } }],
    runtime: {}
  });
  var dynClient = mockNapcat(5, 5);
  var monitor = createDynamicsMonitor(dynClient, loadConfig);
  var r1 = await monitor.checkAndForward();
  assert.strictEqual(r1.forwardedDynamic, 1, "只应转发 1 条普通动态（直播动态被过滤）");
  assert.strictEqual(r1.forwardedVideo, 0, "未开启投稿转发时不应转发视频投稿");
  assert.strictEqual(dynClient.sent.length, 1);
  assert.ok(dynClient.sent[0].text.indexOf("发布了文字动态") !== -1);
  assert.ok(dynClient.sent[0].text.indexOf("直播动态") === -1, "不得出现直播动态文案");
  // 预览/手动转发也不选中直播动态（LIVE_RCMD 的 ts 最新，但应被跳过）
  var preview = await monitor.getLatestDynamic("201", loadConfig());
  assert.ok(preview.ok && preview.dynamic, "预览应返回一条动态");
  assert.strictEqual(preview.dynamic.type, "DYNAMIC_TYPE_WORD", "预览不得选中直播动态");
  // 第二轮不重复转发（去重记录落盘）
  var r2 = await monitor.checkAndForward();
  assert.strictEqual(r2.forwardedDynamic, 0, "第二轮不得重复转发");
  var disk1 = readConfigFromDisk();
  assert.ok(disk1.runtime.dynamic["201"].indexOf("9001") !== -1, "去重记录应包含已转发动态");
  assert.ok(disk1.runtime.dynamic["201"].indexOf("9002") === -1, "直播动态不应计入去重记录");

  // ===== 2. 并发 checkLiveStatus：互斥串行，不重复发送 =====
  stubRoomInfo["2001"] = "101";
  saveConfig({
    enabled: true,
    rooms: [{ uid: "101", roomId: "2001", groupId: 9001, name: "主播A" }],
    runtime: {}
  });
  var clientA = mockNapcat(30, 30);
  var p1 = checkLiveStatus(clientA);
  var p2 = checkLiveStatus(clientA);
  var ra1 = await p1;
  var ra2 = await p2;
  assert.strictEqual(ra1.notified, 1, "第一轮应发送 1 次开播通知");
  assert.strictEqual(ra2.notified, 0, "第二轮不得重复发送");
  assert.strictEqual(clientA.liveSends().length, 1, "并发调用合计只应发送 1 次开播通知");

  // ===== 3. 单轮预算用尽：不丢通知，下一轮补发 =====
  var rooms7 = [];
  for (var i = 1; i <= 7; i++) {
    rooms7.push({ uid: String(300 + i), roomId: "4" + (300 + i), groupId: 9300 + i, name: "主播" + i });
    stubRoomInfo["4" + (300 + i)] = String(300 + i);
  }
  saveConfig({ enabled: true, rooms: rooms7, runtime: {} });
  var clientB = mockNapcat(5, 5);
  var rb1 = await checkLiveStatus(clientB);
  assert.strictEqual(rb1.notified, 5, "第一轮受预算限制只发 5 条");
  var rb2 = await checkLiveStatus(clientB);
  assert.strictEqual(rb2.notified, 2, "第二轮应补发剩余 2 条（预算用尽不得误标记已通知）");
  var rb3 = await checkLiveStatus(clientB);
  assert.strictEqual(rb3.notified, 0, "第三轮不应再发");
  assert.strictEqual(clientB.liveSends().length, 7, "7 个开播对象各自收到且仅收到一次通知");

  // ===== 4. 跨模块交错：旧快照落盘不得回滚 __notified / 动态去重记录 =====
  stubRoomInfo["6001"] = "401";
  dynamicsByUid["401"] = [{ id: "9101", type: "DYNAMIC_TYPE_WORD", text: "交错测试动态", pic: "", ts: nowSec - 60 }];
  saveConfig({
    enabled: true,
    dynamicCookie: "SESSDATA=test",
    rooms: [{ uid: "401", roomId: "6001", groupId: 9004, name: "主播D", settings: { dynamicNotify: true } }],
    runtime: {}
  });
  // 场景专用 monitor：动态发送 250ms >> 开播发送 60ms，
  // 无锁时动态检查的"旧快照落盘"会发生在开播检查保存之后，回滚 __notified 标记
  var clientD = mockNapcat(60, 250);
  var monitorD = createDynamicsMonitor(clientD, loadConfig);
  var dynRun = monitorD.checkAndForward();           // 先启动动态检查（持有互斥锁）
  await sleep(20);
  // 模拟任一并发写者（WebUI 保存/粉丝采样）在检查进行中落盘，触发配置换代
  saveConfig(JSON.parse(JSON.stringify(loadConfig())));
  var liveRun = checkLiveStatus(clientD);            // 开播检查排队等锁（修复后）
  var dynRes = await dynRun;
  await liveRun;
  assert.strictEqual(dynRes.forwarded, 1, "交错场景应转发 1 条动态");
  assert.strictEqual(clientD.dynSends().length, 1, "动态消息已发出");
  assert.strictEqual(clientD.liveSends().length, 1, "开播通知已发出");
  // 用独立客户端重放验证去重：第二轮动态检查不得再转发
  var verifyClient = mockNapcat(5, 5);
  var monitor2 = createDynamicsMonitor(verifyClient, loadConfig);
  var dynAgain = await monitor2.checkAndForward();
  assert.strictEqual(dynAgain.forwarded, 0, "交错后动态去重记录不得被回滚（不得重复转发）");
  // 交错后开播通知不得重复发送
  var rerun = await checkLiveStatus(clientD);
  assert.strictEqual(rerun.notified, 0, "交错后 __notified 标记不得被回滚（不得重复开播通知）");
  assert.strictEqual(clientD.liveSends().length, 1, "交错场景合计只应发送 1 次开播通知");
  // 直接读磁盘（绕过 loadConfig 内存缓存）：最终落盘必须同时保留
  // 开播通知标记与动态去重记录——丢更新（旧快照回滚）在这两项上必然露馅
  var diskFinal = readConfigFromDisk();
  var notifiedMap = diskFinal.runtime && diskFinal.runtime.status && diskFinal.runtime.status.__notified;
  assert.ok(notifiedMap && notifiedMap["401@9004"] === true, "__notified 标记必须落盘保留");
  assert.ok(diskFinal.runtime && diskFinal.runtime.dynamic && diskFinal.runtime.dynamic["401"] &&
    diskFinal.runtime.dynamic["401"].indexOf("9101") !== -1, "动态去重记录必须落盘保留");

  // A failed lookup during the transition to UID keys must preserve the old
  // room's live state and its record of a delivered live notification.
  resolvedUids["8110"] = "891";
  roomResponse["8110"] = { error: "模拟查询失败" };
  saveConfig({
    enabled: true,
    offlineNotify: true,
    rooms: [{ roomId: "8110", groupId: 9901, settings: {} }],
    runtime: { status: { "8110": { liveStatus: 1, liveNotified: true, title: "上一场" } } }
  });
  var legacy = mockNapcat(0, 0);
  assert.strictEqual((await checkLiveStatus(legacy)).errors, 1);
  assert.strictEqual(loadConfig().runtime.status["8110"].liveStatus, 1);
  assert.strictEqual(loadConfig().runtime.status.__checks["9901"].liveCheckFailed, true);
  roomResponse["8110"] = { uid: "891", roomId: "8110", liveStatus: 0, title: "已下播" };
  await checkLiveStatus(legacy);
  await checkLiveStatus(legacy);
  assert.strictEqual(legacy.liveSends().length, 1, "旧房间配置仍应收到下播通知");

  stubRoomInfo["9810"] = "918";
  roomResponse["9810"] = { uid: "918", roomId: "9810", liveStatus: 2 };
  saveConfig({ enabled: true, liveNotify: false, rooms: [
    { uid: "918", roomId: "9810", groupId: 9902, settings: {} },
    { uid: "918", groupId: 9903, settings: {} }
  ], runtime: {} });
  await checkLiveStatus(null);
  var sharedUidChecks = loadConfig().runtime.status.__checks;
  assert.strictEqual(sharedUidChecks["9902"].liveCheckFailed, false);
  assert.strictEqual(sharedUidChecks["9902"].liveStatus, 2);
  assert.strictEqual(sharedUidChecks["9903"].liveCheckFailed, true);
  assert.strictEqual(sharedUidChecks["9903"].liveStatus, undefined);

  uidResponse.set("919", { uid: "919", roomId: "9811", liveStatus: 1 });
  saveConfig({
    enabled: true, liveNotify: true,
    rooms: [{ uid: "919", groupId: 9904, settings: {} }],
    runtime: { status: { "9811": { liveStatus: 1, liveNotified: true } } }
  });
  var uidOnly = mockNapcat(0, 0);
  assert.strictEqual((await checkLiveStatus(uidOnly)).notified, 0, "补全房间号后须读到旧开播通知记录");
  assert.strictEqual(loadConfig().runtime.status["9811"], undefined, "旧房间号键应迁移到 UID");
  assert.strictEqual(loadConfig().runtime.status.__notified["919@9904"], true);

  console.log("dynamics-notifier regression tests passed");
  process.exit(0);
})().catch(function (e) {
  console.error("dynamics-notifier regression test failed:", e && e.message);
  process.exit(1);
});
