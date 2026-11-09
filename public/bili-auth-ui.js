"use strict";

// Keep credentials out of the general settings form and all status responses.
(function () {
  var panel = document.getElementById("bili-auth-panel");
  if (!panel) return;
  var modal = document.getElementById("bili-auth-qr-modal");
  var cookieInput = document.getElementById("input-bili-auth-cookie");
  var tokenInput = document.getElementById("input-bili-auth-token");
  var autoRefreshInput = document.getElementById("bili-auth-auto-refresh");
  var qrBox = document.getElementById("bili-auth-qr-code");
  var qrMessage = document.getElementById("bili-auth-qr-message");
  var qrExpiry = document.getElementById("bili-auth-qr-expiry");
  var retryButton = document.getElementById("btn-retry-bili-auth-qr");
  var status = null;
  var requestTail = Promise.resolve();
  var pendingRequests = 0;
  var activeController = null;
  var modalOpen = false;
  var qrGeneration = 0;
  var qrSession = null;
  var pollTimer = null;
  var countdownTimer = null;
  var statusTimer = null;
  var returnFocus = null;
  var pageGone = false;

  function dateText(value) {
    var date = value ? new Date(value) : null;
    return date && Number.isFinite(date.getTime()) ? date.toLocaleString("zh-CN", { hour12: false }) : "—";
  }

  function updateControls() {
    var busy = pendingRequests > 0 || modalOpen || !!(status && status.busy);
    panel.setAttribute("aria-busy", pendingRequests > 0 ? "true" : "false");
    var buttons = panel.querySelectorAll("button, input");
    for (var i = 0; i < buttons.length; i++) buttons[i].disabled = busy;
    document.getElementById("btn-bili-auth-check").disabled = busy || !status || !status.cookieConfigured;
    document.getElementById("btn-bili-auth-refresh").disabled = busy || !status || !status.cookieConfigured || !status.refreshTokenConfigured;
    document.getElementById("btn-bili-auth-clear").disabled = busy || !status || (!status.cookieConfigured && !status.refreshTokenConfigured);
    retryButton.disabled = pendingRequests > 0;
  }

  function renderStatus(next) {
    if (!next || typeof next !== "object") return;
    status = next;
    var stateNames = { unknown: "待检查", valid: "已登录", expired: "登录已失效", error: "检查异常", "refresh-required": "需要续期" };
    var state = next.cookieConfigured ? (next.state || "unknown") : "empty";
    var stateBadge = document.getElementById("bili-auth-state");
    stateBadge.textContent = next.busy ? "处理中" : (state === "empty" ? "未登录" : (stateNames[state] || "待检查"));
    stateBadge.className = "bili-auth-state" + (state === "valid" ? " is-valid" : (state === "expired" || state === "error" || state === "refresh-required" ? " is-warning" : ""));
    var account = next.account || {};
    var accountText = account.name ? String(account.name) : "已保存登录凭证";
    if (account.uid) accountText += "（UID " + String(account.uid) + "）";
    document.getElementById("bili-auth-account").textContent = next.cookieConfigured ? accountText : "尚未配置 B站登录，请扫码或手动导入。";
    document.getElementById("bili-auth-message").textContent = next.message || (next.cookieConfigured && !next.refreshTokenConfigured ? "当前仅保存了 Cookie；扫码登录或补充配套的 ac_time_value 后可自动续期。" : "");
    var sources = { manual: "手动导入", qr: "扫码登录", legacy: "原有配置" };
    document.getElementById("bili-auth-source").textContent = next.cookieConfigured ? (sources[next.source] || "原有配置") : "—";
    document.getElementById("bili-auth-token").textContent = next.refreshTokenConfigured ? "已保存" : "未配置";
    document.getElementById("bili-auth-checked").textContent = dateText(next.lastCheckedAt);
    document.getElementById("bili-auth-refreshed").textContent = dateText(next.lastRefreshAt);
    autoRefreshInput.checked = next.autoRefresh === true;
    if (typeof currentConfig !== "undefined") currentConfig.dynamicCookieConfigured = !!next.cookieConfigured;
    updateControls();
  }

  // Serialize requests, including cancellation after a pending poll.
  function request(path, body) {
    pendingRequests++;
    updateControls();
    var task = requestTail.then(async function () {
      var controller = new AbortController();
      activeController = controller;
      var timeoutMs = ["import", "check", "refresh", "qr/poll"].includes(path) ? 90000 : 25000;
      var timeout = setTimeout(function () { controller.abort(); }, timeoutMs);
      try {
        var response = await fetch(robotUrl("/api/bili-auth/" + path), {
          method: body === undefined ? "GET" : "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal
        });
        var result = await response.json();
        if (!response.ok || !result.ok) throw new Error(result.error || "请求失败，请稍后重试。");
        return result;
      } catch (error) {
        if (error.name === "AbortError") throw new Error("请求超时，请检查网络后重试。");
        throw error;
      } finally {
        clearTimeout(timeout);
        if (activeController === controller) activeController = null;
      }
    }).finally(function () {
      pendingRequests--;
      updateControls();
    });
    requestTail = task.catch(function () {});
    return task;
  }

  function showError(error) {
    document.getElementById("bili-auth-message").textContent = error.message || "操作失败，请稍后重试。";
    showToast(error.message || "操作失败，请稍后重试。", "error");
  }

  async function loadStatus() {
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = null;
    try {
      var result = await request("status");
      if (!pageGone) {
        renderStatus(result.status);
        if (status && status.busy) statusTimer = setTimeout(function () { if (!modalOpen) loadStatus(); }, 4000);
      }
    } catch (error) {
      if (!pageGone) {
        document.getElementById("bili-auth-state").textContent = "读取失败";
        document.getElementById("bili-auth-account").textContent = "无法读取登录状态，可稍后重新进入此页面。";
        showError(error);
      }
    }
  }

  async function perform(path, body, successMessage) {
    if (pendingRequests || modalOpen) return;
    try {
      var result = await request(path, body);
      renderStatus(result.status);
      if (successMessage) showToast(successMessage, "success");
    } catch (error) {
      if (status) renderStatus(status);
      showError(error);
    }
  }

  function clearQrTimers() {
    if (pollTimer) clearTimeout(pollTimer);
    if (countdownTimer) clearInterval(countdownTimer);
    pollTimer = null;
    countdownTimer = null;
  }

  function cancelSession(id) {
    if (!id || pageGone) return Promise.resolve();
    return request("qr/cancel", { id: id }).catch(function () {});
  }

  function endQr(message, retry) {
    clearQrTimers();
    qrMessage.textContent = message;
    retryButton.hidden = !retry;
    qrBox.classList.toggle("is-inactive", retry);
    if (retry) qrExpiry.textContent = "请重新生成二维码后扫码。";
  }

  function closeQr() {
    if (!modalOpen) return;
    var id = qrSession && qrSession.id;
    qrGeneration++;
    qrSession = null;
    modalOpen = false;
    clearQrTimers();
    modal.style.display = "none";
    qrBox.replaceChildren();
    document.body.classList.remove("modal-open");
    cancelSession(id).then(function () {
      if (!pageGone && !modalOpen) return loadStatus();
    }).then(function () {
      if (!pageGone && !modalOpen && returnFocus && document.contains(returnFocus)) returnFocus.focus();
    });
    updateControls();
    if (!pendingRequests && returnFocus && document.contains(returnFocus)) returnFocus.focus();
  }

  function updateCountdown(generation) {
    if (!modalOpen || generation !== qrGeneration || !qrSession) return;
    var seconds = Math.ceil((qrSession.expiresAt - Date.now()) / 1000);
    if (seconds <= 0) {
      endQr("二维码已过期，请重新生成。", true);
      return;
    }
    qrExpiry.textContent = "二维码有效期剩余 " + Math.floor(seconds / 60) + " 分 " + seconds % 60 + " 秒";
  }

  async function pollQr(generation) {
    if (!modalOpen || generation !== qrGeneration || !qrSession) return;
    if (qrSession.expiresAt <= Date.now()) { endQr("二维码已过期，请重新生成。", true); return; }
    var id = qrSession.id;
    try {
      var result = await request("qr/poll", { id: id });
      if (!modalOpen || generation !== qrGeneration) return;
      if (result.state === "success") {
        qrSession = null;
        clearQrTimers();
        cookieInput.value = "";
        tokenInput.value = "";
        renderStatus(result.status);
        closeQr();
        showToast("B站扫码登录成功，登录凭证已更新", "success");
        return;
      }
      if (result.state === "expired") {
        endQr("二维码已过期，请重新生成。", true);
        return;
      }
      if (result.state !== "waiting" && result.state !== "scanned") throw new Error("暂时无法确认扫码状态，请重新生成二维码。");
      if (qrSession.expiresAt <= Date.now()) { endQr("二维码已过期，请重新生成。", true); return; }
      qrMessage.textContent = result.state === "scanned" ? "已扫码，请在手机上确认登录。" : "等待扫码，请打开哔哩哔哩手机 App。";
      pollTimer = setTimeout(function () { pollQr(generation); }, 4000);
    } catch (error) {
      if (modalOpen && generation === qrGeneration) endQr(error.message, true);
    }
  }

  async function generateQr() {
    if (!modalOpen || pendingRequests) return;
    var generation = ++qrGeneration;
    var previousId = qrSession && qrSession.id;
    qrSession = null;
    clearQrTimers();
    qrBox.replaceChildren();
    qrBox.classList.remove("is-inactive");
    qrMessage.textContent = "正在生成二维码…";
    qrExpiry.textContent = "";
    retryButton.hidden = true;
    try {
      if (previousId) await cancelSession(previousId);
      if (!modalOpen || generation !== qrGeneration) return;
      var result = await request("qr", {});
      if (!modalOpen || generation !== qrGeneration) {
        cancelSession(result.id);
        return;
      }
      qrSession = { id: result.id, expiresAt: new Date(result.expiresAt).getTime() };
      if (!result.id || !Number.isFinite(qrSession.expiresAt)) throw new Error("二维码生成失败，请重新尝试。");
      if (typeof qrcode !== "function") throw new Error("二维码组件未能加载，请刷新页面重试。");
      var parsedUrl = new URL(result.url);
      if (parsedUrl.protocol !== "https:" || !["passport.bilibili.com", "account.bilibili.com"].includes(parsedUrl.hostname) || parsedUrl.username || parsedUrl.password || parsedUrl.port) throw new Error("二维码地址异常，请稍后重试。");
      var encoder = qrcode(0, "M");
      encoder.addData(parsedUrl.href);
      encoder.make();
      // The SVG is generated locally; no server-provided markup enters the DOM.
      qrBox.innerHTML = encoder.createSvgTag({ cellSize: 5, margin: 20, scalable: true });
      var svg = qrBox.querySelector("svg");
      if (svg) svg.setAttribute("aria-hidden", "true");
      qrMessage.textContent = "等待扫码，请打开哔哩哔哩手机 App。";
      updateCountdown(generation);
      if (qrSession.expiresAt <= Date.now()) return;
      countdownTimer = setInterval(function () { updateCountdown(generation); }, 1000);
      pollTimer = setTimeout(function () { pollQr(generation); }, 4000);
    } catch (error) {
      if (modalOpen && generation === qrGeneration) endQr(error.message, true);
    }
  }

  function openQr() {
    if (pendingRequests || modalOpen) return;
    returnFocus = document.activeElement;
    modalOpen = true;
    modal.style.display = "flex";
    document.body.classList.add("modal-open");
    document.getElementById("btn-close-bili-auth-qr").focus();
    updateControls();
    generateQr();
  }

  document.getElementById("btn-bili-auth-qr").addEventListener("click", openQr);
  document.getElementById("btn-close-bili-auth-qr").addEventListener("click", closeQr);
  document.getElementById("btn-cancel-bili-auth-qr").addEventListener("click", closeQr);
  retryButton.addEventListener("click", generateQr);
  modal.addEventListener("click", function (event) { if (event.target === modal) closeQr(); });
  document.addEventListener("keydown", function (event) {
    if (!modalOpen) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      closeQr();
    } else if (event.key === "Tab") {
      var focusable = Array.prototype.filter.call(modal.querySelectorAll("button"), function (button) { return !button.disabled && !button.hidden; });
      var first = focusable[0];
      var last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || !modal.contains(document.activeElement))) {
        event.preventDefault(); last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !modal.contains(document.activeElement))) {
        event.preventDefault(); first.focus();
      }
    }
  }, true);

  document.getElementById("bili-auth-import-form").addEventListener("submit", async function (event) {
    event.preventDefault();
    if (pendingRequests || modalOpen) return;
    var cookie = cookieInput.value.trim();
    var token = tokenInput.value.trim();
    if (!cookie) { showToast("请填写完整 Cookie", "error"); cookieInput.focus(); return; }
    try {
      var result = await request("import", { cookie: cookie, refreshToken: token, autoRefresh: autoRefreshInput.checked });
      cookieInput.value = "";
      tokenInput.value = "";
      document.getElementById("bili-auth-import-details").open = false;
      renderStatus(result.status);
      showToast("B站登录凭证已导入", "success");
    } catch (error) { showError(error); }
  });
  document.getElementById("btn-bili-auth-check").addEventListener("click", function () { perform("check", {}, "登录状态已更新"); });
  document.getElementById("btn-bili-auth-refresh").addEventListener("click", function () { perform("refresh", {}, "续期检查已完成，请查看当前状态"); });
  autoRefreshInput.addEventListener("change", function () { perform("settings", { autoRefresh: autoRefreshInput.checked }, "自动续期设置已保存"); });
  document.getElementById("btn-bili-auth-clear").addEventListener("click", async function () {
    if (pendingRequests || modalOpen) return;
    if (!window.confirm("清除已保存的 B站 Cookie 和刷新凭证？需要登录的功能将暂时不可用。")) return;
    cookieInput.value = "";
    tokenInput.value = "";
    await perform("clear", {}, "B站登录凭证已清除");
  });
  // Reopening the settings page also refreshes state changed by scheduled renewal.
  document.querySelectorAll("[data-view-target='settings'], [data-settings-tab='basic']").forEach(function (button) {
    button.addEventListener("click", function () { if (!pendingRequests && !modalOpen) loadStatus(); });
  });
  window.addEventListener("pagehide", function () {
    pageGone = true;
    qrGeneration++;
    clearQrTimers();
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = null;
    cookieInput.value = "";
    tokenInput.value = "";
    if (activeController) activeController.abort();
    if (qrSession && qrSession.id) {
      var payload = new Blob([JSON.stringify({ id: qrSession.id })], { type: "application/json" });
      if (navigator.sendBeacon) navigator.sendBeacon(robotUrl("/api/bili-auth/qr/cancel"), payload);
    }
    qrSession = null;
    modalOpen = false;
    modal.style.display = "none";
    qrBox.replaceChildren();
    document.body.classList.remove("modal-open");
  });
  window.addEventListener("pageshow", function (event) {
    if (event.persisted) { pageGone = false; loadStatus(); }
  });
  loadStatus();
})();
