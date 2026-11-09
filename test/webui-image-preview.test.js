"use strict";

const assert = require("assert/strict");
const fs = require("fs");
const vm = require("vm");
const source = fs.readFileSync(require("path").join(__dirname, "../public/app.js"), "utf8");
const loader = source.slice(source.indexOf("function loadProxiedImage("), source.indexOf("// ===== 刷新状态 ====="));

async function run(response) {
  const img = { style: {}, dataset: {}, removeAttribute(name) { delete this[name]; } };
  img.parentNode = { insertBefore(node) { img.nextElementSibling = node; } };
  const context = {
    document: { createElement() { return { style: {} }; } },
    proxyImageUrl: url => "/admin/robot/api/proxy-image?url=" + encodeURIComponent(url),
    fetch: async url => {
      assert.ok(url.startsWith("/admin/robot/api/proxy-image?"));
      if (response instanceof Error) throw response;
      return response;
    },
    URL: { createObjectURL: () => "blob:test-image", revokeObjectURL() {} }
  };
  vm.createContext(context);
  vm.runInContext(loader, context);
  await context.loadProxiedImage(img, "https://i0.hdslb.com/test.jpg");
  return img;
}

(async function () {
  const success = await run({ ok: true, headers: { get: () => "image/jpeg" }, blob: async () => ({}) });
  assert.equal(success.src, "blob:test-image");
  assert.equal(success.style.display, "block");
  success.onerror();
  assert.equal(success.style.display, "none");
  assert.match(success.nextElementSibling.textContent, /图片格式或安全策略/);
  const denied = await run({ ok: false, status: 403, headers: { get: () => "text/plain" } });
  assert.match(denied.nextElementSibling.textContent, /HTTP 403/);
  assert.equal(denied.nextElementSibling.style.display, "block");
  const login = await run({ ok: true, headers: { get: () => "text/html" } });
  assert.match(login.nextElementSibling.textContent, /非图片内容/);
  const network = await run(new Error("Failed to fetch"));
  assert.equal(network.nextElementSibling.textContent, "Failed to fetch");
  console.log("WEBUI_IMAGE_PREVIEW_PASS");
})().catch(error => { console.error(error); process.exitCode = 1; });
