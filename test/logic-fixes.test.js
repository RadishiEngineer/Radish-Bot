"use strict";

/**
 * 逻辑修复回归测试，覆盖：
 *  1. sanitizeAiProviderConfig：不安全 baseUrl 必须真正被清空（修复前校验是死代码）；
 *  2. 粉丝里程碑发送失败后可重试（修复前上轮 lastFans 已推进，里程碑永久丢失）；
 *  3. 上舰去重键不含 num 且 V2 事件补齐 pay_info.num 兜底：
 *     同一次上舰的 USER_TOAST_MSG_V2 + GUARD_BUY 只发一条群消息；
 *  4. parseBiliLiveTime 按北京时间（UTC+8）解析，非东八区部署不再偏移；
 *  5. 盲盒内含价格缺失时不计盈亏（修复前整笔实付被记为虚构亏损）；
 *     曲线权重与盲盒个数口径一致；
 *  6. SC 按 data.id 去重：SUPER_CHAT_MESSAGE 与 _JPN 只计一次收益；
 *  7. 恢复保留期读取文件顶层 savedAt（修复前读到 state.savedAt 恒 undefined，
 *     正在直播的采集器永不过期）。
 * 注意：必须在 require src 模块之前设置数据目录隔离，并替换 bilibili 模块为桩。
 */

process.env.STREAM_ROBOT_DATA_DIR = require("fs").mkdtempSync(
  require("path").join(require("os").tmpdir(), "sr-logicfix-")
);

const assert = require("assert");
const fs = require("fs");
const EventEmitter = require("events");

// ===== 1. 不安全 AI baseUrl 必须被清空（经 loadConfig -> sanitizeAiProviderConfig） =====
const { CONFIG_PATH, loadConfig, saveConfig } = require("../src/config");
const largeConfig = loadConfig();
largeConfig.enabled = false;
largeConfig.rooms = Array.from({ length: 1200 }, (_, i) => ({
  uid: String(1000 + i), roomId: String(2000 + i), groupId: 123456789, name: "直播间".repeat(25)
}));
assert.strictEqual(saveConfig(largeConfig), true);
assert.ok(fs.statSync(CONFIG_PATH).size > 256 * 1024);
// Exercise the disk path in a fresh process, rather than reading the in-memory cache.
const reread = require("child_process").execFileSync(process.execPath, ["-e",
  "const c = require('./src/config').loadConfig(); console.log(JSON.stringify([c.enabled, c.rooms.length]));"
], { cwd: require("path").join(__dirname, ".."), encoding: "utf8" });
assert.deepStrictEqual(JSON.parse(reread), [false, 1200]);
fs.writeFileSync(CONFIG_PATH, JSON.stringify({
  enabled: true,
  rooms: [],
  aiProviderConfig: { provider: "openai", baseUrl: "http://192.168.1.5:8000/v1", apiKey: "k", token: "t" },
  runtime: {}
}), "utf-8");
var cfgUnsafe = loadConfig();
assert.strictEqual(cfgUnsafe.aiProviderConfig.baseUrl, "",
  "非回环 HTTP baseUrl 必须被清洗逻辑清空（修复前清空结果被无条件覆盖回去）");

fs.writeFileSync(CONFIG_PATH, JSON.stringify({
  enabled: true,
  rooms: [],
  aiProviderConfig: { provider: "openai", baseUrl: "https://api.example.com/v1?key=secret#frag" },
  runtime: {}
}), "utf-8");
var cfgSafe = loadConfig();
assert.strictEqual(cfgSafe.aiProviderConfig.baseUrl, "https://api.example.com/v1",
  "安全 HTTPS baseUrl 保留，但 query/hash/凭据被剥离");

// ===== bilibili 模块打桩（followers 依赖 getFollowerCount） =====
const bilibiliPath = require.resolve("../src/bilibili");
var fansValue = 0;
var bilibiliStub = {
  getFollowerCount: function () { return Promise.resolve(fansValue); },
  getBatchRoomInfo: function () { return Promise.resolve(new Map()); },
  getBatchStatusByUids: function () { return Promise.resolve(new Map()); },
  resolveUidByRoomId: function () { return Promise.resolve(null); },
  isBiliUrl: function () { return false; },
  getUserDynamics: function () { return Promise.resolve([]); }
};
require.cache[bilibiliPath] = { id: bilibiliPath, filename: bilibiliPath, loaded: true, exports: bilibiliStub };

// ===== 2. 粉丝里程碑发送失败后重试 =====
const { checkFollowers } = require("../src/followers");

