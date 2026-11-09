"use strict";

/**
 * 集成功能单元测试：上舰监控（bili-guard-monitor 集成）与直播报告（StarBot 集成）
 * 覆盖：事件提取、模板渲染、协议打包/切包/解压、报告消息段构建、配置校验、采集器消息处理。
 * 注意：必须在 require src 模块之前设置数据目录隔离，避免测试数据写入真实 data/。
 */

process.env.STREAM_ROBOT_DATA_DIR = require("fs").mkdtempSync(
  require("path").join(require("os").tmpdir(), "sr-test-")
);

const assert = require("assert");
const zlib = require("zlib");
const { extractGuardEvent, renderGuardTemplate, GUARD_NAME } = require("../src/guard-monitor");
const { encodePacket, frames, normalizeDanmuCookie } = require("../src/danmu-ws");
const { buildLiveReportMessage, buildParam, newRecorderState, formatStamp } = require("../src/live-report");
const { sanitizeSettings, sanitizeGuardMonitorTemplate, sanitizeLiveReportTemplate, sanitizeLiveReportOptions, DEFAULT_GUARD_MONITOR_TEMPLATE, DEFAULT_LIVE_REPORT_TEMPLATE, DEFAULT_LIVE_REPORT_OPTIONS } = require("../src/config");

// ===== 上舰事件提取（与原工具行为一致） =====

// USER_TOAST_MSG（v1）
var toastV1 = {
  cmd: "USER_TOAST_MSG",
  data: { uid: 1024, username: "老板甲", guard_level: 3, num: 1, start_time: 1700000000, price: 138000 }
};
var ev1 = extractGuardEvent(toastV1);
assert.ok(ev1);
assert.strictEqual(ev1.username, "老板甲");
assert.strictEqual(ev1.guardLevel, 3);
assert.strictEqual(ev1.num, 1);
assert.strictEqual(ev1.startTime, 1700000000);

// USER_TOAST_MSG_V2（新协议，数据嵌套在 data.data）
var toastV2 = {
  cmd: "USER_TOAST_MSG_V2",
  data: {
    data: {
      guard_info: { guard_level: 2, num: 3, start_time: 1700000100 },
      sender_uinfo: { uid: 2048, name: "老板乙" }
    }
  }
};
var ev2 = extractGuardEvent(toastV2);
assert.ok(ev2);
assert.strictEqual(ev2.username, "老板乙");
assert.strictEqual(ev2.guardLevel, 2);
assert.strictEqual(ev2.num, 3);

// GUARD_BUY（旧版）
var ev3 = extractGuardEvent({ cmd: "GUARD_BUY", data: { uid: 99, username: "老板丙", guard_level: 1, num: 1, start_time: 1700000200 } });
assert.ok(ev3);
assert.strictEqual(ev3.guardLevel, 1);
assert.strictEqual(ev3.username, "老板丙");

// 非上舰消息 / 非法等级
assert.strictEqual(extractGuardEvent({ cmd: "DANMU_MSG", info: [] }), null);
assert.strictEqual(extractGuardEvent({ cmd: "USER_TOAST_MSG", data: { guard_level: 5 } }), null);
assert.strictEqual(extractGuardEvent(null), null);

// ===== 模板渲染（与原工具 render 一致） =====
assert.strictEqual(
  renderGuardTemplate("恭喜{username}在{anchor}（房间号{room}）的直播间中上{guard_short}", ev1, { uname: "星瞳", roomId: 21452505 }),
  "恭喜老板甲在星瞳（房间号21452505）的直播间中上舰"
);
assert.strictEqual(
  renderGuardTemplate(DEFAULT_GUARD_MONITOR_TEMPLATE, ev3, { uname: "阿檀", roomId: 9308312 }),
  "恭喜老板丙在阿檀（房间号9308312）的直播间中上总，谢谢老板~老板大气~"
);
assert.strictEqual(GUARD_NAME[1], "总督");
// 占位符重复出现也能全部替换
assert.strictEqual(
  renderGuardTemplate("{username} 上了 {guard}，{username} 太强了", ev1, { uname: "X", roomId: 1 }),
  "老板甲 上了 舰长，老板甲 太强了"
);

