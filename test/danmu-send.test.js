"use strict";

const assert = require("assert");
const https = require("https");
const { EventEmitter } = require("events");
const { sendDanmu, parseBiliCredentials, DanmuSendError } = require("../src/danmu-send");

const COOKIE = "SESSDATA=session-secret; bili_jct=csrf-secret; DedeUserID=123456; other=kept";
const BASE = { roomId: "123", text: "测试弹幕", cookie: COOKIE };
const success = async () => ({ statusCode: 200, body: '{"code":0,"msg":"","message":"0"}' });

async function rejected(task, code, block) {
  let captured;
  try { await task(); } catch (error) { captured = error; }
  assert(captured instanceof DanmuSendError, "a sanitized typed error is required");
  assert.strictEqual(captured.code, code);
  if (block !== undefined) assert.strictEqual(captured.block, block);
  for (const secret of ["session-secret", "csrf-secret", "upstream-secret"]) {
    assert(!captured.message.includes(secret));
    assert(!JSON.stringify(captured).includes(secret));
    assert(!captured.stack.includes(secret));
  }
  return captured;
}

// Use a fake native HTTPS transport to verify streaming limits and the absolute
// timeout. Neither these tests nor the adapter tests can send a real danmaku.
async function withNativeTransport(scenario, task) {
  const original = https.request;
  let requestDestroyed = false;
  let responseDestroyed = false;
  https.request = (url, options, callback) => {
    assert.strictEqual(url, "https://api.live.bilibili.com/msg/send");
    assert.strictEqual(options.method, "POST");
    const request = new EventEmitter();
    request.destroy = () => { requestDestroyed = true; };
    request.end = () => queueMicrotask(() => {
      const response = new EventEmitter();
      response.statusCode = scenario.statusCode || 200;
      response.destroy = () => { responseDestroyed = true; };
      if (scenario.stall) return;
      if (scenario.networkError) { request.emit("error", new Error(COOKIE)); return; }
      callback(response);
      if (scenario.aborted) { response.emit("aborted"); return; }
      for (const chunk of scenario.chunks || [Buffer.from('{"code":0,"msg":""}')]) response.emit("data", chunk);
      response.emit("end");
    });
    return request;
  };
  try { await task(); } finally { https.request = original; }
  return { requestDestroyed, responseDestroyed };
}

