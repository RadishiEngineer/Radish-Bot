"use strict";

const assert = require("assert/strict");
const { createDanmuContextStore } = require("../src/danmu-context");
let time = 1800000000000;
const store = createDanmuContextStore({ now: () => time });
const settings = { danmuAiContextWindowSec: 300, danmuAiContextMaxMessages: 40, danmuAiMemoryTtlSec: 1800, danmuAiHistoryRounds: 8 };
function viewer(room, uid, text, username = "同名观众", opts = settings) {
  return store.recordViewer(room, { uid: String(uid), text, username }, opts);
}
const first = viewer(100, 11, "我刚下班，今天特别想玩一局游戏");
const second = viewer(100, 22, "我今天打算看完直播就去睡觉");
assert.notEqual(first.senderId, second.senderId, "同名观众有独立的房间身份");
assert.match(first.senderId, /^viewer_[a-f0-9]{12}$/, "使用房间内匿名身份标签");
store.recordAssistant(100, "那就一起放松一下吧！", first, settings);
const current = viewer(100, 11, "你刚刚是在回复谁呀");
let view = store.snapshot(100, 11, settings, current.id);
assert.equal(view.recentMessages.length, 3);
assert.equal(view.recentMessages.at(-1).kind, "assistant");
assert.equal(view.recentMessages.at(-1).replyTo.senderId, first.senderId);
assert.equal(view.recentMessages.at(-1).replyTo.eventId, first.id);
assert.ok(!view.recentMessages.some(item => item.id === current.id), "当前消息只提交一次");
assert.equal(view.senderId, first.senderId);
assert.deepEqual(store.snapshot(200, 11, settings).recentMessages, [], "房间之间不共享聊天记录");
assert.notEqual(viewer(200, 11, "在另一个房间里聊天").senderId, first.senderId);

store.rememberTurn(100, 11, JSON.stringify({ sender_id: first.senderId, message: "第一问" }), "第一答", settings);
assert.equal(store.snapshot(100, 11, settings).history.length, 2);
assert.equal(store.snapshot(100, 22, settings).history.length, 0, "个人问答不跨观众");
for (let i = 0; i < 12; i++) store.rememberTurn(100, 11, "问题" + i, "回答" + i, settings);
assert.equal(store.snapshot(100, 11, settings).history.length, 16);
assert.equal(store.snapshot(100, 11, settings).history[0].content, "问题4");
assert.equal(store.snapshot(100, 11, { ...settings, danmuAiHistoryRounds: 2 }).history.length, 4);
assert.equal(store.snapshot(100, 11, { ...settings, danmuAiHistoryRounds: 0 }).history.length, 0);
assert.equal(store.stats(100, { ...settings, danmuAiHistoryRounds: 0 }).viewerConversations, 0);
assert.ok(store.snapshot(100, 11, settings).recentMessages.length > 0, "关闭个人对话仍保留公开房间上下文");
const escapedContent = JSON.stringify({ sender_name: "😀".repeat(100), message: "\u0001".repeat(500) });
assert.ok(escapedContent.length > 1400);
store.rememberTurn(100, 33, escapedContent, "完整保存", settings);
assert.deepEqual(JSON.parse(store.snapshot(100, 33, settings).history[0].content), JSON.parse(escapedContent), "不截断序列化后的 JSON");

time += 301000;
view = store.snapshot(100, 11, settings);
assert.equal(view.recentMessages.length, 0);
assert.ok(view.roomMemory.some(item => item.text.includes("下班")), "超出近期窗口的原话可进入较早摘录");
assert.ok(view.roomMemory.every(item => item.at <= time));
assert.ok(view.roomMemory.every(item => item.kind === "viewer" || item.kind === "assistant"));
time += 1800000;
assert.equal(store.snapshot(100, 11, settings).roomMemory.length, 0);
assert.equal(store.snapshot(100, 11, settings).history.length, 0);

for (let i = 0; i < 120; i++) {
  viewer(300, 1000 + i, "第" + i + "位观众正在聊今天的游戏安排");
  time += 10;
}
view = store.snapshot(300, 1000, settings);
assert.equal(view.recentMessages.length, 40);
assert.equal(view.roomMemory.length, 12);
assert.ok(view.recentMessages.at(-1).text.includes("119"));
assert.equal(new Set(view.roomMemory.map(item => item.id)).size, 12);
assert.ok(view.roomMemory.every(item => !view.recentMessages.some(recent => recent.id === item.id)), "摘录不重复近期原话");
assert.ok(view.recentMessages.every((item, i, all) => i === 0 || item.at >= all[i - 1].at), "公开记录按时间排列");
assert.equal(store.snapshot(300, 1000, { ...settings, danmuAiContextMaxMessages: 8 }).recentMessages.length, 8);
assert.equal(store.snapshot(300, 1000, { ...settings, danmuAiContextMaxMessages: 100 }).recentMessages.length, 100);

// Heavy chat and repeated content cannot make a room grow without bound.
for (let i = 0; i < 1000; i++) viewer(400, 123, "内容" + i + "字".repeat(500));
const heavy = store.snapshot(400, 123, { ...settings, danmuAiContextMaxMessages: 100 });
assert.ok(heavy.recentMessages.length <= 100);
assert.ok(heavy.roomMemory.length <= 12);
assert.ok(JSON.stringify(heavy).length < 100000);
store.recordAssistant(500, "今天这个故事真的很有趣！", null, settings);
assert.equal(store.isRepeatedReply(500, "今天这个故事真的很有趣。", settings), true);
assert.equal(store.isRepeatedReply(500, "今天这个故事真的很有趣呀", settings), true);
assert.equal(store.isRepeatedReply(500, "明天想看什么节目", settings), false);
time += 601000;
assert.equal(store.isRepeatedReply(500, "今天这个故事真的很有趣", settings), false, "重复抑制不会永久生效");

viewer(600, 1, "哈哈哈哈哈哈哈哈哈哈哈哈");
viewer(600, 2, "主播刚才说等会儿还会继续玩");
time += 301000;
assert.ok(store.snapshot(600, 1, settings).roomMemory.every(item => !item.text.includes("哈哈")), "较早摘录排除简单重复刷屏");

viewer(700, 1, "一个需要隔离的房间记录");
store.rememberTurn(700, 1, "需要隔离的问题", "对应回答", settings);
store.clearRoom(700);
assert.deepEqual(store.stats(700, settings), { contextMessages: 0, memoryMessages: 0, viewerConversations: 0 });
for (let i = 0; i < 220; i++) {
  viewer(10000 + i, 1, "这个房间的公开聊天记录");
  store.rememberTurn(10000 + i, 1, "这个房间的问题", "这个房间的回答", settings);
}
assert.equal(store.stats(10000, settings).contextMessages, 0, "房间内存有总容量上限");
assert.equal(store.stats(10219, settings).viewerConversations, 1);

view = store.snapshot(10219, 1, settings);
view.recentMessages[0].text = "外部修改快照";
assert.notEqual(store.snapshot(10219, 1, settings).recentMessages[0].text, "外部修改快照");
store.clear();
assert.deepEqual(store.stats(10219, settings), { contextMessages: 0, memoryMessages: 0, viewerConversations: 0 });
console.log("danmu-context: room timelines, identity, thread references, bounded excerpts, viewer history, expiry and repeat guards passed");
