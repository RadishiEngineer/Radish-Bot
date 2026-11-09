"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
process.env.STREAM_ROBOT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sr-collection-"));
const biliPath = require.resolve("../src/bilibili");
require.cache[biliPath] = { id: biliPath, filename: biliPath, loaded: true, exports: {
  getFollowerCount: async () => 100,
  fetchJson: async () => ({ code: 0, data: { info: { num: 20 } } })
} };
const { createLiveReportModule, buildParam, formatStamp } = require("../src/live-report");
const config = { rooms: [{ uid: "100", roomId: "88", groupId: 123, settings: { liveReportEnabled: true } }] };
const session = { actualRoomId: 88, meta: { uid: 100, uname: "测试主播" }, aliases: new Set(["88"]) };
const modules = [];
const realNow = Date.now;
const start = 1791972000;
let now = start + 100;
Date.now = () => now * 1000;
function create() {
  fs.rmSync(path.join(process.env.STREAM_ROBOT_DATA_DIR, "live-report-data.json"), { force: true });
  const lr = createLiveReportModule({ sendGroupMsg: async () => { throw Error("Unexpected send"); } }, () => config);
  lr.handleCmd(session, { cmd: "LIVE" });
  lr._recorders["100"].state.startTs = start;
  modules.push(lr);
  return lr;
}
function varint(v) {
  const out = [];
  do { const b = v % 128; v = Math.floor(v / 128); out.push(b | (v ? 128 : 0)); } while (v);
  return Buffer.from(out);
}
function int(f, v) { return v == null ? Buffer.alloc(0) : Buffer.concat([varint(f * 8), varint(v)]); }
function msg(f, v) {
  const b = Buffer.isBuffer(v) ? v : Buffer.from(v);
  return Buffer.concat([varint(f * 8 + 2), varint(b.length), b]);
}
function v2(lr, gifts) {
  const bytes = Buffer.concat([int(1, 1), msg(2, "观众"), ...gifts.map(g => msg(10, Buffer.concat([
    int(1, 99), msg(2, "薯条"), int(3, g.num ?? 1), int(5, g.price),
    int(6, g.discount_price), int(7, g.total_coin), msg(8, "gold"), int(10, g.timestamp)
  ])))]);
  lr.handleCmd(session, { cmd: "SEND_GIFT_V2", data: { pb: bytes.toString("base64") } });
}
function v1(lr, g) { lr.handleCmd(session, { cmd: "SEND_GIFT", data: { uid: 1, giftId: 99, giftName: "薯条", num: 1, coin_type: "gold", ...g } }); }
function danmu(lr, text, ts, id, uid = 1, hash = "same-viewer") {
  const info = [[], text, [uid, uid ? "真实昵称" : "真***"]];
  info[0][4] = ts;
  info[0][15] = JSON.stringify({ extra: JSON.stringify({ user_hash: hash, id_str: id }) });
  lr.handleCmd(session, { cmd: "DANMU_MSG", info });
}
async function main() {
  assert.strictEqual(formatStamp(Date.UTC(2026, 9, 14, 10, 0, 54) / 1000), "10/14 18:00:54");
  const a = create(), b = create();
  const cases = [
    { num: 2, price: 999, discount_price: 100, total_coin: 200 },
    { num: 198, price: 100, total_coin: 19800 },
    { num: 3, price: 100 },
    { price: 1000, discount_price: 0, total_coin: 0 },
    { price: 1000, discount_price: 100, total_coin: 0 },
    {}
  ];
  for (const g of cases) { v1(a, g); v2(b, [g]); }
  assert.strictEqual(a._recorders["100"].state.giftProfit, 20.3);
  assert.strictEqual(b._recorders["100"].state.giftProfit, 20.3);
  assert.strictEqual(a.status().recorders[0].giftDiagnostics.zeroValue, 2);
  assert.strictEqual(a.status().recorders[0].giftDiagnostics.counted, 3);
  assert.strictEqual(b.status().recorders[0].giftDiagnostics.counted, 3);
  assert.notStrictEqual(a._recorders["100"].state.giftDiagnostics, b._recorders["100"].state.giftDiagnostics);
  assert.strictEqual(b.status().recorders[0].giftDiagnostics.missingPrice, 1);
  assert.strictEqual(a._recorders["100"].state.diagrams.gift.reduce((s, p) => s + p[1], 0), 20.3);
  const c = create(), st = c._recorders["100"].state;
  // Reproduce the reported 1.70 -> 21.50 difference with the 198-item batch.
  v1(c, { price: 100, num: 7 }); v2(c, [{ discount_price: 1000 }]);
  assert.strictEqual(st.giftProfit, 1.7);
  v2(c, [{ discount_price: 100, num: 198 }]);
  assert.strictEqual(st.giftProfit, 21.5);
  v1(c, { price: 100, num: 0 }); v1(c, { price: 100, num: -1 });
  assert.strictEqual(st.giftDiagnostics.invalidQuantity, 2);
  const purchase = { price: 100, tid: "purchase-1", timestamp: now };
  v1(c, purchase); v1(c, purchase);
  assert.strictEqual(st.giftDiagnostics.duplicate, 1);
  // No stable ID: two equal real sends in the same second must both count.
  v1(c, { price: 100 }); v1(c, { price: 100 });
  assert.strictEqual(Math.round(st.giftProfit * 100), 2180);
  danmu(c, "同一消息", now * 1000, "dm-1", 0);
  danmu(c, "同一消息", now * 1000, "dm-1", 0);
  danmu(c, "同一消息", now, "dm-2", 1);
  danmu(c, "相同文本真实再发", now, undefined, 1);
  danmu(c, "相同文本真实再发", now, undefined, 1);
  assert.strictEqual(st.danmuCount, 4);
  assert.strictEqual(st.danmuDuplicateCount, 1);
  const param = buildParam(c._recorders["100"], { danmuRanking: 5 }, "");
  assert.strictEqual(param.danmu_person_count, 1);
  assert.deepStrictEqual(param.danmu_ranking_counts, [4]);
  assert.strictEqual(st.diagrams.danmu[0][0], now);
  danmu(c, "上场消息", start - 1, "old");
  assert.strictEqual(st.danmuCount, 4);
  st.live = false; st.endTs = now; now += 10;
  danmu(c, "补推", st.endTs, "late");
  danmu(c, "下播聊天", now, "after");
  danmu(c, "无时间下播聊天", undefined, "unknown");
  assert.strictEqual(st.danmuCount, 5);
  v2(c, [{ discount_price: 100, timestamp: st.endTs }, { discount_price: 100, timestamp: now }]);
  v1(c, { price: 100 }); // Unknown-time paid tail events are assigned to the end boundary.
  assert.strictEqual(st.diagrams.gift.at(-1)[0], st.endTs);
  const tail = buildParam(c._recorders["100"], { danmuRanking: 5 }, "");
  assert.strictEqual(tail.danmu_diagram.length, tail.danmu_count);
  assert.strictEqual(Math.round(tail.gift_diagram.reduce((s, p) => s + p[1], 0) * 100), Math.round(tail.gift_profit * 100));
  now = st.endTs + 91;
  v1(c, { price: 100 });
  assert.strictEqual(Math.round(st.giftProfit * 100), 2200);
  await Promise.all(modules.map(lr => lr._recorders["100"].baselinePromise));
  console.log("live-report-collection tests passed");
}
main().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => {
  for (const lr of modules) lr.stop();
  Date.now = realNow;
});
