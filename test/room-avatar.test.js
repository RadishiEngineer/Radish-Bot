"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const face = "https://i0.hdslb.com/test.jpg";
const updatedFace = "https://i0.hdslb.com/new.jpg";

function verifyBrowser() {
  const source = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
  const timers = [];
  const img = { dataset: {}, isConnected: true };
  const context = vm.createContext({
    robotUrl: url => "/admin/robot" + url,
    proxyImageUrl: url => "/admin/robot/api/proxy-image?url=" + encodeURIComponent(url),
    setTimeout: fn => timers.push(fn)
  });
  const start = source.indexOf("function initRoomAvatar(");
  vm.runInContext(source.slice(start, source.indexOf("// ===== 刷新状态 =====", start)), context);
  context.initRoomAvatar(img);
  const placeholder = img.src;
  assert.equal(placeholder, "/admin/robot/avatar-placeholder.svg");
  context.updateRoomAvatar(img, face);
  const firstRequest = img.src;
  assert.match(firstRequest, /^\/admin\/robot\/api\/proxy-image\?url=/);
  context.updateRoomAvatar(img, "");
  assert.equal(img.src, firstRequest, "Empty metadata must preserve an existing avatar");
  img.onerror();
  assert.equal(img.src, placeholder);
  timers.shift()();
  assert.equal(img.src, firstRequest + "&retry=1");
  img.onerror();
  assert.equal(img.src, placeholder);
  context.updateRoomAvatar(img, face);
  assert.equal(img.src, firstRequest, "The next status refresh can try again");
  img.onerror();
  context.updateRoomAvatar(img, updatedFace);
  const newRequest = img.src;
  timers.shift()();
  assert.equal(img.src, newRequest, "An old retry must not replace the new image");
}

async function verifyRoutes() {
  process.env.STREAM_ROBOT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sr-room-avatar-"));
  const config = require("../src/config");
  const fixture = config.loadConfig();
  fixture.rooms = [
    { uid: "123", roomId: "1230", groupId: 21001 },
    { uid: "123", roomId: "1230", groupId: 21002 }
  ];
  config.saveConfig(fixture);
  const bili = require("../src/bilibili");
  let profileRequests = 0;
  let statusRequests = 0;
  let statusError = false;
  let profile = face;
  let beginLookup, finishLookup;
  const lookupStarted = new Promise(resolve => { beginLookup = resolve; });
  const lookupResult = new Promise(resolve => { finishLookup = resolve; });
  bili.getRoomInfoByUid = async uid => {
    assert.equal(uid, "456");
    beginLookup();
    return lookupResult;
  };
  bili.getRoomInfo = async () => {
    if (++statusRequests === 1) throw new Error("请求过于频繁");
    if (statusError) throw new Error("simulated status failure");
    return { uid: "123", liveStatus: 2 };
  };
  bili.getMasterInfo = async () => {
    profileRequests++;
    if (profile instanceof Error) throw profile;
    return { uname: "主播", face: profile };
  };
  const { createWebApp } = require("../src/web");
  const server = http.createServer(createWebApp({}).app);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;
  async function statuses() {
    const res = await fetch(origin + "/api/rooms/status");
    assert.equal(res.status, 200);
    return (await res.json()).rooms;
  }
  try {
    const initial = await statuses();
    assert.deepEqual(initial.map(room => [room.groupId, room.liveStatus, room.face]), [
      [21001, 2, face], [21002, 2, face]
    ]);
    assert.equal(profileRequests, 1, "Duplicate UID entries must share the profile lookup");
    offset += 31_000;
    assert.ok((await statuses()).every(room => room.face === face));
    assert.equal(profileRequests, 1, "A status refresh must reuse the avatar");
    offset += 3_600_000;
    profile = new Error("simulated profile failure");
    statusError = true;
    assert.ok((await statuses()).every(room => room.error && room.face === face));
    assert.equal(profileRequests, 2, "The previous avatar survives a failed profile refresh");
    profile = updatedFace;
    statusError = false;
    offset += 11_000;
    assert.ok((await statuses()).every(room => room.face === updatedFace));

    const beforeLookup = config.loadConfig();
    beforeLookup.rooms = [{ uid: "456", groupId: 21003 }];
    config.saveConfig(beforeLookup);
    const pending = statuses();
    await lookupStarted;
    // A Bilibili credential commit replaces the cached config object while the
    // lookup waits; keep the new settings when filling the missing room ID.
    const newConfig = { ...beforeLookup, enabled: false };
    config.saveConfig(newConfig, { strict: true });
    finishLookup({ uid: "456", roomId: "4560", liveStatus: 2 });
    assert.equal((await pending)[0].roomId, "4560");
    const onDisk = JSON.parse(fs.readFileSync(config.CONFIG_PATH, "utf8"));
    assert.equal(onDisk.enabled, false);
    assert.equal(onDisk.rooms[0].roomId, "4560");

    // Reach the proxy's own validation, without issuing requests to an external CDN.
    for (let i = 0; i < 61; i++) {
      const res = await fetch(origin + "/api/proxy-image");
      assert.equal(res.status, 400, "More than 60 image requests should have a separate allowance");
      await res.text();
    }
    const res = await fetch(origin + "/api/config");
    assert.equal(res.status, 200, "An image burst must not block management requests");
    await res.text();
  } finally {
    Date.now = realNow;
    await new Promise(resolve => server.close(resolve));
  }
}

Promise.resolve().then(verifyBrowser).then(verifyRoutes).then(() => {
  console.log("room-avatar.test.js passed");
  process.exit(0);
}).catch(error => { console.error(error); process.exit(1); });
