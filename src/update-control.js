"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

function equalSecret(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string" || !expected) return false;
  return crypto.timingSafeEqual(crypto.createHash("sha256").update(actual).digest(),
    crypto.createHash("sha256").update(expected).digest());
}

function loopback(address) {
  return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address);
}

// The web process only queues a local release; it never executes package scripts or changes code.
function registerUpdateRoutes(router, options) {
  options = options || {};
  const env = options.env || process.env;
  const root = path.resolve(options.root || path.join(__dirname, ".."));
  const control = path.join(root, "data", "update-control");
  const version = options.version || require("../package.json").version;

  function safeFile(file, allowMissing) {
    const relative = path.relative(root, file);
    if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Unsafe path");
    let current = root;
    for (const component of relative.split(path.sep)) {
      current = path.join(current, component);
      try {
        if (fs.lstatSync(current).isSymbolicLink()) throw new Error("Unsafe symlink");
      } catch (error) {
        if (allowMissing && error.code === "ENOENT") continue;
        throw error;
      }
    }
    return file;
  }

  function readStatus() {
    const file = safeFile(path.join(control, "status.json"));
    if (fs.statSync(file).size > 65536) throw new Error("Invalid status");
    const status = JSON.parse(fs.readFileSync(file, "utf8"));
    const heartbeat = Date.parse(status.heartbeatAt || status.updatedAt);
    if (env.STREAM_ROBOT_MANAGED !== "1" || !env.STREAM_ROBOT_MANAGER_ID ||
        status.managerId !== env.STREAM_ROBOT_MANAGER_ID || !Number.isFinite(heartbeat) ||
        Date.now() - heartbeat > 10000 || heartbeat - Date.now() > 5000) throw new Error("Manager unavailable");
    return status;
  }

  function admin(req, res, next) {
    res.set("Cache-Control", "no-store");
    const token = env.STREAM_ROBOT_UPDATE_ADMIN_TOKEN || "";
    if (!/^[\x21-\x7e]{32,512}$/.test(token)) {
      return res.status(503).json({ ok: false, error: "未配置有效的更新管理员令牌" });
    }
    const authorization = req.headers.authorization || "";
    if (!authorization.startsWith("Bearer ") || !equalSecret(authorization.slice(7), token)) {
      return res.status(401).json({ ok: false, error: "需要更新管理员权限" });
    }
    next();
  }

  router.get("/update/health", function (req, res) {
    res.set("Cache-Control", "no-store");
    if (!loopback(req.socket.remoteAddress) || !equalSecret(req.headers["x-update-health-token"], env.STREAM_ROBOT_HEALTH_TOKEN)) {
      return res.status(403).json({ ok: false });
    }
    res.json({ ok: true, version: version, pid: process.pid, instance: env.STREAM_ROBOT_INSTANCE_ID || "" });
  });

  router.get("/update/status", admin, function (req, res) {
    if (env.STREAM_ROBOT_UPDATE_MODE === "image") return res.json({ ok: true, version: version, mode: "image", managed: false });
    try {
      const status = readStatus();
      res.json({ ok: true, version: version, managed: true, state: status.state,
        requestId: status.requestId || null, updatedAt: status.updatedAt, heartbeatAt: status.heartbeatAt,
        lastUpdate: status.lastUpdate ? { id: status.lastUpdate.id, release: status.lastUpdate.release,
          ok: status.lastUpdate.ok === true, version: status.lastUpdate.version, at: status.lastUpdate.at,
          error: status.lastUpdate.ok === false ? "更新失败，请检查本地更新程序日志" : undefined } : null });
    } catch (_) {
      res.json({ ok: true, version: version, managed: false, state: "unmanaged" });
    }
  });

  router.post("/update/apply", admin, function (req, res) {
    if (env.STREAM_ROBOT_UPDATE_MODE === "image") {
      return res.status(409).json({ ok: false, error: "Docker 部署请更新 Bot 镜像" });
    }
    const release = req.body && req.body.release;
    if (typeof release !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(release) || release.endsWith(".")) {
      return res.status(400).json({ ok: false, error: "无效的本地发布包名称" });
    }
    let temporary;
    try {
      const status = readStatus();
      if (status.state !== "running") {
        return res.status(409).json({ ok: false, error: "更新程序尚未就绪" });
      }
      const manifest = safeFile(path.join(root, "update-inbox", release, "manifest.json"));
      if (!fs.statSync(manifest).isFile()) throw new Error("Missing manifest");
      const requestPath = safeFile(path.join(control, "request.json"), true);
      const id = crypto.randomUUID();
      temporary = path.join(control, ".request-" + id + ".tmp");
      const descriptor = fs.openSync(temporary, "wx", 0o600);
      try {
        fs.writeFileSync(descriptor, JSON.stringify({ id: id, release: release }) + "\n");
        fs.fsyncSync(descriptor);
      } finally { fs.closeSync(descriptor); }
      // Atomic create-if-absent also prevents the manager from reading a partially written request.
      fs.linkSync(temporary, requestPath);
      fs.unlinkSync(temporary);
      temporary = undefined;
      res.status(202).json({ ok: true, requestId: id });
    } catch (error) {
      res.status(error.code === "EEXIST" ? 409 : 503).json({ ok: false,
        error: error.code === "EEXIST" ? "已有待处理更新" : "外部更新程序不可用或本地发布包未就绪" });
    } finally {
      if (temporary) { try { fs.unlinkSync(temporary); } catch (_) { /* best effort */ } }
    }
  });
}

module.exports = { registerUpdateRoutes, equalSecret };
