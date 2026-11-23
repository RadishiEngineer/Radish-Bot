"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { once, EventEmitter } = require("node:events");
const { createQQOutbox, QQSendError } = require("../src/qq-outbox");
const { allowedQQText, allowedQQImage } = require("../src/qq-content");
const { NapCatClient } = require("../src/napcat");

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "sr-qq-outbox-"));
process.env.STREAM_ROBOT_DATA_DIR = temporary;
const { createWebApp } = require("../src/web");
const { saveConfig } = require("../src/config");
const text = [{ type: "text", data: { text: "测试文案" } }];

async function budgetAndPause() {
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  const outbox = createQQOutbox({ statePath: path.join(temporary, "budget.json") });
  const sent = [];
  function submit(target, id, expiresAt = clock + 90_000) {
    return outbox.enqueue("group:" + target, text, { source: "test", eventId: id, expiresAt }, async () => sent.push(id));
  }
  try {
    for (let i = 0; i < 3; i++) await submit(20001, i);
    const expired = assert.rejects(submit(20001, 3, clock + 1000), { code: "QQ_EXPIRED" });
    const waiting = submit(20001, 4);
    await submit(20002, 5);
    assert.deepEqual(sent, [0, 1, 2, 5]);
    clock += 2000;
    outbox.setPaused(false);
    await expired;
    assert.deepEqual(sent, [0, 1, 2, 5]);
    const paused = assert.rejects(waiting, { code: "QQ_PAUSED" });
    outbox.setPaused(true);
    await paused;
    assert.equal(createQQOutbox({ statePath: path.join(temporary, "budget.json") }).status().paused, true);
    await assert.rejects(submit(20003, 6), { code: "QQ_PAUSED" });
    clock++;
    outbox.setPaused(false);
    await assert.rejects(outbox.enqueue("private:80001", text, {
      source: "admin-logs", occurredAt: clock - 1, eventId: 6
    }, async () => assert.fail("old private send dispatched")), { code: "QQ_EXPIRED" });
    await submit(20003, 6);
    const account = createQQOutbox();
    for (let i = 0; i < 10; i++) {
      await account.enqueue("group:" + (21000 + i), text, {}, async () => sent.push(i));
    }
    const deferred = Array.from({ length: 24 }, (_, i) => assert.rejects(
      account.enqueue("group:" + (21100 + i), text, {}, async () => assert.fail("over budget")),
      { code: "QQ_PAUSED" }));
    await assert.rejects(account.enqueue("group:21200", text, {}, async () => assert.fail()), { code: "QQ_CAPACITY" });
    account.setPaused(true);
    await Promise.all(deferred);
  } finally {
    Date.now = realNow;
  }
}

async function pauseWhileConnecting() {
  const client = new NapCatClient();
  const socket = new EventEmitter();
  socket.connecting = true;
  let wrote = false;
  client._mod = {
    request() {
      const request = new EventEmitter();
      request.end = () => { wrote = true; };
      request.destroy = () => request.emit("close");
      queueMicrotask(() => request.emit("socket", socket));
      return request;
    }
  };
  const delivery = assert.rejects(client.sendGroupMsg(31000, text, { eventId: "before-pause" }), { code: "QQ_PAUSED" });
  await Promise.resolve();
  client.qqOutbox.setPaused(true);
  client.qqOutbox.setPaused(false);
  socket.emit("connect");
  await delivery;
  assert.equal(wrote, false);
}

