"use strict";

/**
 * 修复回归测试，覆盖：
 *  1. loadConfig 保留 runtime.dynamic（动态去重记录跨重启存活，不再重复转发）；
 *  2. 动态/投稿发送失败不计入去重：全部群失败 -> 下一轮重试；至少一群成功 -> 去重；
 *     手动转发失败返回 ok:false 且不写去重记录；
 *  3. 直播报告收尾快照失败（-1）时回退开播基线（fans/guard/medal 的 after 字段）；
 *  4. NapCat 响应按 UTF-8 解码：多字节字符跨 TCP 包不再变成替换符；
 *  5. 弹幕 WebSocket 重连退避：稳定连接（> STABLE_CONNECTION_MS）后断开重置为 2s；
 *  6. 批量查询限流重试：rate-limit 错误递增退避重试，其它错误立即抛出。
 * 注意：必须在 require src 模块之前设置数据目录隔离，并替换 bilibili 模块为桩。
 */

process.env.STREAM_ROBOT_DATA_DIR = require("fs").mkdtempSync(
  require("path").join(require("os").tmpdir(), "sr-fixreg-")
);

const assert = require("assert");
const fs = require("fs");
const realDateNow = Date.now;

// ===== 1. runtime.dynamic 跨"重启"存活（config 模块重载模拟进程重启） =====
const { CONFIG_PATH } = require("../src/config");
fs.writeFileSync(CONFIG_PATH, JSON.stringify({
  rooms: [],
  runtime: {
    status: { "1": { liveStatus: 1 } },
    dynamic: { "7": ["d1", "d2"] }
  }
}), "utf-8");

const configA = require("../src/config");
var cfgA = configA.loadConfig();
// loadConfig 的 runtime 经过无原型清洗（防原型污染），用 JSON 归一化后比较结构
assert.strictEqual(JSON.stringify(cfgA.runtime.dynamic), JSON.stringify({ "7": ["d1", "d2"] }),
  "磁盘上的去重记录必须被 loadConfig 读回");
cfgA.runtime.dynamic["7"].push("d3");
configA.saveConfig(cfgA);

// 模拟进程重启：丢弃 config 模块缓存后重新加载（后续模块拿到的都是重载后的实例）
delete require.cache[require.resolve("../src/config")];
const config = require("../src/config");
var cfgReloaded = config.loadConfig();
assert.deepStrictEqual(cfgReloaded.runtime.dynamic["7"], ["d1", "d2", "d3"],
  "重启后去重记录必须仍在（修复前 loadConfig 会丢弃 runtime.dynamic）");

// ===== bilibili 模块打桩（替换网络函数，保留真实模块引用用于限流重试测试） =====
const bilibiliPath = require.resolve("../src/bilibili");
const realBilibili = require("../src/bilibili");
var dynsByUid = {};
var bilibiliStub = Object.create(realBilibili);
bilibiliStub.getUserDynamics = function (uid) {
  return Promise.resolve(dynsByUid[String(uid)] || []);
};
bilibiliStub.resolveUidByRoomId = function () { return Promise.resolve(null); };
require.cache[bilibiliPath] = { id: bilibiliPath, filename: bilibiliPath, loaded: true, exports: bilibiliStub };

const { createDynamicsMonitor } = require("../src/dynamics");
const { buildParam, newRecorderState } = require("../src/live-report");
const { NapCatClient } = require("../src/napcat");
const { DanmuSession } = require("../src/danmu-ws");
const http = require("http");

var nowSec = Math.floor(realDateNow() / 1000);

function readConfigFromDisk() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8"));
}

