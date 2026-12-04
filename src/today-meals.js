"use strict";

// “今日三餐”不使用第三方图库：图片由下方的像素绘图代码在内存中生成，
// 并以 PNG Base64 交给 OneBot 服务 发送。因此不会下载、缓存或再分发他人的作品。
const zlib = require("zlib");

const MEALS = {
  早餐: [
    { name: "白粥", art: "porridge" },
    { name: "豆浆油条", art: "soyMilkYoutiao" },
    { name: "鲜肉小馄饨", art: "wonton" },
    { name: "鸡蛋三明治", art: "sandwich" },
    { name: "燕麦牛奶水果碗", art: "fruitBowl" },
    { name: "小米南瓜粥", art: "pumpkinPorridge" }
  ],
  午餐: [
    { name: "番茄鸡蛋盖饭", art: "riceMeal" },
    { name: "牛肉面", art: "noodles" },
    { name: "宫保鸡丁配米饭", art: "stirFryRice" },
    { name: "香菇青菜面", art: "greenNoodles" },
    { name: "照烧鸡腿饭", art: "chickenLegRice" },
    { name: "虾仁炒饭", art: "friedRice" }
  ],
  晚餐: [
    { name: "清蒸鲈鱼配时蔬", art: "fish" },
    { name: "番茄牛腩饭", art: "stewRice" },
    { name: "西兰花鸡胸肉配杂粮饭", art: "chickenRice" },
    { name: "菌菇豆腐煲配米饭", art: "tofuPot" },
    { name: "黑椒牛柳意面", art: "pasta" },
    { name: "家常烧茄子配米饭", art: "eggplantRice" }
  ],
  夜宵: [
    { name: "热牛奶配全麦面包", art: "milkBread" },
    { name: "玉米", art: "corn" },
    { name: "小份蔬菜鸡蛋汤", art: "eggSoup" },
    { name: "原味酸奶配香蕉", art: "yogurtBanana" },
    { name: "小碗馄饨", art: "wonton" },
    { name: "蒸红薯", art: "sweetPotato" }
  ]
};
const ART_STYLES = [
  "porridge", "soyMilkYoutiao", "wonton", "sandwich", "fruitBowl", "pumpkinPorridge",
  "riceMeal", "noodles", "stirFryRice", "greenNoodles", "chickenLegRice", "friedRice",
  "fish", "stewRice", "chickenRice", "tofuPot", "pasta", "eggplantRice", "carrot",
  "waterGlass", "boiledChicken", "chickenBroccoli",
  "milkBread", "corn", "eggSoup", "yogurtBanana", "sweetPotato"
];

const COMMANDS = {
  今日早餐: "早餐",
  今日午餐: "午餐",
  今日晚餐: "晚餐",
  今日夜宵: "夜宵"
};
const DEFAULT_REPLY_TEMPLATE = "【今日三餐 · {{mealType}}】\n今天{{mealType}}推荐：{{mealName}}。\n已附上对应的原创配图，祝你好好吃饭！";

function normalizeCommand(value) {
  return String(value || "").normalize("NFKC").replace(/[\s，。！？、,.!?~～]/g, "");
}

function getTodayMealType(text) {
  return COMMANDS[normalizeCommand(text)] || "";
}

function color(hex) {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}

function createCanvas(width, height, fill) {
  var pixels = Buffer.alloc(width * height * 3);
  var c = color(fill);
  for (var i = 0; i < pixels.length; i += 3) {
    pixels[i] = c[0]; pixels[i + 1] = c[1]; pixels[i + 2] = c[2];
  }
  return { width: width, height: height, pixels: pixels };
}

function setPixel(canvas, x, y, fill) {
  x = Math.round(x); y = Math.round(y);
  if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) return;
  var c = color(fill);
  var offset = (y * canvas.width + x) * 3;
  canvas.pixels[offset] = c[0]; canvas.pixels[offset + 1] = c[1]; canvas.pixels[offset + 2] = c[2];
}

