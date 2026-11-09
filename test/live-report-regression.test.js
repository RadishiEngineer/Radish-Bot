"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
process.env.STREAM_ROBOT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sr-report-regression-"));

let guardCount = 28;
let guardRequests = 0;
let followerRequest = () => Promise.resolve(100);
let guardRequest = () => Promise.resolve({ code: 0, data: { info: { num: guardCount } } });
const biliPath = require.resolve("../src/bilibili");
require.cache[biliPath] = { id: biliPath, filename: biliPath, loaded: true, exports: {
  getFollowerCount: () => followerRequest(),
  fetchJson: () => { guardRequests++; return guardRequest(); }
} };
const rendered = [], sent = [];
const generatorPath = require.resolve("../src/report-generator");
require.cache[generatorPath] = { id: generatorPath, filename: generatorPath, loaded: true, exports: {
  getResourceDir: async () => path.resolve(__dirname, "../resources/starbot"),
  generateLiveReport: async param => { rendered.push(param); return "test-image"; }
} };
const { createLiveReportModule } = require("../src/live-report");
const config = { rooms: [{ uid: "100", roomId: "88", groupId: 123, settings: { liveReportEnabled: true } }] };
const session = { actualRoomId: 88, meta: { uid: 100, uname: "测试主播" }, aliases: new Set(["88"]) };
const dataPath = path.join(process.env.STREAM_ROBOT_DATA_DIR, "live-report-data.json");
const modules = [];
function create(clearDisk = true) {
  if (clearDisk && fs.existsSync(dataPath)) fs.unlinkSync(dataPath);
  const lr = createLiveReportModule({ sendGroupMsg: async (...args) => sent.push(args) }, () => config);
  modules.push(lr);
  return lr;
}
function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}
function live(lr) { lr.handleCmd(session, { cmd: "LIVE" }); return lr._recorders["100"]; }
function end(lr) { lr.handleCmd(session, { cmd: "PREPARING" }); }

