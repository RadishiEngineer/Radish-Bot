"use strict";

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const ROOT = path.join(__dirname, "..");
const PREFIX = "@@OCR@@";
const MAX_INPUT = 8 * 1024 * 1024;
const MAX_BUFFERED_CHARS = 32 * 1024 * 1024;
const MAX_OUTPUT = 256 * 1024;

function defaultPython() {
  const candidate = path.join(ROOT, ".venv-ocr", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  return fs.existsSync(candidate) ? candidate : (process.platform === "win32" ? "python" : "python3");
}

// 只有一个 CPU 推理进程。超时后终止进程，避免后台继续堆积识别任务。
function createLocalOcr(options = {}) {
  const timeout = options.timeoutMs || Math.max(1000, Math.min(120000, Number(process.env.LOCAL_OCR_TIMEOUT_MS) || 20000));
  const startupTimeout = options.startupTimeoutMs || 30000;
  let child = null, ready = null, readyResolve, readyReject, startupTimer;
  let active = null, queue = [], sequence = 0, output = "", stopped = false, retryAfter = 0;

  function fail(error, worker) {
    if (worker && worker !== child) return;
    clearTimeout(startupTimer);
    const old = child; child = null; ready = null; output = "";
    if (readyReject) readyReject(error);
    readyResolve = readyReject = null;
    const pending = active ? [active, ...queue] : queue;
    active = null; queue = [];
    for (const item of pending) { clearTimeout(item.timer); item.reject(error); }
    retryAfter = Date.now() + (options.retryDelayMs === undefined ? 30000 : options.retryDelayMs);
    if (old) { old.stdin.destroy(); old.kill(); }
  }

  function pump() {
    if (active || !queue.length || !ready || !child || !child.ocrReady) return;
    active = queue.shift();
    const item = active, worker = child;
    item.timer = setTimeout(() => fail(new Error("本地 OCR 识别超时，已终止识别进程"), worker), timeout);
    worker.stdin.write(JSON.stringify({ id: item.id, image: item.image }) + "\n", error => {
      if (error) fail(new Error("本地 OCR 输入通道异常"), worker);
    });
  }

  function lineReceived(line, worker) {
    if (worker !== child || !line.startsWith(PREFIX)) return;
    let result;
    try { result = JSON.parse(line.slice(PREFIX.length)); } catch (_) { return fail(new Error("本地 OCR 返回格式无效"), worker); }
    if (result.ready === true && readyResolve) {
      clearTimeout(startupTimer); worker.ocrReady = true;
      readyResolve(); readyResolve = readyReject = null; pump(); return;
    }
    if (result.fatal) return fail(new Error("本地 OCR 启动失败，请运行 OCR 安装脚本并检查模型文件"), worker);
    if (!active || result.id !== active.id) return fail(new Error("本地 OCR 响应标识异常"), worker);
    const item = active; active = null; clearTimeout(item.timer);
    if (result.error) item.reject(new Error("本地 OCR 无法识别此图片"));
    else if (!Array.isArray(result.texts) || result.texts.length > 2000 || result.texts.some(entry =>
      !entry || typeof entry.text !== "string" || typeof entry.confidence !== "number" ||
      !Number.isFinite(entry.confidence) || entry.confidence < 0 || entry.confidence > 1)) {
      item.reject(new Error("本地 OCR 返回格式无效"));
    } else item.resolve(result);
    pump();
  }

  function start() {
    if (ready) return ready;
    if (stopped) return Promise.reject(new Error("本地 OCR 已停止"));
    if (Date.now() < retryAfter) return Promise.reject(new Error("本地 OCR 暂不可用，稍后重试"));
    ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    const promise = ready;
    try {
      child = spawn(options.python || process.env.LOCAL_OCR_PYTHON || defaultPython(),
        options.args || ["-u", path.join(ROOT, "ocr", "worker.py")], {
          cwd: ROOT, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" }
        });
      const worker = child;
      // 不记录底层库输出，防止图片文字、路径和下载地址进入日志。
      worker.stderr.resume();
      worker.stdin.on("error", () => fail(new Error("本地 OCR 输入通道已关闭"), worker));
      worker.stdout.setEncoding("utf8");
      worker.stdout.on("data", chunk => {
        if (worker !== child) return;
        output += chunk;
        if (Buffer.byteLength(output) > MAX_OUTPUT) return fail(new Error("本地 OCR 响应超过限制"), worker);
        let end;
        while ((end = output.indexOf("\n")) !== -1) {
          const line = output.slice(0, end); output = output.slice(end + 1);
          lineReceived(line, worker);
        }
      });
      worker.on("error", () => fail(new Error("本地 OCR Python 不可用，请运行 OCR 安装脚本"), worker));
      worker.on("exit", () => fail(new Error("本地 OCR 进程退出，请检查依赖和模型"), worker));
      startupTimer = setTimeout(() => fail(new Error("本地 OCR 启动超时，请先初始化模型"), worker), startupTimeout);
    } catch (_) { fail(new Error("本地 OCR 进程无法启动")); }
    return promise;
  }

  return {
    async recognize(image) {
      if (typeof image !== "string" || image.length > Math.ceil(MAX_INPUT / 3) * 4 + 64 ||
        !/^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(image)) {
        throw new Error("本地 OCR 图片输入无效或超过 8MB");
      }
      const buffered = queue.reduce((total, item) => total + item.image.length, active?.image.length || 0);
      if (queue.length >= 40 || buffered + image.length > MAX_BUFFERED_CHARS) throw new Error("本地 OCR 队列已满");
      // 在等待启动前入队，防止并发初始化请求绕过队列限制。
      return new Promise((resolve, reject) => {
        queue.push({ id: ++sequence, image, resolve, reject });
        start().then(pump, error => {
          const pending = queue; queue = [];
          pending.forEach(item => item.reject(error));
        });
      });
    },
    close() { stopped = true; fail(new Error("本地 OCR 已停止")); }
  };
}

let instance;
function recognizeLocalImage(image) {
  if (!instance) instance = createLocalOcr();
  return instance.recognize(image);
}
function closeLocalOcr() { if (instance) instance.close(); }
async function recognizeModerationImage(image, context) {
  return recognizeLocalImage(await context.loadImageData());
}

module.exports = { createLocalOcr, recognizeLocalImage, recognizeModerationImage, closeLocalOcr };