(async function run() {
  // ===== 2a. 动态发送全部失败：不计入去重，恢复后下轮重试 =====
  dynsByUid["77"] = [{ id: "7001", type: "DYNAMIC_TYPE_WORD", text: "失败重试动态", pic: "", ts: nowSec - 60 }];
  config.saveConfig({
    enabled: true,
    dynamicCookie: "SESSDATA=test",
    rooms: [{ uid: "77", roomId: "7077", groupId: 7007, name: "主播", settings: { dynamicNotify: true } }],
    runtime: {}
  });
  var failingClient = { sendGroupMsg: function () { return Promise.reject(new Error("napcat down")); } };
  var mFail = createDynamicsMonitor(failingClient, config.loadConfig);
  var rFail = await mFail.checkAndForward();
  assert.strictEqual(rFail.forwarded, 0, "发送失败不得计为已转发");
  assert.strictEqual(rFail.errors, 1, "发送失败应计入 errors");
  var diskAfterFail = readConfigFromDisk();
  assert.ok(!diskAfterFail.runtime.dynamic || !diskAfterFail.runtime.dynamic["77"] ||
    diskAfterFail.runtime.dynamic["77"].indexOf("7001") === -1,
    "全部发送失败时不得写入去重记录（否则该动态永久丢失）");

  var okClient = { sends: 0, sendGroupMsg: function () { this.sends++; return Promise.resolve(); } };
  var mOk = createDynamicsMonitor(okClient, config.loadConfig);
  var rOk = await mOk.checkAndForward();
  assert.strictEqual(rOk.forwarded, 1, "恢复后同一动态应被转发（通知不丢失）");
  var rOk2 = await mOk.checkAndForward();
  assert.strictEqual(rOk2.forwarded, 0, "成功转发后第二轮不得重复");
  assert.ok(readConfigFromDisk().runtime.dynamic["77"].indexOf("7001") !== -1, "成功后去重记录落盘");

  // ===== 2b. 部分失败（两群一群失败）：至少一群成功即去重，避免永久成功群被反复打扰 =====
  dynsByUid["78"] = [{ id: "7002", type: "DYNAMIC_TYPE_WORD", text: "部分失败动态", pic: "", ts: nowSec - 60 }];
  config.saveConfig({
    enabled: true,
    dynamicCookie: "SESSDATA=test",
    rooms: [
      { uid: "78", roomId: "7078", groupId: 7801, name: "主播P", settings: { dynamicNotify: true } },
      { uid: "78", roomId: "7078", groupId: 7802, name: "主播P", settings: { dynamicNotify: true } }
    ],
    runtime: {}
  });
  var halfClient = {
    sendGroupMsg: function (gid) {
      return gid === 7801 ? Promise.reject(new Error("群不可用")) : Promise.resolve();
    }
  };
  var mHalf = createDynamicsMonitor(halfClient, config.loadConfig);
  var rHalf = await mHalf.checkAndForward();
  assert.strictEqual(rHalf.forwarded, 1, "仅成功的群计为已转发");
  assert.strictEqual(rHalf.errors, 1, "失败的群计入 errors");
  assert.ok(readConfigFromDisk().runtime.dynamic["78"].indexOf("7002") !== -1,
    "部分成功时应去重（避免永久失败群拖累已成功群反复收到重复消息）");

  // ===== 2c. 手动转发失败：返回 ok:false 且不写去重记录 =====
  dynsByUid["79"] = [{ id: "7003", type: "DYNAMIC_TYPE_WORD", text: "手动转发动态", pic: "", ts: nowSec - 60 }];
  config.saveConfig({
    enabled: true,
    dynamicCookie: "SESSDATA=test",
    rooms: [{ uid: "79", roomId: "7079", groupId: 7809, name: "主播M", settings: { dynamicNotify: true } }],
    runtime: {}
  });
  var rManFail = await mFail.forwardLatestForRoom({ uid: "79", groupId: 7809 });
  assert.strictEqual(rManFail.ok, false, "手动转发失败必须返回 ok:false");
  assert.ok(((readConfigFromDisk().runtime.dynamic || {})["79"] || []).indexOf("7003") === -1,
    "手动转发失败不得写去重记录");
  var rManOk = await mOk.forwardLatestForRoom({ uid: "79", groupId: 7809 });
  assert.strictEqual(rManOk.ok, true, "手动转发成功返回 ok:true");
  // 手动转发只发了一个群，不得写入按 UID 的全局去重集合（否则同主播的其它
  // 监听群会被自动轮询跳过、永远收不到该动态）；应写入按群标记
  assert.ok(((readConfigFromDisk().runtime.dynamic || {})["79"] || []).indexOf("7003") === -1,
    "手动转发成功不得写入全局去重集合（其它群仍需自动转发该动态）");
  var manualMarkers = ((readConfigFromDisk().runtime.dynamicManual || {})["79"]) || [];
  assert.ok(manualMarkers.some(function (m) { return m && String(m.id) === "7003" && String(m.gid) === "7809"; }),
    "手动转发成功后应写入按群去重标记（dynamicManual）");
  // 自动轮询遇到已被该群手动收到的动态：跳过该群，且整条动态标记为已处理
  config.saveConfig({
    enabled: true,
    dynamicCookie: "SESSDATA=test",
    rooms: [{ uid: "79", roomId: "7079", groupId: 7809, name: "主播M", settings: { dynamicNotify: true } }],
    runtime: { dynamic: {}, dynamicManual: { "79": manualMarkers } }
  });
  var rAutoAfterManual = await mOk.checkAndForward();
  assert.strictEqual(rAutoAfterManual.forwarded, 0, "该群已手动收到时自动轮询不得重复转发");
  assert.ok(readConfigFromDisk().runtime.dynamic["79"].indexOf("7003") !== -1,
    "所有目标群均已收到后动态应计入全局去重，后续轮次直接跳过");

  // ===== 3. 直播报告：收尾快照失败保留未知，不能伪造持平 =====
  var st = newRecorderState("300", 1, "基线回退测试");
  st.startTs = nowSec - 3600;
  st.endTs = nowSec;
  st.baseline = { fans: 1000, guard: 10, medal: 5, ts: 0 };
  var rankOpts = { danmuRanking: 0, boxRanking: 0, boxProfitRanking: 0, giftRanking: 0, scRanking: 0 };
  st.after = { fans: -1, guard: -1, medal: -1, ts: 0 };
  var pBack = buildParam({ state: st }, rankOpts, "");
  assert.strictEqual(pBack.fans_after, -1, "收尾粉丝数失败应保留未知");
  assert.strictEqual(pBack.guard_after, -1, "收尾大航海数失败应保留未知");
  assert.strictEqual(pBack.fans_medal_after, -1, "收尾勋章数失败应保留未知");
  assert.strictEqual(pBack.fans_before, 1000);
  st.after = { fans: 1200, guard: -1, medal: -1, ts: 0 };
  var pMix = buildParam({ state: st }, rankOpts, "");
  assert.strictEqual(pMix.fans_after, 1200, "收尾数据有效时不回退");
  assert.strictEqual(pMix.guard_after, -1, "仅失败的字段保持未知");
  st.baseline = { fans: -1, guard: -1, medal: -1, ts: 0 };
  st.after = { fans: -1, guard: -1, medal: -1, ts: 0 };
  var pNone = buildParam({ state: st }, rankOpts, "");
  assert.strictEqual(pNone.fans_after, -1, "基线与收尾均失败时保持 -1（显示 ?）");

  // ===== 4. NapCat 响应多字节字符跨包解码 =====
  await new Promise(function (resolve, reject) {
    var body = JSON.stringify({ retcode: 0, status: "ok", data: { words: "开播提醒啦" } });
    var buf = Buffer.from(body, "utf8");
    // 在"开"字的 3 字节序列中间切开，模拟 TCP 分包
    var splitAt = buf.indexOf(Buffer.from("开", "utf8")) + 1;
    var server = http.createServer(function (req, res) {
      res.setHeader("Content-Type", "application/json");
      res.write(buf.subarray(0, splitAt));
      setTimeout(function () {
        res.write(buf.subarray(splitAt));
        res.end();
      }, 30);
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", function () {
      var port = server.address().port;
      var client = new NapCatClient({ baseUrl: "http://127.0.0.1:" + port, token: "" });
      client.getLoginInfo().then(function (data) {
        try {
          assert.strictEqual(data.words, "开播提醒啦", "跨包多字节字符必须完整解码");
          server.close(resolve);
        } catch (e) { server.close(function () { reject(e); }); }
      }).catch(function (e) { server.close(function () { reject(e); }); });
    });
  });

  // ===== 5. 弹幕重连退避：稳定连接后断开重置为 2s =====
  await new Promise(function (resolve) {
    var session = new DanmuSession(42, { uid: 1, uname: "退避测试" }, {});
    var connectCalls = [];
    var connectRealAt = [];
    var fakeNow = realDateNow();
    Date.now = function () { return fakeNow; };
    session._connectOnce = function () {
      connectCalls.push(connectCalls.length + 1);
      connectRealAt.push(realDateNow());
      // 第 1 次连接存活 1 秒（短命 -> 退避翻倍），第 2 次存活 200 秒（稳定 -> 应重置）
      fakeNow += (connectCalls.length === 1) ? 1000 : 200000;
      return new Promise(function (_resolve, reject) {
        setTimeout(function () { reject(new Error("模拟断开")); }, 10);
      });
    };
    session.start();
    var waitTimer = setInterval(function () {
      if (connectCalls.length >= 3) {
        clearInterval(waitTimer);
        Date.now = realDateNow;
        session.stop();
        var gap1 = connectRealAt[1] - connectRealAt[0]; // 短命失败后应等待 ~4s（2*2）
        var gap2 = connectRealAt[2] - connectRealAt[1]; // 稳定连接断开后应重置为 ~2s（修复前 8s）
        try {
          assert.ok(gap1 > 3000 && gap1 < 5500, "短命连接失败后退避应翻倍到 4s，实际 " + gap1 + "ms");
          assert.ok(gap2 > 1500 && gap2 < 3500, "稳定连接后断开应重置退避为 2s，实际 " + gap2 + "ms");
          resolve();
        } catch (e) { resolve(e); }
      }
    }, 50);
  }).then(function (err) { if (err) throw err; });

  // ===== 6. 批量查询限流重试 =====
  var attempts = 0;
  var rateT0 = realDateNow();
  var val = await realBilibili.retryOnRateLimit(function () {
    attempts++;
    if (attempts < 4) throw new Error("请求过于频繁");
    return "done";
  }, 10);
  assert.strictEqual(val, "done");
  assert.strictEqual(attempts, 4);
  assert.ok(realDateNow() - rateT0 >= 580, "限流重试应有递增退避（100+200+300ms）");
  var threwOther = false;
  try {
    await realBilibili.retryOnRateLimit(function () { throw new Error("JSON 解析失败"); }, 5);
  } catch (e) {
    threwOther = e.message === "JSON 解析失败";
  }
  assert.ok(threwOther, "非限流错误必须立即抛出，不得重试");

  console.log("fix-regression tests passed");
  process.exit(0);
})().catch(function (e) {
  console.error("fix-regression test failed:", e && e.message);
  process.exit(1);
});
