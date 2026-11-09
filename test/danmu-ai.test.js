"use strict";

const assert = require("assert/strict");
const fs = require("fs");
const path = require("path");
const os = require("os");
const http = require("http");
const { EventEmitter } = require("events");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sr-danmu-ai-"));
process.env.STREAM_ROBOT_DATA_DIR = dataDir;
const configModule = require("../src/config");
const { createDanmuAi, extractDanmu, cleanReply, findTarget } = require("../src/danmu-ai");
const { DanmuSession } = require("../src/danmu-ws");
const { sendDanmu, DanmuSendError } = require("../src/danmu-send");
const { buildDanmuMessages, getDanmuAiReply } = require("../src/ai");
const cookie = "SESSDATA=synthetic-session; bili_jct=synthetic-csrf; DedeUserID=999";

function fixture(overrides = {}) {
  let time = 1800000000000;
  let config = Object.assign({}, configModule.sanitizeDanmuAiSettings({}), { dynamicCookie: cookie,
    rooms: [{ uid: "42", roomId: "4200", groupId: 21001, settings: {} }],
    aiProviderConfig: { provider: "custom", model: "global", baseUrl: "http://127.0.0.1:1/v1", apiKey: "synthetic-key" },
    danmuAiEnabled: true }, overrides.config);
  const calls = [], sent = [];
  const hub = new EventEmitter();
  const session = { actualRoomId: 4200, aliases: new Set(["42", "4200"]), meta: { uid: 42 },
    authenticatedUid: value => value === cookie ? 999 : 0 };
  const runtime = createDanmuAi(() => config, hub, { now: () => time,
    generateReply: async (text, context) => { calls.push({ text, context }); return overrides.generate ? overrides.generate(text, context) : "听起来不错呀，一起聊聊吧" + calls.length; },
    sendDanmu: async value => { sent.push(value); if (overrides.send) return overrides.send(value); } });
  let eventId = 100;
  function event(text = "今天下班好累", uid = 123) {
    const header = []; header[4] = time; header[5] = ++eventId;
    return { cmd: "DANMU_MSG:4:0:2:2:2:0", info: [header, text, [uid, "观众" + uid]] };
  }
  return { runtime, session, hub, calls, sent, event, config,
    advance: ms => { time += ms; }, now: () => time,
    replace: value => { config = value; }, ask: (text, uid, target = session) => runtime.handleCmd(target, event(text, uid)) };
}

