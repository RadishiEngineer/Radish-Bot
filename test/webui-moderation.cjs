"use strict";
const assert = require("assert/strict");
const fs = require("fs");
const path = require("path");
const http = require("http");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const root = path.resolve(__dirname, "..");
const defaults = require("../src/config").DEFAULT_CONFIG;
const initial = {
  ...defaults, moderationEnabled: true,
  moderationBlockedWords: ["广告推广", "恶意链接", "刷屏内容", "违规招募", "冒充管理员"],
  rooms: [{ uid: "42", groupId: 21001, name: "测试监听对象", settings: {} }]
};
let config, posts = [];
const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, "http://localhost").pathname.replace(/^\/admin\/robot/, "");
  if (pathname.startsWith("/api/")) {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (req.method === "POST" && pathname === "/api/config") {
        const update = JSON.parse(body); posts.push(update); Object.assign(config, update);
        res.end(JSON.stringify({ ok: true, config })); return;
      }
      if (req.method === "PUT" && pathname === "/api/rooms/0") {
        const update = JSON.parse(body); posts.push(update); config.rooms[0].settings = update.settings;
        res.end(JSON.stringify({ ok: true, rooms: config.rooms })); return;
      }
      if (pathname === "/api/config") { res.end(JSON.stringify(config)); return; }
      if (pathname.endsWith("message-template")) { res.end(JSON.stringify({ defaultTemplate: defaults.messageTemplate })); return; }
      if (pathname.endsWith("offline-template")) { res.end(JSON.stringify({ defaultTemplate: defaults.offlineTemplate })); return; }
      res.end(JSON.stringify({ ok: true, rooms: [], liveRooms: [], enabledRooms: [], recorders: [] }));
    });
    return;
  }
  const file = path.join(root, "public", pathname === "/" ? "index.html" : pathname);
  res.setHeader("Content-Type", file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css" : "text/html");
  fs.readFile(file, (error, data) => { res.statusCode = error ? 404 : 200; res.end(error ? "" : data); });
});
const out = path.join(root, "docs/webui-verification");
fs.mkdirSync(out, { recursive: true });

async function checkBounds(page, section, label) {
  const result = await section.evaluate(section => {
    const nodes = [section, ...section.querySelectorAll("*")].filter(node => {
      const box = node.getBoundingClientRect(); return box.width && box.height && getComputedStyle(node).visibility !== "hidden";
    });
    return {
      width: innerWidth, scrollWidth: document.documentElement.scrollWidth,
      outside: nodes.filter(node => { const box = node.getBoundingClientRect(); return box.left < -1 || box.right > innerWidth + 1; }).map(node => node.className)
    };
  });
  assert.ok(result.scrollWidth <= result.width + 1, label + ": page overflow");
  assert.deepEqual(result.outside, [], label + ": overflowing moderation controls");
}

