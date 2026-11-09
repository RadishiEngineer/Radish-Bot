"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const dns = require("dns");
const https = require("https");
const { EventEmitter } = require("events");
const { downloadImageAsDataUrl, getImageDataUrl } = require("../src/image-input");
const { safeImageFile } = require("../src/moderation");
const { NapCatClient } = require("../src/napcat");
const image = "https://gchat.qpic.cn/image?temporary=1";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB9sAAAAASUVORK5CYII=", "base64");
const hash = crypto.createHash("md5").update(png).digest("hex");
const file = hash + ".png";
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "sr-image-input-"));

async function main() {
  assert.strictEqual(safeImageFile(file), file);
  for (var invalid of ["C:/secret.png", "file:///secret", "../secret.png", "https://gchat.qpic.cn/file", "__proto__", "not-an-image.png"]) assert.strictEqual(safeImageFile(invalid), "");
  const client = Object.create(NapCatClient.prototype);
  client._request = async (action, params) => ({ action, params });
  assert.deepStrictEqual(await client.getImage(file), { action: "get_image", params: { file } });
  await assert.rejects(client.getImage("C:/secret.png"), /无效/);

  const originalLookup = dns.lookup, originalRequest = https.request;
  var mode = "png", requests = [], cacheCalls = 0;
  dns.lookup = (host, opts, callback) => callback(null, [{ family: 4, address: mode === "private" ? "127.0.0.1" : "93.184.216.34" }]);
  https.request = (options, callback) => {
    requests.push(options);
    assert.strictEqual(options.method, "GET");
    assert.strictEqual(options.headers.Authorization, undefined);
    options.lookup(options.hostname, { all: true }, (error, targets) => { assert.strictEqual(error, null); assert.deepStrictEqual(targets, [{ family: 4, address: "93.184.216.34" }]); });
    const req = new EventEmitter();
    req.destroy = error => process.nextTick(() => req.emit("error", error));
    req.end = () => process.nextTick(() => {
      const res = new EventEmitter(); res.resume = () => {}; res.headers = {};
      res.statusCode = mode === "400" ? 400 : 200;
      if (mode === "redirect") { res.statusCode = 302; res.headers.location = "http://127.0.0.1/private"; }
      if (mode === "redirect-loop") { res.statusCode = 302; res.headers.location = image; }
      if (mode === "oversized") res.headers["content-length"] = String(8 * 1024 * 1024 + 1);
      callback(res);
      if (res.statusCode === 200 && mode !== "oversized") {
        res.emit("data", mode === "html" ? Buffer.from("<html>not an image</html>") : png);
        res.emit("end");
      }
    });
    return req;
  };
  try {
    assert.strictEqual(await downloadImageAsDataUrl(image), "data:image/png;base64," + png.toString("base64"));
    for (var invalid of ["file:///secret", "http://127.0.0.1/private", "https://gchat.qpic.cn.evil.invalid/img"]) {
      var before = requests.length;
      await assert.rejects(downloadImageAsDataUrl(invalid), /拒绝下载/);
      assert.strictEqual(requests.length, before);
    }
    mode = "private";
    var beforePrivate = requests.length;
    await assert.rejects(downloadImageAsDataUrl(image), /公网/);
    assert.strictEqual(requests.length, beforePrivate);
    mode = "redirect";
    await assert.rejects(downloadImageAsDataUrl(image), /拒绝下载/);
    mode = "redirect-loop";
    var beforeRedirect = requests.length;
    await assert.rejects(downloadImageAsDataUrl(image), /重定向/);
    assert.strictEqual(requests.length, beforeRedirect + 4);
    mode = "oversized";
    await assert.rejects(downloadImageAsDataUrl(image), /8MB/);
    mode = "html";
    await assert.rejects(downloadImageAsDataUrl(image), /格式/);
    mode = "400";
    await assert.rejects(downloadImageAsDataUrl(image), /HTTP 400/);

    const cachedPath = path.join(temporary, file);
    fs.writeFileSync(cachedPath, png);
    const napcat = { getImage: async id => { assert.strictEqual(id, file); cacheCalls++; return { file: cachedPath, url: image }; } };
    var beforeCached = requests.length;
    assert.strictEqual(await getImageDataUrl({ file, url: image }, napcat), "data:image/png;base64," + png.toString("base64"));
    assert.strictEqual(cacheCalls, 1);
    assert.strictEqual(requests.length, beforeCached, "缓存可读时无须下载失效的 QQ 链接");
    // 同名缓存被替换时拒绝读取错误内容；远程 NapCat 的路径不可读时回退下载。
    fs.writeFileSync(cachedPath, Buffer.from("changed content"));
    mode = "png";
    assert.strictEqual(await getImageDataUrl({ file, url: image }, napcat), "data:image/png;base64," + png.toString("base64"));
    assert.strictEqual(requests.length, beforeCached + 1, "内容 MD5 不符则改用下载图片");
    const wrongFile = path.join(temporary, "not-the-message-image.png");
    fs.writeFileSync(wrongFile, png);
    await getImageDataUrl({ file, url: image }, { getImage: async () => ({ file: wrongFile, url: image }) });
    assert.strictEqual(requests.length, beforeCached + 2, "不读取文件名标识不符的缓存路径");
    await getImageDataUrl({ file, url: image }, { getImage: async () => ({ file: path.join(temporary, "missing", file), url: image }) });
    assert.strictEqual(requests.length, beforeCached + 3);
    var beforeUnsafe = cacheCalls;
    await getImageDataUrl({ file: "C:/secret.png", url: image }, napcat);
    assert.strictEqual(cacheCalls, beforeUnsafe, "不把事件中的路径交给 NapCat 获取图片");
  } finally {
    dns.lookup = originalLookup;
    https.request = originalRequest;
  }
  console.log("image-input tests passed");
}

main().then(() => { fs.rmSync(temporary, { recursive: true, force: true }); }).catch(error => { console.error(error); process.exitCode = 1; });