async function main() {
  assert.deepStrictEqual(parseBiliCredentials(" Cookie: " + COOKIE + "; "), { cookie: COOKIE, csrf: "csrf-secret", uid: "123456" });
  assert.strictEqual(parseBiliCredentials("SESSDATA=s; bili_jct=c").uid, "");
  for (const cookie of ["", "session-secret", "SESSDATA=session-secret", "bili_jct=csrf-secret", "SESSDATA=s; bili_jct=c\r\nInjected: yes", "SESSDATA=s; bili_jct=c; DedeUserID=abc", "SESSDATA=s; bili_jct=c; DedeUserID=0", "SESSDATA=s; SESSDATA=two; bili_jct=c", "SESSDATA=s; bili_jct=c; broken", "SESSDATA=one two; bili_jct=c", "SESSDATA=s; bili_jct=c; x=中文"]) {
    await rejected(() => sendDanmu({ ...BASE, cookie }, { request: success }), "AUTH_REQUIRED", true);
  }
  for (const roomId of [0, -1, 1.5, "1e2", "1.0", "", null, true, Number.MAX_SAFE_INTEGER + 1]) {
    await rejected(() => sendDanmu({ ...BASE, roomId }, { request: success }), "INVALID_INPUT", true);
  }
  for (const text of ["", "   ", "a".repeat(101), "one\ntwo", "bad\0message", 123, null]) {
    await rejected(() => sendDanmu({ ...BASE, text }, { request: success }), "INVALID_INPUT", true);
  }
  await rejected(() => sendDanmu({ ...BASE, replyUid: -1 }, { request: success }), "INVALID_INPUT", true);

  let requested = false;
  const sent = await sendDanmu({ ...BASE, roomId: "00123", text: " 你好🙂 ", replyUid: "789" }, {
    now: () => 1700000123456,
    request: async (url, options) => {
      requested = true;
      assert.strictEqual(url, "https://api.live.bilibili.com/msg/send");
      assert.strictEqual(options.method, "POST");
      assert.strictEqual(options.headers.Cookie, COOKIE);
      assert.strictEqual(options.headers.Origin, "https://live.bilibili.com");
      assert.strictEqual(options.headers.Referer, "https://live.bilibili.com/123");
      assert.strictEqual(options.headers["Content-Length"], Buffer.byteLength(options.body));
      assert.deepStrictEqual(Object.fromEntries(new URLSearchParams(options.body)), {
        bubble: "0", msg: "你好🙂", color: "16777215", mode: "1", fontsize: "25", rnd: "1700000123",
        roomid: "123", csrf: "csrf-secret", csrf_token: "csrf-secret", reply_mid: "789"
      });
      return success();
    }
  });
  assert(requested);
  assert.deepStrictEqual(sent, { ok: true, code: 0 });
  await sendDanmu({ ...BASE, text: "🙂".repeat(100) }, { request: async (_, options) => {
    assert(!new URLSearchParams(options.body).has("reply_mid"));
    return success();
  } });

  for (const [payload, code] of [
    [{ code: -101, message: "upstream-secret" }, "AUTH_REJECTED"],
    [{ code: -111 }, "AUTH_REJECTED"],
    [{ code: 0, msg: "msg in 1s" }, "RATE_LIMIT"],
    [{ code: 0, msg: "f" }, "BANNED"],
    [{ code: 0, msg: "fire" }, "BANNED"],
    [{ code: 0, message: "您已被禁言" }, "BANNED"],
    [{ code: 0, msg: "", message: "重复发送" }, "RATE_LIMIT"],
    [{ code: 0, msg: "upstream-secret" }, "REJECTED"],
    [{ code: 0, msg: { secret: COOKIE } }, "REJECTED"],
    [{ code: 1000, msg: "" }, "REJECTED"]
  ]) {
    const error = await rejected(() => sendDanmu(BASE, { request: async () => ({ statusCode: 200, body: JSON.stringify(payload) }) }), code, true);
    assert.strictEqual(error.retryable, false);
    assert.strictEqual(error.upstreamCode, payload.code);
  }
  for (const [statusCode, code, block] of [[301, "HTTP", false], [401, "AUTH_REJECTED", true], [403, "BANNED", true], [429, "RATE_LIMIT", true], [503, "HTTP", false]]) {
    await rejected(() => sendDanmu(BASE, { request: async () => ({ statusCode, body: COOKIE }) }), code, block);
  }
  for (const body of ["not JSON " + COOKIE, "[]", "null", '{"code":"0"}', '{"message":"0"}', "x".repeat(65537)]) {
    await rejected(() => sendDanmu(BASE, { request: async () => ({ statusCode: 200, body }) }), "INVALID_RESPONSE", false);
  }
  await rejected(() => sendDanmu(BASE, { request: async () => { throw new Error(COOKIE); } }), "NETWORK", false);

  await withNativeTransport({}, () => sendDanmu(BASE));
  await withNativeTransport({ networkError: true }, () => rejected(() => sendDanmu(BASE), "NETWORK", false));
  await withNativeTransport({ aborted: true }, () => rejected(() => sendDanmu(BASE), "NETWORK", false));
  const oversized = await withNativeTransport({ chunks: [Buffer.alloc(65536), Buffer.from("x")] }, () => rejected(() => sendDanmu(BASE), "INVALID_RESPONSE", false));
  assert(oversized.requestDestroyed && oversized.responseDestroyed);
  const redirect = await withNativeTransport({ statusCode: 302 }, () => rejected(() => sendDanmu(BASE), "HTTP", false));
  assert(redirect.responseDestroyed);
  const originalSetTimeout = global.setTimeout;
  global.setTimeout = (callback, milliseconds, ...args) => originalSetTimeout(callback, milliseconds === 10000 ? 5 : milliseconds, ...args);
  try {
    const timedOut = await withNativeTransport({ stall: true }, () => rejected(() => sendDanmu(BASE), "TIMEOUT", false));
    assert(timedOut.requestDestroyed);
  } finally { global.setTimeout = originalSetTimeout; }
  console.log("danmu-send tests passed");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