(async () => {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  let browser;
  const measurements = [];
  try {
    browser = await chromium.launch({ executablePath: process.env.WEBUI_BROWSER_PATH, headless: true });
    for (const width of [320, 375, 768, 1024, 1440]) {
      config = structuredClone(initial); posts = [];
      const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: "reduce", acceptDownloads: true });
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${server.address().port}/admin/robot/`);
      await page.waitForFunction(() => currentConfig.rooms.length === 1);
      await page.click('[data-view-target="settings"]');
      await page.click('[data-settings-tab="moderation"]');
      const section = page.locator('[data-settings-panel="moderation"] .moderation-settings-section');
      await section.waitFor({ state: "visible" });
      assert.equal(await section.locator(".blocked-word-count").textContent(), "5 / 500");
      await checkBounds(page, section, width + " global");
      if ([375, 1440].includes(width)) await section.screenshot({ path: path.join(out, `moderation-${width}.png`), style: ".sidebar, .toast { visibility: hidden !important; }" });
      await page.evaluate(() => openRoomSettings(0));
      const initialRoomSection = page.locator(".room-settings-stack .moderation-settings-section");
      await checkBounds(page, initialRoomSection, width + " initial room");
      if (width === 1440) assert.ok((await initialRoomSection.boundingBox()).width > 800, "Desktop room editor has usable column widths");
      if ([375, 1440].includes(width)) await initialRoomSection.screenshot({ path: path.join(out, `room-moderation-${width}.png`), style: ".sidebar, .toast { visibility: hidden !important; }" });
      await page.click('[data-view-target="settings"]');
      await page.click('[data-settings-tab="moderation"]');

      const words = section.locator("#input-moderation-words");
      await words.fill(" 广告推广\n广告 推广\nＡＤ\nad\n普通内容\n");
      assert.equal(await section.locator(".blocked-word-count").textContent(), "3 / 500");
      assert.match(await section.locator(".blocked-word-status").textContent(), /2 行重复/);
      assert.equal(await section.locator(".moderation-save-state").textContent(), "有未保存的修改");
      await section.getByRole("button", { name: "整理去重" }).click();
      assert.equal(await words.inputValue(), "广告推广\nＡＤ\n普通内容");
      const picker = section.locator('input[type="file"]');
      await picker.setInputFiles({ name: "words.txt", mimeType: "text/plain", buffer: Buffer.from("广告推广\n恶意链接\n<script>unsafe</script>", "utf8") });
      await page.waitForFunction(() => document.getElementById("toast").textContent.includes("已合并 2 个新词"));
      assert.equal(await section.locator(".blocked-word-count").textContent(), "5 / 500");
      await picker.setInputFiles({ name: "gbk.txt", mimeType: "text/plain", buffer: Buffer.from([0xd6, 0xd0, 0xce, 0xc4]) });
      await page.waitForFunction(() => document.getElementById("toast").textContent.includes("已合并 1 个新词"));
      assert.ok((await words.inputValue()).endsWith("中文"), "GB18030 import");
      const prior = await words.inputValue();
      for (const [name, content, reason] of [
        ["many.txt", Array.from({ length: 501 }, (_, i) => "term" + i).join("\n"), "最多支持 500 个词"],
        ["long.txt", "词".repeat(81), "最多 80 字"],
        ["binary.txt", "abc\0def", "有效的文本词库"]
      ]) {
        await picker.setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(content) });
        await page.waitForFunction(reason => document.getElementById("toast").textContent.includes(reason), reason);
        assert.equal(await words.inputValue(), prior, "Invalid import preserves current draft");
      }
      const downloadPromise = page.waitForEvent("download");
      await section.getByRole("button", { name: "导出 TXT" }).click();
      const download = await downloadPromise;
      assert.equal(download.suggestedFilename(), "全局屏蔽词库.txt");
      assert.equal(fs.readFileSync(await download.path(), "utf8"), "\uFEFF" + prior + "\n");

      await words.fill("词".repeat(81));
      assert.equal(await words.getAttribute("aria-invalid"), "true");
      const beforeInvalid = posts.length;
      await section.getByRole("button", { name: "保存群管理设置" }).click();
      assert.equal(posts.length, beforeInvalid, "Invalid word is never submitted");
      await words.fill(prior);
      const warning = section.locator("#input-moderation-warning");
      await warning.fill('<img src=x onerror="window.bad=1"> {{source}} {{result}}');
      assert.equal(await section.locator(".moderation-warning-preview img").count(), 0, "Preview is plain text");
      assert.match(await section.locator(".moderation-warning-preview p").textContent(), /图片内容 已撤回/);
      await warning.evaluate(node => { node.setSelectionRange(node.value.length, node.value.length); });
      await section.getByRole("button", { name: "群号", exact: true }).click();
      assert.ok((await warning.inputValue()).endsWith("{{groupId}}"));
      assert.match(await section.locator(".moderation-warning-preview p").textContent(), /示例群$/);
      await section.locator("#input-moderation-confidence").fill("0.85");
      await section.getByText("识别图片文字", { exact: true }).click();
      assert.equal(await section.locator("#toggle-moderation-ocr").isChecked(), false);
      assert.ok(await section.locator("#toggle-moderation-ai-fallback").isDisabled());
      assert.ok(await section.locator("#input-moderation-confidence").isDisabled());
      await section.getByRole("button", { name: "保存群管理设置" }).click();
      await page.waitForFunction(() => document.getElementById("toast").textContent === "群管理设置已保存");
      assert.deepEqual(posts.at(-1).moderationBlockedWords, prior.split("\n"));
      assert.equal(posts.at(-1).moderationAiFallbackEnabled, true, "Disabled controls retain configured values");
      assert.equal(posts.at(-1).moderationOcrMinConfidence, 0.85);
      assert.equal(await section.locator(".moderation-save-state").textContent(), "修改后点击保存生效");
      await checkBounds(page, section, width + " global after editing");

      await page.click('[data-view-target="rooms"]');
      await page.locator(".room-actions > button").first().click();
      const roomSection = page.locator(".room-settings-stack .moderation-settings-section");
      const roomWords = roomSection.locator('[data-field="moderationBlockedWords"]');
      assert.equal(await roomWords.inputValue(), prior, "Room initially inherits global words");
      await checkBounds(page, roomSection, width + " room");
      await roomWords.fill("本群词库\n本 群词库");
      assert.equal(await roomSection.locator(".blocked-word-count").textContent(), "1 / 500");
      assert.equal(await words.inputValue(), prior, "Room draft does not change global editor");
      await roomSection.getByRole("button", { name: "保存对象设置" }).click();
      await page.waitForFunction(() => document.getElementById("toast").textContent === "个性化设置已保存");
      assert.deepEqual(posts.at(-1).settings.moderationBlockedWords, ["本群词库"]);
      await page.evaluate(() => { currentConfig.rooms[0].settings.moderationBlockedWords = []; openRoomSettings(0); });
      assert.equal(await roomWords.inputValue(), "", "Explicit empty room word list overrides global words");
      assert.equal(await roomSection.locator(".blocked-word-count").textContent(), "0 / 500");
      assert.ok(await roomSection.getByRole("button", { name: "导出 TXT" }).isDisabled());
      assert.deepEqual(errors, [], "Browser errors at " + width);
      measurements.push({ width, globalLayout: "passed", roomLayout: "passed", counts: "passed", imports: "passed", export: "passed", save: "passed", roomIsolation: "passed", validation: "passed" });
      await page.close();
    }
    fs.writeFileSync(path.join(out, "moderation-results.json"), JSON.stringify(measurements, null, 2) + "\n");
    console.log("Moderation UI: layout and editing flows passed at 320, 375, 768, 1024, 1440 px.");
  } finally { if (browser) await browser.close(); await new Promise(resolve => server.close(resolve)); }
})().catch(error => { console.error(error); process.exitCode = 1; });