// ===== 弹幕协议：打包 -> 切包 -> 解压 回环 =====
var payload = JSON.stringify({ cmd: "USER_TOAST_MSG", data: { uid: 1, username: "回环测试", guard_level: 3, num: 1, start_time: 42 } });
var inner = encodePacket(5, 0, Buffer.from(payload, "utf8")); // 未压缩子包
var outer = encodePacket(5, 2, zlib.deflateSync(inner));      // 外层 zlib 压缩推送
var parsed = null;
for (var f of frames(outer)) {
  assert.strictEqual(f.op, 5);
  var decompressed = zlib.inflateSync(f.body);
  for (var sub of frames(decompressed)) {
    parsed = JSON.parse(sub.body.toString("utf8"));
  }
}
assert.ok(parsed);
var ev4 = extractGuardEvent(parsed);
assert.ok(ev4);
assert.strictEqual(ev4.username, "回环测试");
assert.strictEqual(ev4.guardLevel, 3);
assert.strictEqual(normalizeDanmuCookie("abc%2C123"), "SESSDATA=abc%2C123");
assert.strictEqual(normalizeDanmuCookie("SESSDATA=abc%2C123;"), "SESSDATA=abc%2C123");

// brotli 压缩同样支持
var outerBrotli = encodePacket(5, 3, zlib.brotliCompressSync(inner));
for (var fb of frames(outerBrotli)) {
  var decompressedBrotli = zlib.brotliDecompressSync(fb.body);
  var subs = Array.from(frames(decompressedBrotli));
  assert.strictEqual(subs.length, 1);
  assert.strictEqual(JSON.parse(subs[0].body.toString("utf8")).cmd, "USER_TOAST_MSG");
}

// ===== 直播报告消息段构建 =====
var base64Stub = Buffer.from("fakepng").toString("base64");
var msg = buildLiveReportMessage("【直播报告】\n{{name}}（{{roomId}}）直播了{{duration}}\n{{report:image}}", {
  name: "测试主播", roomId: 23058, duration: "1小时30分钟"
}, base64Stub);
assert.strictEqual(msg.length, 2);
assert.strictEqual(msg[0].type, "text");
assert.ok(msg[0].data.text.indexOf("测试主播（23058）直播了1小时30分钟") !== -1);
assert.ok(msg[0].data.text.indexOf("{{report:image}}") === -1);
assert.strictEqual(msg[1].type, "image");
assert.strictEqual(msg[1].data.file, "base64://" + base64Stub);

// 模板中没有图片标记时不插入图片段
var msg2 = buildLiveReportMessage("纯文本 {{name}}", { name: "甲" }, base64Stub);
assert.strictEqual(msg2.length, 1);
assert.strictEqual(msg2[0].type, "text");

// ===== 采集器状态构建 param =====
var st = newRecorderState("100", 23058, "测试主播");
st.live = true;
st.startTs = 1700000000;
st.endTs = 1700003600;
st.baseline = { fans: 1000, guard: 10, medal: -1, ts: 0 };
st.after = { fans: 1100, guard: 12, medal: -1 };
st.danmuCount = 5;
st.danmuPersons = { "1": "甲", "2": "乙" };
st.danmuRank = { "1": { n: "甲", f: "", c: 3 }, "2": { n: "乙", f: "", c: 2 } };
st.allDanmu = ["主播加油", "哈哈哈"];
st.giftProfit = 6.6;
st.giftPersons = { "3": true };
st.giftRank = { "3": { n: "丙", f: "", c: 6.6 } };
st.boxCount = 10;
st.boxPersons = { "3": true };
st.boxProfitTotal = -3.3;
st.boxRank = { "3": { n: "丙", f: "", c: 10 } };
st.boxProfitRank = { "3": { n: "丙", f: "", c: -3.3 } };
st.boxProfitDiagram = [-3.3];
st.scProfit = 30;
st.scPersons = { "4": true };
st.scRank = { "4": { n: "丁", f: "", c: 30 } };
st.guardCounts = { governor: 0, commander: 1, captain: 2 };
st.guardInfos = {
  governor: {},
  commander: { "5": { n: "戊", f: "", m: 3 } },
  captain: { "6": { n: "己", f: "", m: 1 }, "7": { n: "庚", f: "", m: 12 } }
};
st.diagrams.danmu = [[1700000060, 1], [1700000120, 1]];
st.diagrams.gift = [[1700000300, 6.6]];
st.diagrams.sc = [[1700000400, 30]];
st.diagrams.guard = [[1700000500, 1], [1700000600, 3]];
st.diagrams.box = [[1700000700, 1]];
st.faceCache = { "1": "https://i0.hdslb.com/bfs/face/1.png" };

