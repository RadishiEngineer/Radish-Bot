"use strict";

(function () {
  var byId = function (id) { return document.getElementById("onebot-" + id); };
  var request = function (path, method, data) { return api("/api/onebot/" + path, method, data); };
  var active = false;
  var selectedSettings;
  var adapterConfig;
  var loginState;
  var loginTimer;
  var loginSequence = 0;
  var qrValue;

  function feedback(element, message, isError) {
    element.textContent = message;
    element.hidden = !message;
    element.toggleAttribute("data-error", Boolean(isError));
  }

  async function withButton(button, status, operation) {
    if (button.disabled) return;
    button.disabled = true;
    try { await operation(); }
    catch (error) { feedback(status, error.message, true); }
    finally { button.disabled = false; }
  }

  function renderSettings(result) {
    selectedSettings = result;
    var settings = result.settings;
    var napcat = result.napcat;
    byId("deployment").textContent = {
      compose: napcat.canStart ? "Docker Compose · 页面启动" : "Docker Compose · 自动启动",
      windows: "Windows 本机", linux: "Linux 本机", external: "外部 NapCat"
    }[napcat.deployment] || "";
    byId("start-napcat").hidden = !napcat.canStart || ["online", "scan", "confirming", "starting", "waiting"].includes(loginState);
    byId("http-url").value = settings.httpUrl;
    byId("event-port").value = settings.eventPort || "";
    ["http-token", "event-token"].forEach(function (id) { byId(id).value = ""; });
    byId("http-token").placeholder = settings.tokenConfigured ? "已设置，留空保留" : "至少 16 个字符";
    byId("event-token").placeholder = settings.eventTokenConfigured ? "已设置，留空保留" : "至少 16 个字符";
    byId("disable-events").checked = !settings.eventTokenConfigured;
    ["http-url", "http-token", "event-port"].forEach(function (id) { byId(id).readOnly = settings.managed; });
    byId("event-token").readOnly = settings.managed;
    byId("event-token").disabled = !settings.managed && !settings.eventTokenConfigured;
    byId("disable-events-label").hidden = settings.managed;
    byId("save-bot").hidden = settings.managed;
    byId("restart-bot").hidden = !settings.restartRequired || !result.canRestart;
    byId("settings-description").textContent = settings.managed
      ? "Compose 自动配置 Bot 的默认连接和事件签名。"
      : settings.restartRequired ? "配置已保存，重启 Bot 后生效。" : "HTTP 令牌和事件签名应与 NapCat 的对应适配器一致。";
    var callback = settings.managed
      ? "http://stream-robot:" + settings.callbackPort + "/onebot/event"
      : "端口 " + settings.callbackPort + " · /onebot/event";
    byId("callback").textContent = (result.eventBindFailed ? "当前回调端口启动失败，请检查端口占用。"
      : settings.eventTokenConfigured ? "回调 " + callback : "事件回调已停用") +
      (result.lastEventAt ? " · 最近收到签名事件 " + new Date(result.lastEventAt).toLocaleString() : "");
  }

  function showLogin(state, message, nextQr) {
    var previous = loginState;
    loginState = state;
    var labels = { online: "已登录", scan: "待扫码", confirming: "登录确认中", starting: "启动中",
      waiting: "等待二维码", expired: "二维码已过期", offline: "未连接", failed: "启动失败", auth: "需要验证" };
    byId("login-badge").textContent = labels[state] || "检查中";
    byId("login-badge").dataset.state = state === "online" ? "on" : ["failed", "expired", "auth"].includes(state) ? "blocked" : "off";
    var hints = { online: "QQ 已登录，可以读取 NapCat 网络适配器。", scan: "用手机 QQ 扫码并确认登录。",
      confirming: "请在手机上确认，随后等待 OneBot 服务加载。",
      starting: "正在等待 NapCat WebUI 就绪。", waiting: "正在等待 QQ 生成二维码。", expired: "请刷新二维码后重新扫码。",
      failed: "请检查本机 NapCat 启动器和运行日志。", offline: "NapCat WebUI 暂不可用。" };
    if (state === "offline" && selectedSettings?.napcat.canStart && !message) hints.offline = "启动 NapCat 后可在这里扫码。";
    byId("login-message").textContent = message || hints[state] || "";
    byId("login-message").removeAttribute("data-error");
    byId("start-napcat").hidden = !selectedSettings?.napcat.canStart || !["offline", "failed"].includes(state);
    byId("refresh-qr").hidden = !["scan", "waiting", "expired"].includes(state);
    byId("unlock-form").hidden = state !== "auth";
    if (!nextQr) {
      byId("qr").removeAttribute("src");
      byId("qr-panel").hidden = true;
      qrValue = null;
    } else if (nextQr !== qrValue) {
      try {
        var code = qrcode(0, "M");
        code.addData(nextQr);
        code.make();
        byId("qr").src = code.createDataURL(5, 20);
        byId("qr-panel").hidden = false;
        qrValue = nextQr;
      } catch (_) {
        byId("login-message").textContent = "二维码渲染失败，请刷新二维码。";
      }
    }
    if (active && state === "online" && previous !== "online" && !adapterConfig) byId("load-adapters").click();
  }

  function stopPolling() {
    clearTimeout(loginTimer);
    loginSequence++;
  }

  async function checkLogin() {
    var sequence = ++loginSequence;
    clearTimeout(loginTimer);
    try {
      var result = await request("napcat/login");
      if (active && sequence === loginSequence) showLogin(result.state, "", result.qrcode);
    } catch (error) {
      if (active && sequence === loginSequence) {
        showLogin(error.code === "NAPCAT_TOTP_REQUIRED" ? "auth" : "offline",
          error.message === "无法连接 NapCat WebUI。" && selectedSettings?.napcat.canStart ? "" : error.message);
      }
    }
    if (sequence === loginSequence && active && ["scan", "waiting", "confirming", "starting"].includes(loginState)) {
      loginTimer = setTimeout(checkLogin, 2500);
    }
  }

  async function loadPage() {
    var result = await request("settings");
    renderSettings(result);
    byId("content").hidden = false;
    feedback(byId("page-error"), "");
    if (active) await checkLogin();
  }

  document.addEventListener("stream-robot:view", function (event) {
    active = event.detail === "onebot";
    if (active) {
      if (selectedSettings) checkLogin();
      else byId("reload").click();
    } else {
      stopPolling();
      byId("qr").removeAttribute("src");
      byId("qr-panel").hidden = true;
      qrValue = null;
    }
  });

  byId("reload").addEventListener("click", function () { withButton(this, byId("page-error"), loadPage); });
  byId("start-napcat").addEventListener("click", function () {
    withButton(this, byId("login-message"), async function () {
      var result = await request("napcat/start", "POST");
      if (!active) return;
      if (result.state === "starting") showLogin("starting");
      await checkLogin();
    });
  });
  byId("refresh-qr").addEventListener("click", function () {
    stopPolling();
    withButton(this, byId("login-message"), async function () {
      try {
        var result = await request("napcat/refresh-qr", "POST");
        if (active) showLogin(result.state, "", result.qrcode);
      } finally {
        if (active) loginTimer = setTimeout(checkLogin, 2500);
      }
    });
  });
  byId("unlock-form").addEventListener("submit", function (event) {
    event.preventDefault();
    withButton(this.querySelector("button"), byId("login-message"), async function () {
      var field = byId("totp");
      var code = field.value;
      field.value = "";
      await request("napcat/unlock", "POST", { code: code });
      if (active) await checkLogin();
    });
  });

  function botInputs() {
    return { httpUrl: byId("http-url").value.trim(), token: byId("http-token").value };
  }

  byId("disable-events").addEventListener("change", function () { byId("event-token").disabled = this.checked; });
  byId("bot-form").addEventListener("submit", function (event) {
    event.preventDefault();
    withButton(byId("save-bot"), byId("bot-status"), async function () {
      var settings = await request("settings", "PUT", {
        ...botInputs(), revision: selectedSettings.settings.revision, eventPort: Number(byId("event-port").value),
        eventToken: byId("event-token").value, disableEvents: byId("disable-events").checked
      });
      renderSettings({ ...selectedSettings, settings: settings.settings });
      feedback(byId("bot-status"), settings.settings.restartRequired ? "已保存。重启 Bot 后应用配置。" : "连接配置已保存。");
    });
  });
  byId("test").addEventListener("click", function () {
    withButton(this, byId("bot-status"), async function () {
      feedback(byId("bot-status"), "正在测试 OneBot 连接…");
      var account = await request("test", "POST", botInputs());
      feedback(byId("bot-status"), "连接成功 · " + (account.nickname || "QQ") + "（" + account.account + "）");
    });
  });
  byId("restart-bot").addEventListener("click", function () {
    withButton(this, byId("bot-status"), async function () {
      await request("restart", "POST");
      feedback(byId("bot-status"), "Bot 正在重启，稍后点「刷新状态」确认配置。");
    });
  });

  function adapterForm(side, selected) {
    var server = side === "server";
    var form = document.createElement("form");
    form.className = "onebot-adapter";
    var heading = document.createElement("h3");
    heading.textContent = server ? "HTTP 服务端" : "HTTP 客户端";
    form.appendChild(heading);
    var entries = server ? adapterConfig.servers : adapterConfig.clients;
    var input = function (caption, type, maxLength) {
      var label = document.createElement("label");
      label.className = "form-group";
      label.textContent = caption;
      var element = document.createElement(type === "select" ? "select" : "input");
      if (type !== "select") element.type = type;
      if (maxLength) element.maxLength = maxLength;
      element.className = "form-control";
      label.appendChild(element);
      form.appendChild(label);
      return element;
    };
    var choose = input("选择适配器", "select");
    entries.forEach(function (item, index) {
      var option = new Option(item.name + (item.managed ? "（Compose 托管）" : ""), String(index));
      choose.add(option);
    });
    choose.add(new Option("新增适配器", "new"));
    choose.value = selected === undefined ? (entries.length ? "0" : "new") : selected;
    var existing = entries[Number(choose.value)];
    var name = input("名称", "text", 80);
    name.value = existing?.name || (server ? "stream-robot-http" : "stream-robot-events");
    if (selectedSettings.napcat.managedAdapters && !existing) name.value = "";
    name.required = true;
    var endpoint = input(server ? "监听地址" : "事件上报地址", server ? "text" : "url", 2048);
    endpoint.value = (server ? existing?.host : existing?.url) || (server ? "127.0.0.1"
      : "http://127.0.0.1:" + selectedSettings.settings.callbackPort + "/onebot/event");
    endpoint.required = true;
    var port = server ? input("监听端口", "number") : null;
    if (port) {
      port.min = "1"; port.max = "65535"; port.required = true;
      port.value = existing?.port || 3000;
    }
    var token = input(server ? "HTTP 令牌" : "事件签名令牌", "password", 256);
    token.autocomplete = "new-password";
    token.placeholder = existing?.tokenConfigured ? "已设置，留空保留" : "至少 16 个字符";
    var toggle = document.createElement("label");
    toggle.className = "onebot-check";
    var enabled = document.createElement("input");
    enabled.type = "checkbox";
    enabled.checked = existing?.enabled ?? true;
    toggle.append(enabled, "启用此适配器");
    form.appendChild(toggle);
    var actions = document.createElement("div");
    actions.className = "onebot-actions";
    var save = document.createElement("button");
    save.type = "submit";
    save.className = "btn btn-primary";
    save.textContent = "保存适配器";
    save.hidden = Boolean(existing?.managed);
    [name, endpoint, port, token, enabled].filter(Boolean).forEach(function (element) { element.disabled = Boolean(existing?.managed); });
    actions.appendChild(save);
    form.appendChild(actions);
    choose.addEventListener("change", function () { form.replaceWith(adapterForm(side, this.value)); });
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      withButton(save, byId("adapter-status"), async function () {
        var adapter = { originalName: existing?.name ?? null, name: name.value.trim(), enabled: enabled.checked, token: token.value };
        if (server) { adapter.host = endpoint.value.trim(); adapter.port = Number(port.value); }
        else adapter.url = endpoint.value.trim();
        adapterConfig = await request("napcat/adapters", "PUT", { revision: adapterConfig.revision, [side]: adapter });
        var list = server ? adapterConfig.servers : adapterConfig.clients;
        form.replaceWith(adapterForm(side, String(list.findIndex(function (item) { return item.name === adapter.name; }))));
        feedback(byId("adapter-status"), "NapCat 适配器已保存。可以在「Bot 连接」中测试。");
      });
    });
    return form;
  }

  byId("load-adapters").addEventListener("click", function () {
    withButton(this, byId("adapter-status"), async function () {
      adapterConfig = await request("napcat/adapters");
      var grid = byId("adapter-grid");
      grid.replaceChildren(adapterForm("server"), adapterForm("client"));
      grid.hidden = false;
      feedback(byId("adapter-status"), "");
    });
  });
})();
