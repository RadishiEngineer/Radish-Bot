"use strict";

// 今日饮品默认使用本地生成的插画，避免下载或重新分发第三方图片。抓取到
// 合法 HTTPS 商品图时可以随菜单一起保存并优先使用。
const zlib = require("zlib");

const DRINKS = [
  { name: "生椰拿铁（瑞幸咖啡）", art: "latte" },
  { name: "橙C美式（瑞幸咖啡）", art: "citrus" },
  { name: "芝芝绿妍（喜茶）", art: "tea" },
  { name: "烤黑糖波波牛乳（喜茶）", art: "milkTea" },
  { name: "霸气橙子（奈雪的茶）", art: "citrus" },
  { name: "杨枝甘露（奈雪的茶）", art: "fruit" },
  { name: "伯牙绝弦（霸王茶姬）", art: "tea" },
  { name: "桂馥兰香（霸王茶姬）", art: "tea" },
  { name: "声声乌龙（沪上阿姨）", art: "tea" },
  { name: "血糯米奶茶（沪上阿姨）", art: "milkTea" },
  { name: "蜜桃四季春（蜜雪冰城）", art: "fruit" },
  { name: "柠檬水（蜜雪冰城）", art: "citrus" },
  { name: "招牌奶绿（茶百道）", art: "milkTea" },
  { name: "杨枝甘露轻乳茶（茶百道）", art: "fruit" },
  { name: "桂花酒酿奶茶（古茗）", art: "milkTea" },
  { name: "超A芝士葡萄（古茗）", art: "fruit" },
  { name: "青提茉莉（CoCo都可）", art: "fruit" },
  { name: "鲜百香双响炮（CoCo都可）", art: "fruit" }
];

const ART_STYLES = ["latte", "tea", "milkTea", "fruit", "citrus"];
const COMMANDS = { "今日饮品": true, "今日喝什么": true, "今日喝啥": true };
const DEFAULT_REPLY_TEMPLATE = "【今日饮品】\n今天推荐：{{drinkName}}。\n已附上配图，祝你喝得开心！";

function normalizeCommand(value) {
  return String(value || "").normalize("NFKC").replace(/[\s，。！？、,.!?~～]/g, "");
}

function isTodayDrinkCommand(text) {
  return !!COMMANDS[normalizeCommand(text)];
}

function color(hex) {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}

function canvas(width, height, fill) {
  var pixels = Buffer.alloc(width * height * 3);
  var c = color(fill);
  for (var i = 0; i < pixels.length; i += 3) { pixels[i] = c[0]; pixels[i + 1] = c[1]; pixels[i + 2] = c[2]; }
  return { width: width, height: height, pixels: pixels };
}

function ellipse(c, cx, cy, rx, ry, fill) {
  var rgb = color(fill);
  for (var y = Math.max(0, Math.floor(cy - ry)); y <= Math.min(c.height - 1, Math.ceil(cy + ry)); y++) {
    for (var x = Math.max(0, Math.floor(cx - rx)); x <= Math.min(c.width - 1, Math.ceil(cx + rx)); x++) {
      var dx = (x - cx) / rx, dy = (y - cy) / ry;
      if (dx * dx + dy * dy <= 1) {
        var at = (y * c.width + x) * 3;
        c.pixels[at] = rgb[0]; c.pixels[at + 1] = rgb[1]; c.pixels[at + 2] = rgb[2];
      }
    }
  }
}

function rect(c, x, y, width, height, fill) {
  var rgb = color(fill);
  for (var py = Math.max(0, Math.round(y)); py < Math.min(c.height, Math.round(y + height)); py++) {
    for (var px = Math.max(0, Math.round(x)); px < Math.min(c.width, Math.round(x + width)); px++) {
      var at = (py * c.width + px) * 3;
      c.pixels[at] = rgb[0]; c.pixels[at + 1] = rgb[1]; c.pixels[at + 2] = rgb[2];
    }
  }
}

function crc32(buffer) {
  var table = crc32.table || (crc32.table = (function () {
    var out = [];
    for (var n = 0; n < 256; n++) { var value = n; for (var k = 0; k < 8; k++) value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1); out[n] = value >>> 0; }
    return out;
  })());
  var crc = 0xffffffff;
  for (var i = 0; i < buffer.length; i++) crc = table[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  var typeBuffer = Buffer.from(type, "ascii");
  var size = Buffer.alloc(4); size.writeUInt32BE(data.length, 0);
  var checksum = Buffer.alloc(4); checksum.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([size, typeBuffer, data, checksum]);
}