var sendShouldFail = false;
var milestoneSends = [];
var followerClient = {
  sendGroupMsg: function (groupId, segments) {
    if (sendShouldFail) return Promise.reject(new Error("NapCat 不可用"));
    milestoneSends.push({ groupId: groupId, text: segments[0].data.text });
    return Promise.resolve();
  }
};
var followerConfig = {
  enabled: true,
  rooms: [{
    uid: "101", roomId: "2101", groupId: 3101, name: "主播A",
    settings: {
      followerChampagneEnabled: true,
      followerChampagneStep: 100000, // 拉高香槟阈值，隔离里程碑逻辑
      followerMilestones: [1000],
      followerMilestoneTemplate: "🎉 恭喜 {{name}} 粉丝数达到 {{milestone}}！"
    }
  }],
  runtime: {}
};
var fixedNow = new Date("2026-09-16T12:00:00+08:00"); // 周三，避开周日发送逻辑

(async function run() {
  fansValue = 900;
  await checkFollowers(followerClient, followerConfig, fixedNow); // 首次采样建基线

  sendShouldFail = true;
  fansValue = 1001; // 跨越 1000 里程碑，但发送失败
  var failRound = await checkFollowers(followerClient, followerConfig, fixedNow);
  assert.strictEqual(failRound.errors, 1, "跨越里程碑但发送失败应计入 errors");
  assert.strictEqual(milestoneSends.length, 0, "发送失败时不产生成功记录");

  sendShouldFail = false;
  await checkFollowers(followerClient, followerConfig, fixedNow);
  assert.strictEqual(milestoneSends.length, 1, "发送恢复后里程碑必须重试发送（修复前永久丢失）");
  assert.ok(milestoneSends[0].text.indexOf("1000") !== -1, "重试的里程碑数值正确");

  await checkFollowers(followerClient, followerConfig, fixedNow);
  assert.strictEqual(milestoneSends.length, 1, "已庆祝的里程碑不重复发送");
  console.log("logic-fixes: milestone retry passed");

  const settings = followerConfig.rooms[0].settings;
  settings.followerMilestones.push(1100);
  settings.followerBoardEnabled = true;
  settings.followerBoardTemplate = "周报 {{name}} {{change}}";
  followerConfig.runtime.status = { "101": { liveStatus: 0 } };
  const sunday = new Date("2026-09-20T22:00:00+08:00");
  const attempted = [];
  const busy = {
    async sendGroupMsg(groupId, segments, metadata) {
      attempted.push({ eventId: metadata.eventId, at: metadata.occurredAt, text: segments[0].data.text });
      if (attempted.length <= 2) throw Object.assign(new Error("queue full"), { code: "QQ_CAPACITY" });
    }
  };
  fansValue = 1150;
  assert.equal((await checkFollowers(busy, followerConfig, sunday)).notified, 0);
  const roomState = Object.values(followerConfig.runtime.followers.rooms)[0];
  assert.deepStrictEqual(roomState.sentMilestones, [1000]);
  assert.equal(roomState.weeklySentWeek, undefined);
  fansValue = 1200;
  assert.equal((await checkFollowers(busy, followerConfig, new Date(+sunday + 300_000))).notified, 2);
  assert.deepStrictEqual(attempted[0], attempted[2], "retry preserves milestone key, timestamp, and measurement");
  assert.deepStrictEqual(attempted[1].eventId, attempted[3].eventId);
  assert.equal(attempted[1].at, attempted[3].at);
  assert.deepStrictEqual(roomState.sentMilestones, [1000, 1100]);
  assert.equal(roomState.weeklySentWeek, "2026-09-20");

  // ===== 3. 上舰去重：V2（num 在 pay_info.num）+ GUARD_BUY（顶层 num）只发一条 =====
  const { createGuardMonitor } = require("../src/guard-monitor");
  var guardConfig = {
    rooms: [{ uid: "100", roomId: "23058", groupId: 4101, name: "主播B", settings: { guardMonitorEnabled: true } }]
  };
  var guardSends = [];
  var guardClient = { sendGroupMsg: function (gid, segs) { guardSends.push(gid); return Promise.resolve(); } };
  var hub = new EventEmitter();
  createGuardMonitor(guardClient, function () { return guardConfig; }, hub);
  var session = { actualRoomId: 23058, meta: { uid: "100", uname: "主播B" }, aliases: new Set(["23058"]) };
  var startTs = Math.floor(Date.now() / 1000) - 5;
  hub.emit("cmd", session, {
    cmd: "USER_TOAST_MSG_V2",
    data: { data: { uid: 555, guard_level: 3, start_time: startTs, sender_uinfo: { uid: 555, name: "舰长哥" }, pay_info: { num: 3 } } }
  });
  hub.emit("cmd", session, {
    cmd: "GUARD_BUY",
    data: { uid: 555, username: "舰长哥", guard_level: 3, num: 3, start_time: startTs }
  });
  await new Promise(function (r) { setTimeout(r, 20); });
  assert.strictEqual(guardSends.length, 1,
    "同一次上舰的多条事件必须去重为一条群消息（修复前去重键含 num 且 V2 缺 pay_info.num 兜底）");
  console.log("logic-fixes: guard dedup passed");

  // ===== 4. parseBiliLiveTime 按北京时间解析 =====
  const { parseBiliLiveTime } = require("../src/notifier");
  assert.strictEqual(parseBiliLiveTime("2024-01-01 20:00:00"), Date.UTC(2024, 0, 1, 12, 0, 0),
    "北京时间 20:00 = UTC 12:00（修复前按服务器本地时区解析）");
  assert.strictEqual(parseBiliLiveTime("1690000000"), 1690000000000, "纯数字按 Unix 秒兜底");
  assert.ok(isNaN(parseBiliLiveTime("not-a-time")), "无法解析的字符串返回 NaN");
  console.log("logic-fixes: parseBiliLiveTime passed");

  // ===== 5+6. 盲盒盈亏口径与 SC 去重（经 live-report 采集器） =====
  const { createLiveReportModule } = require("../src/live-report");
  var lrConfig = {
    rooms: [{ uid: "200", roomId: "2200", groupId: 4201, name: "主播C", settings: { liveReportEnabled: true } }]
  };
  var lrHub = new EventEmitter();
  var lr = createLiveReportModule({ sendGroupMsg: function () { return Promise.resolve(); } },
    function () { return lrConfig; }, lrHub);
  var lrSession = { actualRoomId: 2200, meta: { uid: "200", uname: "主播C" }, aliases: new Set(["2200"]) };
  lr.handleCmd(lrSession, { cmd: "LIVE" });
  // 盲盒缺失内含价格字段：不计盈亏（修复前整笔实付记为亏损）
  lr.handleCmd(lrSession, { cmd: "SEND_GIFT", data: { uid: 1, uname: "路人甲", giftName: "心动盲盒", giftType: 6, num: 2, price: 1000, coin_type: "gold" } });
  // 盲盒携带内含价格：计入盈亏 (3000*2 - 1000*2)/1000 = 4 元
  lr.handleCmd(lrSession, { cmd: "SEND_GIFT", data: { uid: 1, uname: "路人甲", giftName: "心动盲盒", giftType: 6, num: 2, price: 1000, coin_type: "gold", blind_box_gift_price: 3000 } });
  var recC = lr._recorders["200"];
  assert.ok(recC, "采集器应已创建");
  assert.strictEqual(recC.state.boxProfitTotal, 4, "缺失内含价格的盲盒不计盈亏，携带时正常计入");
  assert.strictEqual(recC.state.boxCount, 4, "盲盒数量按 num 累计");
  assert.strictEqual(recC.state.diagrams.box[recC.state.diagrams.box.length - 1][1], 2,
    "盲盒曲线权重应与盲盒个数口径一致（修复前按事件数计 1）");

  // SC 双事件按 id 去重
  lr.handleCmd(lrSession, { cmd: "SUPER_CHAT_MESSAGE", data: { id: 9001, uid: 2, user_info: { uid: 2, uname: "SC哥" }, price: 30, message: "加油", start_time: Math.floor(Date.now() / 1000) } });
  lr.handleCmd(lrSession, { cmd: "SUPER_CHAT_MESSAGE_JPN", data: { id: 9001, uid: 2, user_info: { uid: 2, uname: "SC哥" }, price: 30, message: "加油", start_time: Math.floor(Date.now() / 1000) } });
  assert.strictEqual(recC.state.scProfit, 30, "同一条 SC 的 MESSAGE/_JPN 双推送只计一次收益（修复前翻倍）");

  // ===== 7. 恢复保留期读取文件顶层 savedAt =====
  const { createLiveReportModule: createLR2, newRecorderState } = require("../src/live-report");
  var staleState = newRecorderState("300", 3300, "旧主播");
  staleState.live = true;      // 正在直播：endTs 为 0
  staleState.finalized = true; // 置 true，隔离"恢复补生成"路径，只验证保留期
  var savedPayload = {
    version: 1,
    savedAt: Date.now() - 3 * 24 * 60 * 60 * 1000, // 3 天前落盘
    recorders: { "300": JSON.parse(JSON.stringify(staleState)) }
  };
  var dataDir = CONFIG_PATH.replace(/config\.json$/, "");
  fs.writeFileSync(dataDir + "live-report-data.json", JSON.stringify(savedPayload), "utf-8");
  // createLiveReportModule 创建时执行 restoreFromDisk()
  var lr2 = createLR2({ sendGroupMsg: function () { return Promise.resolve(); } }, function () { return lrConfig; }, new EventEmitter());
  assert.ok(!lr2._recorders["300"],
    "超过保留期（savedAt 在文件顶层）的直播中采集器不得恢复（修复前保留期检查永不生效）");

  console.log("logic-fixes: live-report accounting passed");
  console.log("logic-fixes tests passed");
  process.exit(0);
})().catch(function (error) {
  console.error(error);
  process.exitCode = 1;
});
