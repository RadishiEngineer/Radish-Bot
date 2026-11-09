"use strict";
const assert = require("assert");
const { createBiliAuthManager, BiliAuthError } = require("../src/bili-auth");

const oldCookie = "SESSDATA=old-session; bili_jct=old-csrf; DedeUserID=42; buvid3=device";
const newCookie = "SESSDATA=new-session; bili_jct=new-csrf; DedeUserID=42; buvid3=device";
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function response(data, headers = {}) { return { statusCode: 200, headers, body: JSON.stringify(data) }; }
function cookies(session, csrf, uid = "42") {
  return { "set-cookie": [`SESSDATA=${session}; Path=/; Domain=.bilibili.com; Secure`,
    `bili_jct=${csrf}; Path=/; Domain=bilibili.com`, `DedeUserID=${uid}; Path=/; Domain=bilibili.com`] };
}
function fixture(overrides = {}) {
  let config = { dynamicCookie: oldCookie, rooms: [{ uid: "unrelated" }], biliAuth: { refreshToken: "old-token", source: "manual", autoRefresh: true } };
  let time = 1700000000000;
  let needed = true;
  let qrCode = 86101;
  let navError = false;
  const calls = [];
  const saves = [];
  const changes = [];
  let hook = null;
  let failSave = null;
  let lockTail = Promise.resolve();
  const request = async (url, options) => {
    const parsed = new URL(url);
    calls.push({ path: parsed.pathname, url, options });
    if (hook) {
      const result = await hook(parsed, options);
      if (result !== undefined) return result;
    }
    if (parsed.pathname === "/x/web-interface/nav") {
      if (navError) return response({ code: -101, message: "sensitive upstream message old-token" });
      const match = (options.headers.Cookie || "").match(/DedeUserID=(\d+)/);
      return response({ code: 0, data: { isLogin: true, mid: match ? Number(match[1]) : 42, uname: "测试账号" } });
    }
    if (parsed.pathname.endsWith("/cookie/info")) return response({ code: 0, data: { refresh: needed, timestamp: time } });
    if (parsed.pathname.startsWith("/correspond/1/")) {
      assert.ok(/\/[a-f0-9]{256}$/.test(parsed.pathname));
      return { statusCode: 200, headers: {}, body: "<html><div class='token' id='1-name'>refresh-csrf-12345678</div></html>" };
    }
    if (parsed.pathname.endsWith("/cookie/refresh")) {
      const form = new URLSearchParams(options.body);
      assert.strictEqual(form.get("refresh_token"), "old-token");
      assert.strictEqual(form.get("csrf"), "old-csrf");
      assert.strictEqual(form.get("refresh_csrf"), "refresh-csrf-12345678");
      needed = false;
      return response({ code: 0, data: { refresh_token: "new-token" } }, cookies("new-session", "new-csrf"));
    }
    if (parsed.pathname.endsWith("/confirm/refresh")) {
      // Confirm must never be sent until the complete new pair is durably saved.
      assert.strictEqual(config.dynamicCookie, newCookie);
      assert.strictEqual(config.biliAuth.refreshToken, "new-token");
      assert.strictEqual(config.biliAuth.pendingConfirmToken, "old-token");
      const form = new URLSearchParams(options.body);
      assert.strictEqual(form.get("refresh_token"), "old-token");
      assert.strictEqual(form.get("csrf"), "new-csrf");
      return response({ code: 0 });
    }
    if (parsed.pathname.endsWith("/qrcode/generate")) return response({ code: 0,
      data: { qrcode_key: "0123456789abcdef0123456789abcdef", url: "https://passport.bilibili.com/h5-app/passport/login/scan?qrcode_key=0123456789abcdef0123456789abcdef&from=" } });
    if (parsed.pathname.endsWith("/qrcode/poll")) return response({ code: 0,
      data: { code: qrCode, refresh_token: qrCode === 0 ? "qr-token" : "", url: "https://malicious.invalid/do-not-follow" } }, qrCode === 0 ? cookies("qr-session", "qr-csrf", "99") : {});
    throw new Error("Unexpected request " + parsed.pathname);
  };
  const dependencies = {
    loadConfig: () => config,
    saveConfig: async (next, settings) => {
      assert.strictEqual(settings.strict, true);
      if (failSave && failSave(next)) throw new Error("synthetic filesystem error");
      config = next;
      saves.push(JSON.parse(JSON.stringify(next)));
      return true;
    },
    withConfigLock: task => {
      const result = lockTail.then(task);
      lockTail = result.catch(() => {});
      return result;
    },
    onChange: () => { changes.push(config.dynamicCookie); },
    request,
    now: () => time,
    ...overrides
  };
  const manager = createBiliAuthManager(dependencies);
  return { manager, dependencies, calls, saves, changes, get config() { return config; },
    setConfig: next => { config = next; }, advance: milliseconds => { time += milliseconds; },
    setNeeded: value => { needed = value; }, setQr: value => { qrCode = value; },
    setNavError: value => { navError = value; }, setHook: value => { hook = value; },
    setFailSave: value => { failSave = value; } };
}

