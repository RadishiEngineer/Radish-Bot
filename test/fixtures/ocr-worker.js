"use strict";
const readline = require("readline");
const mode = process.argv[2] || "normal";
const send = value => process.stdout.write("@@OCR@@" + JSON.stringify(value) + "\n");
if (mode === "fatal") { send({ fatal: true }); process.exit(0); }
if (mode !== "startup-hang") send({ ready: true });
readline.createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  if (mode === "hang") return;
  if (mode === "crash") return process.exit(1);
  if (mode === "invalid") return send({ id: request.id, texts: [{ text: "x", confidence: 10 }] });
  if (mode === "oversized") return process.stdout.write("x".repeat(300000));
  if (mode === "error") return send({ id: request.id, error: "bad_image" });
  setTimeout(() => send({ id: request.id, texts: [{ text: "测试文字", confidence: 0.99 }] }), 5);
});