var opts = Object.assign({}, DEFAULT_LIVE_REPORT_OPTIONS);
var recStub = { state: st };
var param = buildParam(recStub, opts, "/tmp/face.png");

assert.strictEqual(param.uname, "测试主播");
assert.strictEqual(param.room_id, 23058);
assert.strictEqual(param.start_time, formatStamp(1700000000));
assert.strictEqual(param.hour, 1);
assert.strictEqual(param.minute, 0);
assert.strictEqual(param.second, 0);
assert.strictEqual(param.fans_before, 1000);
assert.strictEqual(param.fans_after, 1100);
assert.strictEqual(param.fans_medal_before, -1);
assert.strictEqual(param.guard_before, 10);
assert.strictEqual(param.guard_after, 12);
assert.strictEqual(param.danmu_count, 5);
assert.strictEqual(param.danmu_person_count, 2);
assert.strictEqual(param.gift_profit, 6.6);
assert.strictEqual(param.gift_person_count, 1);
assert.strictEqual(param.box_profit, -3.3);
assert.strictEqual(param.sc_profit, 30);
assert.strictEqual(param.captain_count, 2);
assert.strictEqual(param.commander_count, 1);
assert.strictEqual(param.governor_count, 0);
// 排行榜等长截取
assert.strictEqual(param.danmu_ranking_faces.length, param.danmu_ranking_unames.length);
assert.strictEqual(param.danmu_ranking_faces.length, param.danmu_ranking_counts.length);
assert.deepStrictEqual(param.danmu_ranking_counts, [3, 2]);
assert.deepStrictEqual(param.gift_ranking_counts, [6.6]);
assert.deepStrictEqual(param.sc_ranking_unames, ["丁"]);
// 大航海列表按月数降序
assert.deepStrictEqual(param.captain_infos, [["/tmp/face.png", "庚", 12], ["/tmp/face.png", "己", 1]]);
assert.deepStrictEqual(param.commander_infos, [["/tmp/face.png", "戊", 3]]);
assert.deepStrictEqual(param.governor_infos, []);
assert.deepStrictEqual(param.box_profit_diagram, [-3.3]);
assert.ok(param.danmu_diagram.length === 2);
assert.ok(param.all_danmu.length === 2);
// 曲线点在直播时间段内
assert.ok(param.danmu_diagram.every(function (p) { return p[0] >= st.startTs && p[0] <= st.endTs + 120; }));

// 排行榜前 N 名截取：0 为不展示
var opts0 = Object.assign({}, DEFAULT_LIVE_REPORT_OPTIONS, { danmuRanking: 0, giftRanking: 1 });
var param0 = buildParam(recStub, opts0, "");
assert.deepStrictEqual(param0.danmu_ranking_unames, []);
assert.strictEqual(param0.gift_ranking_unames.length, 1);

// ===== 配置校验 =====
assert.strictEqual(sanitizeGuardMonitorTemplate("  自定义{username}  "), "自定义{username}");
assert.strictEqual(sanitizeGuardMonitorTemplate(""), DEFAULT_GUARD_MONITOR_TEMPLATE);
assert.strictEqual(sanitizeGuardMonitorTemplate(null), DEFAULT_GUARD_MONITOR_TEMPLATE);
assert.strictEqual(sanitizeLiveReportTemplate("我的{{report:image}}模板"), "我的{{report:image}}模板");
assert.strictEqual(sanitizeLiveReportTemplate("  "), DEFAULT_LIVE_REPORT_TEMPLATE);

var clean = sanitizeLiveReportOptions({ danmuCloud: false, danmuRanking: 5, boxRanking: 99, giftRanking: 1.5 }, null);
assert.strictEqual(clean.danmuCloud, false);
assert.strictEqual(clean.danmuRanking, 5);
assert.strictEqual(clean.boxRanking, DEFAULT_LIVE_REPORT_OPTIONS.boxRanking); // 99 越界回退
assert.strictEqual(clean.giftRanking, DEFAULT_LIVE_REPORT_OPTIONS.giftRanking); // 非整数回退
assert.strictEqual(clean.time, true); // 未提供保持默认