function rect(canvas, x, y, width, height, fill) {
  for (var py = Math.max(0, Math.round(y)); py < Math.min(canvas.height, Math.round(y + height)); py++) {
    for (var px = Math.max(0, Math.round(x)); px < Math.min(canvas.width, Math.round(x + width)); px++) setPixel(canvas, px, py, fill);
  }
}

function ellipse(canvas, cx, cy, rx, ry, fill) {
  var minX = Math.floor(cx - rx), maxX = Math.ceil(cx + rx);
  var minY = Math.floor(cy - ry), maxY = Math.ceil(cy + ry);
  for (var y = minY; y <= maxY; y++) {
    for (var x = minX; x <= maxX; x++) {
      var dx = (x - cx) / rx, dy = (y - cy) / ry;
      if (dx * dx + dy * dy <= 1) setPixel(canvas, x, y, fill);
    }
  }
}

function polygon(canvas, points, fill) {
  var minY = points[0][1], maxY = points[0][1];
  for (var i = 1; i < points.length; i++) { minY = Math.min(minY, points[i][1]); maxY = Math.max(maxY, points[i][1]); }
  for (var y = Math.ceil(minY); y <= Math.floor(maxY); y++) {
    var intersections = [];
    for (var p = 0; p < points.length; p++) {
      var a = points[p], b = points[(p + 1) % points.length];
      if ((a[1] <= y && b[1] > y) || (b[1] <= y && a[1] > y)) intersections.push(a[0] + (y - a[1]) * (b[0] - a[0]) / (b[1] - a[1]));
    }
    intersections.sort(function (a, b) { return a - b; });
    for (var j = 0; j + 1 < intersections.length; j += 2) rect(canvas, Math.ceil(intersections[j]), y, Math.floor(intersections[j + 1]) - Math.ceil(intersections[j]) + 1, 1, fill);
  }
}

function drawPlate(canvas) {
  ellipse(canvas, 256, 216, 172, 54, "#d9edf5");
  ellipse(canvas, 256, 207, 155, 45, "#f7fcff");
}

function drawBowl(canvas, soup) {
  ellipse(canvas, 256, 176, 118, 38, "#f8fbfd");
  ellipse(canvas, 256, 179, 102, 27, soup || "#f2eee3");
  polygon(canvas, [[150, 181], [362, 181], [327, 258], [187, 258]], "#b8d7e5");
  ellipse(canvas, 257, 257, 70, 15, "#9cbfd0");
}

function steam(canvas) {
  ellipse(canvas, 216, 112, 9, 28, "#ffffff"); ellipse(canvas, 256, 94, 9, 34, "#ffffff"); ellipse(canvas, 296, 112, 9, 28, "#ffffff");
}

function drawRice(canvas, x, y, fill) {
  ellipse(canvas, x, y, 68, 31, fill || "#fffaf0");
  for (var i = 0; i < 12; i++) ellipse(canvas, x - 48 + (i % 6) * 19, y - 12 + Math.floor(i / 6) * 18, 11, 5, "#fffdf8");
}

function drawNoodles(canvas, green) {
  drawBowl(canvas, "#f5e9c8");
  for (var i = 0; i < 7; i++) ellipse(canvas, 205 + i * 17, 178 + (i % 2) * 7, 34, 7, "#f6d87b");
  ellipse(canvas, 230, 173, 18, 11, green ? "#5eaf68" : "#9b5542");
  ellipse(canvas, 281, 184, 18, 11, green ? "#478a55" : "#8c4635");
  ellipse(canvas, 265, 166, 13, 9, green ? "#76533a" : "#ad624b");
}

