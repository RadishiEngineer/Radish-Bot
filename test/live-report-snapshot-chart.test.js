"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { loadImage } = require("@napi-rs/canvas");

process.env.STARBOT_RESOURCE_DIR = path.resolve(__dirname, "../resources/starbot");

async function main() {
  const { LiveReportGenerator } = await import("../src/live-report/src/painter/LiveReportGenerator.js");
  const { PicGenerator } = await import("../src/live-report/src/painter/PicGenerator.js");
  const { LiveReport } = await import("../src/live-report/src/core/model.js");
  const { Color } = await import("../src/live-report/src/painter/Color.js");
  const config = await import("../src/live-report/src/utils/config.js");
  config.use({ RESOURCE_DIR: process.env.STARBOT_RESOURCE_DIR, SAVE_LIVE_REPORT_IMAGE: false });

  const fields = [["fans", "粉丝"], ["fans_medal", "粉丝团"], ["guard", "大航海"]];
  const cases = [
    { name: "before-unknown", before: -1, after: 10, beforeText: "?", afterText: "10", change: "（变动未知）", color: Color.GRAY },
    { name: "after-unknown", before: 10, after: -1, beforeText: "10", afterText: "?", change: "（变动未知）", color: Color.GRAY },
    { name: "both-unknown", before: -1, after: -1, beforeText: "?", afterText: "?", change: "（变动未知）", color: Color.GRAY },
    { name: "increase", before: 10, after: 12, beforeText: "10", afterText: "12", change: "(+2)", color: Color.RED },
    { name: "decrease", before: 10, after: 8, beforeText: "10", afterText: "8", change: "(-2)", color: Color.GREEN },
    { name: "zero", before: 0, after: 0, beforeText: "0", afterText: "0", change: "(+0)", color: Color.GRAY },
    { name: "nonfinite-and-null", before: [NaN, Infinity, null], after: 10, beforeText: "?", afterText: "10", change: "（变动未知）", color: Color.GRAY },
    { name: "missing-and-invalid", before: 10, after: [undefined, "", false], beforeText: "10", afterText: "?", change: "（变动未知）", color: Color.GRAY },
    { name: "invalid-counts", before: [-2, 1.5, {}], after: 10, beforeText: "?", afterText: "10", change: "（变动未知）", color: Color.GRAY }
  ];
  const model = new LiveReport({ fansChange: true, fansMedalChange: true, guardChange: true });
  const originalDrawText = PicGenerator.prototype.drawText;
  let captured = [];
  PicGenerator.prototype.drawText = function (text, colors, ...args) {
    if (Array.isArray(text) && fields.some(([, label]) => text[0].startsWith(label + ": "))) {
      captured.push({ text: [...text], colors: [...colors] });
    }
    return originalDrawText.call(this, text, colors, ...args);
  };
  try {
    for (const item of cases) {
      captured = [];
      const param = { uname: "快照未知值测试", room_id: 88 };
      fields.forEach(([field], index) => {
        param[`${field}_before`] = Array.isArray(item.before) ? item.before[index] : item.before;
        param[`${field}_after`] = Array.isArray(item.after) ? item.after[index] : item.after;
      });
      const image = Buffer.from(await LiveReportGenerator.generate(param, model), "base64");
      assert.strictEqual(captured.length, fields.length, `${item.name}: all three snapshot fields must be drawn`);
      fields.forEach(([, label], index) => {
        assert.deepStrictEqual(captured[index].text,
          [`${label}: ${item.beforeText} → ${item.afterText} `, item.change], `${item.name}: ${label} snapshot text`);
        assert.deepStrictEqual(captured[index].colors, [Color.BLACK, item.color], `${item.name}: ${label} change color`);
        if (item.change === "（变动未知）") {
          assert(!captured[index].text.join("").includes("(+0)"), `${item.name}: missing data must not imply no change`);
        }
      });
      assert.strictEqual(image.subarray(1, 4).toString(), "PNG", `${item.name}: real canvas output must be a PNG`);
      const decoded = await loadImage(image);
      assert.strictEqual(decoded.width, 1000, `${item.name}: retain the report width`);
      assert(decoded.height > 400 && decoded.height < 1000, `${item.name}: snapshot rows fit inside the cropped report`);
      if (process.env.LIVE_REPORT_SNAPSHOT_IMAGE && item.name === "after-unknown") {
        fs.mkdirSync(path.dirname(process.env.LIVE_REPORT_SNAPSHOT_IMAGE), { recursive: true });
        fs.writeFileSync(process.env.LIVE_REPORT_SNAPSHOT_IMAGE, image);
      }
    }
  } finally {
    PicGenerator.prototype.drawText = originalDrawText;
  }
  console.log("live-report-snapshot-chart tests passed (3 fields, 9 real canvas reports)");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