// 每对象设置白名单
var s = sanitizeSettings({ guardMonitorEnabled: true, guardMonitorTemplate: "老板{username}来了", liveReportEnabled: true });
assert.strictEqual(s.guardMonitorEnabled, true);
assert.strictEqual(s.guardMonitorTemplate, "老板{username}来了");
assert.strictEqual(s.liveReportEnabled, true);
assert.deepStrictEqual(sanitizeSettings({ guardMonitorEnabled: "yes" }), {});
assert.deepStrictEqual(sanitizeSettings({ liveReportEnabled: 1 }), {});

// ===== 采集器消息处理（真实载荷结构） =====
const { createLiveReportModule } = require("../src/live-report");
var lr = createLiveReportModule({ sendGroupMsg: function () { return Promise.resolve(); } }, function () {
  return { rooms: [{ uid: "100", roomId: "1", groupId: 123, settings: { liveReportEnabled: true } }] };
}, null);
var session = { actualRoomId: 7734200, meta: { uid: 100, uname: "测试主播" }, aliases: new Set(["1"]) };
var nowSec = Math.floor(Date.now() / 1000);
lr.handleCmd(session, { cmd: "LIVE" });
// 现代 DANMU_MSG：info[0][15] 为扩展 JSON 字符串（含 user.base.face）
lr.handleCmd(session, { cmd: "DANMU_MSG:4:0:2:2:2:0", info: [
  [0, "0", "0", 0, "", 0, 0, 1690000000, "", 0, 0, 0, 1, false, 0, JSON.stringify({ user: { uid: 555, base: { name: "弹幕哥", face: "https://i0.hdslb.com/bfs/face/a.png" } } }), 0, 0],
  "主播好厉害！",
  [555, "弹幕哥", "", 0, 0, 0, "", 0, 0, 0, 0, "", "", 0, ""]
]});
// 金瓜子礼物：100 瓜子 x10 = 1 元
lr.handleCmd(session, { cmd: "SEND_GIFT", data: { uid: 666, uname: "礼物姐", face: "https://i0.hdslb.com/bfs/face/b.png", giftName: "小花花", giftType: 0, num: 10, price: 100, coin_type: "gold", total_coin: 1000 } });
// 盲盒：单价 1000 x2，内含 3000 x2 -> 盈利 (6000-2000)/1000 = 4 元
lr.handleCmd(session, { cmd: "SEND_GIFT", data: { uid: 777, uname: "盲盒哥", giftName: "心动盲盒", giftType: 6, num: 2, price: 1000, coin_type: "gold", blind_box_gift_id: 32256, blind_box_gift_name: "爱心炸弹", blind_box_gift_price: 3000 } });
// 银瓜子礼物不计收益
lr.handleCmd(session, { cmd: "SEND_GIFT", data: { uid: 888, uname: "辣条哥", giftName: "辣条", num: 1, price: 100, coin_type: "silver" } });
// SC
lr.handleCmd(session, { cmd: "SUPER_CHAT_MESSAGE", data: { uid: 999, user_info: { uid: 999, uname: "SC哥", face: "https://i0.hdslb.com/bfs/face/c.png" }, price: 30, message: "加油！", start_time: nowSec } });
// 上舰（USER_TOAST_MSG v1 + sender_uinfo）
lr.handleCmd(session, { cmd: "USER_TOAST_MSG", data: { uid: 111, username: "舰长哥", guard_level: 3, num: 1, start_time: nowSec, sender_uinfo: { uid: 111, base: { name: "舰长哥", face: "https://i0.hdslb.com/bfs/face/d.png" } } } });
// 下播
lr.handleCmd(session, { cmd: "PREPARING" });

var cst = lr._recorders["100"].state;
assert.strictEqual(cst.danmuCount, 1);
assert.strictEqual(cst.giftProfit, 1);              // 仅金瓜子
assert.strictEqual(cst.boxCount, 2);
assert.strictEqual(Math.round(cst.boxProfitTotal * 100) / 100, 4);
assert.strictEqual(cst.scProfit, 30);
assert.strictEqual(cst.guardCounts.captain, 1);
assert.strictEqual(cst.live, false);                // PREPARING 已结束直播
assert.ok(cst.startTs > 0);
assert.strictEqual(cst.faceCache["555"], "https://i0.hdslb.com/bfs/face/a.png");
assert.strictEqual(cst.faceCache["666"], "https://i0.hdslb.com/bfs/face/b.png");