async function budgetUsesWriteTime() {
  const realNow = Date.now;
  const start = realNow();
  let clock = start;
  Date.now = () => clock;
  const outbox = createQQOutbox();
  try {
    let finishConnection;
    const first = outbox.enqueue("group:20001", text, {}, beforeWrite => new Promise(resolve => {
      finishConnection = () => { beforeWrite(); resolve(); };
    }), true);
    clock += 9000;
    finishConnection();
    await first;
    for (let i = 0; i < 2; i++) await outbox.enqueue("group:20001", text, {}, async () => {});
    clock = start + 60_000;
    let dispatched = false;
    const fourth = outbox.enqueue("group:20001", text, { expiresAt: clock + 20_000 }, async () => {
      dispatched = true;
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(dispatched, false);
    clock += 9000;
    outbox.setPaused(false);
    await fourth;
    assert.equal(dispatched, true);
  } finally {
    Date.now = realNow;
  }
}

async function updateResumeTime() {
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  let update = { held: true };
  const outbox = createQQOutbox({ updateState: () => update });
  try {
    const occurredAt = clock;
    await assert.rejects(outbox.enqueue("group:20001", text, { occurredAt }, () => assert.fail()), { code: "QQ_PAUSED" });
    const resumedAt = clock + 1000;
    update = { resumedAt };
    clock += 4000;
    await assert.rejects(outbox.enqueue("group:20001", text, { occurredAt }, () => assert.fail()), { code: "QQ_EXPIRED" });
    const result = await outbox.enqueue("group:20001", text, { occurredAt: resumedAt + 1000 }, async () => "sent");
    assert.equal(result, "sent");
    assert.equal(outbox.status().resumeAfter, resumedAt);
  } finally {
    Date.now = realNow;
  }
}

async function expiresDuringPersistence() {
  const realNow = Date.now;
  const realSync = fs.fsyncSync;
  let clock = realNow();
  Date.now = () => clock;
  fs.fsyncSync = fd => {
    clock += 10;
    realSync(fd);
  };
  const statePath = path.join(temporary, "expires-while-persisting.json");
  const outbox = createQQOutbox({ statePath });
  try {
    await assert.rejects(outbox.enqueue("group:20001", text, {
      eventId: "expired", expiresAt: clock + 5
    }, beforeWrite => {
      beforeWrite();
      assert.fail("an expired send must not reach the transport");
    }, true), { code: "QQ_EXPIRED" });
    assert.equal(outbox.hasDelivery("group:20001", "expired"), false);
    const snapshot = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.deepEqual(snapshot.attempts, []);
    assert.deepEqual(snapshot.deliveries, {});
  } finally {
    Date.now = realNow;
    fs.fsyncSync = realSync;
  }
}

async function durableResults() {
  const statePath = path.join(temporary, "delivery.json");
  let first = createQQOutbox({ statePath });
  const meta = { source: "dynamic", eventId: ["dynamic", "123", "456"] };
  let resolve;
  let calls = 0;
  const inProgress = first.enqueue("group:20001", text, meta, () => {
    calls++;
    return new Promise(done => { resolve = done; });
  });
  const duplicate = first.enqueue("group:20001", text, { ...meta, source: "web-dynamic" }, () => assert.fail());
  const recovered = createQQOutbox({ statePath });
  assert.equal(recovered.status().unknownDeliveries, 1);
  await assert.rejects(recovered.enqueue("group:20001", text, meta, () => assert.fail()), { code: "QQ_UNKNOWN" });
  resolve({ message_id: 1001 });
  assert.equal((await inProgress).message_id, 1001);
  assert.deepEqual(await duplicate, { duplicate: true });
  first = createQQOutbox({ statePath });
  assert.deepEqual(await first.enqueue("group:20001", text, meta, () => assert.fail()), { duplicate: true });
  await first.enqueue("group:20002", text, meta, async () => { calls++; });
  assert.equal(calls, 2);

  let attempts = 0;
  await first.enqueue("group:20004", text, { source: "test", eventId: "retry" }, async () => {
    if (++attempts === 1) throw new QQSendError("QQ_TEMPORARY", "not dispatched");
    return { message_id: 1002 };
  });
  assert.equal(attempts, 2);
  await assert.rejects(first.enqueue("group:20005", text, { source: "test", eventId: "unknown" }, async () => {
    throw new QQSendError("QQ_UNKNOWN", "response interrupted");
  }), { code: "QQ_UNKNOWN" });
  await assert.rejects(first.enqueue("group:20006", text, { source: "test", eventId: "permission" }, async () => {
    throw new QQSendError("QQ_TARGET_REJECTED", "denied");
  }), { code: "QQ_TARGET_REJECTED" });
  const restarted = createQQOutbox({ statePath });
  assert.equal(restarted.status().blockedTargets, 1);
  assert.equal(restarted.status().unknownDeliveries, 1);
  await assert.rejects(restarted.enqueue("group:20006", text, {}, () => assert.fail()), { code: "QQ_STOPPED" });
  await assert.rejects(restarted.enqueue("group:20005", text, { eventId: "unknown" }, () => assert.fail()), { code: "QQ_UNKNOWN" });
  const persisted = fs.readFileSync(statePath, "utf8");
  assert.ok(!persisted.includes("测试文案"));
  assert.ok(!persisted.includes("response interrupted"));
}

async function webAndAdapter() {
  saveConfig({ rooms: [{ uid: "123", groupId: 20001 }], runtime: { status: {} } });
  const sent = [];
  const napcat = http.createServer(async (req, res) => {
    let json = "";
    for await (const data of req) json += data;
    const body = JSON.parse(json);
    sent.push(body.group_id || body.user_id);
    if (body.group_id === 20003) return req.socket.destroy();
    if (body.group_id === 20004) return res.writeHead(403).end();
    if (body.group_id === 20005) return res.writeHead(502).end('{"retcode":120}');
    res.end(JSON.stringify({ retcode: 0, data: { message_id: sent.length } }));
  }).listen(0, "127.0.0.1");
  await once(napcat, "listening");
  const client = new NapCatClient({ baseUrl: "http://127.0.0.1:" + napcat.address().port });
  const password = "qq-outbox-test-web-ui-password";
  const web = createWebApp(client, { dashboardPassword: password, testGroups: new Set(["20002", "20003"]) })
    .app.listen(0, "127.0.0.1");
  await once(web, "listening");
  const origin = "http://127.0.0.1:" + web.address().port;
  const Authorization = "Basic " + Buffer.from("admin:" + password).toString("base64");
  async function post(route, data, authenticated = true) {
    const response = await fetch(origin + "/api" + route, {
      method: "POST", headers: { "Content-Type": "application/json", Origin: origin,
        ...(authenticated ? { Authorization } : {}) }, body: JSON.stringify(data)
    });
    return { status: response.status, body: response.headers.get("content-type")?.includes("json") ? await response.json() : await response.text() };
  }
  try {
    assert.equal((await post("/test-send", { groupId: 20001 }, false)).status, 401);
    assert.equal((await post("/test-send", { groupId: 20005 })).status, 403);
    assert.deepEqual(sent, []);
    const results = await Promise.all([1, 2].map(() => post("/test-send", { groupId: 20001 })));
    assert.deepEqual(results.map(result => result.body.duplicate).sort(), [false, true]);
    assert.equal((await post("/test-send", { groupId: 20002 })).status, 200);
    assert.equal((await post("/test-send", { groupId: 20003 })).body.code, "QQ_UNKNOWN");
    assert.equal((await post("/test-send", { groupId: 20003 })).status, 409);
    await assert.rejects(client.sendGroupMsg(20005, text, { eventId: "bad-gateway" }), { code: "QQ_UNKNOWN" });
    assert.equal(client.qqOutbox.status().blockedTargets, 0);
    await assert.rejects(client.sendGroupMsg(20004, text, { eventId: "denied" }), { code: "QQ_ACCOUNT_REJECTED" });
    await assert.rejects(client.sendPrivateMsg(80001, text), { code: "QQ_STOPPED" });
    assert.deepEqual(sent, [20001, 20002, 20003, 20005, 20004]);
    assert.equal((await post("/qq-send-control", { paused: true, clearBlocks: true })).status, 200);
    await assert.rejects(client.sendPrivateMsg(80001, text), { code: "QQ_PAUSED" });
    assert.equal((await post("/test-send", { groupId: 20001 })).body.code, "QQ_PAUSED");
    assert.equal((await post("/qq-send-control", { paused: false })).status, 200);
    assert.equal((await client.sendPrivateMsg(80001, text)).message_id, 6);
  } finally {
    await Promise.all([web, napcat].map(server => new Promise(resolve => server.close(resolve))));
  }
}

async function main() {
  assert.equal(allowedQQText("访问 https://www.bilibili.com/video/BV1，看看", []), true);
  assert.equal(allowedQQText("Ａ \u200bＢ Ｃ", ["abc"]), false);
  assert.equal(allowedQQText("访问 https://example.invalid", []), false);
  assert.equal(allowedQQText("查看 [CQ:at,qq=all]", []), false);
  assert.equal(allowedQQText("版本 1.2.1，进度 52.5", []), true);
  assert.equal(allowedQQImage("https://i0.hdslb.com/bfs/cover.png"), true);
  assert.equal(allowedQQImage("https://i0.hdslb.com.example.invalid/cover.png"), false);
  await budgetAndPause();
  await durableResults();
  await pauseWhileConnecting();
  await budgetUsesWriteTime();
  await expiresDuringPersistence();
  await updateResumeTime();
  await webAndAdapter();
  console.log("QQ outbox, signed callback settings and manual sends passed");
}

main().finally(() => fs.rmSync(temporary, { recursive: true, force: true })).then(() => process.exit(0), error => {
  console.error(error);
  process.exit(1);
});
