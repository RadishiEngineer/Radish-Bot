"use strict";

const assert = require("assert");
const { createEventHandler } = require("../src/events");

async function main() {
  var sent = [];
  var config = { rooms: [{ groupId: 20001, uid: "1", settings: { todayMealEnabled: true, todayMealCooldownSec: 0, todayMealTemplate: "对象模板：{{mealType}}/{{mealName}}" } }], aiEnabled: false, aiCooldownSec: 60, todayMealEnabled: false, todayMealCooldownSec: 60, todayMealTemplate: "全局模板：{{mealName}}", runtime: { todayMeals: {} } };
  var runtimeSaveCount = 0;
  var napcat = {
    getLoginInfo: function () { return Promise.resolve({ user_id: 10001 }); },
    sendGroupMsg: function (groupId, segments) { sent.push({ groupId: groupId, segments: segments }); return Promise.resolve(); }
  };
  var handler = createEventHandler(napcat, function () {
    return config;
  }, null, function () { runtimeSaveCount++; });

  await handler.handle({
    post_type: "message", message_type: "group", group_id: 20001, message_id: 30001,
    message: [{ type: "at", data: { qq: "10001" } }, { type: "text", data: { text: " 今日早餐！" } }]
  });

  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].groupId, 20001);
  var text = sent[0].segments.filter(function (segment) { return segment.type === "text"; })[0].data.text;
  var image = sent[0].segments.filter(function (segment) { return segment.type === "image"; })[0].data;
  assert.strictEqual(text, "对象模板：早餐/" + image.summary, "per-room template must override the global template");
  assert.ok(image.file.indexOf("base64://iVBOR") === 0, "image must be a PNG Base64 resource");
  await handler.handle({
    post_type: "message", message_type: "group", group_id: 20001, message_id: 30002,
    message: [{ type: "at", data: { qq: "10001" } }, { type: "text", data: { text: "今日午餐" } }]
  });
  assert.strictEqual(sent.length, 2, "a configured 0-second cooldown should permit immediate next command");

  var dinnerNames = [];
  for (var i = 0; i < 6; i++) {
    await handler.handle({
      post_type: "message", message_type: "group", group_id: 20001, message_id: 30100 + i,
      message: [{ type: "at", data: { qq: "10001" } }, { type: "text", data: { text: "今日晚餐" } }]
    });
    dinnerNames.push(sent[sent.length - 1].segments.filter(function (segment) { return segment.type === "image"; })[0].data.summary);
  }
  assert.strictEqual(new Set(dinnerNames).size, 6, "each dinner option must appear exactly once before reshuffling");
  await handler.handle({
    post_type: "message", message_type: "group", group_id: 20001, message_id: 30106,
    message: [{ type: "at", data: { qq: "10001" } }, { type: "text", data: { text: "今日晚餐" } }]
  });
  assert.strictEqual(config.runtime.todayMeals["20001"].晚餐.remaining.length, 5, "the next request must start a newly shuffled dinner round");
  assert.ok(runtimeSaveCount >= 8, "meal draw progress must be persisted");

  config.rooms[0].settings.todayMealMenus = {
    早餐: [{ name: "自定义早餐", art: "porridge" }], 午餐: [{ name: "自定义午餐", art: "noodles" }],
    晚餐: [{ name: "自定义晚餐", art: "fish" }], 夜宵: [{ name: "自定义夜宵", art: "corn" }]
  };
  await handler.handle({
    post_type: "message", message_type: "group", group_id: 20001, message_id: 30107,
    message: [{ type: "at", data: { qq: "10001" } }, { type: "text", data: { text: "今日晚餐" } }]
  });
  assert.strictEqual(sent[sent.length - 1].segments.filter(function (segment) { return segment.type === "image"; })[0].data.summary, "自定义晚餐", "a per-room custom menu must replace the default menu");

  var disabledSent = 0;
  var disabledHandler = createEventHandler({
    getLoginInfo: function () { return Promise.resolve({ user_id: 10001 }); },
    sendGroupMsg: function () { disabledSent++; return Promise.resolve(); }
  }, function () {
    return { rooms: [{ groupId: 20002, uid: "2", settings: {} }], todayMealEnabled: false, todayMealCooldownSec: 0 };
  });
  await disabledHandler.handle({
    post_type: "message", message_type: "group", group_id: 20002, message_id: 30003,
    message: [{ type: "at", data: { qq: "10001" } }, { type: "text", data: { text: "今日晚餐" } }]
  });
  assert.strictEqual(disabledSent, 0, "a disabled global switch must prevent today-meals replies");
  console.log("today-meals event test passed");
}

main().catch(function (error) { console.error(error); process.exitCode = 1; });