function toPng(c) {
  var rows = Buffer.alloc((c.width * 3 + 1) * c.height);
  for (var y = 0; y < c.height; y++) { rows[y * (c.width * 3 + 1)] = 0; c.pixels.copy(rows, y * (c.width * 3 + 1) + 1, y * c.width * 3, (y + 1) * c.width * 3); }
  var header = Buffer.alloc(13); header.writeUInt32BE(c.width, 0); header.writeUInt32BE(c.height, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk("IHDR", header), pngChunk("IDAT", zlib.deflateSync(rows, { level: 9 })), pngChunk("IEND", Buffer.alloc(0))]);
}

function drawDrinkArt(kind) {
  var c = canvas(512, 320, "#fff3e4");
  ellipse(c, 76, 54, 56, 29, "#ffe0a6"); ellipse(c, 437, 269, 73, 29, "#ffe0a6");
  // 杯身、杯盖和吸管；不同饮品用色块和配料区分。
  rect(c, 204, 94, 106, 22, "#f8fbfd"); ellipse(c, 257, 116, 50, 13, "#e1edf2");
  rect(c, 222, 113, 70, 124, kind === "latte" ? "#b8784b" : (kind === "tea" ? "#d9b467" : (kind === "milkTea" ? "#d69a70" : (kind === "citrus" ? "#f2c552" : "#df8b76"))));
  ellipse(c, 257, 237, 35, 12, "#b9d2dc"); rect(c, 274, 44, 12, 69, "#7bb7a5");
  if (kind === "latte") { ellipse(c, 257, 143, 25, 14, "#f4dcc5"); ellipse(c, 257, 143, 12, 6, "#b8784b"); }
  if (kind === "tea") { for (var i = 0; i < 7; i++) ellipse(c, 236 + (i % 3) * 20, 158 + Math.floor(i / 3) * 22, 7, 5, "#77994f"); }
  if (kind === "milkTea") { for (var j = 0; j < 6; j++) ellipse(c, 237 + j * 8, 208 + (j % 2) * 8, 5, 5, "#4e3a37"); }
  if (kind === "fruit" || kind === "citrus") { ellipse(c, 247, 160, 16, 13, kind === "citrus" ? "#ff9f3f" : "#e95763"); ellipse(c, 273, 183, 16, 13, "#f6d65e"); }
  return c;
}

var imageCache = Object.create(null);
function getDrinkImageFile(item) {
  var cacheKey = String(item.name || "") + "\u001f" + String(item.art || "");
  if (!imageCache[cacheKey]) imageCache[cacheKey] = "base64://" + toPng(drawDrinkArt(item.art)).toString("base64");
  return imageCache[cacheKey];
}

function isSafeImageUrl(value) {
  try { var parsed = new URL(String(value || "")); return parsed.protocol === "https:" && !parsed.username && !parsed.password; } catch (e) { return false; }
}

function renderReplyTemplate(template, item) {
  var content = typeof template === "string" && template.trim() ? template : DEFAULT_REPLY_TEMPLATE;
  return (content.replace(/\{\{drinkName\}\}/g, item.name).replace(/\{\{drink\}\}/g, item.name).slice(0, 2000).trim() || DEFAULT_REPLY_TEMPLATE.replace(/\{\{drinkName\}\}/g, item.name));
}

function getTodayDrinkReply(text, random, template, itemIndex, choicesOverride) {
  if (!isTodayDrinkCommand(text)) return null;
  var choices = Array.isArray(choicesOverride) && choicesOverride.length ? choicesOverride : DRINKS;
  var picker = typeof random === "function" ? random : Math.random;
  var index = Number.isInteger(itemIndex) && itemIndex >= 0 && itemIndex < choices.length ? itemIndex : Math.min(choices.length - 1, Math.max(0, Math.floor(picker() * choices.length)));
  var item = choices[index];
  return { text: renderReplyTemplate(template, item), imageFile: getDrinkImageFile(item), imageSummary: item.name, drinkName: item.name, imageUrl: isSafeImageUrl(item.imageUrl) ? item.imageUrl : "" };
}

module.exports = { DRINKS: DRINKS, ART_STYLES: ART_STYLES, DEFAULT_REPLY_TEMPLATE: DEFAULT_REPLY_TEMPLATE, isTodayDrinkCommand: isTodayDrinkCommand, getTodayDrinkReply: getTodayDrinkReply, renderReplyTemplate: renderReplyTemplate };
