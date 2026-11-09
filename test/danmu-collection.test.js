"use strict";

// 完全离线运行真实连接代码：模拟 HTTP、WebSocket 和时钟，不访问 B站或用户配置。
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const zlib = require("zlib");
const { EventEmitter } = require("events");
const source = fs.readFileSync(path.join(__dirname, "../src/danmu-ws.js"), "utf8");
const tick = () => new Promise(resolve => setImmediate(resolve));

function harness() {
  let now = 100000, serial = 0;
  const sockets = [], requests = [], timeouts = new Map(), intervals = new Map();
  const state = { autoOpen: true, authReply: true, login: { code: 0, data: { isLogin: true, mid: 42 } } };
  let exports;
  class Socket extends EventEmitter {
    constructor(url, options) {
      super();
      this.url = url; this.options = options; this.sent = []; this.terminated = false;
      sockets.push(this);
      if (state.autoOpen) setImmediate(() => this.emit("open"));
    }
    send(packet) {
      const frame = Array.from(exports.frames(packet))[0];
      this.sent.push(frame);
      if (frame.op === 7 && state.authReply) {
        setImmediate(() => this.emit("message", exports.encodePacket(8, 1, Buffer.from('{"code":0}'))));
      }
    }
    terminate() {
      if (this.terminated) return;
      this.terminated = true;
      this.emit("close", 1006);
    }
  }
  class TestDate extends Date { static now() { return now; } }
  const context = {
    module: { exports: {} }, Buffer, Date: TestDate, AbortSignal,
    setTimeout: (fn, ms) => { const id = ++serial; timeouts.set(id, { fn, ms }); return id; },
    clearTimeout: id => timeouts.delete(id),
    setInterval: (fn, ms) => { const id = ++serial; intervals.set(id, { fn, ms }); return id; },
    clearInterval: id => intervals.delete(id),
    fetch: async () => ({ headers: { getSetCookie: () => ["buvid3=fallback-device;"] } }),
    require(name) {
      if (name === "ws") return Socket;
      if (name === "./bilibili") return {
        getMasterInfo: async () => ({ uname: "测试主播" }),
        fetchJson: async (url, headers) => {
          requests.push({ url, headers });
          if (url.includes("/nav") && headers && headers.Cookie) return state.login;
          if (url.includes("/nav")) return { code: -101, data: { wbi_img: {
            img_url: "https://example.com/0123456789abcdef0123456789abcdef.png",
            sub_url: "https://example.com/abcdef0123456789abcdef0123456789.png"
          } } };
          if (url.includes("getDanmuInfo")) return { code: 0, data: {
            token: "offline-token", host_list: [{ host: "offline.example", wss_port: 443 }]
          } };
          if (url.includes("get_info")) return { code: 0, data: { room_id: 88, uid: 100 } };
          throw new Error("未模拟的 HTTP 请求");
        }
      };
      return require(name);
    }
  };
  vm.runInNewContext(source, context, { filename: "danmu-ws.js" });
  exports = context.module.exports;
  return { exports, sockets, requests, timeouts, intervals, state,
    advance(ms) { now += ms; },
    loginRequests() { return requests.filter(r => r.url.includes("/nav") && r.headers && r.headers.Cookie); }
  };
}

async function waitFor(predicate) {
  for (let i = 0; i < 30; i++) { if (predicate()) return; await tick(); }
  assert.fail("模拟连接未完成预期步骤");
}

async function connect(h, cookie) {
  const session = new h.exports.DanmuSession(88, { uid: 100, uname: "测试主播" }, { getCookie: () => cookie });
  session._stopped = false;
  session._gen = 1;
  session._setStatus("connecting");
  const promise = session._connectOnce(1).then(() => null, error => error);
  await waitFor(() => h.sockets.length && h.sockets.at(-1).sent.length);
  await tick();
  return { session, socket: h.sockets.at(-1), promise };
}

