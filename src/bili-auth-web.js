"use strict";

// Keep credentials out of every response, including future manager extensions.
function publicStatus(value) {
  value = value || {};
  var account = value.account || {};
  return {
    cookieConfigured: value.cookieConfigured === true,
    refreshTokenConfigured: value.refreshTokenConfigured === true,
    autoRefresh: value.autoRefresh !== false,
    source: ["manual", "qr", "legacy"].includes(value.source) ? value.source : "legacy",
    account: { uid: String(account.uid || ""), name: String(account.name || "") },
    state: value.state || "unknown",
    message: value.message || "",
    lastCheckedAt: value.lastCheckedAt || 0,
    lastRefreshAt: value.lastRefreshAt || 0,
    updatedAt: value.updatedAt || 0,
    busy: value.busy === true
  };
}

function registerBiliAuthRoutes(router, manager) {
  router.use("/bili-auth", function (req, res, next) {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  function errorResponse(res, error) {
    // Only this module's predefined public errors may reach the browser.
    if (error && error.name === "BiliAuthError") {
      return res.status(error.statusCode || 400).json({ ok: false, code: error.code, error: error.message });
    }
    res.status(502).json({ ok: false, error: "登录操作失败，请稍后重试" });
  }
  function statusRoute(path, operation) {
    router.post("/bili-auth/" + path, async function (req, res) {
      try {
        await operation(req.body || {});
        res.json({ ok: true, status: publicStatus(manager.getStatus()) });
      } catch (error) { errorResponse(res, error); }
    });
  }
  router.get("/bili-auth/status", function (req, res) {
    try { res.json({ ok: true, status: publicStatus(manager.getStatus()) }); }
    catch (error) { errorResponse(res, error); }
  });
  statusRoute("import", function (body) {
    return manager.importCredentials({ cookie: body.cookie, refreshToken: body.refreshToken, autoRefresh: body.autoRefresh });
  });
  statusRoute("check", function () { return manager.check(); });
  statusRoute("refresh", function () { return manager.refresh(); });
  statusRoute("clear", function () { return manager.importCredentials({ cookie: "", refreshToken: "" }); });
  statusRoute("settings", function (body) {
    if (typeof body.autoRefresh !== "boolean") {
      var error = new Error("自动续期设置必须为开或关");
      error.name = "BiliAuthError";
      error.statusCode = 400;
      error.code = "INVALID_SETTINGS";
      throw error;
    }
    return manager.setAutoRefresh(body.autoRefresh);
  });
  router.post("/bili-auth/qr", async function (req, res) {
    try {
      var qr = await manager.createQr();
      res.json({ ok: true, id: qr.id, url: qr.url, expiresAt: qr.expiresAt });
    } catch (error) { errorResponse(res, error); }
  });
  router.post("/bili-auth/qr/poll", async function (req, res) {
    try {
      var result = await manager.pollQr((req.body || {}).id);
      var out = { ok: true, state: result.state };
      if (result.status) out.status = publicStatus(manager.getStatus());
      res.json(out);
    } catch (error) { errorResponse(res, error); }
  });
  router.post("/bili-auth/qr/cancel", async function (req, res) {
    try {
      await manager.cancelQr((req.body || {}).id);
      res.json({ ok: true });
    } catch (error) { errorResponse(res, error); }
  });
}

module.exports = { registerBiliAuthRoutes, publicStatus };
