"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");
const { spawnSync } = require("child_process");
const { registerUpdateRoutes } = require("../src/update-control");

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sr-update-api-"));
  const control = path.join(root, "data", "update-control");
  fs.mkdirSync(control, { recursive: true });
  fs.mkdirSync(path.join(root, "update-inbox", "release-1"), { recursive: true });
  fs.writeFileSync(path.join(root, "update-inbox", "release-1", "manifest.json"), "{}");
  const env = { STREAM_ROBOT_UPDATE_ADMIN_TOKEN: "synthetic-test-admin-token-".repeat(2),
    STREAM_ROBOT_MANAGED: "1", STREAM_ROBOT_MANAGER_ID: "manager-a",
    STREAM_ROBOT_HEALTH_TOKEN: "synthetic-health-secret", STREAM_ROBOT_INSTANCE_ID: "instance-a" };
  const app = express();
  app.use(express.json());
  registerUpdateRoutes(app, { root, env, version: "1.1.0" });
  const server = await new Promise(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = "http://127.0.0.1:" + server.address().port;
  async function request(endpoint, { body, token = env.STREAM_ROBOT_UPDATE_ADMIN_TOKEN, headers = {} } = {}) {
    return fetch(base + endpoint, { method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body) });
  }
  function status(fields) {
    fs.writeFileSync(path.join(control, "status.json"), JSON.stringify({ managerId: "manager-a", state: "running",
      updatedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(), ...fields }));
  }
  try {
    assert.strictEqual((await request("/update/status", { token: "wrong", headers: { "X-Admin": "true" } })).status, 401);
    assert.strictEqual((await request("/update/status?token=" + env.STREAM_ROBOT_UPDATE_ADMIN_TOKEN, { token: "" })).status, 401);
    const secret = env.STREAM_ROBOT_UPDATE_ADMIN_TOKEN;
    env.STREAM_ROBOT_UPDATE_ADMIN_TOKEN = "short";
    assert.strictEqual((await request("/update/status")).status, 503);
    env.STREAM_ROBOT_UPDATE_ADMIN_TOKEN = secret;
    assert.strictEqual((await request("/update/health", { headers: { "X-Update-Health-Token": "wrong" } })).status, 403);
    const health = await (await request("/update/health", { headers: { "X-Update-Health-Token": env.STREAM_ROBOT_HEALTH_TOKEN } })).json();
    assert.strictEqual(health.pid, process.pid);
    assert.strictEqual(health.instance, "instance-a");
    assert.strictEqual(health.version, "1.1.0");
    assert.strictEqual((await request("/update/apply", { body: { release: "../outside" } })).status, 400);
    assert.strictEqual((await request("/update/apply", { body: { release: "release-1." } })).status, 400);
    assert.strictEqual((await request("/update/apply", { body: { release: "release-1" } })).status, 503);
    status({ heartbeatAt: new Date(Date.now() - 11000).toISOString() });
    assert.strictEqual((await request("/update/apply", { body: { release: "release-1" } })).status, 503);
    status({ managerId: "forged-manager" });
    assert.strictEqual((await request("/update/apply", { body: { release: "release-1" } })).status, 503);
    status({ state: "updating" });
    assert.strictEqual((await request("/update/apply", { body: { release: "release-1" } })).status, 409);
    status();
    env.STREAM_ROBOT_UPDATE_MODE = "image";
    assert.strictEqual((await request("/update/apply", { body: { release: "release-1" } })).status, 409);
    delete env.STREAM_ROBOT_UPDATE_MODE;
    assert.strictEqual((await (await request("/update/status")).json()).managed, true);
    const responses = await Promise.all([1, 2].map(() => request("/update/apply", { body: { release: "release-1" } })));
    assert.deepStrictEqual(responses.map(response => response.status).sort(), [202, 409]);
    const accepted = await responses.find(response => response.status === 202).json();
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(control, "request.json"), "utf8")), { id: accepted.requestId, release: "release-1" });
    assert.ok(!fs.readdirSync(control).some(file => file.endsWith(".tmp")));
    console.log("Update API passed: admin authentication, local health identity, manager heartbeat, image mode, paths and exclusive atomic queue.");
    const integration = spawnSync(process.execPath, ["-e", `
      process.env.STREAM_ROBOT_DATA_DIR = process.argv[1];
      process.env.STREAM_ROBOT_UPDATE_ADMIN_TOKEN = 'synthetic-web-integration-admin-token';
      const assert = require('assert');
      const {createWebApp} = require('./src/web');
      const server = createWebApp({getLoginInfo: async () => ({user_id:10001})}).app.listen(0, '127.0.0.1', async () => {
        try {
          const base = 'http://127.0.0.1:' + server.address().port;
          const headers = {'Content-Type':'application/json', Authorization:'Bearer ' + process.env.STREAM_ROBOT_UPDATE_ADMIN_TOKEN};
          assert.strictEqual((await fetch(base+'/api/update/apply', {method:'POST',headers,body:'{"release":"release-1"}'})).status,403);
          assert.strictEqual((await fetch(base+'/api/update/apply', {method:'POST',headers:{...headers,Origin:base,Authorization:'Bearer wrong'},body:'{"release":"release-1"}'})).status,401);
          assert.strictEqual((await fetch(base+'/api/update/apply', {method:'POST',headers:{...headers,Origin:base},body:'{"release":"release-1"}'})).status,503);
          assert.strictEqual((await fetch(base+'/api/update/status', {headers})).status,200);
          server.closeAllConnections();
          server.close(() => setTimeout(() => process.exit(0), 100));
        } catch(error) {console.error(error);server.closeAllConnections();server.close(() => setTimeout(() => process.exit(1), 100));}
      });
    `, path.join(root, "isolated-data")], { cwd: path.join(__dirname, ".."), encoding: "utf8", timeout: 15000 });
    assert.strictEqual(integration.status, 0, integration.stderr || integration.stdout);
    console.log("Real WebUI router passed: mounted update routes preserve Origin checks and require independent admin authentication.");
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