function drawMealArt(kind, unappetizing) {
  var canvas = createCanvas(512, 320, "#fff2dc");
  ellipse(canvas, 80, 54, 55, 26, "#ffe0a8");
  ellipse(canvas, 430, 268, 72, 27, "#ffe0a8");
  if (kind === "porridge" || kind === "pumpkinPorridge") {
    drawBowl(canvas, kind === "pumpkinPorridge" ? "#f4bf55" : "#f4f0e5"); steam(canvas);
    if (kind === "pumpkinPorridge") { ellipse(canvas, 230, 177, 13, 7, "#e88931"); ellipse(canvas, 282, 184, 13, 7, "#e88931"); }
  } else if (kind === "soyMilkYoutiao") {
    rect(canvas, 126, 117, 80, 122, "#d9eced"); ellipse(canvas, 166, 117, 40, 13, "#effafa"); ellipse(canvas, 166, 122, 34, 9, "#f6e9c9"); ellipse(canvas, 212, 146, 28, 38, "#d9eced");
    polygon(canvas, [[260, 185], [384, 135], [400, 165], [275, 215]], "#d39243"); polygon(canvas, [[274, 216], [399, 166], [414, 196], [289, 246]], "#b97934");
  } else if (kind === "wonton") {
    drawBowl(canvas, "#f0d6a0"); steam(canvas); for (var w = 0; w < 5; w++) polygon(canvas, [[205 + w * 25, 174], [219 + w * 25, 158], [234 + w * 25, 177]], "#fff4db");
  } else if (kind === "sandwich") {
    drawPlate(canvas); polygon(canvas, [[158, 226], [256, 109], [354, 226]], "#d49547"); polygon(canvas, [[177, 226], [256, 132], [335, 226]], "#fff0a8"); polygon(canvas, [[191, 204], [256, 142], [321, 204]], "#80b85d"); ellipse(canvas, 256, 195, 35, 11, "#f6ce55");
  } else if (kind === "fruitBowl") {
    drawBowl(canvas, "#f8f2da"); ellipse(canvas, 218, 170, 22, 19, "#e85b48"); ellipse(canvas, 264, 174, 22, 19, "#f4c33d"); ellipse(canvas, 302, 168, 22, 19, "#7daf5b"); ellipse(canvas, 242, 151, 17, 13, "#c971a5");
  } else if (kind === "noodles" || kind === "greenNoodles") drawNoodles(canvas, kind === "greenNoodles");
  else if (kind === "fish") {
    drawPlate(canvas); ellipse(canvas, 256, 198, 112, 39, "#9cc7d7"); polygon(canvas, [[348, 198], [404, 155], [404, 241]], "#75a7be"); ellipse(canvas, 202, 190, 7, 7, "#263f56"); for (var f = 0; f < 4; f++) ellipse(canvas, 238 + f * 28, 184, 11, 5, "#e9f6f6"); ellipse(canvas, 173, 163, 27, 15, "#69af5a"); ellipse(canvas, 336, 163, 27, 15, "#69af5a");
  } else if (kind === "pasta") {
    drawPlate(canvas); for (var n = 0; n < 8; n++) ellipse(canvas, 215 + (n % 4) * 28, 180 + Math.floor(n / 4) * 29, 48, 11, "#f3ca64"); ellipse(canvas, 250, 174, 18, 11, "#744735"); ellipse(canvas, 299, 206, 18, 11, "#744735");
  } else if (kind === "tofuPot" || kind === "stewRice") {
    ellipse(canvas, 256, 205, 122, 55, "#543d36"); rect(canvas, 140, 170, 232, 38, "#6d4b3f"); ellipse(canvas, 256, 170, 116, 34, kind === "tofuPot" ? "#b9935d" : "#b85a3b"); ellipse(canvas, 256, 139, 78, 16, "#553c35");
    for (var p = 0; p < 5; p++) ellipse(canvas, 202 + p * 27, 171 + (p % 2) * 7, 15, 11, kind === "tofuPot" ? "#f1e0ae" : "#7a3d2d");
  } else if (kind === "milkBread") {
    rect(canvas, 113, 123, 88, 112, "#edf4f5"); ellipse(canvas, 157, 123, 44, 15, "#ffffff"); ellipse(canvas, 210, 152, 30, 38, "#edf4f5");
    rect(canvas, 270, 153, 110, 74, "#a96f3f"); ellipse(canvas, 325, 151, 55, 28, "#d69b57"); ellipse(canvas, 325, 157, 45, 20, "#eab96c");
  } else if (kind === "corn") {
    polygon(canvas, [[195, 112], [318, 112], [345, 233], [168, 233]], "#75ad5b"); polygon(canvas, [[215, 99], [297, 99], [319, 230], [193, 230]], "#f3c543"); for (var c = 0; c < 20; c++) ellipse(canvas, 214 + (c % 4) * 23, 120 + Math.floor(c / 4) * 22, 9, 8, "#ffe47a");
  } else if (kind === "eggSoup") {
    drawBowl(canvas, "#f4d05f"); steam(canvas); for (var e = 0; e < 5; e++) ellipse(canvas, 210 + e * 25, 176 + (e % 2) * 9, 11, 5, "#69a95b");
  } else if (kind === "yogurtBanana") {
    rect(canvas, 130, 130, 80, 108, "#f8fafc"); ellipse(canvas, 170, 130, 40, 13, "#e5d2e8"); ellipse(canvas, 170, 136, 32, 7, "#faf6fb"); polygon(canvas, [[257, 212], [340, 124], [365, 145], [285, 232]], "#f6d55c"); ellipse(canvas, 356, 133, 12, 8, "#8b6d38");
  } else if (kind === "sweetPotato") {
    ellipse(canvas, 217, 190, 77, 39, "#b75d48"); ellipse(canvas, 293, 178, 75, 38, "#cf7651"); ellipse(canvas, 270, 166, 28, 18, "#ffc365");
  } else if (kind === "carrot") {
    polygon(canvas, [[207, 119], [310, 105], [279, 226], [254, 245]], "#db873d");
    polygon(canvas, [[255, 128], [224, 75], [250, 105], [258, 60], [272, 105], [301, 73], [279, 129]], "#64814d");
    for (var cr = 0; cr < 4; cr++) rect(canvas, 250 + cr * 4, 151 + cr * 18, 15, 3, "#bd7038");
  } else if (kind === "waterGlass") {
    polygon(canvas, [[184, 107], [328, 107], [307, 244], [205, 244]], "#dce5df");
    polygon(canvas, [[197, 158], [316, 158], [304, 232], [208, 232]], "#c1d0b4");
    ellipse(canvas, 256, 108, 72, 9, "#e9ede5");
    rect(canvas, 211, 237, 91, 8, "#aeb9a4");
  } else if (kind === "boiledChicken") {
    drawPlate(canvas);
    ellipse(canvas, 247, 190, 82, 34, "#d3cbb5");
    ellipse(canvas, 247, 184, 69, 25, "#e1dccb");
    for (var bc = 0; bc < 4; bc++) ellipse(canvas, 213 + bc * 22, 179 + (bc % 2) * 13, 17, 7, "#b8ae99");
  } else if (kind === "chickenBroccoli") {
    drawPlate(canvas);
    ellipse(canvas, 226, 194, 70, 30, "#d6cbb2");
    ellipse(canvas, 226, 188, 56, 22, "#e2d8c1");
    ellipse(canvas, 318, 173, 20, 19, "#658a55");
    ellipse(canvas, 345, 185, 19, 18, "#668750");
    ellipse(canvas, 313, 202, 19, 18, "#718c58");
    rect(canvas, 315, 190, 8, 26, "#9eaa79");
  } else {
    drawPlate(canvas); drawRice(canvas, 215, 200, kind === "friedRice" ? "#f1c654" : "#fff9ed");
    var topping = kind === "eggplantRice" ? "#755080" : (kind === "chickenRice" || kind === "chickenLegRice" ? "#a8603d" : (kind === "stirFryRice" ? "#c06a36" : "#d55740"));
    ellipse(canvas, 306, 185, 48, 29, topping); ellipse(canvas, 330, 203, 28, 16, topping);
    ellipse(canvas, 320, 154, 17, 14, "#65a85c"); ellipse(canvas, 348, 163, 17, 14, "#65a85c");
  }
  if (unappetizing) addUnappetizingTreatment(canvas);
  return canvas;
}

