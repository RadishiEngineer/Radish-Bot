"use strict";
// 真实中文图片 → Python 常驻进程 → OCR；只在本地验证，不连接 QQ 或 AI。
const assert = require("assert");
const path = require("path");
const { createCanvas, GlobalFonts } = require("@napi-rs/canvas");
const { createLocalOcr } = require("../src/local-ocr");
async function main() {
  GlobalFonts.registerFromPath(path.join(__dirname, "..", "resources", "starbot", "normal.ttf"), "OcrCheck");
  const canvas = createCanvas(800, 220), ctx = canvas.getContext("2d");
  ctx.fillStyle = "white"; ctx.fillRect(0, 0, 800, 220);
  ctx.fillStyle = "black"; ctx.font = "48px OcrCheck";
  ctx.fillText("屏蔽词测试 TEST123", 40, 100);
  const ocr = createLocalOcr();
  try {
    const result = await ocr.recognize("data:image/png;base64," + canvas.toBuffer("image/png").toString("base64"));
    const text = result.texts.map(entry => entry.text).join("").replace(/\s/g, "");
    assert.ok(text.includes("屏蔽词"), "Chinese OCR check failed");
    assert.ok(text.includes("TEST123"), "Latin OCR check failed");
    const transparent = createCanvas(800, 220), transparentCtx = transparent.getContext("2d");
    transparentCtx.fillStyle = "black"; transparentCtx.font = "48px OcrCheck";
    transparentCtx.fillText("屏蔽词测试 TEST123", 40, 100);
    assert.ok((await ocr.recognize("data:image/png;base64," + transparent.toBuffer("image/png").toString("base64"))).texts.some(entry => entry.text.includes("屏蔽词")), "Transparent image OCR check failed");
    const blank = createCanvas(100, 100), blankCtx = blank.getContext("2d");
    blankCtx.fillStyle = "white"; blankCtx.fillRect(0, 0, 100, 100);
    assert.strictEqual((await ocr.recognize("data:image/png;base64," + blank.toBuffer("image/png").toString("base64"))).texts.length, 0);
    await assert.rejects(ocr.recognize("data:image/png;base64,aGVsbG8="), /无法识别/);
    // 错误图片后进程仍可识别正常图。
    assert.ok((await ocr.recognize("data:image/png;base64," + canvas.toBuffer("image/png").toString("base64"))).texts.length > 0);
    console.log("Local OCR check passed: Chinese, Latin, transparent image, blank image, malformed image and process reuse.");
  } finally { ocr.close(); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