async function main() {
  {
    const f = fixture();
    const status = await f.manager.check();
    assert.strictEqual(status.state, "valid");
    assert.strictEqual(f.config.dynamicCookie, newCookie);
    assert.strictEqual(f.config.biliAuth.refreshToken, "new-token");
    assert.strictEqual(f.config.biliAuth.pendingConfirmToken, "");
    assert.deepStrictEqual(f.config.rooms, [{ uid: "unrelated" }]);
    assert.deepStrictEqual(f.changes, [newCookie]);
    const savedPair = f.saves.findIndex(config => config.biliAuth.pendingConfirmToken === "old-token");
    assert.ok(savedPair >= 0);
    assert.ok(!JSON.stringify(status).includes("new-token"));
    assert.ok(!JSON.stringify(status).includes("new-session"));
    await f.manager.refresh();
    assert.strictEqual(f.calls.filter(call => call.path.endsWith("/cookie/refresh")).length, 1);
    f.manager.stop();
  }
  {
    const f = fixture();
    await f.manager.setAutoRefresh(false);
    assert.strictEqual((await f.manager.check()).state, "refresh-required");
    assert.strictEqual(f.config.dynamicCookie, oldCookie);
    assert.strictEqual((await f.manager.refresh()).state, "valid");
    assert.strictEqual(f.config.dynamicCookie, newCookie);
    f.manager.stop();
  }
  {
    const f = fixture();
    f.setHook(url => url.pathname.endsWith("/cookie/refresh") ? response({ code: 86095, message: "old-token secret" }) : undefined);
    const status = await f.manager.check();
    assert.strictEqual(status.state, "refresh-required");
    assert.ok(status.message.includes("不匹配"));
    assert.ok(!status.message.includes("old-token"));
    assert.strictEqual(f.config.dynamicCookie, oldCookie);
    assert.strictEqual(f.config.biliAuth.refreshToken, "old-token");
    assert.strictEqual(f.calls.some(call => call.path.endsWith("/confirm/refresh")), false);
    f.manager.stop();
  }
  {
    const f = fixture();
    let firstConfirm = true;
    f.setHook(url => {
      if (url.pathname.endsWith("/confirm/refresh") && firstConfirm) {
        firstConfirm = false;
        throw new Error("synthetic network error containing secret old-token");
      }
    });
    const status = await f.manager.check();
    assert.strictEqual(status.state, "error");
    assert.strictEqual(f.config.dynamicCookie, newCookie);
    assert.strictEqual(f.config.biliAuth.refreshToken, "new-token");
    assert.strictEqual(f.config.biliAuth.pendingConfirmToken, "old-token");
    // A recreated manager must finish confirmation using the durable recovery record.
    const restarted = createBiliAuthManager(f.dependencies);
    assert.strictEqual((await restarted.check()).state, "valid");
    assert.strictEqual(f.config.biliAuth.pendingConfirmToken, "");
    assert.strictEqual(f.calls.filter(call => call.path.endsWith("/cookie/refresh")).length, 1);
    f.manager.stop(); restarted.stop();
  }
  {
    const f = fixture();
    f.setFailSave(next => next.biliAuth.refreshToken === "new-token");
    const status = await f.manager.check();
    assert.strictEqual(status.state, "error");
    assert.strictEqual(f.config.dynamicCookie, oldCookie);
    assert.strictEqual(f.config.biliAuth.refreshToken, "old-token");
    assert.strictEqual(f.calls.some(call => call.path.endsWith("/confirm/refresh")), false);
    f.manager.stop();
  }
  for (const terminalCode of [-400, -111]) {
    for (const failureKind of ["marker-save", "response-lost"]) {
      const f = fixture();
      let firstConfirm = true;
      let failMarkerSave = failureKind === "marker-save";
      f.setFailSave(next => {
        if (failMarkerSave && next.biliAuth.refreshToken === "new-token" && !next.biliAuth.pendingConfirmToken) {
          failMarkerSave = false;
          return true;
        }
        return false;
      });
      f.setHook(url => {
        if (!url.pathname.endsWith("/confirm/refresh")) return;
        if (firstConfirm) {
          firstConfirm = false;
          // The server has accepted confirmation; the client cannot persist that fact.
          if (failureKind === "response-lost") throw new Error("synthetic response loss after server accepted confirmation");
          return response({ code: 0 });
        }
        return response({ code: terminalCode });
      });
      assert.strictEqual((await f.manager.check()).state, "error");
      assert.strictEqual(f.config.biliAuth.pendingConfirmToken, "old-token");
      const recovered = await f.manager.check();
      assert.strictEqual(recovered.state, "valid");
      assert.ok(recovered.message.includes("旧会话确认无法继续"));
      assert.strictEqual(f.config.dynamicCookie, newCookie);
      assert.strictEqual(f.config.biliAuth.refreshToken, "new-token");
      assert.strictEqual(f.config.biliAuth.pendingConfirmToken, "");
      // Subsequent ordinary renewal must no longer be blocked by the stale marker.
      f.setNeeded(true);
      f.setHook((url, options) => {
        if (url.pathname.endsWith("/cookie/refresh")) {
          assert.strictEqual(new URLSearchParams(options.body).get("refresh_token"), "new-token");
          f.setNeeded(false);
          return response({ code: 0, data: { refresh_token: "later-token" } }, cookies("later-session", "later-csrf"));
        }
        if (url.pathname.endsWith("/confirm/refresh")) {
          assert.strictEqual(new URLSearchParams(options.body).get("refresh_token"), "new-token");
          assert.strictEqual(f.config.biliAuth.refreshToken, "later-token");
          return response({ code: 0 });
        }
      });
      assert.strictEqual((await f.manager.check()).state, "valid");
      assert.strictEqual(f.config.biliAuth.refreshToken, "later-token");
      assert.strictEqual(f.config.biliAuth.pendingConfirmToken, "");
      f.manager.stop();
    }
  }
  for (const rejection of [-412, -352]) {
    const f = fixture();
    f.setHook(url => url.pathname.endsWith("/confirm/refresh") ? response({ code: rejection }) : undefined);
    assert.strictEqual((await f.manager.check()).state, "error");
    const before = f.calls.filter(call => call.path.endsWith("/cookie/info")).length;
    assert.strictEqual((await f.manager.check()).state, "error");
    assert.strictEqual(f.config.biliAuth.pendingConfirmToken, "old-token");
    assert.strictEqual(f.calls.filter(call => call.path.endsWith("/cookie/info")).length, before);
    f.manager.stop();
  }
  for (const invalidProof of ["wrong-account", "expired", "bad-cookie-info", "missing-refresh-record"]) {
    const f = fixture();
    // First preserve a genuine replacement with a durable pending-confirm record.
    f.setHook(url => url.pathname.endsWith("/confirm/refresh") ? response({ code: -412 }) : undefined);
    await f.manager.check();
    let navCount = 0;
    if (invalidProof === "missing-refresh-record") f.config.biliAuth.lastRefreshAt = 0;
    f.setHook(url => {
      if (url.pathname.endsWith("/confirm/refresh")) return response({ code: -400 });
      if (url.pathname === "/x/web-interface/nav" && ++navCount > 1) {
        if (invalidProof === "wrong-account") return response({ code: 0, data: { isLogin: true, mid: 99, uname: "其他账号" } });
        if (invalidProof === "expired") return response({ code: -101 });
      }
      if (url.pathname.endsWith("/cookie/info") && invalidProof === "bad-cookie-info") return response({ code: 0, data: {} });
    });
    assert.strictEqual((await f.manager.check()).state, "error");
    assert.strictEqual(f.config.biliAuth.pendingConfirmToken, "old-token");
    assert.strictEqual(f.config.dynamicCookie, newCookie);
    assert.strictEqual(f.config.biliAuth.refreshToken, "new-token");
    f.manager.stop();
  }
  {
    const f = fixture();
    f.setNavError(true);
    await assert.rejects(f.manager.importCredentials({ cookie: "SESSDATA=bad-session", refreshToken: "bad-token" }), error => error instanceof BiliAuthError && error.code === "EXPIRED");
    assert.strictEqual(f.config.dynamicCookie, oldCookie);
    f.setNavError(false);
    const status = await f.manager.importCredentials({ cookie: "new-cookie-only" });
    assert.strictEqual(status.refreshTokenConfigured, false);
    assert.strictEqual(f.config.biliAuth.refreshToken, "");
    assert.strictEqual(f.config.dynamicCookie, "SESSDATA=new-cookie-only");
    assert.strictEqual((await f.manager.check()).state, "refresh-required");
    assert.strictEqual(f.calls.some(call => call.path.endsWith("/cookie/refresh")), false);
    await f.manager.importCredentials({ cookie: "", refreshToken: "" });
    assert.strictEqual(f.manager.getStatus().cookieConfigured, false);
    assert.strictEqual(f.config.biliAuth.account.uid, "");
    f.manager.stop();
  }
  {
    const f = fixture();
    const firstNav = deferred();
    const entered = deferred();
    let once = true;
    f.setHook(async url => {
      if (url.pathname === "/x/web-interface/nav" && once) {
        once = false; entered.resolve(); await firstNav.promise;
      }
    });
    const check = f.manager.check();
    await entered.promise;
    const imported = f.manager.importCredentials({ cookie: "SESSDATA=manual-new; bili_jct=manual-csrf; DedeUserID=42", refreshToken: "manual-new-token" });
    firstNav.resolve();
    await Promise.all([check, imported]);
    assert.strictEqual(f.config.biliAuth.refreshToken, "manual-new-token");
    assert.strictEqual(f.calls.some(call => call.path.endsWith("/cookie/refresh")), false);
    f.manager.stop();
  }
  {
    const f = fixture();
    const released = deferred(); const entered = deferred();
    f.setHook(async url => { if (url.pathname.endsWith("/cookie/info")) { entered.resolve(); await released.promise; } });
    const checking = f.manager.check();
    await entered.promise;
    f.setConfig({ ...f.config, dynamicCookie: "SESSDATA=legacy-new", biliAuth: { refreshToken: "", source: "legacy" } });
    f.manager.noteConfigChange();
    released.resolve();
    await checking;
    assert.strictEqual(f.config.dynamicCookie, "SESSDATA=legacy-new");
    assert.strictEqual(f.config.biliAuth.refreshToken, "");
    assert.strictEqual(f.calls.some(call => call.path.endsWith("/cookie/refresh")), false);
    f.manager.stop();
  }
  {
    const f = fixture();
    const released = deferred(); const entered = deferred();
    f.setHook(async url => { if (url.pathname.endsWith("/cookie/refresh")) { entered.resolve(); await released.promise; } });
    const checking = f.manager.check();
    await entered.promise;
    const importing = f.manager.importCredentials({ cookie: oldCookie, refreshToken: "fresh-manual-token" });
    released.resolve();
    await Promise.all([checking, importing]);
    assert.strictEqual(f.config.biliAuth.refreshToken, "fresh-manual-token");
    assert.strictEqual(f.config.dynamicCookie, oldCookie);
    assert.strictEqual(f.calls.some(call => call.path.endsWith("/confirm/refresh")), false);
    f.manager.stop();
  }
  {
    const f = fixture();
    f.setHook(url => url.pathname.endsWith("/qrcode/generate") ? response({ code: 0, data: {
      qrcode_key: "0123456789abcdef0123456789abcdef", url: "https://account.bilibili.com/h5/account-h5/auth/scan-web?qrcode_key=0123456789abcdef0123456789abcdef&source=main-fe-header" } }) : undefined);
    const currentQr = await f.manager.createQr();
    assert.ok(currentQr.url.startsWith("https://account.bilibili.com/"));
    f.manager.stop();
  }
  {
    const f = fixture();
    const qr = await f.manager.createQr();
    assert.strictEqual(qr.id.length, 48);
    assert.strictEqual((await f.manager.pollQr(qr.id)).state, "waiting");
    f.advance(1600); f.setQr(86090);
    assert.strictEqual((await f.manager.pollQr(qr.id)).state, "scanned");
    f.advance(1600); f.setQr(0);
    assert.strictEqual((await f.manager.pollQr(qr.id)).state, "success");
    assert.strictEqual(f.config.biliAuth.refreshToken, "qr-token");
    assert.strictEqual(f.config.biliAuth.account.uid, "99");
    assert.strictEqual(f.config.biliAuth.source, "qr");
    assert.strictEqual(f.config.dynamicCookie.includes("device"), false);
    assert.strictEqual(f.config.dynamicCookie.includes("old-session"), false);
    assert.ok(f.calls.every(call => !call.url.includes("malicious.invalid")));
    assert.strictEqual((await f.manager.pollQr(qr.id)).state, "expired");
    f.manager.stop();
  }
  {
    const f = fixture();
    const qr = await f.manager.createQr();
    f.setQr(0);
    const released = deferred(); const entered = deferred();
    f.setHook(async url => { if (url.pathname.endsWith("/qrcode/poll")) { entered.resolve(); await released.promise; } });
    const polling = f.manager.pollQr(qr.id);
    await entered.promise;
    assert.strictEqual(f.manager.pollQr(qr.id), polling);
    const importing = f.manager.importCredentials({ cookie: oldCookie, refreshToken: "replacement-token" });
    released.resolve();
    assert.strictEqual((await polling).state, "expired");
    await importing;
    assert.strictEqual(f.config.biliAuth.refreshToken, "replacement-token");
    assert.strictEqual(f.config.dynamicCookie, oldCookie);
    assert.strictEqual(f.calls.filter(call => call.path.endsWith("/qrcode/poll")).length, 1);
    f.manager.stop();
  }
  {
    const f = fixture();
    const qr = await f.manager.createQr();
    f.advance(180001);
    assert.strictEqual((await f.manager.pollQr(qr.id)).state, "expired");
    assert.strictEqual(f.calls.some(call => call.path.endsWith("/qrcode/poll")), false);
    await assert.rejects(f.manager.importCredentials({ cookie: "SESSDATA=x\r\nAuthorization: secret" }), error => error.code === "INVALID_COOKIE");
    await assert.rejects(f.manager.importCredentials({ cookie: oldCookie, refreshToken: "非ASCII" }), error => error.code === "INVALID_TOKEN");
    f.setHook(url => url.pathname.endsWith("/qrcode/generate") ? response({ code: 0, data: {
      qrcode_key: "0123456789abcdef0123456789abcdef", url: "https://evil.invalid/h5-app/passport/login/scan?qrcode_key=0123456789abcdef0123456789abcdef" } }) : undefined);
    await assert.rejects(f.manager.createQr(), error => error.code === "QR_RESPONSE");
    f.manager.stop();
  }
  for (const badResponse of [
    { statusCode: 302, headers: { location: "https://evil.invalid/" }, body: "" },
    { statusCode: 200, headers: {}, body: "x".repeat(1024 * 1024 + 1) },
    { statusCode: 200, headers: {}, body: "invalid JSON containing old-token" }
  ]) {
    const f = fixture({ request: async () => badResponse });
    const status = await f.manager.check();
    assert.strictEqual(status.state, "error");
    assert.strictEqual(status.message.includes("old-token"), false);
    assert.strictEqual(f.config.dynamicCookie, oldCookie);
    f.manager.stop();
  }
  {
    // Exercise timer failures without wall-clock sleeps or real network access.
    const f = fixture();
    let failLoad = false;
    const manager = createBiliAuthManager({ ...f.dependencies,
      loadConfig: () => { if (failLoad) throw new Error("synthetic load failure"); return f.config; } });
    const originalSetTimeout = global.setTimeout;
    const originalClearTimeout = global.clearTimeout;
    const scheduled = [];
    try {
      global.setTimeout = (callback, delay) => { const timer = { callback, delay, unref() {} }; scheduled.push(timer); return timer; };
      global.clearTimeout = () => {};
      manager.start();
      assert.strictEqual(scheduled[0].delay, 30000);
      failLoad = true;
      await scheduled[0].callback();
      assert.strictEqual(scheduled[1].delay, 60000);
      await scheduled[1].callback();
      assert.strictEqual(scheduled[2].delay, 120000);
      manager.stop();
    } finally {
      global.setTimeout = originalSetTimeout;
      global.clearTimeout = originalClearTimeout;
      f.manager.stop();
    }
  }
  {
    const f = fixture();
    let committedPair = false;
    f.setFailSave(next => {
      if (committedPair) return true;
      if (next.biliAuth.refreshToken === "new-token" && next.biliAuth.pendingConfirmToken === "old-token") committedPair = true;
      return false;
    });
    const originalSetTimeout = global.setTimeout;
    const originalClearTimeout = global.clearTimeout;
    const scheduled = [];
    try {
      global.setTimeout = (callback, delay) => { const timer = { callback, delay, unref() {} }; scheduled.push(timer); return timer; };
      global.clearTimeout = () => {};
      f.manager.start();
      const result = await f.manager.check();
      // The error-status write failed too, so the surviving record still says valid.
      assert.strictEqual(result.state, "valid");
      assert.strictEqual(f.config.biliAuth.pendingConfirmToken, "old-token");
      assert.strictEqual(scheduled[scheduled.length - 1].delay, 60000);
      await scheduled[scheduled.length - 1].callback();
      assert.strictEqual(scheduled[scheduled.length - 1].delay, 120000);
      f.manager.stop();
    } finally {
      global.setTimeout = originalSetTimeout;
      global.clearTimeout = originalClearTimeout;
      f.manager.stop();
    }
  }
  for (const action of ["cancel", "replace", "expire"]) {
    const released = deferred(); const entered = deferred();
    const f = fixture({ withConfigLock: async task => { entered.resolve(); await released.promise; return task(); } });
    const qr = await f.manager.createQr();
    f.setQr(0);
    const polling = f.manager.pollQr(qr.id);
    await entered.promise;
    let replacing;
    if (action === "cancel") f.manager.cancelQr(qr.id);
    if (action === "replace") replacing = f.manager.createQr();
    if (action === "expire") f.advance(180001);
    released.resolve();
    await assert.rejects(polling, error => error.code === "STALE");
    if (replacing) await replacing;
    assert.strictEqual(f.config.dynamicCookie, oldCookie);
    assert.strictEqual(f.config.biliAuth.refreshToken, "old-token");
    f.manager.stop();
  }
  console.log("Bili auth passed: paired import, renewal persistence before confirmation, recovery, safe failures, QR sessions and stale concurrent result rejection.");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