var cparam = buildParam({ state: cst }, { danmuRanking: 3, giftRanking: 3, boxRanking: 3, boxProfitRanking: 3, scRanking: 3 }, "");
assert.deepStrictEqual(cparam.danmu_ranking_unames, ["弹幕哥"]);
assert.deepStrictEqual(cparam.gift_ranking_counts, [1]);
assert.deepStrictEqual(cparam.sc_ranking_unames, ["SC哥"]);
assert.deepStrictEqual(cparam.captain_infos.map(function (x) { return x[1]; }), ["舰长哥"]);
assert.strictEqual(cparam.box_person_count, 1);

// 无 face 信息的排行榜使用兜底头像
var cparam2 = buildParam({ state: cst }, { danmuRanking: 3, giftRanking: 3, boxRanking: 0, boxProfitRanking: 0, scRanking: 0 }, "/fallback/face.png");
assert.ok(cparam2.danmu_ranking_faces.length >= 1);
assert.ok(cparam2.danmu_ranking_faces.every(function (f) { return f && f.length > 0; }));

// ===== 新增覆盖：大航海三路事件去重 / SEND_GIFT_V2 解码 / 隐私弹幕归并 / 会话清零 =====
const { decodeSendGiftV2 } = require("../src/live-report");

function pbVarintBytes(v) {
  var bytes = [];
  var x = v;
  do { var b = x % 128; x = Math.floor(x / 128); if (x > 0) b |= 0x80; bytes.push(b); } while (x > 0);
  return Buffer.from(bytes);
}
function pbTag(no, wt) { return pbVarintBytes(no * 8 + wt); }
function pbVInt(no, v) { return Buffer.concat([pbTag(no, 0), pbVarintBytes(v)]); }
function pbLen(no, buf) { return Buffer.concat([pbTag(no, 2), pbVarintBytes(buf.length), buf]); }
function pbS(no, s) { return pbLen(no, Buffer.from(s, "utf8")); }

var lr2 = createLiveReportModule({ sendGroupMsg: function () { return Promise.resolve(); } }, function () {
  return { rooms: [{ uid: "200", roomId: "2", groupId: 223, settings: { liveReportEnabled: true } }] };
}, null);
var session2 = { actualRoomId: 88, meta: { uid: 200, uname: "舰长主播" }, aliases: new Set(["2"]) };
var t0 = Math.floor(Date.now() / 1000);
lr2.handleCmd(session2, { cmd: "LIVE" });
var cst2 = lr2._recorders["200"].state;

// 上舰：同一次开通同时触发三条事件（相同 uid/等级/start_time），只计一次
function guardBuyData(startTime) {
  return { uid: 5, username: "舰长哥", guard_level: 3, num: 1, start_time: startTime, gift_name: "舰长" };
}
lr2.handleCmd(session2, { cmd: "GUARD_BUY", data: guardBuyData(t0) });
lr2.handleCmd(session2, { cmd: "USER_TOAST_MSG", data: guardBuyData(t0) });
lr2.handleCmd(session2, { cmd: "USER_TOAST_MSG_V2", data: { sender_uinfo: { uid: 5, base: { name: "舰长哥" } }, guard_info: { guard_level: 3, start_time: t0 }, pay_info: { num: 1 } } });
assert.strictEqual(cst2.guardCounts.captain, 1);
assert.strictEqual(cst2.guardInfos.captain["5"].m, 1);
assert.strictEqual(cst2.guardInfos.captain["5"].n, "舰长哥");
// 同一场直播内再次续费（不同 start_time）：人次 +1，月数累加
lr2.handleCmd(session2, { cmd: "GUARD_BUY", data: guardBuyData(t0 + 60) });
assert.strictEqual(cst2.guardCounts.captain, 2);
assert.strictEqual(cst2.guardInfos.captain["5"].m, 2);
// V2 独立事件：月数取 pay_info.num（12 个月提督）
lr2.handleCmd(session2, { cmd: "USER_TOAST_MSG_V2", data: { sender_uinfo: { uid: 6, base: { name: "提督姐" } }, guard_info: { guard_level: 2, start_time: t0 + 90 }, pay_info: { num: 12 } } });
assert.strictEqual(cst2.guardCounts.commander, 1);
assert.strictEqual(cst2.guardInfos.commander["6"].m, 12);

