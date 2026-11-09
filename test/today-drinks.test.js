"use strict";

const assert = require("assert");
const { DRINKS, isTodayDrinkCommand, getTodayDrinkReply } = require("../src/today-drinks");
const { sanitizeSettings, sanitizeTodayDrinkMenus, sanitizeTodayDrinkRuntime } = require("../src/config");
const { extractNames } = require("../src/drink-scraper");

["今日饮品", "今日喝什么", "今日喝啥"].forEach(function (command) {
  assert.strictEqual(isTodayDrinkCommand(command), true);
  var reply = getTodayDrinkReply(command, function () { return 0; });
  assert.strictEqual(reply.drinkName, DRINKS[0].name);
  assert.strictEqual(reply.text.indexOf(reply.drinkName) !== -1, true);
  assert.strictEqual(reply.imageFile.indexOf("base64://iVBOR") === 0, true);
});
assert.strictEqual(isTodayDrinkCommand("今日咖啡"), false);
assert.strictEqual(getTodayDrinkReply("今日喝点啥"), null);
assert.strictEqual(getTodayDrinkReply(" 今日喝啥！ ", null, "抽到 {{drinkName}}", 0).text, "抽到 " + DRINKS[0].name);
var customMenus = sanitizeTodayDrinkMenus([{ name: "招牌饮品（测试品牌）", art: "tea" }]);
assert.strictEqual(customMenus[0].name, "招牌饮品（测试品牌）");
assert.deepStrictEqual(sanitizeSettings({ todayDrinkCooldownSec: 12, todayDrinkEnabled: false, todayDrinkTemplate: "{{drinkName}}", todayDrinkMenus: customMenus }), {
  todayDrinkCooldownSec: 12, todayDrinkEnabled: false, todayDrinkTemplate: "{{drinkName}}", todayDrinkMenus: customMenus
});
var crawled = extractNames('<div class="h f_40">草莓摇摇奶昔</div><div class="h f_40">真咖啡</div><img alt="茉莉奶绿">', "测试品牌");
assert.deepStrictEqual(crawled.map(function (item) { return item.name; }), ["茉莉奶绿（测试品牌）", "草莓摇摇奶昔（测试品牌）"]);
var hundredMenus = sanitizeTodayDrinkMenus(Array.from({ length: 101 }, function (_, index) { return { name: "饮品" + index + "（测试品牌）", art: "tea" }; }));
assert.strictEqual(hundredMenus.length, 100);
assert.deepStrictEqual(sanitizeTodayDrinkRuntime({ "10001": { menuSignature: "test", remaining: [99, 100] } })["10001"].remaining, [99]);
console.log("today-drinks tests passed");
