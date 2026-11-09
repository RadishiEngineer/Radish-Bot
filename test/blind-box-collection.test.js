"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
process.env.STREAM_ROBOT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sr-blind-box-"));
const biliPath = require.resolve("../src/bilibili");
require.cache[biliPath] = { id: biliPath, filename: biliPath, loaded: true, exports: {
  getFollowerCount: async () => 100,
  fetchJson: async () => ({ code: 0, data: { info: { num: 20 } } })
} };
const { createLiveReportModule, buildParam } = require("../src/live-report");
const config = { rooms: [{ uid: "100", roomId: "88", groupId: 123, settings: { liveReportEnabled: true } }] };
const session = { actualRoomId: 88, meta: { uid: 100, uname: "测试主播" }, aliases: new Set(["88"]) };
const lr = createLiveReportModule({ sendGroupMsg: async () => { throw new Error("Test must not send messages"); } }, () => config);

function send(data) { lr.handleCmd(session, { cmd: "SEND_GIFT", data }); }
function v1(uid, discount, paid, num = 1) {
  return { uid, uname: "观众" + uid, giftId: 31001, giftName: "小花花", num,
    price: 9999, discount_price: discount, total_coin: paid, coin_type: "gold",
    blind_gift: { original_gift_id: 32256, original_gift_name: "心动盲盒" } };
}

function varint(value) {
  const bytes = [];
  do {
    const part = value % 128;
    value = Math.floor(value / 128);
    bytes.push(part | (value ? 128 : 0));
  } while (value);
  return Buffer.from(bytes);
}
function integer(field, value) {
  return value == null ? Buffer.alloc(0) : Buffer.concat([varint(field * 8), varint(value)]);
}
function message(field, value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([varint(field * 8 + 2), varint(bytes.length), bytes]);
}
function sendV2(uid, blindPrice, gifts, blindId = 32256) {
  const bytes = Buffer.concat([
    integer(1, uid), message(2, "新版观众" + uid),
    message(9, Buffer.concat([integer(2, blindId), message(3, "心动盲盒"), integer(6, blindPrice)])),
    ...gifts.map(gift => message(10, Buffer.concat([
      integer(1, 31001), message(2, "开出礼物"), integer(3, gift.num ?? 1),
      integer(6, gift.inner), integer(7, gift.paid), message(8, "gold")
    ])))
  ]);
  lr.handleCmd(session, { cmd: "SEND_GIFT_V2", data: { pb: bytes.toString("base64") } });
}

async function main() {
  lr.handleCmd(session, { cmd: "LIVE" });
  const rec = lr._recorders["100"];
  await rec.baselinePromise;
  const st = rec.state;
  // Wire-format V1: name belongs to the opened gift; price is deliberately different
  // from discount_price, and total_coin is the full cost of the batch.
  send(v1(1, 3000, 2000, 2));
  assert.strictEqual(st.boxCount, 2, "blind_gift must identify a box even without 盲盒 in giftName");
  assert.strictEqual(st.giftProfit, 0, "opened gifts must not enter ordinary gift revenue");
  assert.strictEqual(st.boxProfitTotal, 4, "use discount_price * num - total_coin");
  send(v1(2, 100, 1000));
  assert.strictEqual(st.boxProfitTotal, 3.1);
  send(v1(3, 1000, 1000));
  assert.deepStrictEqual(st.boxProfitDiagram, [4, 3.1, 3.1]);
  assert.strictEqual(st.boxProfitRank["3"].c, 0, "known break-even belongs in the ranking");

  // Legacy flat-field messages remain supported.
  send({ uid: 4, uname: "旧协议", giftName: "心动盲盒", num: 2, price: 1000,
    blind_box_gift_price: 2000, coin_type: "gold" });
  assert.strictEqual(st.boxProfitTotal, 5.1);
  // Monetary fields missing or malformed must not invent a loss or a profit.
  for (const [uid, inner, paid] of [[5, undefined, 1000], [6, "invalid", 1000],
    [7, 1000, undefined], [8, 1000, "invalid"], [9, -1, 1000]]) {
    send(v1(uid, inner, paid));
    assert.strictEqual(st.boxProfitRank[String(uid)], undefined);
    assert.strictEqual(st.boxProfitTotal, 5.1);
  }
  // Numeric strings are valid; explicit zero is different from unavailable data.
  send(v1(10, "0", "1000"));
  assert.strictEqual(st.boxProfitTotal, 4.1);
  send({ ...v1(11, 1000, 1000), blind_gift: null, giftName: "普通礼物", price: 500 });
  assert.strictEqual(st.giftProfit, 1, "blind_gift=null keeps ordinary gifts ordinary, valued at discount_price");
  const param = buildParam(rec, { boxRanking: 20, boxProfitRanking: 20 }, "face.png");
  assert.strictEqual(param.box_count, 12);
  assert.deepStrictEqual(param.box_profit_diagram, [4, 3.1, 3.1, 5.1, 4.1]);
  assert.strictEqual(param.box_profit, 4.1);
  assert.deepStrictEqual(param.box_profit_ranking_counts, [4, 2, 0, -0.9, -1]);
  assert.strictEqual(st.diagrams.box.reduce((sum, point) => sum + point[1], 0), st.boxCount);

  // Upstream V2 example: five boxes at 33 yuan open 35-yuan gifts (+10),
  // then five open 20-yuan gifts (-65). Both repeated items must count.
  sendV2(20, 33000, [{ num: 5, inner: 35000, paid: 165000 }, { num: 5, inner: 20000, paid: 165000 }]);
  assert.strictEqual(st.boxProfitRank["20"].c, -55);
  assert.strictEqual(st.boxProfitDiagram.at(-1), -50.9);
  // The blind price can identify and price a box without original_gift_id or total_coin.
  sendV2(21, 1000, [{ num: 2, inner: 1500 }], null);
  assert.strictEqual(st.boxProfitRank["21"].c, 1);
  sendV2(22, undefined, [{ num: 2, inner: 3000, paid: 2000 }]);
  assert.strictEqual(st.boxProfitRank["22"].c, 4, "total_coin remains a fallback for older V2 payloads");
  sendV2(23, 1000, [{ inner: 2000, paid: 999999 }]);
  assert.strictEqual(st.boxProfitRank["23"].c, 1, "blind_price is the authoritative per-box cost");
  sendV2(24, undefined, [{ inner: 3000 }]);
  sendV2(25, 1000, [{}]);
  assert.strictEqual(st.boxProfitRank["24"], undefined, "missing V2 cost must not invent a profit");
  assert.strictEqual(st.boxProfitRank["25"], undefined, "missing V2 value must not invent a loss");
  sendV2(26, 1000, [{ inner: 0 }]);
  assert.strictEqual(st.boxProfitRank["26"].c, -1, "an explicit zero opened value is valid");
  const countBeforeSilver = st.boxCount;
  send({ ...v1(27, 1000, 1000), coin_type: "silver" });
  assert.strictEqual(st.boxCount, countBeforeSilver + 1);
  assert.strictEqual(st.boxProfitRank["27"], undefined, "silver gifts must not enter yuan profit");
  assert.strictEqual(st.giftProfit, 1);
  assert.strictEqual(buildParam(rec, {}, "face.png").box_profit, -45.9);
  console.log("blind-box-collection tests passed");
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => lr.stop());
