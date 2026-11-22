"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
process.env.STREAM_ROBOT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sr-report-session-"));
const dataPath = path.join(process.env.STREAM_ROBOT_DATA_DIR, "live-report-data.json");
let guardRequest = async () => ({ code: 0, data: { info: { num: 28 } } });
const biliPath = require.resolve("../src/bilibili");
require.cache[biliPath] = { id: biliPath, filename: biliPath, loaded: true, exports: {
  getFollowerCount: async () => 100,
  fetchJson: () => guardRequest()
} };
const rendered = [], sent = [];
let render = async () => "test-image";
const generatorPath = require.resolve("../src/report-generator");
require.cache[generatorPath] = { id: generatorPath, filename: generatorPath, loaded: true, exports: {
  getResourceDir: async () => "",
  generateLiveReport: async (param, opts) => { rendered.push(param); return render(param, opts); }
} };
const { createLiveReportModule } = require("../src/live-report");
const session = { actualRoomId: 88, meta: { uid: 100, uname: "测试主播" }, aliases: new Set(["88"]) };
const timers = [], intervals = [], modules = [];
const originals = { now: Date.now, setTimeout: global.setTimeout, clearTimeout: global.clearTimeout,
  setInterval: global.setInterval, clearInterval: global.clearInterval };
let now = Date.UTC(2026, 9, 14, 10, 0, 0);
Date.now = () => now;
global.setTimeout = (fn, ms) => { const timer = { fn, ms, cancelled: false, unref() {} }; timers.push(timer); return timer; };
global.clearTimeout = timer => { if (timer) timer.cancelled = true; };
global.setInterval = (fn, ms) => { const timer = { fn, ms, cancelled: false, unref() {} }; intervals.push(timer); return timer; };
global.clearInterval = timer => { if (timer) timer.cancelled = true; };
function config(twoGroups = false) {
  return { rooms: [1, ...(twoGroups ? [2] : [])].map(groupId => ({
    uid: "100", roomId: "88", groupId, settings: { liveReportEnabled: true }
  })) };
}
function create(cfg, clearDisk = true) {
  if (clearDisk && fs.existsSync(dataPath)) fs.unlinkSync(dataPath);
  const lr = createLiveReportModule({ sendGroupMsg: async (...args) => sent.push(args) }, () => cfg);
  modules.push(lr);
  return lr;
}
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
function live(lr) { lr.handleCmd(session, { cmd: "LIVE" }); return lr._recorders["100"]; }
function danmu(lr, text, ts = now / 1000) {
  lr.handleCmd(session, { cmd: "DANMU_MSG", info: [[0, 0, 0, 0, ts], text, [101, "观众"]] });
}
function end(lr) {
  lr.handleCmd(session, { cmd: "PREPARING" });
  return timers.filter(timer => timer.ms === 90000 && !timer.cancelled).at(-1);
}
async function until(predicate) {
  for (let i = 0; i < 100 && !predicate(); i++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(predicate(), "异步报告应完成预期步骤");
}

async function main() {
  // 与真实日志相同：PREPARING 后仍有旧 liveStatus=1；不能改变首次下播时间。
  const cfg = config(), start = now / 1000;
  cfg.runtime = { status: { "100": { liveStatus: 1, roomId: 88,
    liveTime: new Date(now + 8 * 3600000).toISOString().slice(0, 19).replace("T", " ") } } };
  const stale = create(cfg), rec = stale._recorders["100"];
  await rec.baselinePromise;
  danmu(stale, "直播内弹幕"); now += 60000;
  const firstEnd = end(stale), endTs = rec.state.endTs;
  now += 10000;
  danmu(stale, "下播后聊天");
  assert.strictEqual(rec.state.live, false, "旧轮询状态不能重新开播");
  assert.strictEqual(rec.state.endTs, endTs, "保留首次 PREPARING 边界");
  assert.strictEqual(firstEnd.cancelled, false, "旧轮询不能取消收尾定时器");
  danmu(stale, "直播内延迟补推", endTs - 1);
  danmu(stale, "无时间的下播聊天", 0);
  assert.strictEqual(rec.state.danmuCount, 2);
  assert.strictEqual(rec.state.outOfSessionCount, 2);
  cfg.runtime.status["100"].liveStatus = 0;
  intervals.at(-1).fn();
  assert.strictEqual(rec.state.endTs, endTs, "轮询确认下播不能二次延后边界");
  cfg.runtime.status["100"].liveStatus = 1;
  delete cfg.runtime.status["100"].liveTime;
  danmu(stale, "没有 liveTime 的旧轮询");
  assert.strictEqual(rec.state.live, false);
  live(stale);
  assert.strictEqual(rec.state.live, true, "明确 LIVE 允许缓冲期快速重开");
  assert.strictEqual(rec.state.startTs, start);
  assert.strictEqual(rec.state.danmuCount, 2);
  now += 1000;
  const restartedEnd = end(stale), beforeStaleTimer = rendered.length;
  firstEnd.fn(); // 模拟取消前已经进入事件队列的旧回调。
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(rendered.length, beforeStaleTimer, "过期下播回调不能生成新场报告");
  stale.stop();
  assert.strictEqual(restartedEnd.cancelled, true, "旧回调不能删掉新收尾定时器的登记");

  // 所有群读取同一份封存快照；旧报告完成不能删除正在采集的新场。
  now += 600000;
  const cross = create(config(true)), crossRec = live(cross);
  await crossRec.baselinePromise;
  danmu(cross, "旧场"); now += 60000;
  const releaseFirst = deferred(), renderStart = rendered.length, sendsStart = sent.length;
  let first = true;
  render = async () => { if (first) { first = false; await releaseFirst.promise; } return "test-image"; };
  end(cross).fn();
  await until(() => rendered.length === renderStart + 1);
  assert.strictEqual(crossRec.state.finalized, true);
  const saved = JSON.parse(fs.readFileSync(dataPath, "utf8"));
  assert.strictEqual(saved.recorders["100"].reportPending, true, "出图期间重启可恢复封存报告");
  danmu(cross, "封存后旧场补推", crossRec.state.endTs - 1);
  assert.strictEqual(crossRec.state.danmuCount, 1);
  now += 1000; live(cross); danmu(cross, "新场");
  assert.strictEqual(crossRec.state.danmuCount, 1);
  let restartCalled = false;
  const restarting = cross.drainForRestart(() => {
    restartCalled = true;
    assert.strictEqual(sent.length, sendsStart + 2, "重启前须完成已开始的报告发送");
    const disk = JSON.parse(fs.readFileSync(dataPath, "utf8"));
    assert.strictEqual(disk.recorders["100"].live, true, "新场采集须在重启前落盘");
    return false;
  });
  await Promise.resolve();
  assert.strictEqual(restartCalled, false);
  releaseFirst.resolve();
  assert.strictEqual(await restarting, false);
  assert.strictEqual(restartCalled, true);
  await until(() => sent.length === sendsStart + 2);
  assert.deepStrictEqual(rendered.slice(renderStart).map(p => p.all_danmu), [["旧场"], ["旧场"]]);
  assert.strictEqual(cross._recorders["100"], crossRec);
  assert.strictEqual(crossRec.state.live, true);
  assert.strictEqual(crossRec.state.after, null, "旧场收尾快照不能污染新场");
  cross.stop();

  // 新场在旧场生成期间也下播：两个报告都应完成，且都不得清理再后续场次。
  now += 600000;
  const overlap = create(config(true)), overlapRec = live(overlap);
  await overlapRec.baselinePromise;
  danmu(overlap, "第一场"); now += 60000;
  const releaseOld = deferred(), overlapStart = rendered.length, overlapSent = sent.length;
  first = true;
  render = async () => { if (first) { first = false; await releaseOld.promise; } return "test-image"; };
  end(overlap).fn(); await until(() => rendered.length === overlapStart + 1);
  now += 1000; live(overlap); await overlapRec.baselinePromise; danmu(overlap, "第二场");
  now += 60000; end(overlap).fn();
  await until(() => sent.length === overlapSent + 2);
  assert.strictEqual(overlap._recorders["100"], undefined);
  now += 1000; const thirdRec = live(overlap); await thirdRec.baselinePromise; danmu(overlap, "第三场");
  releaseOld.resolve(); await until(() => sent.length === overlapSent + 4);
  assert.deepStrictEqual(rendered.slice(overlapStart).map(p => p.all_danmu),
    [["第一场"], ["第二场"], ["第二场"], ["第一场"]]);
  assert.strictEqual(overlap._recorders["100"], thirdRec);
  assert.strictEqual(thirdRec.state.danmuCount, 1);
  overlap.stop();

  // 基线请求很慢时也先封存；旧请求只服务旧报告，不覆盖新场基线。
  now += 600000;
  const oldGuard = deferred();
  guardRequest = () => oldGuard.promise;
  const slow = create(config()), slowRec = live(slow), slowStart = rendered.length, slowSent = sent.length;
  danmu(slow, "慢基线旧场"); now += 60000; end(slow).fn();
  assert.strictEqual(slowRec.state.finalized, true, "首个 await 前即封存");
  guardRequest = async () => ({ code: 0, data: { info: { num: 40 } } });
  now += 1000; live(slow); await slowRec.baselinePromise;
  oldGuard.resolve({ code: 0, data: { info: { num: 28 } } });
  await until(() => sent.length === slowSent + 1);
  assert.strictEqual(rendered[slowStart].guard_before, 28);
  assert.strictEqual(slowRec.state.baseline.guard, 40);
  assert.strictEqual(slowRec.state.after, null);
  slow.stop();

  // 模拟出图期间进程退出：finalized=true 的封存状态仍必须恢复发送。
  fs.writeFileSync(dataPath, JSON.stringify(saved));
  render = async () => "test-image";
  const restoreStart = rendered.length, restoreSent = sent.length;
  const restored = create(config(true), false);
  const restoredRec = restored._recorders["100"];
  assert.strictEqual(restoredRec.state.finalized, true);
  const restoreTimer = timers.filter(timer => timer.ms === 15000 && !timer.cancelled).at(-1);
  assert.ok(restoreTimer);
  restoreTimer.fn();
  await until(() => sent.length === restoreSent + 2);
  assert.deepStrictEqual(rendered.slice(restoreStart).map(p => p.all_danmu), [["旧场"], ["旧场"]]);
  assert.strictEqual(restored._recorders["100"], undefined);
  restored.stop();
  console.log("live-report-session tests passed");
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  for (const lr of modules) lr.stop();
  Date.now = originals.now;
  global.setTimeout = originals.setTimeout; global.clearTimeout = originals.clearTimeout;
  global.setInterval = originals.setInterval; global.clearInterval = originals.clearInterval;
});
