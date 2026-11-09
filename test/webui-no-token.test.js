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
const eventToken = "no-webui-test-onebot-token";
const server = http.createServer(createWebApp({}).app);

async function main() {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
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
    assert.equal((await fetch(origin + "/onebot/event", post)).status, 200);
    assert.equal((await fetch(origin + "/onebot/event", { ...post, headers: { ...post.headers, "X-OneBot-Token": eventToken } })).status, 200);
    const signature = "sha1=" + crypto.createHmac("sha1", eventToken).update(body).digest("hex");
    assert.equal((await fetch(origin + "/onebot/event", { ...post, headers: { ...post.headers, "X-Signature": signature } })).status, 200);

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
    console.log("WEBUI_NO_TOKEN_PASS: API read/write, production subpath, no prompt, CSRF, OneBot without token or signature");
  } finally {
    await new Promise(resolve => server.close(resolve));
    // Leave the temporary fixture available for diagnostics; production data is never used.
  }
}

main().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
