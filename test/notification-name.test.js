"use strict";

// No real Bilibili requests, QQ messages, or user configuration may be touched.
const assert = require("assert/strict");
const fs = require("fs");
const http = require("http");
const https = require("https");
const os = require("os");
const path = require("path");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sr-notification-name-"));
process.env.STREAM_ROBOT_DATA_DIR = dataDir;

const remoteAttempts = [];
const realFetch = global.fetch;
const realHttpRequest = http.request;
const realHttpGet = http.get;
const realHttpsRequest = https.request;
const realHttpsGet = https.get;
function rejectRemote() {
  remoteAttempts.push("unexpected external request");
  throw new Error("Notification name tests prohibit external requests");
}
http.request = rejectRemote;
http.get = rejectRemote;
https.request = rejectRemote;
https.get = rejectRemote;
global.fetch = function (url, options) {
  const target = new URL(typeof url === "string" ? url : url.url);
  if (target.hostname !== "127.0.0.1") return rejectRemote();
  return realFetch(url, options);
};

let liveState = 1;
let omitLiveStart = false;
let includeLiveName = true;
let fans = 900;
const masterCalls = [];
function roomInfo(uid, uname) {
  return { uid: String(uid), roomId: String(uid) + "0", uname: uname || "",
    liveStatus: liveState, title: "stream-title", cover: "", liveTime: omitLiveStart ? "" : "2026-10-18 12:00:00",
    url: "https://live.bilibili.com/" + uid + "0" };
}
const biliPath = require.resolve("../src/bilibili");
const bilibiliStub = {
  retryOnRateLimit: fn => fn(),
  getMasterInfo: async function (uid) {
    masterCalls.push(String(uid));
    await Promise.resolve();
    if (String(uid) === "1999") throw new Error("synthetic account lookup failure");
    return { uname: "api-real-" + uid, face: "" };
  },
  getBatchRoomInfo: async rooms => new Map(rooms.map(room => {
    const uid = String(room.roomId).slice(0, -1);
    return [String(room.roomId), roomInfo(uid, includeLiveName ? "live-real-" + uid : "")];
  })),
  getBatchStatusByUids: async uids => new Map(uids.map(uid => [String(uid), roomInfo(uid, "live-real-" + uid)])),
  getRoomInfoByUid: async uid => roomInfo(uid, "web-real-" + uid),
  getRoomInfo: async roomId => roomInfo(String(roomId).slice(0, -1), "web-real"),
  getFollowerCount: async () => fans,
  resolveUidByRoomId: async roomId => String(roomId).slice(0, -1),
  getUserDynamics: async () => [],
  isBiliUrl: () => false,
  isValidId: value => /^[0-9]{1,20}$/.test(String(value))
};
require.cache[biliPath] = { id: biliPath, filename: biliPath, loaded: true, exports: bilibiliStub };

const configModule = require("../src/config");
const { getStreamerName, resolveStreamerName } = require("../src/streamer-name");
const { buildLiveMessage, checkLiveStatus } = require("../src/notifier");
const { checkFollowers } = require("../src/followers");
function textOf(segments) {
  return (segments || []).filter(segment => segment.type === "text").map(segment => segment.data.text).join("");
}
function recorder() {
  const sent = [];
  return { sent, sendGroupMsg: async (groupId, segments) => { sent.push({ groupId, text: textOf(segments) }); } };
}
function target(uid, groupId, name, settings) {
  return { uid: String(uid), roomId: String(uid) + "0", groupId, name,
    settings: Object.assign({}, settings || {}) };
}
function seed(rooms, runtime) {
  const value = JSON.parse(JSON.stringify(configModule.DEFAULT_CONFIG));
  value.rooms = rooms;
  value.runtime = Object.assign({ status: {} }, runtime || {});
  configModule.saveConfig(value);
  return value;
}

