"use strict";

const http = require("http");
const https = require("https");
const dns = require("dns");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { safeImageUrl, safeImageFile } = require("./moderation");

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 15000;

function isPublicIPv4(address) {
  var parts = String(address).split(".").map(Number);
  if (parts.length !== 4 || parts.some(function (n) { return !Number.isInteger(n) || n < 0 || n > 255; })) return false;
  var a = parts[0], b = parts[1];
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 0 || b === 168)) ||
    (a === 198 && (b === 18 || b === 19)));
}

function resolveImageHost(hostname, remaining) {
  return new Promise(function (resolve, reject) {
    var timer = setTimeout(function () { reject(new Error("图片域名解析超时")); }, Math.min(5000, remaining));
    dns.lookup(hostname, { all: true }, function (error, addresses) {
      clearTimeout(timer);
      if (error || !addresses) return reject(new Error("图片域名解析失败"));
      var target = addresses.find(function (item) { return item.family === 4 && isPublicIPv4(item.address); });
      if (!target) return reject(new Error("图片域名未解析到公网 IPv4"));
      resolve(target);
    });
  });
}

function imageMime(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return "";
}

function imageDataUrl(bytes) {
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error("图片超过 8MB 限制");
  var mime = imageMime(bytes);
  if (!mime) throw new Error("图片内容不是支持的 PNG、JPEG、GIF 或 WebP 格式");
  return "data:" + mime + ";base64," + bytes.toString("base64");
}

async function getImageDataUrl(image, client) {
  var file = safeImageFile(image && image.file);
  var freshUrl = "";
  if (file && client && typeof client.getImage === "function") {
    try {
      var info = await client.getImage(file);
      freshUrl = safeImageUrl(info && info.url);
      if (info && typeof info.file === "string") {
        var hash = file.split(".")[0].toLowerCase();
        // 路径来自已认证 OneBot 服务 的 get_image 返回，不接受事件内任意本地路径。
        // 必须是以消息图片 MD5 命名的缓存文件，且原始字节 MD5 完全相符。
        var actualPath = await fs.promises.realpath(info.file);
        if (!path.basename(actualPath).toLowerCase().startsWith(hash)) throw new Error("图片缓存标识不匹配");
        var handle = await fs.promises.open(actualPath, "r");
        try {
          var stat = await handle.stat();
          if (!stat.isFile() || stat.size > MAX_IMAGE_BYTES) throw new Error("图片缓存大小无效");
          // 有界读取，即使文件在 stat 后增长也不能绕过 8MB 限制。
          var bytes = Buffer.alloc(Math.min(MAX_IMAGE_BYTES + 1, stat.size + 1));
          var size = 0;
          while (size < bytes.length) {
            var chunk = await handle.read(bytes, size, bytes.length - size, size);
            if (!chunk.bytesRead) break;
            size += chunk.bytesRead;
          }
          bytes = bytes.subarray(0, size);
          if (crypto.createHash("md5").update(bytes).digest("hex") !== hash) throw new Error("图片缓存内容校验失败");
          return imageDataUrl(bytes);
        } finally { await handle.close(); }
      }
    } catch (e) { /* OneBot 服务 远程部署、缓存不可读或不匹配时仍尝试 QQ 图片 URL。 */ }
  }
  return downloadImageAsDataUrl(freshUrl || image && image.url);
}

async function downloadImageAsDataUrl(image) {
  var deadline = Date.now() + DOWNLOAD_TIMEOUT_MS;
  async function download(value, redirects) {
    var safeUrl = safeImageUrl(value);
    if (!safeUrl) throw new Error("拒绝下载非 QQ 图片 CDN 地址");
    var parsed = new URL(safeUrl);
    var remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("图片下载超时");
    var target = await resolveImageHost(parsed.hostname, remaining);
    remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("图片下载超时");
    var response = await new Promise(function (resolve, reject) {
      var transport = parsed.protocol === "https:" ? https : http;
      var req = transport.request({
        hostname: parsed.hostname, port: parsed.protocol === "https:" ? 443 : 80,
        path: parsed.pathname + parsed.search, method: "GET", timeout: remaining,
        headers: { "User-Agent": "Mozilla/5.0", Accept: "image/png,image/jpeg,image/webp,image/gif" },
        lookup: function (hostname, options, callback) {
          if (options && options.all) return callback(null, [{ address: target.address, family: 4 }]);
          callback(null, target.address, 4);
        }
      }, function (res) {
        if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
          clearTimeout(timer); res.resume();
          if (!res.headers.location || redirects >= 3) return reject(new Error("图片重定向过多或缺少地址"));
          var redirected;
          try { redirected = new URL(res.headers.location, parsed).href; } catch (e) { return reject(new Error("图片重定向地址无效")); }
          return resolve({ redirect: redirected });
        }
        if (res.statusCode !== 200) { clearTimeout(timer); res.resume(); return reject(new Error("图片下载失败（HTTP " + res.statusCode + "）")); }
        if (Number(res.headers["content-length"]) > MAX_IMAGE_BYTES) { req.destroy(new Error("图片超过 8MB 限制")); return; }
        var chunks = [], size = 0;
        res.on("data", function (chunk) {
          size += chunk.length;
          if (size > MAX_IMAGE_BYTES) { req.destroy(new Error("图片超过 8MB 限制")); return; }
          chunks.push(chunk);
        });
        res.on("end", function () { clearTimeout(timer); resolve({ bytes: Buffer.concat(chunks, size) }); });
        res.on("error", function () { clearTimeout(timer); reject(new Error("图片响应读取失败")); });
      });
      var timer = setTimeout(function () { req.destroy(new Error("图片下载超时")); }, remaining);
      req.on("timeout", function () { req.destroy(new Error("图片下载超时")); });
      req.on("error", function (error) {
        clearTimeout(timer);
        reject(new Error(error && /^(图片超过|图片下载超时)/.test(error.message) ? error.message : "图片下载连接失败"));
      });
      req.end();
    });
    if (response.redirect) return download(response.redirect, redirects + 1);
    return response.bytes;
  }
  var bytes = await download(image, 0);
  return imageDataUrl(bytes);
}

module.exports = { downloadImageAsDataUrl, getImageDataUrl };
