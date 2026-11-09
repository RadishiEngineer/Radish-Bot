"use strict";

const assert = require("assert/strict");
const http = require("http");
const https = require("https");
const { EventEmitter } = require("events");
const { getDanmuAiReply } = require("../src/ai");

const nativeSetTimeout = global.setTimeout;
const nativeHttpsRequest = https.request;

// A watchdog makes an unresolved request fail this test instead of hanging CI.
async function bounded(task) {
  let watchdog;
  try {
    return await Promise.race([task, new Promise((_, reject) => {
      watchdog = nativeSetTimeout(() => reject(new Error("transport did not settle")), 2000);
    })]);
  } finally { clearTimeout(watchdog); }
}

async function compatibleTransport() {
  const server = http.createServer((request, response) => {
    let raw = "";
    request.on("data", chunk => { raw += chunk; });
    request.on("end", () => {
      const model = JSON.parse(raw).model;
      response.writeHead(200, { "Content-Type": "application/json" });
      if (model === "partial") {
        response.write('{"choices":[');
        nativeSetTimeout(() => response.destroy(), 20);
      } else if (model === "drip") {
        response.write('{"choices":[');
        const interval = setInterval(() => response.write(" "), 5);
        response.on("close", () => clearInterval(interval));
      } else if (model === "null") {
        response.end("null");
      } else {
        response.end(JSON.stringify({ choices: [{ message: { content: "收到啦" }, finish_reason: model === "truncated" ? "length" : "stop" }] }));
      }
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const call = model => bounded(getDanmuAiReply("测试", { aiProviderConfig: {
    provider: "custom", baseUrl: "http://127.0.0.1:" + server.address().port + "/v1", model, apiKey: "synthetic-api-key"
  } }));
  try {
    assert.equal(await call("normal"), "收到啦");
    await assert.rejects(call("partial"), /大模型响应中断/);
    await assert.rejects(call("drip"), /大模型请求超时/);
    await assert.rejects(call("null"), /大模型未返回文本/);
    await assert.rejects(call("truncated"), /弹幕回复被截断/);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

async function cloudflareTransport() {
  let scenario = "normal";
  https.request = (options, callback) => {
    assert.equal(options.hostname, "api.cloudflare.com");
    const request = new EventEmitter();
    let response;
    let drip;
    request.write = () => {};
    request.destroy = () => {
      clearInterval(drip);
      if (response) {
        response.emit("aborted");
        response.emit("error", new Error("synthetic-api-key must not surface"));
        response.emit("close");
      }
      request.emit("close");
    };
    request.end = () => queueMicrotask(() => {
      if (scenario === "request-close") { request.emit("close"); return; }
      response = new EventEmitter();
      response.statusCode = 200;
      response.complete = false;
      response.setEncoding = () => {};
      callback(response);
      if (scenario === "partial") {
        response.emit("data", '{"success":true,"result":');
        request.destroy();
      } else if (scenario === "close-only") {
        response.emit("close");
        request.emit("close");
      } else if (scenario === "drip") {
        response.emit("data", '{"success":true,"result":');
        drip = setInterval(() => response.emit("data", " "), 5);
      } else {
        response.emit("data", JSON.stringify({ success: true, result: { response: "收到啦",
          choices: [{ finish_reason: scenario === "truncated" ? "length" : "stop" }] } }));
        response.complete = true;
        response.emit("end");
        response.emit("close");
        request.emit("close");
      }
    });
    return request;
  };
  const call = value => {
    scenario = value;
    return bounded(getDanmuAiReply("测试", { aiProviderConfig: {
      provider: "cloudflare", accountId: "synthetic-account", token: "synthetic-api-key", model: "@cf/test/model"
    } }));
  };
  try {
    assert.equal(await call("normal"), "收到啦");
    await assert.rejects(call("partial"), /Cloudflare Workers AI 响应中断/);
    await assert.rejects(call("close-only"), /Cloudflare Workers AI 响应中断/);
    await assert.rejects(call("drip"), /Cloudflare Workers AI 请求超时/);
    await assert.rejects(call("request-close"), /Cloudflare Workers AI 请求超时/);
    await assert.rejects(call("truncated"), /弹幕回复被截断/);
  } finally { https.request = nativeHttpsRequest; }
}

async function main() {
  // Retain the production absolute-deadline behavior while keeping this test fast.
  global.setTimeout = (callback, delay, ...args) => nativeSetTimeout(callback, delay === 30000 ? 300 : delay, ...args);
  try {
    await compatibleTransport();
    await cloudflareTransport();
  } finally {
    global.setTimeout = nativeSetTimeout;
    https.request = nativeHttpsRequest;
  }
  console.log("ai-transport-deadline: partial responses reject and absolute deadlines settle both transports");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