async function verifyNameResolution() {
  const room = target("1001", 2001, "private-remark");
  const config = { runtime: { status: { "1001": { uname: "cached-real" } } } };
  assert.equal(getStreamerName(room, config, { uname: "fresh-real" }), "fresh-real");
  assert.equal(getStreamerName(room, config, {}), "cached-real");
  assert.equal(getStreamerName(room, {}, {}), "UID 1001");
  assert.equal(getStreamerName({ name: "private-remark" }, {}, {}), "\u672a\u77e5\u4e3b\u64ad");
  const before = masterCalls.length;
  assert.equal(await resolveStreamerName(room, config, {}), "cached-real");
  assert.equal(await resolveStreamerName(room, {}, { uname: "fresh-real" }), "fresh-real");
  assert.equal(masterCalls.length, before, "Known real names must not trigger extra account requests");

  const first = target("1002", 2002, "private-first-remark");
  const second = target("1002", 2003, "private-second-remark");
  const names = await Promise.all([resolveStreamerName(first, {}), resolveStreamerName(second, {})]);
  assert.deepEqual(names, ["api-real-1002", "api-real-1002"]);
  assert.equal(masterCalls.filter(uid => uid === "1002").length, 1,
    "Concurrent requests for two groups watching the same UID should share their lookup");
  assert.equal(await resolveStreamerName(first, {}), "api-real-1002");
  assert.equal(masterCalls.filter(uid => uid === "1002").length, 1, "UID account names should be cached");
  assert.equal(await resolveStreamerName(target("1999", 2999, "private-remark"), {}), "UID 1999",
    "A failed account lookup must fall back to UID rather than a private remark");

  const modulePath = require.resolve("../src/streamer-name");
  const cachedModule = require.cache[modulePath];
  const masterLookup = bilibiliStub.getMasterInfo;
  try {
    delete bilibiliStub.getMasterInfo;
    delete require.cache[modulePath];
    const minimalStubResolver = require(modulePath).resolveStreamerName;
    assert.equal(await minimalStubResolver(target("1998", 2998, "private-remark"), {}), "UID 1998",
      "Older offline test doubles without getMasterInfo must remain supported");
  } finally {
    bilibiliStub.getMasterInfo = masterLookup;
    require.cache[modulePath] = cachedModule;
  }
}

async function verifyLiveNotifications() {
  assert.equal(textOf(buildLiveMessage(roomInfo("3001", "build-real"), false,
    "{{name}}|{{roomName}}", "private-build-remark")), "build-real|build-real");
  assert.equal(textOf(buildLiveMessage(roomInfo("3002", ""), false,
    "{{name}}|{{roomName}}", "private-build-remark")), "UID 3002|UID 3002");

  const rooms = [target("3003", 3101, "private-first-remark"), target("3003", 3102, "private-second-remark")];
  const config = { enabled: true, liveNotify: true, offlineNotify: true, atAllLive: false, atAllOffline: false,
    messageTemplate: "live {{name}}|{{roomName}}", offlineTemplate: "offline {{name}}|{{roomName}}",
    rooms, runtime: { status: {} } };
  const client = recorder();
  await checkLiveStatus(client, config);
  assert.equal(client.sent.length, 2, "Both groups must receive their own live notification");
  for (const sent of client.sent) assert.equal(sent.text, "live live-real-3003|live-real-3003");
  assert.equal(config.runtime.status["3003"].uname, "live-real-3003", "Polling must retain the real account name");
  assert.equal(rooms[0].name, "private-first-remark");
  assert.equal(rooms[1].name, "private-second-remark");

  liveState = 0;
  includeLiveName = false;
  await checkLiveStatus(client, config);
  await checkLiveStatus(client, config);
  const offline = client.sent.filter(sent => sent.text.startsWith("offline "));
  assert.equal(offline.length, 2);
  for (const sent of offline) assert.equal(sent.text, "offline live-real-3003|live-real-3003",
    "Offline observations without uname must retain the cached account name");
  assert.equal(config.runtime.status["3003"].uname, "live-real-3003");
}

