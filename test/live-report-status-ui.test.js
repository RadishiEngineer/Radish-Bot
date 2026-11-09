"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

// Run the browser's actual refresh function against a small DOM/API boundary.
const source = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
const start = source.indexOf("async function refreshFeatureStatusHints() {");
const end = source.indexOf("// ===== 动态预览房间下拉 =====", start);
assert(start >= 0 && end > start, "must exercise the real status refresh function");

function setup(reportStatus, options = {}) {
  const elements = new Map();
  for (const id of ["guard-status-hint", "live-report-status-hint", "live-report-recording-count",
    "live-report-enabled-count", "live-report-danmu-count", "live-report-gift-profit", "live-report-collection-state"]) {
    const classes = new Set();
    elements.set(id, {
      textContent: "", style: {},
      classList: {
        toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); },
        remove(name) { classes.delete(name); },
        contains(name) { return classes.has(name); }
      }
    });
  }
  const context = vm.createContext({
    document: { getElementById(id) { return elements.get(id); } },
    api: async url => {
      if (url === "/api/guard-monitor/status") {
        if (options.guardError) throw new Error("guard unavailable");
        return { sessions: [{ status: "connected" }], enabledRooms: [{}], globalEnabled: true };
      }
      assert.strictEqual(url, "/api/live-report/status");
      if (options.reportError) throw new Error("report unavailable");
      return reportStatus;
    }
  });
  vm.runInContext(source.slice(start, end), context);
  return { refresh: () => context.refreshFeatureStatusHints(), elements,
    text: id => elements.get(id || "live-report-status-hint").textContent };
}

async function main() {
  const ui = setup({
    globalEnabled: true, enabledRooms: [{}, {}, {}, {}, {}],
    recorders: [{
      live: true, danmuEventCount: 935, danmuCount: 935, danmuMissingUidCount: 935,
      danmuDuplicateCount: 4, outOfSessionCount: 7, giftProfit: 21.5,
      giftDiagnostics: { receivedV1: 2, receivedV2: 1, counted: 3, blind: 1, silver: 1,
        missingPrice: 1, zeroValue: 1, missingUid: 4, duplicate: 2, unknownCoin: 1,
        invalidV2: 1, invalidQuantity: 2 }
    }, { live: true }, {
      live: false, danmuEventCount: 999, danmuCount: 999, danmuMissingUidCount: 999,
      giftProfit: 999, giftDiagnostics: { receivedV1: 999, missingUid: 999 }
    }],
    sessions: [
      { roomId: 88, status: "connected", authMode: "logged-in", cookieConfigured: true },
      { roomId: 89, status: "connected", authMode: "guest", cookieConfigured: true,
        disconnectCount: 4, disconnectedMs: 2000, decodeErrors: 2,
        cookie: "SESSDATA=PRIVATE", lastError: "SESSDATA=PRIVATE" },
      { roomId: 90, status: "connected", authMode: "login-unverified", cookieConfigured: true, decodeErrors: 1 },
      { roomId: 91, status: "reconnecting", authMode: "logged-in", decodeErrors: 1 },
      { roomId: 92, status: "connected", authMode: "toString" }
    ]
  });
  await ui.refresh();
  assert(ui.text().includes("已连接 4 / 5 个房间；登录认证 1，访客 1，登录态未确认 1，待认证 0，身份未知 1"),
    "Cookie configured or a prior logged-in connection cannot count as current login authentication");
  assert(ui.text().includes("累计断线 4 次、累计离线 2 秒、解码失败 4 次"));
  assert(ui.text().includes("弹幕源事件 935 条，计入 935 条，缺 UID 935 条，重复 4 条"));
  assert(ui.text().includes("本场时间范围外事件 7 条"));
  assert(ui.text().includes("礼物源事件 3 条（V1 2、V2 1）；计入普通礼物 3 项、盲盒 1 项、银瓜子 1 项"));
  assert(ui.text().includes("金额缺失 1 项、实付为零 1 项、缺 UID 4 项、重复 2 项"));
  assert(ui.text().includes("一条 V2 礼物源事件可包含多项礼物；各诊断项可能重叠"));
  assert(ui.text().includes("缺 UID 的礼物仍计金额"));
  assert(ui.text().includes("弹幕总条数仍计入，人数和实名排行可能不完整"));
  assert(ui.text().includes("房间 91：重连中，认证待连接"));
  assert(ui.text().includes("房间 92：已连接，身份未知"));
  assert(!ui.text().includes("排除"), "overlapping diagnostics must not be added into an excluded total");
  assert(!/\d+\s*件/.test(ui.text()), "gift item diagnostics do not count gifted quantities");
  assert(!ui.text().includes("PRIVATE"), "transport diagnostics must not display raw cookies or server error text");
  assert.strictEqual(ui.text("live-report-recording-count"), "2");
  assert.strictEqual(ui.text("live-report-enabled-count"), "5");
  assert.strictEqual(ui.text("live-report-danmu-count"), "935");
  assert.strictEqual(ui.text("live-report-gift-profit"), "21.50");
  assert.strictEqual(ui.elements.get("live-report-status-hint").style.whiteSpace, "pre-line");
  assert(ui.elements.get("live-report-collection-state").classList.contains("is-recording"));
  assert(ui.text("guard-status-hint").includes("已连接 1 / 1"));

  const legacy = setup({ recorders: [{ live: true, danmuCount: 12 }], enabledRooms: [{}] }, { guardError: true });
  await legacy.refresh();
  assert(legacy.text().includes("弹幕连接信息暂未提供"));
  assert(!legacy.text().includes("登录认证"), "a legacy response without auth fields must not imply authentication");
  assert.strictEqual(legacy.text("live-report-danmu-count"), "12");
  assert.strictEqual(legacy.text("live-report-gift-profit"), "0.00");

  const offline = setup({ globalEnabled: false, enabledRooms: [], recorders: [], sessions: [] });
  await offline.refresh();
  assert.strictEqual(offline.text("live-report-collection-state"), "暂无正在采集的直播间");
  assert(!offline.elements.get("live-report-collection-state").classList.contains("is-recording"));

  const failed = setup({}, { reportError: true });
  failed.elements.get("live-report-collection-state").classList.toggle("is-recording", true);
  await failed.refresh();
  assert.strictEqual(failed.text("live-report-collection-state"), "状态暂时无法获取");
  assert(!failed.elements.get("live-report-collection-state").classList.contains("is-recording"));
  console.log("live-report-status-ui.test.js passed");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
