"use strict";

const assert = require("assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const vm = require("vm");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sr-no-webui-token-"));
process.env.STREAM_ROBOT_DATA_DIR = dataDir;
process.env.WEBUI_TOKEN = "x"; // Even stale, short values must be ignored.
process.env.ONEBOT_EVENT_TOKEN = "x";
const { createWebApp } = require("../src/web");
const { loadConfig, saveConfig } = require("../src/config");
const eventToken = "no-webui-test-onebot-token";
const server = http.createServer(createWebApp({}).app);
const signedServer = http.createServer(createWebApp({}, { eventToken }).app);

async function main() {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  await new Promise(resolve => signedServer.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  const signedOrigin = "http://127.0.0.1:" + signedServer.address().port;
  try {
    assert.equal((await fetch(origin + "/api/config")).status, 200);
    assert.equal((await fetch(origin + "/api/config", { headers: { "X-API-Token": "obsolete" } })).status, 200);
    const save = { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify({ enabled: false }) };
    assert.equal((await fetch(origin + "/api/config", save)).status, 200);
    assert.equal((await (await fetch(origin + "/api/config")).json()).enabled, false);
    assert.equal((await fetch(origin + "/api/config", { ...save, headers: { ...save.headers, Origin: "https://other.example" } })).status, 403);
    assert.equal((await fetch(origin + "/api/config", { ...save, headers: { "Content-Type": "application/json" } })).status, 403);
    // Reaching image validation without a token proves the image route is accessible.
    assert.equal((await fetch(origin + "/api/proxy-image")).status, 400);
    const body = JSON.stringify({ post_type: "meta_event", meta_event_type: "heartbeat", self_id: 123456 });
    const post = { method: "POST", headers: { "Content-Type": "application/json" }, body };
    const signature = "sha1=" + crypto.createHmac("sha1", eventToken).update(body).digest("hex");
    const signed = { ...post, headers: { ...post.headers, "X-Signature": signature } };
    assert.equal((await fetch(origin + "/onebot/event")).status, 200);
    assert.equal((await fetch(origin + "/onebot/event", post)).status, 503);
    assert.equal((await fetch(origin + "/onebot/event", signed)).status, 503);
    assert.equal((await fetch(signedOrigin + "/onebot/event", post)).status, 403);
    assert.equal((await fetch(signedOrigin + "/onebot/event", { ...post, headers: { ...post.headers, "X-OneBot-Token": eventToken } })).status, 403);
    assert.equal((await fetch(signedOrigin + "/onebot/event", { ...signed, body: body + " " })).status, 403);
    assert.equal((await fetch(signedOrigin + "/onebot/event", signed)).status, 200);
    for (const route of ["/test-send", "/rooms/0/send", "/forward-dynamics", "/check", "/qq-send-control"]) {
      assert.equal((await fetch(origin + "/api" + route, { ...save, headers: { ...save.headers,
        "X-Forwarded-User": "admin" } })).status, 403);
    }
    const adminRoom = { uid: "123", groupId: 20001, settings: { adminModeEnabled: true, adminQQs: "80001" } };
    assert.equal((await fetch(origin + "/api/rooms", { ...save, body: JSON.stringify(adminRoom) })).status, 403);
    const publicConfig = await (await fetch(origin + "/api/config")).json();
    assert.equal((await fetch(origin + "/api/config", { ...save, body: JSON.stringify({
      rooms: [adminRoom], adminConfigRevision: publicConfig.adminConfigRevision
    }) })).status, 403);
    const config = loadConfig();
    saveConfig({ ...config, rooms: [{ uid: "123", roomId: "11111", groupId: 20001, settings: { qqNotificationsEnabled: true } }] });
    for (const change of [{ uid: "456" }, { roomId: "22222" }, { groupId: 20002 }]) {
      assert.equal((await fetch(origin + "/api/rooms/0", {
        ...save, method: "PUT", body: JSON.stringify(change)
      })).status, 403);
    }

    // Exercise the real browser API helper under the production subpath.
    const browser = { window: { location: { pathname: "/admin/robot/" }, prompt() { assert.fail("Unexpected token prompt"); } },
      sessionStorage: { getItem() { assert.fail("Unexpected token storage access"); } },
      fetch: async (url, opts) => {
        assert.equal(url, "/admin/robot/api/config");
        assert.equal(opts.headers["X-API-Token"], undefined);
        return { status: 200, ok: true, json: async () => ({ ok: true }) };
      } };
    vm.createContext(browser);
    const source = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
    vm.runInContext(source.slice(0, source.indexOf("var toastTimer")), browser);
    assert.equal((await browser.api("/api/config")).ok, true);
    browser.fetch = async () => ({ status: 401, ok: false, json: async () => ({ error: "site login required" }) });
    await assert.rejects(browser.api("/api/config"), /site login required/);
    console.log("WEBUI_NO_TOKEN_PASS: API read/write, subpath, CSRF, authenticated OneBot and restricted QQ sends");
  } finally {
    await Promise.all([server, signedServer].map(instance => new Promise(resolve => instance.close(resolve))));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

main().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