async function verifyFollowerNotifications() {
  const settings = { followerChampagneEnabled: true, followerChampagneStep: 100,
    followerChampagneTemplate: "champagne {{name}} {{delta}}", followerMilestones: [1000],
    followerMilestoneTemplate: "milestone {{name}} {{milestone}}", followerBoardEnabled: true,
    followerBoardTemplate: "board {{name}} {{changeSign}}{{change}}" };
  const room = target("4001", 4101, "private-follower-remark", settings);
  const config = { enabled: true, rooms: [room], runtime: { status: { "4001": { liveStatus: 0 } } } };
  const client = recorder();
  const before = masterCalls.length;
  await checkFollowers(client, config, new Date("2026-10-12T12:00:00+08:00"));
  assert.equal(client.sent.length, 0, "The first sample only establishes follower baselines");
  assert.equal(masterCalls.length, before, "Sampling without a notification must not look up account names");
  fans = 1001;
  await checkFollowers(client, config, new Date("2026-10-13T12:00:00+08:00"));
  assert.deepEqual(client.sent.map(sent => sent.text), [
    "champagne api-real-4001 101\n\nmilestone api-real-4001 1000"
  ]);
  await checkFollowers(client, config, new Date("2026-10-18T22:00:00+08:00"));
  assert.equal(client.sent[1].text, "board api-real-4001 +101");
  assert.equal(masterCalls.filter(uid => uid === "4001").length, 1,
    "Champagne, milestones, and the weekly board should reuse the same real name");
  assert.equal(room.name, "private-follower-remark");
}