async function main() {
  // 同一事件在 proto 0/1、带空白 JSON、zlib/brotli 和嵌套压缩下口径一致。
  const h = harness(), { encodePacket, frames, DanmuSession } = h.exports;
  const s = new DanmuSession(88, {}, {}), received = [];
  s._gen = 1;
  s.on("cmd", msg => received.push(msg.cmd));
  const body = Buffer.from(' \n{"cmd":"DANMU_MSG","info":[]}\n');
  s._handleOp5(1, { proto: 0, body });
  s._handleOp5(1, { proto: 1, body });
  const inner = encodePacket(5, 1, body);
  s._handleOp5(1, { proto: 3, body: zlib.brotliCompressSync(Buffer.concat([
    encodePacket(5, 2, zlib.deflateSync(inner)), inner
  ])) });
  assert.deepStrictEqual(received, Array(4).fill("DANMU_MSG"));
  assert.strictEqual(s.commandsReceived, 4);
  assert.strictEqual(s.decodeErrors, 0);
  s._handleOp5(0, { proto: 0, body });
  assert.strictEqual(s.commandsReceived, 4, "旧代连接消息不得再分发");

  // 单条坏 JSON 或压缩子包可见，并继续处理同批的后续有效消息。
  s._handleOp5(1, { proto: 2, body: zlib.deflateSync(Buffer.concat([
    encodePacket(5, 0, Buffer.from('{"cmd":')), encodePacket(5, 3, Buffer.from("bad-brotli")), inner
  ])) });
  assert.strictEqual(s.decodeErrors, 2);
  assert.strictEqual(s.commandsReceived, 5);
  const padded = Buffer.concat([inner.subarray(0, 16), Buffer.alloc(4), inner.subarray(16)]);
  padded.writeUInt32BE(padded.length, 0); padded.writeUInt16BE(20, 4);
  assert.strictEqual(Array.from(frames(padded))[0].body.toString(), body.toString());
  assert.throws(() => Array.from(frames(inner.subarray(0, inner.length - 1))), /长度异常/);
  s._handleOp5(1, { proto: 0, body: Buffer.from([1]) });
  assert.strictEqual(s.decodeErrors, 3, "截断包不能静默忽略");
  const listener = () => { throw new Error("模拟订阅者异常"); };
  s.once("cmd", listener);
  s._handleOp5(1, { proto: 2, body: zlib.deflateSync(Buffer.concat([inner, inner])) });
  assert.strictEqual(s.dispatchErrors, 1);
  assert.strictEqual(s.commandsReceived, 7);

  // 完整 Cookie 的设备身份同时用于 token 请求、WS 和认证，不添加第二个 buvid3。
  const login = harness();
  const a = await connect(login, "SESSDATA=offline-session; buvid3=existing-device");
  await waitFor(() => a.session.status === "connected");
  const auth = JSON.parse(a.socket.sent.find(f => f.op === 7).body.toString());
  assert.strictEqual(auth.uid, 42);
  assert.strictEqual(auth.buvid, "existing-device");
  assert.strictEqual((a.socket.options.headers.Cookie.match(/buvid3=/g) || []).length, 1);
  assert.strictEqual(a.session.authMode, "logged-in");
  assert.ok(a.session.authAt > 0);
  a.session.stop();
  assert.ok(await a.promise, "stop 后旧连接 Promise 必须结束");
  assert.strictEqual(login.intervals.size, 0);
  assert.strictEqual(login.timeouts.size, 0);

  const fallback = harness();
  const f = await connect(fallback, "offline%2Cencoded-session");
  assert.strictEqual(JSON.parse(f.socket.sent.find(p => p.op === 7).body.toString()).buvid, "fallback-device");
  assert.ok(f.socket.options.headers.Cookie.includes("SESSDATA=offline%2Cencoded-session"));
  f.session.stop(); await f.promise;

  // nav 风控不是明确未登录，不缓存为 UID=0，下一次连接可重新检查。
  const risk = harness(); risk.state.login = { code: -352 };
  const r1 = await connect(risk, "SESSDATA=offline-risk; buvid3=known");
  assert.strictEqual(r1.session.cookieConfigured, true);
  assert.strictEqual(r1.session.loginUid, 0);
  assert.strictEqual(r1.session.authMode, "login-unverified");
  assert.ok(r1.session.lastError.includes("-352"));
  r1.session.stop(); await r1.promise;
  risk.state.login = { code: 0, data: { isLogin: true, mid: 99 } };
  const r2 = await connect(risk, "SESSDATA=offline-risk; buvid3=known");
  assert.strictEqual(risk.loginRequests().length, 2);
  assert.strictEqual(r2.session.loginUid, 99);
  r2.session.stop(); await r2.promise;

  // 明确未登录只缓存 30 秒，避免十分钟内重复认证都携带访客 UID。
  const guest = harness(); guest.state.login = { code: -101 };
  const g1 = await connect(guest, "SESSDATA=offline-expired; buvid3=known");
  assert.strictEqual(g1.session.authMode, "guest");
  g1.session.stop(); await g1.promise;
  guest.advance(31000);
  guest.state.login = { code: 0, data: { isLogin: true, mid: 77 } };
  const g2 = await connect(guest, "SESSDATA=offline-expired; buvid3=known");
  assert.strictEqual(guest.loginRequests().length, 2);
  assert.strictEqual(g2.session.loginUid, 77);
  g2.session.stop(); await g2.promise;

  // 持续心跳但没有 op=8 也会认证超时，清理定时器。
  const timeout = harness(); timeout.state.authReply = false;
  const t = await connect(timeout, "SESSDATA=offline-timeout; buvid3=known");
  t.socket.emit("message", encodePacket(3, 1, Buffer.alloc(4)));
  const authTimer = Array.from(timeout.timeouts.values()).find(timer => timer.ms === 15000);
  assert.ok(authTimer); authTimer.fn();
  assert.match((await t.promise).message, /认证超时/);
  assert.strictEqual(timeout.timeouts.size, 0);
  assert.strictEqual(timeout.intervals.size, 0);

  // 握手前 close 应立即拒绝，不能遗留十五秒超时。
  const closed = harness(); closed.state.autoOpen = false;
  const beforeOpen = new closed.exports.DanmuSession(88, {}, {});
  const opening = beforeOpen._openWs("wss://offline.example/sub", "").then(() => null, error => error);
  closed.sockets[0].emit("close", 1006);
  assert.match((await opening).message, /握手前连接关闭/);
  assert.strictEqual(closed.timeouts.size, 0);

  // 保存新 Cookie 后复用同一房间采集会话，但立即替换认证连接；状态不暴露 Cookie。
  const change = harness(); let cookie = "buvid3=existing-device";
  const hub = new change.exports.DanmuHub({ getCookie: () => cookie });
  await hub.setTargets([{ configuredId: "88", uid: 100 }]);
  await waitFor(() => hub.status()[0].status === "connected");
  const oldSession = hub.sessions.get(88), oldSocket = change.sockets[0];
  assert.strictEqual(hub.status()[0].loginUid, 0);
  cookie = "SESSDATA=offline-new-cookie; buvid3=existing-device";
  await hub.setTargets([{ configuredId: "88", uid: 100 }]);
  await waitFor(() => hub.status()[0].status === "connected");
  assert.strictEqual(hub.sessions.get(88), oldSession);
  assert.ok(oldSocket.terminated);
  assert.strictEqual(hub.status()[0].loginUid, 42);
  assert.strictEqual(hub.status()[0].connectionAttempts, 2);
  assert.strictEqual(hub.status()[0].disconnectCount, 1);
  oldSocket.emit("message", encodePacket(5, 0, body));
  assert.strictEqual(hub.status()[0].commandsReceived, 0);
  assert.ok(!JSON.stringify(hub.status()).includes("offline-new-cookie"));
  oldSession._setStatus("reconnecting"); change.advance(5000);
  assert.ok(hub.status()[0].disconnectedMs >= 5000);
  oldSession._setStatus("connected");
  assert.ok(hub.status()[0].disconnectedMs >= 5000);
  hub.closeAll();
  await tick();
  assert.strictEqual(change.timeouts.size, 0);
  assert.strictEqual(change.intervals.size, 0);

  // 会话在退避期间停用后重开，旧循环不能覆盖新连接。
  const retry = harness();
  const restarted = new retry.exports.DanmuSession(88, {}, { getCookie: () => "buvid3=offline" });
  restarted.start();
  await waitFor(() => restarted.status === "connected");
  retry.sockets[0].terminate();
  await waitFor(() => restarted.status === "reconnecting");
  const oldRetry = Array.from(retry.timeouts.values()).find(timer => timer.ms === 4000);
  assert.ok(oldRetry);
  restarted.stop();
  restarted.start();
  await waitFor(() => restarted.status === "connected");
  oldRetry.fn();
  await tick();
  assert.strictEqual(restarted.connectionAttempts, 2);
  restarted.stop();
  assert.strictEqual(retry.timeouts.size, 0);
  assert.strictEqual(retry.intervals.size, 0);
  console.log("danmu-collection tests passed");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