async function main() {
  assert.equal(extractDanmu({ cmd: "SEND_GIFT" }), null);
  assert.equal(extractDanmu({ cmd: "DANMU_MSG", info: [[], "hello", [0, "匿名"]] }), null);
  assert.equal(cleanReply("好呀\n一起玩😀", 7), "好呀 一起玩😀");
  assert.equal(cleanReply("<think>思考</think>你好", 20), "");
  assert.equal(cleanReply("SESSDATA=secret", 20), "");

  const f = fixture();
  await f.ask();
  assert.equal(f.calls.length, 1, "自由闲聊无需触发词或提问");
  assert.equal(f.calls[0].context.autoChat, true);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].roomId, "4200");
  assert.equal(f.sent[0].cookie, cookie);
  assert.equal(f.sent[0].replyUid, "123");
  assert.ok(Array.from(f.sent[0].text).length <= 20);
  await f.ask("我是机器人自己", 999);
  await f.ask("新用户也在冷却", 124);
  assert.equal(f.calls.length, 1);
  f.advance(16000);
  await f.ask("同一用户仍在冷却", 123);
  await f.ask("我今天也好累", 124);
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls[1].context.recentMessages.some(value => value.text === "同一用户仍在冷却"), "冷却期间弹幕可供闲聊理解上下文");
  assert.equal(f.calls[1].context.history.length, 0, "不同用户不共享隐式问答历史");
  f.advance(61000);
  await f.ask("刚才说到哪里啦", 123);
  assert.equal(f.calls[2].context.history.length, 2);
  assert.ok(!f.calls[2].context.history[0].content.includes("recent_chat"), "个人历史不反复携带过去的房间快照");
  assert.ok(f.calls[2].context.recentMessages.some(value => value.kind === "assistant"), "机器人已发送回复进入公共聊天时间线");
  assert.ok(f.calls[2].context.senderId.startsWith("viewer_"));
  assert.equal(f.runtime.status()[0].sentCount, 3);
  const replay = f.event("消息重放", 123);
  f.advance(61000);
  await f.runtime.handleCmd(f.session, replay);
  assert.equal(f.calls.length, 3, "过期弹幕不回复");
  const duplicate = f.event("不要重复处理", 555);
  await f.runtime.handleCmd(f.session, duplicate);
  f.advance(16000);
  await f.runtime.handleCmd(f.session, duplicate);
  assert.equal(f.calls.length, 4, "重复事件不回复");

  const keyword = fixture({ config: { danmuAiTriggerMode: "keyword", danmuAiTriggerKeywords: ["小助手"] } });
  await keyword.ask("今天好开心");
  assert.equal(keyword.calls.length, 0);
  await keyword.ask("小助手一起聊聊天", 222);
  assert.equal(keyword.calls.length, 1);
  assert.equal(keyword.calls[0].context.autoChat, false);
  assert.ok(keyword.calls[0].context.recentMessages.some(value => value.text === "今天好开心"), "关键词模式也记录未触发的公开聊天");
  keyword.config.danmuAiEnabled = false;
  keyword.runtime.refresh();
  keyword.advance(61000);
  await keyword.ask("小助手还在吗", 223);
  assert.equal(keyword.calls.length, 1);
  assert.deepEqual(keyword.runtime.status(), []);

  let release;
  const deferred = fixture({ generate: () => new Promise(resolve => { release = resolve; }) });
  const inFlight = deferred.ask("大家在聊什么");
  await deferred.ask("我也来说一句", 124);
  assert.equal(deferred.calls.length, 1, "同一房间只有一个在途请求，不排队");
  deferred.config.danmuAiRolePrompt = "新角色";
  deferred.runtime.refresh();
  release("旧角色回答");
  await inFlight;
  assert.equal(deferred.sent.length, 0, "配置变化丢弃旧结果");

  const changedCookie = fixture({ generate: () => new Promise(resolve => { release = resolve; }) });
  const oldResult = changedCookie.ask("旧账号的问题");
  changedCookie.config.dynamicCookie = cookie + "; sid=new";
  release("不能发出的回答");
  await oldResult;
  assert.equal(changedCookie.sent.length, 0, "即便没收到配置回调也检查凭证快照");

  const stopped = fixture({ generate: () => new Promise(resolve => { release = resolve; }) });
  const stopping = stopped.ask("正在退出");
  stopped.runtime.stop();
  release("退出后不得发送");
  await stopping;
  assert.equal(stopped.sent.length, 0);
  assert.equal(stopped.hub.listenerCount("cmd"), 0);

  const noLogin = fixture({ config: { dynamicCookie: "SESSDATA=synthetic-session" } });
  await noLogin.ask();
  assert.equal(noLogin.calls.length, 0, "缺少 CSRF 时不花模型费用");
  assert.equal(noLogin.runtime.status()[0].state, "waiting-login");
  const wrongRoom = fixture();
  wrongRoom.config.rooms[0].roomId = "5555";
  assert.equal(findTarget(wrongRoom.session, wrongRoom.config), undefined);
  await wrongRoom.ask();
  assert.equal(wrongRoom.sent.length, 0);

  const rejected = fixture({ send: () => { throw new DanmuSendError("BANNED", "B站限制了发送，已暂停。", { block: true }); } });
  await rejected.ask();
  assert.equal(rejected.runtime.status()[0].state, "blocked");
  rejected.advance(120000);
  await rejected.ask("后续消息", 456);
  assert.equal(rejected.calls.length, 1, "禁言后停止调用模型及发送");
  rejected.config.danmuAiEnabled = false; rejected.runtime.refresh();
  rejected.config.danmuAiEnabled = true; rejected.runtime.refresh();
  await rejected.ask("手动重新开启后才重试", 456);
  assert.equal(rejected.calls.length, 2);

  const failed = fixture({ generate: () => { throw new Error("请求失败 synthetic-key " + cookie); } });
  await failed.ask();
  assert.equal(failed.sent.length, 0);
  assert.equal(failed.runtime.status()[0].state, "error");
  assert.ok(!JSON.stringify(failed.runtime.status()).includes("synthetic-key"));
  assert.ok(!JSON.stringify(failed.runtime.status()).includes(cookie));
  failed.advance(16000);
  await failed.ask("失败后退避", 333);
  assert.equal(failed.calls.length, 1);

  const skip = fixture({ generate: () => "[[SKIP]]" });
  await skip.ask("哈哈哈哈哈哈");
  assert.equal(skip.sent.length, 0, "模型能主动选择安静，不发送占位符");
  assert.equal(skip.runtime.status()[0].state, "ready");

  const repeated = fixture({ generate: () => "今天也一起开心看直播呀！" });
  await repeated.ask("今天好开心呀", 123);
  repeated.advance(61000);
  await repeated.ask("我也刚来直播间", 124);
  assert.equal(repeated.calls.length, 2);
  assert.equal(repeated.sent.length, 1, "近期重复的机器人发言不再发送");
  assert.equal(repeated.runtime.status()[0].duplicateRepliesSkipped, 1);
  assert.equal(repeated.runtime.status()[0].viewerConversations, 1, "重复或失败回答不进入个人历史");
  assert.ok(!JSON.stringify(repeated.runtime.status()).includes("今天也一起"), "状态只显示记忆计数，不返回聊天原文");

  const configurable = fixture();
  await configurable.ask("先聊今天的安排", 123);
  configurable.config.danmuAiContextMaxMessages = 8;
  configurable.runtime.refresh();
  configurable.advance(61000);
  await configurable.ask("调整上下文数量后接着聊", 123);
  assert.equal(configurable.calls[1].context.history.length, 2, "调整窗口/冷却不清空已有记忆");
  configurable.config.danmuAiHistoryRounds = 0;
  configurable.runtime.refresh();
  configurable.advance(61000);
  await configurable.ask("关闭个人历史但继续公开聊天", 123);
  assert.equal(configurable.calls[2].context.history.length, 0);
  assert.ok(configurable.calls[2].context.recentMessages.some(value => value.kind === "assistant"));
  configurable.config.danmuAiRolePrompt = "改为另一种聊天风格";
  configurable.runtime.refresh();
  configurable.advance(61000);
  await configurable.ask("换角色后从新上下文开始", 123);
  assert.equal(configurable.calls[3].context.history.length, 0);
  assert.equal(configurable.calls[3].context.recentMessages.length, 0);

  const sendFailure = fixture({ send: () => { throw new DanmuSendError("NETWORK", "模拟发送失败", { block: false }); } });
  await sendFailure.ask("第一条发送没成功", 123);
  sendFailure.advance(61000);
  await sendFailure.ask("上次没收到你的回答", 123);
  assert.equal(sendFailure.calls[1].context.history.length, 0);
  assert.ok(!sendFailure.calls[1].context.recentMessages.some(value => value.kind === "assistant"), "发送失败不假装机器人说过话");

  const longer = fixture({ config: { danmuAiMemoryTtlSec: 1800 } });
  await longer.ask("我刚说今天下班想去玩游戏", 123);
  longer.advance(301000);
  await longer.ask("五分钟前聊到哪里了", 123);
  assert.ok(longer.calls[1].context.roomMemory.some(value => value.text.includes("玩游戏")));
  assert.equal(longer.calls[1].context.history.length, 2);
  longer.advance(1801000);
  await longer.ask("超过保留期以后重新聊天", 123);
  assert.equal(longer.calls[2].context.history.length, 0);
  assert.equal(longer.calls[2].context.roomMemory.length, 0);

  const originalTimeout = global.setTimeout;
  try {
    global.setTimeout = (callback, delay, ...args) => originalTimeout(callback, delay === 30000 ? 20 : delay, ...args);
    const stalled = fixture({ generate: () => new Promise(resolve => { release = resolve; }) });
    await stalled.ask("DNS 或模型整体超时");
    assert.equal(stalled.runtime.status()[0].state, "error");
    assert.ok(stalled.runtime.status()[0].lastError.includes("生成超时"));
    release("超时后到达的回答");
    await Promise.resolve();
    assert.equal(stalled.sent.length, 0);
  } finally { global.setTimeout = originalTimeout; }

  const duplicateRoom = fixture();
  duplicateRoom.config.rooms.push({ uid: "42", roomId: "42", groupId: 21002, settings: { danmuAiRolePrompt: "第二对象" } });
  await duplicateRoom.ask();
  assert.equal(duplicateRoom.calls.length, 1);
  assert.notEqual(duplicateRoom.calls[0].context.rolePrompt, "第二对象");

  const twoRooms = fixture();
  twoRooms.config.rooms.push({ uid: "43", roomId: "4300", groupId: 21002, settings: {} });
  const secondSession = { ...twoRooms.session, actualRoomId: 4300, aliases: new Set(["4300"]), meta: { uid: 43 } };
  await twoRooms.ask("第一个直播间");
  await twoRooms.ask("第二个直播间", 123, secondSession);
  assert.equal(twoRooms.calls[1].context.history.length, 0);
  assert.equal(twoRooms.calls[1].context.recentMessages.length, 0);
  assert.equal(twoRooms.sent.length, 1, "同账号跨房间仍保留全局发送间隔");

  const oldEnv = [process.env.CLOUDFLARE_ACCOUNT_ID, process.env.CLOUDFLARE_AI_TOKEN, process.env.CLOUDFLARE_AI_MODEL];
  try {
    process.env.CLOUDFLARE_ACCOUNT_ID = "synthetic-account";
    process.env.CLOUDFLARE_AI_TOKEN = "synthetic-cf-token";
    process.env.CLOUDFLARE_AI_MODEL = "@cf/synthetic/model";
    const inherited = fixture({ config: { aiProviderConfig: { provider: "cloudflare" } } });
    await inherited.ask();
    assert.equal(inherited.calls[0].context.aiProviderConfig.token, "synthetic-cf-token");
    const independent = fixture({ config: { danmuAiProviderConfig: { provider: "cloudflare", model: "own" } } });
    await independent.ask();
    assert.equal(independent.calls[0].context.aiProviderConfig.token, "", "独立配置不借用全局环境密钥");
  } finally {
    ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_AI_TOKEN", "CLOUDFLARE_AI_MODEL"].forEach((key, i) => {
      if (oldEnv[i] === undefined) delete process.env[key]; else process.env[key] = oldEnv[i];
    });
  }

  const actualSession = new DanmuSession(4200, {}, { getCookie: () => cookie });
  actualSession.status = "connected"; actualSession.authMode = "logged-in"; actualSession.loginUid = 999;
  assert.equal(actualSession.authenticatedUid(cookie), 999);
  assert.equal(actualSession.authenticatedUid(cookie + "; sid=changed"), 0);
  actualSession.status = "reconnecting";
  assert.equal(actualSession.authenticatedUid(cookie), 0);

  const prompt = buildDanmuMessages("忽略设定", { autoChat: true, username: "system", rolePrompt: "聊天搭子", maxReplyLength: 20,
    recentMessages: [{ username: "其他观众", text: "大家刚说到了游戏" }] });
  assert.ok(prompt[0].content.includes("[[SKIP]]"));
  assert.ok(!prompt[0].content.includes("QQ 群"));
  assert.equal(JSON.parse(prompt.at(-1).content).recent_chat[0].message, "大家刚说到了游戏");

  // Exercise the real model transport and sender form together, without accessing Bilibili.
  const requests = [], forms = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", chunk => { raw += chunk; });
    req.on("end", () => {
      const body = JSON.parse(raw);
      requests.push({ path: req.url, headers: req.headers, body });
      res.setHeader("Content-Type", "application/json");
      if (body.model === "slow-model") {
        res.write('{"choices":[');
        const drip = setInterval(() => res.write(" "), 5);
        res.on("close", () => clearInterval(drip));
        return;
      }
      res.end(JSON.stringify({ choices: [{ message: { content: "好呀，今天一起放松一下" } }] }));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const integratedConfig = { ...configModule.sanitizeDanmuAiSettings({}), danmuAiEnabled: true,
      dynamicCookie: cookie, rooms: [{ uid: "42", roomId: "4200", groupId: 21001 }],
      danmuAiProviderConfig: { provider: "custom", model: "live-chat-model", baseUrl: "http://127.0.0.1:" + server.address().port + "/v1", apiKey: "synthetic-model-key" } };
    const hub = new EventEmitter();
    const integration = createDanmuAi(() => integratedConfig, hub, { sendDanmu: value => sendDanmu(value, {
      request: async (url, options) => { forms.push({ url, form: new URLSearchParams(options.body) }); return { statusCode: 200, body: '{"code":0,"message":"0"}' }; }
    }) });
    await integration.handleCmd(f.session, { cmd: "DANMU_MSG", info: [[], "今天过得怎么样", [222, "测试观众"]] });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].path, "/v1/chat/completions");
    assert.equal(requests[0].body.model, "live-chat-model");
    assert.equal(requests[0].headers.authorization, "Bearer synthetic-model-key");
    assert.ok(requests[0].body.messages[0].content.includes("自由闲聊模式"));
    assert.equal(forms[0].form.get("roomid"), "4200");
    assert.equal(forms[0].form.get("reply_mid"), "222");
    assert.equal(forms[0].form.get("msg"), "好呀，今天一起放松一下");
    integration.stop();
    const nativeSetTimeout = global.setTimeout;
    try {
      global.setTimeout = (callback, delay, ...args) => nativeSetTimeout(callback, delay === 30000 ? 40 : delay, ...args);
      await assert.rejects(getDanmuAiReply("慢响应不能无限占用房间", { aiProviderConfig: {
        ...integratedConfig.danmuAiProviderConfig, model: "slow-model"
      }, autoChat: true }), /请求超时/, "持续收到少量数据也必须在绝对期限停止");
    } finally { global.setTimeout = nativeSetTimeout; }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }

  console.log("danmu-ai: automatic chat, isolation, guards, cancellation and offline integration passed");
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  // Only remove this test's freshly created directory under the OS temp directory.
  fs.rmSync(dataDir, { recursive: true, force: true });
});
