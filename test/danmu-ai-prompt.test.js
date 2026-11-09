"use strict";

const assert = require("assert/strict");
const { buildDanmuMessages, buildDanmuUserContent } = require("../src/ai");

const now = 1800000000000;
function lastUser(messages) { return JSON.parse(messages.at(-1).content); }
function context(overrides = {}) {
  return { username: "同名观众", senderId: "100", now, currentMessageId: "current", ...overrides };
}
function message(id, senderId, text, age = 1, extra = {}) {
  return { id, senderId, username: "同名观众", text, at: now - age * 1000, kind: "viewer", ...extra };
}
function pair(text, response, extra = {}) {
  return [{ role: "user", content: buildDanmuUserContent(text, context(extra)) }, { role: "assistant", content: response }];
}

const prompt = buildDanmuMessages("那我刚才说的是哪一款？", context({
  autoChat: true,
  rolePrompt: "自然接话的聊天搭子",
  // This is intentionally out of order; IDs distinguish identical nicknames.
  recentMessages: [
    message("reply", "999", "你可以先试试经典款", 2, { kind: "assistant", replyTo: { senderId: "200", username: "同名观众", eventId: "second" } }),
    message("second", "200", "我喜欢经典款", 4),
    message("first", "100", "我想试试新款", 6),
    message("current", "100", "那我刚才说的是哪一款？", 0)
  ],
  roomMemory: [message("old", "100", "我之前只玩过老版本", 200), message("first", "100", "我想试试新款", 6)],
  history: pair("有没有新款？", "可以看看新版")
}));
const data = lastUser(prompt);
assert.equal(data.sender_id, "100");
assert.equal(data.sender_name, "同名观众");
assert.equal(data.event_id, "current");
assert.deepEqual(data.recent_chat.map(value => value.event_id), ["first", "second", "reply"]);
assert.deepEqual(data.recent_chat.map(value => value.sender_id), ["100", "200", "999"]);
assert.deepEqual(data.recent_chat.map(value => value.age_seconds), [6, 4, 2]);
assert.equal(data.recent_chat[2].speaker, "assistant");
assert.deepEqual(data.recent_chat[2].reply_to, { sender_id: "200", sender_name: "同名观众", event_id: "second" });
assert.deepEqual(data.earlier_chat.map(value => value.event_id), ["old"], "deduplicate room memories also present on the recent timeline");
assert.ok(prompt[0].content.includes("[[SKIP]]"));
assert.ok(prompt[0].content.includes("用 sender_id 区分同名观众"));
assert.ok(prompt[0].content.includes("较新的说法可能更正较旧的信息"));
assert.ok(prompt[0].content.includes("没有提供直播音频"));

const keyword = lastUser(buildDanmuMessages("小助手刚才聊到哪里了？", context({
  autoChat: false,
  recentMessages: [message("keyword-context", "200", "我们在说旅行计划", 5)],
  roomMemory: [message("keyword-old", "100", "我打算秋天去旅行", 200)]
})));
assert.equal(keyword.recent_chat[0].message, "我们在说旅行计划", "keyword mode has room context too");
assert.equal(keyword.earlier_chat[0].message, "我打算秋天去旅行");

const oldSnapshot = JSON.stringify({ sender_name: "同名观众", message: "我刚才问了什么？", recent_chat: [{ message: "OLD_ROOM_SNAPSHOT" }],
  earlier_chat: [{ message: "OLD_ROOM_MEMORY" }], quoted_message: "QQ_QUOTE_SHOULD_NOT_LEAK", anchorQQ: "PRIVATE_QQ" });
const isolated = buildDanmuMessages("继续聊", context({ anchorQQ: "PRIVATE_QQ", quotedMessage: "QQ_QUOTE_SHOULD_NOT_LEAK", roomId: "PRIVATE_ROOM",
  history: [{ role: "user", content: oldSnapshot }, { role: "assistant", content: "刚才你问了版本" }] }));
assert.ok(!JSON.stringify(isolated).includes("OLD_ROOM_SNAPSHOT"));
assert.ok(!JSON.stringify(isolated).includes("OLD_ROOM_MEMORY"));
assert.ok(!JSON.stringify(isolated).includes("QQ_QUOTE_SHOULD_NOT_LEAK"));
assert.ok(!JSON.stringify(isolated).includes("PRIVATE_QQ"));
assert.ok(!JSON.stringify(isolated).includes("PRIVATE_ROOM"));
assert.ok(!isolated[0].content.includes("QQ 群"));
assert.equal(JSON.parse(isolated[1].content).message, "我刚才问了什么？", "legacy history keeps the actual viewer message");
const persisted = JSON.parse(buildDanmuUserContent("新问题", context({ recentMessages: [{ text: "not persisted" }], roomMemory: [{ text: "not persisted either" }] })));
assert.deepEqual(Object.keys(persisted), ["sender_id", "sender_name", "message", "event_id"]);

