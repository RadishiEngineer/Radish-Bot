"use strict";
const assert = require("assert");
const path = require("path");
const { spawnSync } = require("child_process");
const result = spawnSync(process.execPath, ["src/index.js"], {
  cwd: path.join(__dirname, ".."), encoding: "utf8", timeout: 15000,
  env: { ...process.env, STREAM_ROBOT_MANAGED: "1", STREAM_ROBOT_MANAGER_PID: String(process.pid),
    STREAM_ROBOT_MANAGER_ID: "synthetic-unrecorded-manager", STREAM_ROBOT_INSTANCE_ID: "synthetic-unrecorded-instance" }
});
assert.strictEqual(result.status, 1, result.stderr);
assert.ok(result.stderr.includes("未收到托管器的持久启动记录"), result.stderr);
assert.ok(!result.stdout.includes("Stream-Robot"), "An unrecorded child must not initialize bot services or data");
console.log("Managed start gate passed: an unrecorded child cannot initialize the bot or mutate application data.");
