"use strict";

const assert = require("assert");
const { createEventHandler } = require("../src/events");

async function main() {
  var sent = [], config = {
    rooms: [{ groupId: 20001, uid: "1", settings: { todayDrinkEnabled: true, todayDrinkCooldownSec: 0, todayDrinkTemplate: "对象模板：{{drinkName}}", todayDrinkMenus: [{ name: "自定义饮品（测试品牌）", art: "tea" }] } }],
    aiEnabled: false, aiCooldownSec: 60, todayDrinkEnabled: false, todayDrinkCooldownSec: 60, runtime: { todayMeals: {}, todayDrinks: {} }
  };
  var saves = 0;
  var handler = createEventHandler({
    getLoginInfo: function () { return Promise.resolve({ user_id: 10001 }); },
    sendGroupMsg: function (groupId, segments) { sent.push({ groupId: groupId, segments: segments }); return Promise.resolve(); }
  }, function () { return config; }, null, function () { saves++; });

  for (var i = 0; i < 3; i++) {
    await handler.handle({ post_type: "message", message_type: "group", group_id: 20001, message_id: 30001 + i, message: [{ type: "at", data: { qq: "10001" } }, { type: "text", data: { text: ["今日饮品", "今日喝什么", "今日喝啥"][i] } }] });
  }
  assert.strictEqual(sent.length, 3);
  sent.forEach(function (message) {
    var text = message.segments.filter(function (segment) { return segment.type === "text"; })[0].data.text;
    var image = message.segments.filter(function (segment) { return segment.type === "image"; })[0].data;
    assert.strictEqual(text, "对象模板：自定义饮品（测试品牌）");
    assert.strictEqual(image.summary, "自定义饮品（测试品牌）");
  });
  assert.strictEqual(config.runtime.todayDrinks["20001"].remaining.length, 0);
  assert.ok(saves >= 3);
  console.log("today-drinks event test passed");
}

main().catch(function (error) { console.error(error); process.exitCode = 1; });