async function verifyWebNotifications() {
  const rooms = [target("5001", 5101, "private-web-first", {
    messageTemplate: "live {{name}}|{{roomName}}", offlineTemplate: "offline {{name}}|{{roomName}}"
  }), target("5001", 5102, "private-web-second", {
    messageTemplate: "live {{name}}|{{roomName}}", offlineTemplate: "offline {{name}}|{{roomName}}"
  })];
  seed(rooms, { status: { "5001": { uname: "old-cached-name", liveStatus: 0, liveTime: "2026-10-18 12:00:00" } } });
  const client = recorder();
  const { createWebApp } = require("../src/web");
  const { createQQOutbox } = require("../src/qq-outbox");
  const outbox = createQQOutbox();
  const recordMessage = client.sendGroupMsg;
  let onDelivery;
  client.sendGroupMsg = (groupId, segments, metadata) => outbox.enqueue(
    "group:" + groupId, segments, metadata, async () => {
      if (onDelivery) await onDelivery();
      return recordMessage(groupId, segments);
    });
  const password = "notification-name-test-dashboard";
  const authorization = "Basic " + Buffer.from("admin:" + password).toString("base64");
  const server = http.createServer(createWebApp(client, { dashboardPassword: password }).app);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  async function request(method, endpoint, body) {
    const response = await fetch(origin + "/api" + endpoint, { method,
      headers: { "Content-Type": "application/json", Origin: origin, Authorization: authorization },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await response.text();
    assert.equal(response.status, 200, raw);
    const value = JSON.parse(raw);
    assert.equal(value.ok, true, raw);
    return value;
  }
  try {
    for (let index = 0; index < rooms.length; index++) {
      for (const type of ["live", "offline"]) {
        const expected = type + " web-real-5001|web-real-5001";
        const preview = await request("GET", "/rooms/" + index + "/preview?type=" + type);
        assert.equal(textOf(preview.message), expected);
        await request("POST", "/rooms/" + index + "/send", { type });
        assert.equal(client.sent[client.sent.length - 1].text, expected);
      }
    }
    for (const endpoint of ["/preview-template", "/preview-offline-template"]) {
      const preview = await request("POST", endpoint, { uid: "5001", template: "{{name}}|{{roomName}}" });
      assert.equal(textOf(preview.message), "web-real-5001|web-real-5001");
    }
    for (const type of ["champagne", "milestone", "board"]) {
      const preview = await request("POST", "/preview-followers", { uid: "5001", type, template: "follower {{name}}", fans: 12345 });
      assert.equal(textOf(preview.message), "follower old-cached-name",
        "Follower previews must use the resolved account name for " + type);
    }
    assert.equal(configModule.loadConfig().rooms[0].name, "private-web-first");
    assert.equal(configModule.loadConfig().rooms[1].name, "private-web-second");

    const liveRoom = target("6001", 6101, "missing-start");
    seed([liveRoom], { status: { "6001": { liveStatus: 0 } } });
    liveState = 1;
    omitLiveStart = true;
    const before = client.sent.length;
    assert.equal((await request("POST", "/rooms/0/send", { type: "live" })).duplicate, false);
    assert.equal(client.sent.length, before + 1);
    const session = configModule.loadConfig().runtime.status["6001"].pendingSessionStart;
    assert.ok(session > 0);
    await checkLiveStatus(client);
    assert.equal(configModule.loadConfig().runtime.status["6001"].pendingSessionStart, session);
    assert.equal(configModule.loadConfig().runtime.status["6001"].liveStatus, 0);
    await checkLiveStatus(client);
    assert.equal(configModule.loadConfig().runtime.status["6001"].sessionStartedAt, session);
    assert.equal(client.sent.length, before + 1, "the polling path shares the manual session");

    const legacyRoom = target("6002", 6102, "legacy-notification", {
      qqNotificationsEnabled: true, atAllLive: true, atAllOffline: true, liveNotify: false
    });
    seed([legacyRoom], { status: { "6002": { liveStatus: 1, liveNotified: true } } });
    assert.equal((await request("POST", "/rooms/0/send", { type: "live" })).duplicate, true);
    assert.equal(client.sent.length, before + 1);
    await request("PUT", "/rooms/0", { groupId: 6103 });
    const moved = configModule.loadConfig().rooms[0];
    assert.equal(moved.groupId, 6103);
    assert.deepEqual(moved.settings, { liveNotify: false });

    seed([target("6003", 6104, "manual-only", { liveNotify: false })]);
    await checkLiveStatus(client);
    assert.equal(client.sent.length, before + 1);
    let sendingStarted, finishSending;
    const started = new Promise(resolve => { sendingStarted = resolve; });
    const waiting = new Promise(resolve => { finishSending = resolve; });
    onDelivery = () => { sendingStarted(); return waiting; };
    const sending = request("POST", "/rooms/0/send", { type: "live" });
    await Promise.race([started, sending.then(() => assert.fail("the mocked delivery must wait"))]);
    try {
      await request("PUT", "/rooms/0", { name: "修改备注" });
    } finally {
      onDelivery = null;
      finishSending();
    }
    assert.equal((await sending).duplicate, false);
    assert.equal(client.sent.length, before + 2, "automatic suppression must not prevent manual delivery");
    const realNow = Date.now;
    const tomorrow = realNow() + 24 * 60 * 60 * 1000 + 1000;
    Date.now = () => tomorrow;
    try {
      assert.equal((await request("POST", "/rooms/0/send", { type: "live" })).duplicate, true);
      assert.equal(client.sent.length, before + 2, "a confirmed session stays deduplicated past the outbox retention");
    } finally {
      Date.now = realNow;
    }

    seed([target("6004", 6105, "stale-preview")], { status: { "6004": { liveStatus: 0 } } });
    liveState = 0;
    await request("GET", "/rooms/0/preview?type=live");
    liveState = 1;
    await checkLiveStatus(client);
    assert.equal((await request("POST", "/rooms/0/send", { type: "live" })).duplicate, false);
    await checkLiveStatus(client);
    assert.equal(client.sent.length, before + 3, "an older preview must not select the manual-only delivery key");
  } finally {
    omitLiveStart = false;
    if (server.closeAllConnections) server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

(async function main() {
  try {
    await verifyNameResolution();
    await verifyLiveNotifications();
    await verifyFollowerNotifications();
    await verifyWebNotifications();
    assert.deepEqual(remoteAttempts, [], "The suite must not attempt external network calls");
    console.log("notification-name: resolver, live/offline, followers, and Web routes passed");
  } finally {
    global.fetch = realFetch;
    http.request = realHttpRequest;
    http.get = realHttpGet;
    https.request = realHttpsRequest;
    https.get = realHttpsGet;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
})().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