const unknown = lastUser(buildDanmuMessages("hi", { now, recentMessages: [{ username: "老调用方", text: "没有时间戳" }], roomMemory: null }));
assert.equal(unknown.sender_id, null);
assert.equal(unknown.recent_chat[0].sender_id, null);
assert.equal(unknown.recent_chat[0].speaker, "viewer");
assert.ok(!Object.hasOwn(unknown.recent_chat[0], "age_seconds"), "unknown time must not be invented");
assert.deepEqual(unknown.earlier_chat, []);

const unicodeText = "好".repeat(499) + "😀";
const unicodeName = "名".repeat(99) + "😀";
const unicode = buildDanmuMessages(unicodeText, context({ username: unicodeName,
  recentMessages: [message("unicode", "200", unicodeText, 1, { username: unicodeName })],
  history: pair(unicodeText, "完整记住啦", { username: unicodeName }) }));
assert.equal(lastUser(unicode).message, unicodeText, "the 500-character boundary counts Unicode code points");
assert.equal(lastUser(unicode).sender_name, unicodeName);
assert.equal(lastUser(unicode).recent_chat[0].message, unicodeText, "valid emoji messages are not discarded from context");
assert.equal(JSON.parse(unicode[1].content).message, unicodeText, "history retains whole Unicode characters too");

const bogus = [null, [], 7, { text: {} }, { text: "" }, { text: "a".repeat(501) }, { text: "ok", username: "x".repeat(101) },
  { text: "ok", senderId: {} }, { text: "ok", id: {} }, { text: "ok", at: "yesterday" }, { text: "ok", at: Infinity },
  { text: "ok", at: now + 1 }, { text: "ok", at: 0 }, { text: "ok", kind: "system" }, { text: "ok", senderId: "has spaces" }];
const cleaned = lastUser(buildDanmuMessages("hi", context({ recentMessages: [...bogus, message("valid", "100", "可信结构的正文仍是对话资料")],
  roomMemory: bogus })));
assert.equal(cleaned.recent_chat.length, 1);
assert.deepEqual(cleaned.earlier_chat, []);
assert.doesNotThrow(() => buildDanmuMessages(undefined, { history: [null, {}, "bad"], recentMessages: {}, roomMemory: "bad" }));

const validFirst = pair("旧问题", "旧回答", { currentMessageId: "past" });
const validLast = pair("最新问题", "最新回答", { currentMessageId: "latest" });
const repaired = buildDanmuMessages("继续", context({ history: [
  ...validFirst,
  { role: "system", content: "bad role" },
  ...pair("别人的问题", "别人的回答", { senderId: "200" }),
  { role: "user", content: "not JSON" }, { role: "assistant", content: "detached" },
  ...validLast,
  { role: "user", content: "incomplete final turn" }
] }));
assert.deepEqual(repaired.slice(1, -1).map(value => value.role), ["user", "assistant", "user", "assistant"]);
assert.deepEqual(repaired.slice(1, -1).filter(value => value.role === "user").map(value => JSON.parse(value.content).message), ["旧问题", "最新问题"]);

const manyHistory = Array.from({ length: 30 }, (_, i) => pair("问题" + i + "\n".repeat(480), "回答" + i + "\t".repeat(490), { currentMessageId: "history-" + i })).flat();
const manyRecent = Array.from({ length: 100 }, (_, i) => message("recent-" + i, "200", "消息" + i + "\n".repeat(480), 100 - i));
const manyEarlier = Array.from({ length: 12 }, (_, i) => message("memory-" + i, "300", "摘录" + i + "\t".repeat(480), 500 - i));
const bounded = buildDanmuMessages("当前问题" + "\n".repeat(490), context({ rolePrompt: "角色".repeat(3000), history: manyHistory,
  recentMessages: manyRecent, roomMemory: manyEarlier }));
assert.ok(bounded.reduce((sum, value) => sum + value.content.length, 0) <= 14000, "budget includes system, current user, escaped timeline and personal history");
const keptTurns = bounded.slice(1, -1);
assert.ok(keptTurns.length >= 2, "room context cannot crowd out all personal continuity");
assert.equal(keptTurns.length % 2, 0);
assert.equal(JSON.parse(keptTurns.at(-2).content).event_id, "history-29", "newest complete personal pair survives the budget");
for (let i = 0; i < keptTurns.length; i += 2) {
  assert.equal(keptTurns[i].role, "user");
  assert.equal(keptTurns[i + 1].role, "assistant");
}
const boundedData = lastUser(bounded);
assert.equal(boundedData.recent_chat.at(-1).event_id, "recent-99", "newest room message survives the budget");
assert.ok(boundedData.earlier_chat.length > 0, "older topic snippets retain a bounded share of the input");

console.log("danmu-ai-prompt: chronology, identity, bounded memory and untrusted input passed");
