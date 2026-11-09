"use strict";

// Exercise the real HTTP routes with isolated config files and deterministic Bilibili data.
const assert = require("assert");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sr-room-edit-"));
process.env.STREAM_ROBOT_DATA_DIR = dataDir;
const config = require("../src/config");
const realConfigLock = config.withConfigLock;
let nextLockObserver;
config.withConfigLock = function (task) {
  if (nextLockObserver) {
    const observer = nextLockObserver;
    nextLockObserver = undefined;
    observer.resolve();
  }
  return realConfigLock(task);
};

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function bounded(promise, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), 5000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

const networkCalls = [];
const gates = new Map();
let pollGate;
function infoForUid(uid) {
  return { uid: String(uid), roomId: String(uid) + "0", uname: "主播 " + uid,
    liveStatus: 0, title: "测试直播间", cover: "", face: "", liveTime: "", url: "https://live.bilibili.com/" + uid + "0" };
}
async function lookupUid(uid, kind) {
  uid = String(uid);
  networkCalls.push({ kind, uid });
  const gate = gates.get(uid);
  if (gate) {
    gate.entered.resolve();
    await gate.release.promise;
  }
  if (uid === "888") throw new Error("simulated lookup failure");
  return infoForUid(uid);
}
function holdUid(uid) {
  const gate = { entered: deferred(), release: deferred() };
  gates.set(String(uid), gate);
  return gate;
}
const biliPath = require.resolve("../src/bilibili");
const originalBili = require(biliPath);
require.cache[biliPath].exports = Object.assign({}, originalBili, {
  getRoomInfo: roomId => lookupUid(String(roomId).slice(0, -1), "room"),
  getRoomInfoByUid: uid => lookupUid(uid, "uid"),
  getMasterInfo: async uid => ({ uname: "主播 " + uid, face: "" }),
  getBatchRoomInfo: async rooms => {
    if (pollGate) {
      const gate = pollGate;
      pollGate = undefined;
      gate.entered.resolve();
      await gate.release.promise;
    }
    return new Map(rooms.map(room => [String(room.roomId), infoForUid(String(room.roomId).slice(0, -1))]));
  },
  getBatchStatusByUids: async uids => new Map(uids.map(uid => [String(uid), infoForUid(uid)])),
  resolveUidByRoomId: async roomId => String(roomId).slice(0, -1),
  getFollowerCount: async () => { throw new Error("Unexpected follower request"); },
  getUserDynamics: async () => { throw new Error("Unexpected dynamic request"); }
});

const { createWebApp } = require("../src/web");
const { checkLiveStatus } = require("../src/notifier");
const TEST_KEY = "synthetic-room-edit-secret";
let configChanges = 0;
let sentMessages = 0;
const napcat = {
  getLoginInfo: async () => ({ user_id: 10001 }),
  sendGroupMsg: async () => { sentMessages++; throw new Error("Tests must not send notifications"); }
};
const server = http.createServer(createWebApp(napcat, {
  onConfigChange: () => { configChanges++; }
}).app);

function room(uid, groupId, name) {
  return { uid: String(uid), roomId: String(uid) + "0", groupId, name: name || "对象 " + uid,
    settings: { liveNotify: false, messageTemplate: "保留模板 {{name}}",
      aiProviderConfig: { provider: "custom", baseUrl: "https://example.com/v1", model: "test-model", apiKey: TEST_KEY } } };
}
function seed(rooms, runtime) {
  const value = JSON.parse(JSON.stringify(config.DEFAULT_CONFIG));
  value.rooms = rooms;
  value.runtime = Object.assign({ status: {} }, runtime || {});
  config.saveConfig(value);
  return value;
}
function roomSnapshot(value) {
  return { uid: value.uid, roomId: value.roomId, groupId: value.groupId, name: value.name };
}
function stateSnapshot() {
  return { memory: JSON.stringify(config.loadConfig()), disk: fs.readFileSync(config.CONFIG_PATH, "utf8"), callbacks: configChanges };
}
function assertUnchanged(before) {
  assert.strictEqual(JSON.stringify(config.loadConfig()), before.memory, "Rejected edit changed in-memory config");
  assert.strictEqual(fs.readFileSync(config.CONFIG_PATH, "utf8"), before.disk, "Rejected edit changed config on disk");
  assert.strictEqual(configChanges, before.callbacks, "Rejected edit notified configuration listeners");
}

