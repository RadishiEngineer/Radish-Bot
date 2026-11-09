"use strict";

// 只访问固定的公开文章来源，避免 WebUI 变成任意 URL 抓取器。来源均为
// 2026-07 至 2026-09 的餐饮/食谱页面；只提取预定义的菜名，不保存页面正文或图片。
const https = require("https");

const SOURCES = [
  {
    name: "乐天食谱九月推荐", host: "recipe.rakuten.co.jp", url: "https://recipe.rakuten.co.jp/pickup/",
    items: [{ mealType: "早餐", name: "无花果肉桂吐司", art: "sandwich", keywords: ["イチジクのシナモントースト"] }]
  },
  {
    name: "Vogue 九月美食", host: "www.vogue.com.tw", url: "https://www.vogue.com.tw/article/food-2026-9",
    items: [
      { mealType: "午餐", name: "近江牛赤身肉三吃饭", art: "riceMeal", keywords: ["近江牛赤身肉三吃飯"] },
      { mealType: "午餐", name: "秦香野菌浆水面", art: "greenNoodles", keywords: ["秦香野菌漿水麵"] },
      { mealType: "晚餐", name: "飞鱼旨汤锅", art: "tofuPot", keywords: ["飛魚旨湯鍋"] },
      { mealType: "晚餐", name: "冬菜鲳鱼米粉", art: "fish", keywords: ["冬菜鯧魚米粉"] }
    ]
  },
  {
    name: "扬子晚报夜宵报道", host: "www.yzwb.net", url: "https://www.yzwb.net/news/ch/202607/t20260725_375814.html",
    items: [
      { mealType: "夜宵", name: "烧烤拼盘", art: "stirFryRice", keywords: ["烧烤"] },
      { mealType: "夜宵", name: "韩式炸鸡", art: "chickenLegRice", keywords: ["炸鸡"] },
      { mealType: "夜宵", name: "经典牛肉汉堡", art: "sandwich", keywords: ["汉堡"] }
    ]
  }
];
const MAX_BYTES = 1024 * 1024;
const MEAL_TYPES = ["早餐", "午餐", "晚餐", "夜宵"];

function requestText(source) {
  return new Promise(function (resolve, reject) {
    var request = https.get(source.url, {
      headers: { "User-Agent": "Stream-Robot/1.0 (+local menu refresh)", "Accept": "text/html,application/xhtml+xml" },
      timeout: 10000
    }, function (response) {
      if (response.statusCode < 200 || response.statusCode >= 300) { response.resume(); return reject(new Error(source.name + " 返回 " + response.statusCode)); }
      var finalHost = String(response.socket && response.socket.servername || source.host).toLowerCase();
      if (finalHost !== source.host) { response.resume(); return reject(new Error("来源跳转到未允许域名")); }
      var chunks = [], size = 0;
      response.on("data", function (chunk) {
        size += chunk.length;
        if (size > MAX_BYTES) { request.destroy(new Error("页面过大")); return; }
        chunks.push(chunk);
      });
      response.on("end", function () { resolve(Buffer.concat(chunks).toString("utf8")); });
    });
    request.on("timeout", function () { request.destroy(new Error("请求超时")); });
    request.on("error", reject);
  });
}

function extractMeals(html, source) {
  var text = String(html || "");
  return source.items.filter(function (item) {
    return item.keywords.some(function (keyword) { return text.indexOf(keyword) !== -1; });
  }).map(function (item) {
    return { mealType: item.mealType, name: item.name, art: item.art };
  });
}

async function scrapeRecentMeals() {
  var results = await Promise.all(SOURCES.map(async function (source) {
    try { return { source: source, items: extractMeals(await requestText(source), source) }; }
    catch (error) { return { source: source, items: [], error: error.message }; }
  }));
  var menus = { 早餐: [], 午餐: [], 晚餐: [], 夜宵: [] };
  var sources = [], warnings = [];
  for (var i = 0; i < results.length; i++) {
    var result = results[i];
    if (result.error) warnings.push(result.source.name + "：" + result.error);
    if (result.items.length) sources.push(result.source.name);
    for (var j = 0; j < result.items.length; j++) menus[result.items[j].mealType].push({ name: result.items[j].name, art: result.items[j].art });
  }
  var count = 0;
  for (var k = 0; k < MEAL_TYPES.length; k++) count += menus[MEAL_TYPES[k]].length;
  if (!count) throw new Error("未从近三个月来源中识别到餐品；" + (warnings.length ? warnings.join("；") : "请稍后重试"));
  return { menus: menus, count: count, sources: sources, warnings: warnings };
}

module.exports = { SOURCES: SOURCES, extractMeals: extractMeals, scrapeRecentMeals: scrapeRecentMeals };