// SEND_GIFT_V2：普通礼物（gold，discount_price=100 瓜子 ×10 → 1 元）
var giftMsg = Buffer.concat([
  pbVInt(1, 666), pbS(2, "礼物姐V2"),
  pbLen(15, Buffer.concat([pbVInt(1, 666), pbLen(2, pbS(1, "礼物姐V2"))])),
  pbLen(10, Buffer.concat([pbVInt(1, 10003), pbS(2, "小花花"), pbVInt(3, 10), pbVInt(6, 100), pbVInt(7, 1000), pbS(8, "gold")]))
]);
assert.ok(decodeSendGiftV2(giftMsg.toString("base64")));
lr2.handleCmd(session2, { cmd: "SEND_GIFT_V2", data: { data: { pb: giftMsg.toString("base64") } } });
assert.strictEqual(cst2.giftProfit, 1);
assert.strictEqual(cst2.giftPersons["666"], true);
assert.strictEqual(cst2.giftDiagnostics.receivedV2, 1);
assert.strictEqual(cst2.giftDiagnostics.counted, 1);

// 一条 V2 消息中的多个礼物都要计入，不能只读取 repeated 字段的首项
var batchMsg = Buffer.concat([
  pbVInt(1, 666),
  pbLen(10, Buffer.concat([pbVInt(1, 10003), pbS(2, "小花花"), pbVInt(3, 1), pbVInt(7, 100), pbS(8, "gold")])),
  pbLen(10, Buffer.concat([pbVInt(1, 10004), pbS(2, "小星星"), pbVInt(3, 2), pbVInt(7, 200), pbS(8, "gold")]))
]);
assert.strictEqual(decodeSendGiftV2(batchMsg.toString("base64")).gifts.length, 2);
lr2.handleCmd(session2, { cmd: "SEND_GIFT_V2", data: { pb: batchMsg.toString("base64") } });
assert.strictEqual(cst2.giftProfit, 1.3);
assert.strictEqual(cst2.giftDiagnostics.counted, 3);

lr2.handleCmd(session2, { cmd: "SEND_GIFT_V2", data: { pb: "broken" } });
assert.strictEqual(cst2.giftDiagnostics.invalidV2, 1);
lr2.handleCmd(session2, { cmd: "SEND_GIFT", data: { uid: 666, giftName: "无价格礼物", num: 1, coin_type: "gold" } });
assert.strictEqual(cst2.giftDiagnostics.missingPrice, 1);
lr2.handleCmd(session2, { cmd: "SEND_GIFT", data: { uid: 666, giftName: "未知币种礼物", num: 1, price: 100 } });
assert.strictEqual(cst2.giftDiagnostics.unknownCoin, 1);
assert.strictEqual(lr2.status().recorders.find(function (r) { return r.uid === "200"; }).giftDiagnostics.invalidV2, 1);

// SEND_GIFT_V2：盲盒（实付 total_coin=2000 瓜子，内含 discount_price=3000 瓜子 ×2 → 盈利 4 元）
var blindMsg = Buffer.concat([
  pbVInt(1, 777), pbS(2, "盲盒哥V2"),
  pbLen(9, Buffer.concat([pbVInt(2, 32256), pbS(3, "心动盲盒"), pbVInt(6, 1000)])),
  pbLen(10, Buffer.concat([pbVInt(1, 32256), pbS(2, "心动盲盒"), pbVInt(3, 2), pbVInt(6, 3000), pbVInt(7, 2000), pbS(8, "gold")]))
]);
lr2.handleCmd(session2, { cmd: "SEND_GIFT_V2", data: { data: { pb: blindMsg.toString("base64") } } });
assert.strictEqual(cst2.boxCount, 2);
assert.strictEqual(Math.round(cst2.boxProfitTotal * 100) / 100, 4);
// 银瓜子礼物不计收益
var silverMsg = Buffer.concat([
  pbVInt(1, 888),
  pbLen(10, Buffer.concat([pbVInt(1, 31001), pbS(2, "辣条"), pbVInt(3, 1), pbVInt(6, 100), pbVInt(7, 100), pbS(8, "silver")]))
]);
lr2.handleCmd(session2, { cmd: "SEND_GIFT_V2", data: { data: { pb: silverMsg.toString("base64") } } });
assert.strictEqual(cst2.giftProfit, 1.3);
assert.strictEqual(cst2.giftDiagnostics.silver, 1);

