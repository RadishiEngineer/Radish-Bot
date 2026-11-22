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
  timers.shift()();
  assert.equal(img.src, firstRequest + "&retry=2");
  img.onerror();
  context.updateRoomAvatar(img, face);
  assert.equal(img.src, firstRequest, "The next status refresh can try again");
  img.onerror();
  context.updateRoomAvatar(img, updatedFace);
  const newRequest = img.src;
  timers.shift()();
  assert.equal(img.src, newRequest, "An old retry must not replace the new image");
  img.onload();
  context.updateRoomAvatar(img, face);
  img.onerror();
  assert.equal(img.src, newRequest, "A failed avatar update should fall back to the last loaded image");
  timers.shift()();
  img.onerror();
  timers.shift()();
  img.onerror();
  assert.equal(img.src, newRequest, "Keep the last loaded image after all retries fail");
}

async function verifyListRefresh() {
  const source = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
  const first = { uid: "123", roomId: "1230", groupId: 21001 };
  const second = { uid: "456", roomId: "4560", groupId: 21002 };
  const items = [];
  const count = {};
  const timers = new Map();
  let timerId = 0;
  let getStatuses;
  const list = {
    get firstChild() { return items[0]; },
    querySelectorAll: () => items.map(item => item.avatar),
    appendChild: item => items.push(item),
    removeChild: () => items.shift()
  };
  const context = vm.createContext({
    currentConfig: { rooms: [first, second] },
    document: {
      getElementById: id => id === "rooms-list" ? list : count,
      querySelector: selector => selector.includes(":not(")
        ? items.find(item => !item.avatar.dataset.avatarUrl)
        : items[Number(selector.match(/data-idx="(\d+)"/)[1])]
    },
    updatePreviewRoomSelect() {},
    updatePreviewOfflineRoomSelect() {},
    updatePreviewDynamicRoomSelect() {},
    updateReportPreviewRoomSelect() {},
    createRoomItem(room, index, key, avatar = { dataset: { roomAvatarKey: key } }) {
      const elements = { "[data-avatar]": avatar, "[data-livetag]": {}, "[data-title]": {} };
      return { avatar, querySelector: selector => elements[selector] };
    },
    updateRoomAvatar(img, url) { if (url) img.dataset.avatarUrl = url; },
    LIVE_STATUS_MAP: {},
    api: async () => ({ ok: true, rooms: await getStatuses() }),
    setTimeout(fn, delay) { timers.set(++timerId, { fn, delay }); return timerId; },
    clearTimeout(id) { timers.delete(id); }
  });
  const renderStart = source.indexOf("var roomStatusGen =");
  vm.runInContext(source.slice(renderStart, source.indexOf("function createRoomItem(", renderStart)), context);
  const refreshStart = source.indexOf("async function fetchRoomStatuses(");
  vm.runInContext(source.slice(refreshStart, source.indexOf("function formatLivePopularity(", refreshStart)), context);

  context.renderRooms([first, second]);
  const secondAvatar = items[1].avatar;
  getStatuses = () => [{ ...first, face }, second];
  await context.fetchRoomStatuses(0);
  const [retry] = timers.values();
  assert.equal(retry.delay, 11000);
  getStatuses = () => [{ ...first, face }, { ...second, face: updatedFace }];
  retry.fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(secondAvatar.dataset.avatarUrl, updatedFace, "Missing metadata should recover automatically");
  assert.equal(timers.size, 0, "Successful lookups should stop retries");

  let finishOldRequest;
  getStatuses = () => new Promise(resolve => { finishOldRequest = resolve; });
  const pending = context.fetchRoomStatuses(0);
  context.currentConfig.rooms = [second];
  context.renderRooms([second]);
  assert.equal(items[0].avatar, secondAvatar, "Deleting another row must preserve the loaded image");
  finishOldRequest([{ ...first, face }, second]);
  assert.equal(await pending, false);
  assert.equal(secondAvatar.dataset.avatarUrl, updatedFace);

  const replacement = { ...second, uid: "789", roomId: "7890" };
  context.currentConfig.rooms = [replacement];
  context.renderRooms([replacement]);
  assert.notEqual(items[0].avatar, secondAvatar, "An edited streamer must get its own image");
  getStatuses = () => [{ ...second, face: updatedFace }];
  await context.fetchRoomStatuses(0);
  assert.equal(items[0].avatar.dataset.avatarUrl, undefined, "Mismatched status must not set the image");
  await context.fetchRoomStatuses(2);
  assert.equal(timers.size, 0, "Stop retrying when the retry allowance is used up");

  const legacy = { roomId: second.roomId };
  context.currentConfig.rooms = [legacy];
  context.renderRooms([legacy]);
  getStatuses = () => [{ ...legacy, uid: second.uid, face: updatedFace }];
  await context.fetchRoomStatuses(0);
  assert.equal(items[0].avatar.dataset.avatarUrl, updatedFace, "A legacy room can get an avatar after UID backfill");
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

Promise.resolve().then(verifyBrowser).then(verifyListRefresh).then(verifyRoutes).then(() => {
  console.log("room-avatar.test.js passed");
  process.exit(0);
}).catch(error => { console.error(error); process.exit(1); });
