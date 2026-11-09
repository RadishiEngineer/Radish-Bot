"use strict";

// 仅抓取固定的中国大陆在售品牌官网，避免 WebUI 输入任意 URL 造成 SSRF；
// 全部请求使用 Node 内置 https，不增加部署依赖。不同官网可持续增加产品页。
const https = require("https");
const { ART_STYLES } = require("./today-drinks");

const BRAND_SOURCES = [
  { brand: "瑞幸咖啡", url: "https://www.luckincoffee.com/", host: "www.luckincoffee.com" },
  { brand: "喜茶", url: "https://www.heytea.com/", host: "www.heytea.com" },
  { brand: "奈雪的茶", url: "https://www.naixuecha.com/", host: "www.naixuecha.com" },
  { brand: "霸王茶姬", url: "https://www.chagee.com/", host: "www.chagee.com" },
  { brand: "蜜雪冰城", url: "https://www.mxbc.com/product_strength.html", host: "www.mxbc.com" }
];
const MAX_BYTES = 1024 * 1024;
const MAX_ITEMS = 100;

function requestText(source) {
  return new Promise(function (resolve, reject) {
    var request = https.get(source.url, { headers: { "User-Agent": "Stream-Robot/1.0 (+local menu refresh)", "Accept": "text/html,application/xhtml+xml" }, timeout: 10000 }, function (response) {
      if (response.statusCode < 200 || response.statusCode >= 300) { response.resume(); return reject(new Error(source.brand + " 官网返回 " + response.statusCode)); }
      var finalHost = String(response.socket && response.socket.servername || source.host).toLowerCase();
      if (finalHost !== source.host) { response.resume(); return reject(new Error("来源跳转到未允许域名")); }
      var chunks = [], size = 0;
      response.on("data", function (chunk) { size += chunk.length; if (size > MAX_BYTES) { request.destroy(new Error("页面过大")); return; } chunks.push(chunk); });
      response.on("end", function () { resolve(Buffer.concat(chunks).toString("utf8")); });
    });
    request.on("timeout", function () { request.destroy(new Error("请求超时")); });
    request.on("error", reject);
  });
}

function cleanText(value) {
  return String(value || "").replace(/<[^>]*>/g, " ").replace(/&(?:nbsp|amp|quot|#39);/g, " ").replace(/\s+/g, " ").trim();
}

function detectArt(name) {
  if (/美式|拿铁|咖啡|摩卡|澳白/.test(name)) return "latte";
  if (/柠檬|橙|柚|青提|葡萄|桃|莓|百香|椰|芒果|西瓜/.test(name)) return /柠檬|橙|柚/.test(name) ? "citrus" : "fruit";
  if (/奶|芝士|波波|糯米/.test(name)) return "milkTea";
  return "tea";
}

function extractNames(html, brand) {
  var found = Object.create(null), items = [];
  // 首先取 JSON-LD 的 name，随后识别常见商品/菜单属性；只接受合理长度的中文饮品名。
  var patterns = [/"name"\s*:\s*"([^"\\]{2,60})"/g, /(?:data-(?:name|title)|alt|title)=["']([^"']{2,60})["']/gi, /<h[1-4][^>]*>([\s\S]{2,80}?)<\/h[1-4]>/gi, /<div[^>]*class=["'][^"']*\bh\s+f_40\b[^"']*["'][^>]*>([\s\S]{2,80}?)<\/div>/gi];
  for (var p = 0; p < patterns.length; p++) {
    var match;
    while ((match = patterns[p].exec(html))) {
      var name = cleanText(match[1]).replace(/^(新品|产品|饮品|推荐)[:：\s]*/g, "");
      if (!/[\u4e00-\u9fff]/.test(name) || name.length > 18 || /[：:，,。*]/.test(name) || /^(首页|关于|门店|招聘|联系我们|下载|了解更多|新鲜冰淇淋|真茶|真果|真咖啡)$/.test(name) || found[name]) continue;
      // 降低把导航项或非饮品文案混入菜单的概率。
      if (!/(茶|咖啡|奶|美式|拿铁|果|柠檬|橙|柚|椰|乌龙|茉莉|葡萄|桃|莓|芒果|冰|露|苏打)/.test(name)) continue;
      found[name] = true;
      items.push({ name: name + "（" + brand + "）", art: detectArt(name) });
      if (items.length >= MAX_ITEMS) return items;
    }
  }
  return items;
}

async function scrapeRecentDrinks() {
  var results = await Promise.all(BRAND_SOURCES.map(async function (source) {
    try { return { source: source, items: extractNames(await requestText(source), source.brand) }; } catch (error) { return { source: source, items: [], error: error.message }; }
  }));
  var drinks = [], errors = [];
  for (var i = 0; i < results.length; i++) {
    if (results[i].error) errors.push(results[i].source.brand + "：" + results[i].error);
    drinks = drinks.concat(results[i].items);
  }
  var seen = Object.create(null);
  drinks = drinks.filter(function (item) { if (seen[item.name] || ART_STYLES.indexOf(item.art) === -1) return false; seen[item.name] = true; return true; }).slice(0, MAX_ITEMS);
  if (!drinks.length) throw new Error("未从品牌官网识别到饮品；" + (errors.length ? errors.join("；") : "请稍后重试"));
  return { drinks: drinks, sources: results.filter(function (item) { return item.items.length; }).map(function (item) { return item.source.brand; }), warnings: errors };
}

module.exports = { BRAND_SOURCES: BRAND_SOURCES, extractNames: extractNames, scrapeRecentDrinks: scrapeRecentDrinks };
