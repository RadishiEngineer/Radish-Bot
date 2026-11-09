"use strict";

/**
 * 集成功能端到端测试：以子进程启动完整服务（隔离数据目录），
 * 验证新功能的配置读写、状态接口、上舰文案预览与直播报告图片生成链路。
 * 不依赖 NapCat 与真实监听对象（两个功能默认关闭，不会建立弹幕连接）。
 */

const assert = require("assert");
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const PORT = 38912;
const NAPCAT_TOKEN = "test-napcat-token-0123456789abcdef";

var tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stream-robot-e2e-"));

// 预置一个监听对象（两个功能均未单独开启，跟随全局默认"关闭"）
var seedConfig = {
  rooms: [{ uid: "10000", roomId: "23058", groupId: 123456789, name: "测试主播", settings: {} }],
  enabled: true,
  guardMonitorEnabled: false,
  liveReportEnabled: false
};
fs.writeFileSync(path.join(tmpDir, "config.json"), JSON.stringify(seedConfig));

var child = spawn(process.execPath, ["src/index.js"], {
  cwd: path.join(__dirname, ".."),
  env: Object.assign({}, process.env, {
    WEB_PORT: String(PORT),
    WEB_HOST: "127.0.0.1",
    WEBUI_TOKEN: "", // 验证完整服务无需 WebUI token 即可启动
    ONEBOT_EVENT_TOKEN: "", // 事件 token 也不再是启动必填项
    NAPCAT_TOKEN: NAPCAT_TOKEN,
    NAPCAT_HTTP_URL: "http://127.0.0.1:39999",
    STREAM_ROBOT_DATA_DIR: tmpDir,
    CHECK_INTERVAL: "30000"
  }),
  stdio: ["ignore", "pipe", "pipe"]
});

var output = "";
child.stdout.on("data", function (d) { output += d.toString(); });
child.stderr.on("data", function (d) { output += d.toString(); });

function waitReady() {
  return new Promise(function (resolve, reject) {
    var started = Date.now();
    var timer = setInterval(function () {
      if (output.indexOf("WebUI 已启动") !== -1) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > 20000) {
        clearInterval(timer);
        reject(new Error("服务启动超时\n" + output));
      }
    }, 200);
  });
}

function request(method, urlPath, body, raw) {
  var headers = { "Content-Type": "application/json", "Origin": "http://127.0.0.1:" + PORT };
  var opts = { method: method, headers: headers };
  if (body) opts.body = JSON.stringify(body);
  return fetch("http://127.0.0.1:" + PORT + urlPath, opts).then(async function (res) {
    if (raw) return { status: res.status, buf: Buffer.from(await res.arrayBuffer()), type: res.headers.get("content-type") };
    var data = await res.json().catch(function () { return {}; });
    return { status: res.status, data: data };
  });
}

async function main() {
  await waitReady();
  try {
    // 1. 默认配置包含两个功能的全局开关（默认关闭）
    var cfg1 = await request("GET", "/api/config");
    assert.strictEqual(cfg1.status, 200);
    assert.strictEqual(cfg1.data.guardMonitorEnabled, false);
    assert.strictEqual(cfg1.data.liveReportEnabled, false);
    assert.ok(cfg1.data.guardMonitorTemplate.indexOf("{username}") !== -1);
    assert.ok(cfg1.data.liveReportTemplate.indexOf("{{report:image}}") !== -1);
    assert.strictEqual(cfg1.data.liveReportOptions.danmuCloud, true);
    assert.ok(Array.isArray(cfg1.data.guardMonitorVars));

    // 2. 修改两个功能的全局配置并回读
    var cfg2 = await request("POST", "/api/config", {
      guardMonitorEnabled: true,
      guardMonitorTemplate: "恭喜 {username} 上{guard_short}！",
      liveReportEnabled: true,
      liveReportTemplate: "{{name}} 的报告\n{{report:image}}",
      liveReportOptions: { danmuCloud: false, danmuRanking: 5 }
    });
    assert.strictEqual(cfg2.status, 200);
    assert.strictEqual(cfg2.data.config.guardMonitorEnabled, true);
    assert.strictEqual(cfg2.data.config.liveReportEnabled, true);
    assert.strictEqual(cfg2.data.config.liveReportOptions.danmuCloud, false);
    assert.strictEqual(cfg2.data.config.liveReportOptions.danmuRanking, 5);
    assert.strictEqual(cfg2.data.config.liveReportOptions.giftRanking, 3); // 未提交的键保持默认

    var cfg3 = await request("GET", "/api/config");
    assert.strictEqual(cfg3.data.guardMonitorTemplate, "恭喜 {username} 上{guard_short}！");
    assert.strictEqual(cfg3.data.liveReportEnabled, true);

    // 3. 监听对象单独开关（每对象设置）
    var roomPut = await request("PUT", "/api/rooms/0", {
      settings: { guardMonitorEnabled: true, liveReportEnabled: false, guardMonitorTemplate: "对象级模板 {username}" }
    });
    assert.strictEqual(roomPut.status, 200);
    assert.strictEqual(roomPut.data.room.settings.guardMonitorEnabled, true);
    assert.strictEqual(roomPut.data.room.settings.liveReportEnabled, false);
    var cfg4 = await request("GET", "/api/config");
    assert.strictEqual(cfg4.data.rooms[0].settings.guardMonitorEnabled, true);

    // 4. 上舰监控状态与文案预览
    var g1 = await request("GET", "/api/guard-monitor/status");
    assert.strictEqual(g1.status, 200);
    assert.strictEqual(g1.data.available, true);
    assert.strictEqual(g1.data.globalEnabled, true);
    assert.strictEqual(g1.data.enabledRooms.length, 1);
    assert.ok(Array.isArray(g1.data.sessions)); // 弹幕会话由后台防抖同步建立，这里只验证接口可用
    var g2 = await request("POST", "/api/guard-monitor/preview", { template: "恭喜 {username} 上{guard}", guardLevel: 3 });
    assert.strictEqual(g2.data.text, "恭喜 老板甲 上舰长");

    // 5. 直播报告状态
    var r1 = await request("GET", "/api/live-report/status");
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(r1.data.available, true);
    assert.strictEqual(r1.data.globalEnabled, true);

    // 6. 直播报告图片预览（示例数据 -> 完整生成链路）
    var img = await request("GET", "/api/live-report/preview-image?uid=10000", null, true);
    assert.strictEqual(img.status, 200);
    assert.strictEqual(img.type, "image/png");
    assert.strictEqual(img.buf.subarray(0, 4).toString("hex"), "89504e47");
    assert.ok(img.buf.length > 50 * 1024, "报告图片过小: " + img.buf.length);

    // 7. 关闭全局开关后仍可依赖对象级开关（roomSetting 语义）
    var cfg5 = await request("POST", "/api/config", { guardMonitorEnabled: false });
    assert.strictEqual(cfg5.data.config.guardMonitorEnabled, false);
    var g3 = await request("GET", "/api/guard-monitor/status");
    assert.strictEqual(g3.data.globalEnabled, false);
    assert.strictEqual(g3.data.enabledRooms.length, 1); // 对象级开启仍然列出

    console.log("integration-server e2e tests passed");
  } finally {
    child.kill();
    setTimeout(function () {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* 清理失败不阻塞 */ }
      process.exit(0);
    }, 500);
  }
}

main().catch(function (e) {
  console.error("E2E 失败：" + e.message);
  console.error("--- 服务输出 ---\n" + output);
  child.kill();
  process.exit(1);
});