// A mildly off-putting, comic treatment reserved for the special account flow:
// muted olive coloring, a few grease-like marks, and tiny cartoon flies.
function addUnappetizingTreatment(canvas) {
  for (var i = 0; i < canvas.pixels.length; i += 3) {
    canvas.pixels[i] = Math.round(canvas.pixels[i] * 0.78);
    canvas.pixels[i + 1] = Math.min(255, Math.round(canvas.pixels[i + 1] * 0.78 + 24));
    canvas.pixels[i + 2] = Math.round(canvas.pixels[i + 2] * 0.68);
  }
  ellipse(canvas, 180, 178, 17, 7, "#77754e");
  ellipse(canvas, 314, 195, 12, 6, "#827450");
  ellipse(canvas, 274, 151, 9, 5, "#656746");
  // Small recognizable cartoon flies: body and translucent-looking wings.
  [[114, 126], [391, 115], [374, 231]].forEach(function (point) {
    ellipse(canvas, point[0] - 3, point[1] - 3, 4, 2, "#b9c0a4");
    ellipse(canvas, point[0] + 3, point[1] - 3, 4, 2, "#b9c0a4");
    ellipse(canvas, point[0], point[1], 3, 5, "#35352d");
  });
}

var crcTable = null;
function crc32(buffer) {
  if (!crcTable) {
    crcTable = [];
    for (var n = 0; n < 256; n++) { var c = n; for (var k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); crcTable[n] = c >>> 0; }
  }
  var crc = 0xffffffff;
  for (var i = 0; i < buffer.length; i++) crc = crcTable[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  var typeBuffer = Buffer.from(type, "ascii");
  var size = Buffer.alloc(4); size.writeUInt32BE(data.length, 0);
  var check = Buffer.alloc(4); check.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([size, typeBuffer, data, check]);
}

function encodePng(canvas) {
  var rows = Buffer.alloc((canvas.width * 3 + 1) * canvas.height);
  for (var y = 0; y < canvas.height; y++) {
    var rowStart = y * (canvas.width * 3 + 1);
    rows[rowStart] = 0;
    canvas.pixels.copy(rows, rowStart + 1, y * canvas.width * 3, (y + 1) * canvas.width * 3);
  }
  var header = Buffer.alloc(13); header.writeUInt32BE(canvas.width, 0); header.writeUInt32BE(canvas.height, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", zlib.deflateSync(rows, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

var imageCache = Object.create(null);
function getMealImageFile(item, imageStyle) {
  var cacheKey = item.name + "\u001f" + (imageStyle || "default");
  if (!imageCache[cacheKey]) {
    imageCache[cacheKey] = "base64://" + encodePng(drawMealArt(item.art, imageStyle === "unappetizing")).toString("base64");
  }
  return imageCache[cacheKey];
}

function renderReplyTemplate(template, item, mealType) {
  var content = typeof template === "string" && template.trim() ? template : DEFAULT_REPLY_TEMPLATE;
  return content
    .replace(/\{\{mealType\}\}/g, mealType)
    .replace(/\{\{mealName\}\}/g, item.name)
    .replace(/\{\{mealDetails\}\}/g, typeof item.details === "string" ? item.details : "")
    .slice(0, 2000)
    .trim() || DEFAULT_REPLY_TEMPLATE
      .replace(/\{\{mealType\}\}/g, mealType)
      .replace(/\{\{mealName\}\}/g, item.name);
}

function getTodayMealReply(text, random, template, itemIndex, choicesOverride, imageStyle) {
  var mealType = getTodayMealType(text);
  if (!mealType) return null;
  var choices = Array.isArray(choicesOverride) && choicesOverride.length ? choicesOverride : MEALS[mealType];
  var picker = typeof random === "function" ? random : Math.random;
  var index = Number.isInteger(itemIndex) && itemIndex >= 0 && itemIndex < choices.length
    ? itemIndex
    : Math.min(choices.length - 1, Math.max(0, Math.floor(picker() * choices.length)));
  var item = choices[index];
  return {
    text: renderReplyTemplate(template, item, mealType),
    imageFile: getMealImageFile(item, imageStyle),
    imageSummary: item.name,
    mealType: mealType,
    mealName: item.name
  };
}

module.exports = { MEALS: MEALS, ART_STYLES: ART_STYLES, DEFAULT_REPLY_TEMPLATE: DEFAULT_REPLY_TEMPLATE, getTodayMealType: getTodayMealType, getTodayMealReply: getTodayMealReply, renderReplyTemplate: renderReplyTemplate, encodePng: encodePng };
