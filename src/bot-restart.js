"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const RESTART_EXIT_CODE = 75;

function startReplacement(environment) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...process.execArgv, __filename, String(process.pid), ...process.argv.slice(2)], {
      stdio: "inherit",
      env: environment,
      // On Windows libuv otherwise terminates its child processes on exit.
      detached: process.platform === "win32",
      windowsHide: true
    });
    child.once("spawn", resolve);
    child.once("error", reject);
  });
}

function createBotRestart({ directory, environment, supervised, shutdown, cooldownMs,
  runExclusive = task => task(), now = Date.now }) {
  const receipt = path.join(directory, "admin-reboot.json");
  return {
    prepare() {
      const time = now();
      try {
        const previous = JSON.parse(fs.readFileSync(receipt, "utf8"));
        if (Number.isFinite(previous) && previous <= time && time - previous < cooldownMs) return null;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      fs.writeFileSync(receipt + ".tmp", JSON.stringify(time), { mode: 0o600 });
      fs.renameSync(receipt + ".tmp", receipt);

      return async function restart(stillAllowed = () => true) {
        try {
          const started = await runExclusive(async () => {
            if (!await stillAllowed()) return false;
            if (!supervised) {
              // The replacement waits for this PID to exit before opening the
              // same port and persistent runtime state.
              await startReplacement(environment);
            }
            await shutdown();
            return true;
          });
          if (!started) fs.rmSync(receipt, { force: true });
          return started;
        } catch (error) {
          fs.rmSync(receipt, { force: true });
          throw error;
        }
      };
    }
  };
}

module.exports = { createBotRestart, RESTART_EXIT_CODE };

if (require.main === module) {
  const parentPid = Number(process.argv[2]);
  const deadline = Date.now() + 20000;
  if (!Number.isSafeInteger(parentPid) || parentPid <= 1) process.exit(1);

  function waitForParent() {
    try {
      process.kill(parentPid, 0);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
      process.argv.splice(1, 2, path.join(__dirname, "index.js"));
      require("./index");
      return;
    }
    if (Date.now() >= deadline) {
      console.error("原 Bot 进程尚未退出，已取消启动替换进程。");
      process.exitCode = 1;
      return;
    }
    setTimeout(waitForParent, 50);
  }
  waitForParent();
}