// 访客连接可能隐藏 UID；礼物金额仍应累计，人数和排行不能编造匿名身份
var anonymousMsg = Buffer.concat([
  pbVInt(1, 0),
  pbLen(10, Buffer.concat([pbVInt(1, 10003), pbS(2, "小花花"), pbVInt(3, 1), pbVInt(7, 100), pbS(8, "gold")]))
]);
lr2.handleCmd(session2, { cmd: "SEND_GIFT_V2", data: { pb: anonymousMsg.toString("base64") } });
assert.strictEqual(Math.round(cst2.giftProfit * 100) / 100, 1.4);
assert.strictEqual(cst2.giftDiagnostics.missingUid, 1);
assert.strictEqual(Object.keys(cst2.giftPersons).length, 1);

// 隐私弹幕（uid=0 且带 user_hash）：先按 hash 聚合，识别身份后并入真实 uid
function danmuWithHash(hash, uid, name, text) {
  var extraObj = { extra: JSON.stringify({ user_hash: hash }), user: { uid: uid, base: { name: name } } };
  return { cmd: "DANMU_MSG", info: [
    [0, "0", "0", 0, "", 0, 0, 0, "", 0, 0, 0, 1, false, 0, JSON.stringify(extraObj), 0, 0],
    text || "弹幕", [uid, name, "", 0, 0, 0, "", 0, 0, 0, 0, "", "", 0, ""]
  ]};
}
lr2.handleCmd(session2, danmuWithHash("900", 0, "天***"));
lr2.handleCmd(session2, danmuWithHash("900", 0, "天***"));
lr2.handleCmd(session2, danmuWithHash("901", 0, "好***"));
assert.strictEqual(cst2.hashRank["900"].c, 2);
assert.strictEqual(cst2.hashRank["901"].c, 1);
assert.strictEqual(cst2.danmuMissingUidCount, 3);
lr2.handleCmd(session2, danmuWithHash("900", 42, "真名哥", "真名弹幕"));
assert.strictEqual(cst2.danmuRank["42"].c, 3);        // 1 条实名 + 2 条此前匿名的
assert.strictEqual(cst2.hashRank["900"], undefined);  // 已归并
assert.strictEqual(cst2.hashRank["901"].c, 1);        // 未识别的保留
// 排行并入未识别 hash（显示打码昵称），弹幕人数包含未识别观众
var p2 = buildParam({ state: cst2 }, { danmuRanking: 10 }, "/f.png");
var idx901 = p2.danmu_ranking_unames.indexOf("好***");
assert.ok(idx901 !== -1);
assert.strictEqual(p2.danmu_ranking_counts[idx901], 1);
assert.strictEqual(p2.danmu_person_count, 2);         // uid 42 + 未识别 hash 901

// 会话清零：上一场收尾已结束但数据未清理（如收尾失败）→ 新一场 LIVE 清零，防止数据串场
lr2.handleCmd(session2, { cmd: "PREPARING" });
cst2.finalized = true;
lr2.handleCmd(session2, { cmd: "LIVE" });
assert.strictEqual(cst2.live, true);
assert.strictEqual(cst2.danmuCount, 0);
assert.strictEqual(cst2.guardCounts.captain, 0);
assert.strictEqual(cst2.giftProfit, 0);
assert.strictEqual(cst2.boxCount, 0);
assert.strictEqual(Object.keys(cst2.hashRank).length, 0);

// 快速重开（缓冲期内重新开播，finalized 仍为 false）：保留累计数据与原开始时间
lr2.handleCmd(session2, danmuWithHash("901", 0, "好***"));
assert.strictEqual(cst2.danmuCount, 1);
lr2.handleCmd(session2, { cmd: "PREPARING" });
var keepStart = cst2.startTs;
lr2.handleCmd(session2, { cmd: "LIVE" });
assert.strictEqual(cst2.danmuCount, 1);
assert.strictEqual(cst2.startTs, keepStart);
lr2.stop();

// 停止模块定时器（finalize 延时生成），确保测试进程立即退出且不再写文件
lr.stop();

console.log("integration-features tests passed");
