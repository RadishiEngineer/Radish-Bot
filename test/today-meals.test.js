"use strict";

const assert = require("assert");
const { MEALS, getTodayMealType, getTodayMealReply } = require("../src/today-meals");
const { sanitizeSettings, sanitizeTodayMealMenus } = require("../src/config");
const { SOURCES, extractMeals } = require("../src/meal-scraper");

["早餐", "午餐", "晚餐", "夜宵"].forEach(function (mealType) {
  var command = "今日" + mealType;
  assert.strictEqual(getTodayMealType(command), mealType);
  var reply = getTodayMealReply(command, function () { return 0; });
  assert.strictEqual(reply.mealType, mealType);
  assert.strictEqual(reply.mealName, MEALS[mealType][0].name);
  assert.ok(reply.text.indexOf(reply.mealName) !== -1);
  assert.ok(reply.imageFile.indexOf("base64://iVBOR") === 0);
  assert.strictEqual(reply.imageSummary, reply.mealName);
});

assert.strictEqual(getTodayMealReply("今日下午茶"), null);
assert.strictEqual(getTodayMealType(" 今日早餐！ "), "早餐");
var templatedReply = getTodayMealReply("今日午餐", function () { return 0; }, "{{mealType}}：{{mealName}}，开饭！");
assert.strictEqual(templatedReply.text, "午餐：番茄鸡蛋盖饭，开饭！");
var customChoices = [{ name: "自定义番茄面", art: "noodles" }];
assert.strictEqual(getTodayMealReply("今日午餐", function () { return 0; }, "{{mealName}}", 0, customChoices).mealName, "自定义番茄面");
assert.deepStrictEqual(sanitizeSettings({ todayMealCooldownSec: 12 }), { todayMealCooldownSec: 12 });
assert.deepStrictEqual(sanitizeSettings({ todayMealCooldownSec: 3601 }), {});
assert.deepStrictEqual(sanitizeSettings({ todayMealEnabled: false }), { todayMealEnabled: false });
assert.deepStrictEqual(sanitizeSettings({ todayMealTemplate: "{{mealName}}" }), { todayMealTemplate: "{{mealName}}" });
var customMenus = sanitizeTodayMealMenus({
  早餐: [{ name: "自制粥", art: "porridge" }], 午餐: customChoices,
  晚餐: [{ name: "自制鱼", art: "fish" }], 夜宵: [{ name: "自制玉米", art: "corn" }]
});
assert.strictEqual(customMenus.午餐[0].name, "自定义番茄面");
assert.strictEqual(sanitizeSettings({ todayMealMenus: customMenus }).todayMealMenus.晚餐[0].art, "fish");
var scrapedFromVogue = extractMeals("近江牛赤身肉三吃飯與飛魚旨湯鍋", SOURCES[1]);
assert.deepStrictEqual(scrapedFromVogue, [
  { mealType: "午餐", name: "近江牛赤身肉三吃饭", art: "riceMeal" },
  { mealType: "晚餐", name: "飞鱼旨汤锅", art: "tofuPot" }
]);
console.log("today-meals tests passed");