async function main() {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  let requests = 0;
  async function request(method, endpoint, body, expectedStatus = 200) {
    requests++;
    assert.ok(requests < 60, "Keep HTTP calls within the per-IP rate limit");
    const response = await fetch(origin + "/api" + endpoint, {
      method, headers: { "Content-Type": "application/json", Origin: origin },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const raw = await response.text();
    assert.ok(!raw.includes(TEST_KEY), "API response exposed the private provider key");
    assert.strictEqual(response.status, expectedStatus, raw);
    return JSON.parse(raw);
  }
  async function put(index, body, expectedStatus = 200) {
    const previous = configChanges;
    const result = await request("PUT", "/rooms/" + index, body, expectedStatus);
    assert.strictEqual(configChanges, previous + (expectedStatus === 200 ? 1 : 0), "PUT callback count");
    return result;
  }
  async function rejectEdit(body, expectedStatus = 400) {
    const before = stateSnapshot();
    const result = await put(0, body, expectedStatus);
    assertUnchanged(before);
    return result;
  }

  try {
    // UID changes resolve a new room, preserve private settings, and retire old runtime state.
    let value = seed([room("101", 21001)], {
      status: { "101": { liveStatus: 1 }, "303": { liveStatus: 0 }, __notified: { "101@21001": true, "303@21003": true } },
      dynamic: { "101": ["old-dynamic"] }
    });
    const oldSettings = JSON.parse(JSON.stringify(value.rooms[0].settings));
    let response = await put(0, { uid: "202", groupId: 21002, name: "新主播备注", expectedRoom: roomSnapshot(value.rooms[0]) });
    assert.strictEqual(response.room.uid, "202");
    assert.strictEqual(response.room.roomId, "2020");
    assert.strictEqual(response.room.groupId, 21002);
    assert.strictEqual(response.room.name, "新主播备注");
    value = config.loadConfig();
    assert.deepStrictEqual(value.rooms[0].settings, oldSettings);
    assert.strictEqual(value.runtime.status["101"], undefined);
    assert.strictEqual(value.runtime.status.__notified["101@21001"], undefined);
    assert.strictEqual(value.runtime.status.__notified["303@21003"], true);
    assert.deepStrictEqual(value.runtime.dynamic["101"], ["old-dynamic"], "Dynamic history must remain associated with its UID");

    // Read through a fresh process to verify persisted values survive the config loader.
    const reloaded = spawnSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(require('./src/config').loadConfig()))"], {
      cwd: path.join(__dirname, ".."), env: process.env, encoding: "utf8"
    });
    assert.strictEqual(reloaded.status, 0, reloaded.stderr);
    const persisted = JSON.parse(reloaded.stdout);
    assert.strictEqual(persisted.rooms[0].uid, "202");
    assert.strictEqual(persisted.rooms[0].roomId, "2020");
    assert.strictEqual(persisted.rooms[0].settings.aiProviderConfig.apiKey, TEST_KEY);
    assert.strictEqual(persisted.runtime.status["101"], undefined);

    response = await put(0, { roomId: "3010" });
    assert.strictEqual(response.room.uid, "301", "Room-only edit must resolve the matching UID");
    assert.strictEqual(response.room.roomId, "3010");
    response = await put(0, { uid: "401", roomId: "4010" });
    assert.strictEqual(response.room.uid, "401");
    response = await put(0, { uid: "501", roomId: "" });
    assert.strictEqual(response.room.roomId, "5010", "Empty room field should be resolved from UID");
    response = await put(0, { uid: "", roomId: "6010" });
    assert.strictEqual(response.room.uid, "601", "Empty UID field should be resolved from room");

    // Non-identity changes avoid Bilibili entirely and preserve both shared status and API keys.
    value = seed([room("701", 21001), room("701", 21002)], {
      status: { "701": { liveStatus: 1 }, __notified: { "701@21001": true, "701@21002": true } }
    });
    const lookupsBefore = networkCalls.length;
    await put(0, { name: "只修改备注" });
    await put(0, { groupId: 21003 });
    assert.strictEqual(networkCalls.length, lookupsBefore);
    assert.strictEqual(config.loadConfig().runtime.status.__notified["701@21001"], undefined);
    assert.strictEqual(config.loadConfig().runtime.status.__notified["701@21002"], true);
    assert.strictEqual(config.loadConfig().runtime.status["701"].liveStatus, 1);
    const publicRoom = (await request("GET", "/config")).rooms[0];
    await put(0, { settings: publicRoom.settings });
    assert.strictEqual(config.loadConfig().rooms[0].settings.aiProviderConfig.apiKey, TEST_KEY, "Masked key round-trip lost the key");
    await put(0, { uid: "702" });
    assert.strictEqual(config.loadConfig().runtime.status["701"].liveStatus, 1, "Other groups still use the old UID status");
    await put(1, { uid: "703" });
    assert.strictEqual(config.loadConfig().runtime.status["701"], undefined, "Last old UID target must retire shared status");
    assert.strictEqual(config.loadConfig().runtime.status.__notified["701@21002"], undefined);

    // Invalid fields, mismatched identities, failed verification and stale UI snapshots are atomic.
    seed([room("801", 21001), room("802", 21002)]);
    for (const body of [
      { uid: "bad-uid" }, { roomId: "bad room" }, { uid: "", roomId: "" },
      { groupId: "bad-group" }, { groupId: 21002 }, { uid: "803", groupId: 21002 },
      { uid: "803", roomId: "8040", name: "不能被保存" }, { uid: "888" },
      { uid: "805", settings: { aiProviderConfig: { provider: "unsupported" } } }
    ]) await rejectEdit(body);
    response = await rejectEdit({ name: "过时备注", expectedRoom: roomSnapshot(room("999", 21001)) }, 409);
    assert.strictEqual(response.code, "ROOM_CHANGED");

    // A target removed during verification must not update the object shifted into its index.
    seed([room("811", 21001), room("812", 21002)]);
    let gate = holdUid("901");
    let pending = request("PUT", "/rooms/0", { uid: "901" }, 409);
    await bounded(gate.entered.promise, "Delete-race lookup never started");
    await request("DELETE", "/rooms/0");
    let unchanged = stateSnapshot();
    gate.release.resolve();
    response = await pending;
    assert.strictEqual(response.code, "ROOM_CHANGED");
    assertUnchanged(unchanged);
    assert.strictEqual(config.loadConfig().rooms[0].uid, "812");

    // Removing an earlier item also invalidates an edit whose index no longer exists.
    seed([room("821", 21001), room("822", 21002)]);
    gate = holdUid("902");
    pending = request("PUT", "/rooms/1", { uid: "902" }, 409);
    await bounded(gate.entered.promise, "Index-race lookup never started");
    await request("DELETE", "/rooms/0");
    unchanged = stateSnapshot();
    gate.release.resolve();
    response = await pending;
    assert.strictEqual(response.code, "ROOM_CHANGED");
    assertUnchanged(unchanged);

    // Another successful edit wins over a request still waiting for its verification result.
    seed([room("831", 21001)]);
    gate = holdUid("903");
    pending = request("PUT", "/rooms/0", { uid: "903", name: "过时请求" }, 409);
    await bounded(gate.entered.promise, "Edit-race lookup never started");
    await put(0, { name: "先完成的修改" });
    unchanged = stateSnapshot();
    gate.release.resolve();
    response = await pending;
    assert.strictEqual(response.code, "ROOM_CHANGED");
    assertUnchanged(unchanged);

    // Group uniqueness is rechecked after awaiting identity verification.
    seed([room("841", 21001), room("842", 21002)]);
    gate = holdUid("904");
    pending = request("PUT", "/rooms/0", { uid: "904", groupId: 21003 }, 400);
    await bounded(gate.entered.promise, "Group-race lookup never started");
    await put(1, { groupId: 21003 });
    unchanged = stateSnapshot();
    gate.release.resolve();
    await pending;
    assertUnchanged(unchanged);

    // A live-status poll owns the real config lock. The edit must wait for its snapshot write,
    // then remove the old status so the poll cannot resurrect it after the edit commits.
    seed([room("851", 21001)], { status: { "851": { liveStatus: 0 }, __notified: { "851@21001": true } } });
    gate = { entered: deferred(), release: deferred() };
    pollGate = gate;
    const polling = checkLiveStatus(napcat);
    await bounded(gate.entered.promise, "Live poll never entered its lookup");
    const queued = deferred();
    nextLockObserver = queued;
    pending = request("PUT", "/rooms/0", { uid: "905" });
    await bounded(queued.promise, "Edit did not enqueue through the configuration lock");
    assert.strictEqual(config.loadConfig().rooms[0].uid, "851", "Edit mutated config before acquiring its lock");
    const callbacksBeforeCommit = configChanges;
    gate.release.resolve();
    await polling;
    response = await pending;
    assert.strictEqual(configChanges, callbacksBeforeCommit + 1);
    assert.strictEqual(response.room.uid, "905");
    assert.strictEqual(config.loadConfig().runtime.status["851"], undefined);
    assert.strictEqual(JSON.parse(fs.readFileSync(config.CONFIG_PATH, "utf8")).runtime.status["851"], undefined);
    assert.strictEqual(sentMessages, 0);
    console.log("room-edit tests passed (" + requests + " isolated HTTP requests)");
  } finally {
    for (const gate of gates.values()) gate.release.resolve();
    if (pollGate) pollGate.release.resolve();
    if (server.closeAllConnections) server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

main().then(() => process.exit(0)).catch(error => {
  console.error(error);
  process.exit(1);
});
