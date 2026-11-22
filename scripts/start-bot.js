"use strict";

const { spawn } = require("node:child_process");
const path = require("node:path");
const { RESTART_EXIT_CODE } = require("../src/bot-restart");

const entry = path.join(__dirname, "..", "src", "index.js");
const environment = { ...process.env, STREAM_ROBOT_LAUNCHER_PID: String(process.pid) };
let stopping = false;
let child;

function start() {
  child = spawn(process.execPath, [...process.execArgv, entry, ...process.argv.slice(2)], {
    env: environment,
    stdio: "inherit"
  });
  child.once("error", error => {
    console.error("启动 Bot 失败：" + error.message);
    process.exitCode = 1;
  });
  child.once("exit", (code, signal) => {
    if (!stopping && code === RESTART_EXIT_CODE) start();
    else process.exitCode = code ?? (signal === "SIGINT" ? 130 : 1);
  });
}

function stop(signal) {
  if (stopping) return;
  stopping = true;
  // A Windows console delivers Ctrl+C to both processes. Let the Bot's own
  // signal handler finish before using Windows' forceful child termination.
  if (process.platform !== "win32") child?.kill(signal);
  setTimeout(() => child?.kill(), 10000).unref();
}

process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));
start();