async function main() {
  const lr = create(), rec = live(lr);
  await rec.baselinePromise;
  assert.strictEqual(rec.state.baseline.guard, 28);
  guardCount = 30;
  for (const uid of [101, 102]) lr.handleCmd(session, { cmd: "GUARD_BUY", data: {
    uid, username: "舰长" + uid, guard_level: 3, num: 1, start_time: rec.state.startTs
  } });
  const preview = await lr.preview("100");
  assert.strictEqual(preview.param.guard_before, 28);
  assert.strictEqual(preview.param.guard_after, 30);
  assert.strictEqual(preview.param.captain_count, 2);
  assert.strictEqual(rec.state.after, null, "预览不能改写正式收尾快照");
  assert.strictEqual(rec.state.live, true);

  const requestsBeforeReconnect = guardRequests;
  end(lr); live(lr);
  assert.strictEqual(guardRequests, requestsBeforeReconnect, "快速重开不能重新查询基线");
  assert.strictEqual(rec.state.baseline.guard, 28);
  assert.strictEqual((await lr.preview("100")).param.guard_after, 30);
  // 续费是一笔开通事件，不代表大航海总人数增加。
  lr.handleCmd(session, { cmd: "GUARD_BUY", data: {
    uid: 101, username: "续费舰长", guard_level: 3, num: 12, start_time: rec.state.startTs + 60
  } });
  assert.strictEqual((await lr.preview("100")).param.guard_after, 30);

  // 捕获缓冲期回调，验证真实收尾链路，不等待 90 秒、不发送外部消息。
  const realSetTimeout = global.setTimeout;
  let finalize;
  try {
    global.setTimeout = fn => { finalize = fn; return { unref() {} }; };
    end(lr);
  } finally { global.setTimeout = realSetTimeout; }
  finalize();
  for (let i = 0; i < 20 && sent.length === 0; i++) await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(rendered.at(-1).guard_before, 28);
  assert.strictEqual(rendered.at(-1).guard_after, 30);
  lr.stop();

  // 粉丝接口未完成时，大航海请求也应立即发起。
  const followers = deferred(), guards = deferred();
  followerRequest = () => followers.promise;
  guardRequest = () => guards.promise;
  const pendingLr = create(), requestsBefore = guardRequests, pendingRec = live(pendingLr);
  assert.strictEqual(guardRequests, requestsBefore + 1);
  const baselinePromise = pendingRec.baselinePromise;
  end(pendingLr); live(pendingLr);
  assert.strictEqual(pendingRec.baselinePromise, baselinePromise);
  assert.strictEqual(guardRequests, requestsBefore + 1);
  guards.resolve({ code: 0, data: { info: { num: 28 } } }); followers.resolve(100);
  await baselinePromise;
  assert.strictEqual(pendingRec.state.baseline.guard, 28);
  pendingLr.stop();

  // 进程恢复后快速重开仍保留已持久化的开播基线。
  followerRequest = () => Promise.resolve(100);
  guardRequest = () => Promise.resolve({ code: 0, data: { info: { num: 30 } } });
  let restoredLr;
  try {
    global.setTimeout = () => ({ unref() {} });
    restoredLr = create(false);
  } finally { global.setTimeout = realSetTimeout; }
  end(restoredLr); live(restoredLr);
  assert.strictEqual((await restoredLr.preview("100")).param.guard_before, 28);
  restoredLr.stop();

  // 新一场开始后，上一场的慢基线响应不能覆盖新基线。
  const oldGuard = deferred();
  guardRequest = () => oldGuard.promise;
  const staleLr = create(), staleRec = live(staleLr), oldPromise = staleRec.baselinePromise;
  end(staleLr); staleRec.state.finalized = true;
  guardRequest = () => Promise.resolve({ code: 0, data: { info: { num: 40 } } });
  live(staleLr); await staleRec.baselinePromise;
  oldGuard.resolve({ code: 0, data: { info: { num: 28 } } }); await oldPromise;
  assert.strictEqual(staleRec.state.baseline.guard, 40);
  staleLr.stop();

  const { Jieba } = require("@node-rs/jieba");
  const { dict } = require("@node-rs/jieba/dict");
  const { countWords, readStopWords, WordCloud } = await import("../src/live-report/src/wordcloud/WordCloud.js");
  const words = Jieba.withDict(dict).tag("你和我都觉得主播唱歌很好听，她们在这里支持舰长！主播唱歌好听！", true);
  const counts = countWords(words);
  for (const noise of ["你", "我", "她们", "这里", "和", "都", "觉得", "很", "在", "！", " "]) {
    assert.ok(!Object.hasOwn(counts, noise), noise + " 不应进入词云");
  }
  assert.strictEqual(counts["唱歌"], 2);
  assert.strictEqual(counts["好听"], 2);
  assert.strictEqual(counts["主播"], 2);
  assert.strictEqual(countWords(["猫"]).猫, 1, "保留有意义的单字");
  assert.deepStrictEqual(countWords([" ", "\n", "！", "😍", "1234", "你", "我"]), {});
  assert.strictEqual(countWords(["666", "233"])["666"], 1);
  assert.strictEqual(countWords(["__proto__", "constructor"]).constructor, 1);
  const stopPath = path.join(process.env.STREAM_ROBOT_DATA_DIR, "stopwords.txt");
  fs.writeFileSync(stopPath, "\uFEFF主播\r\nＭＶＰ\n");
  assert.deepStrictEqual(countWords(["主播", "MVP", "舰长"], readStopWords(stopPath)), { "舰长": 1 });

  // 实际图片生成：覆盖盈利、亏损、持平，并检查渲染文案和词云输入。
  const { PicGenerator } = await import("../src/live-report/src/painter/PicGenerator.js");
  const { LiveReportGenerator } = await import("../src/live-report/src/painter/LiveReportGenerator.js");
  const { LiveReport } = await import("../src/live-report/src/core/model.js");
  const cloudConfig = await import("../src/live-report/src/utils/config.js");
  const realDrawText = PicGenerator.prototype.drawText;
  const realCloud = WordCloud.prototype.generateFromFrequencies;
  let texts = [], cloudCounts;
  PicGenerator.prototype.drawText = function (text, ...args) {
    texts.push(Array.isArray(text) ? text.join("") : text);
    return realDrawText.call(this, text, ...args);
  };
  WordCloud.prototype.generateFromFrequencies = function (freq) {
    cloudCounts = freq;
    return realCloud.call(this, freq);
  };
  try {
    cloudConfig.set("DANMU_CLOUD_STOP_WORDS", stopPath);
    for (const profit of [4, -4, 0]) {
      texts = []; cloudCounts = null;
      const image = await LiveReportGenerator.generate({
        uname: "测试主播", room_id: 88, guard_before: 28, guard_after: 30,
        box_count: 2, box_person_count: 1, box_profit: profit, box_beat_percent: 99,
        all_danmu: profit === 4 ? ["你和我都觉得主播唱歌很好听！", "MVP"] : ["你 我 ！"]
      }, new LiveReport({ guardChange: true, box: true, danmuCloud: true }));
      assert.strictEqual(Buffer.from(image, "base64").subarray(1, 4).toString(), "PNG");
      assert.ok(texts.includes("大航海: 28 → 30 (+2)"));
      assert.ok(texts.includes(profit > 0 ? "盲盒赚了: 4 元" : profit < 0 ? "盲盒亏了: 4 元" : "盲盒不赚不亏"));
      assert.ok(!texts.some(text => /击败|直播间|99%/.test(text)));
      if (profit === 4) {
        assert.ok(cloudCounts["唱歌"] && cloudCounts["好听"]);
        assert.ok(!cloudCounts["你"] && !cloudCounts["我"] && !cloudCounts["主播"] && !cloudCounts.mvp);
        if (process.env.REPORT_REGRESSION_IMAGE) fs.writeFileSync(process.env.REPORT_REGRESSION_IMAGE, Buffer.from(image, "base64"));
      } else assert.strictEqual(cloudCounts, null, "全停用词弹幕应跳过词云，仍能生成报告");
    }
  } finally {
    PicGenerator.prototype.drawText = realDrawText;
    WordCloud.prototype.generateFromFrequencies = realCloud;
    cloudConfig.set("DANMU_CLOUD_STOP_WORDS", "");
  }
  console.log("live-report-regression tests passed");
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  for (const lr of modules) lr.stop();
});
