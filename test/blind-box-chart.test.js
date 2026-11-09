"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { createCanvas, loadImage } = require("@napi-rs/canvas");

// Keep this test independent from the running bot and its configuration.
process.env.STARBOT_RESOURCE_DIR = path.resolve(__dirname, "../resources/starbot");

function inspectPixels(canvas) {
  const { width, height } = canvas;
  const data = canvas.getContext("2d").getImageData(0, 0, width, height).data;
  const matches = (x, y, predicate) => {
    const offset = (y * width + x) * 4;
    return predicate(data[offset], data[offset + 1], data[offset + 2], data[offset + 3]);
  };
  return { width, height, matches };
}

const isRed = (r, g, b, a) => a > 200 && r > 150 && r > g + 60 && r > b + 60;
const isDark = (r, g, b, a) => a > 200 && r < 130 && g < 130 && b < 130;

function assertZeroChartVisible(canvas, message) {
  const pixels = inspectPixels(canvas);
  const { width, height, matches } = pixels;
  let mostRedOnRow = 0, mostDarkOnRow = 0, mostDarkOnColumn = 0;
  // Exclude the outside margins so labels cannot stand in for an axis or curve.
  for (let y = Math.floor(height * 0.2); y < height * 0.8; y++) {
    let red = 0, dark = 0;
    for (let x = Math.floor(width * 0.1); x < width * 0.9; x++) {
      if (matches(x, y, isRed)) red++;
      if (matches(x, y, isDark)) dark++;
    }
    mostRedOnRow = Math.max(mostRedOnRow, red);
    mostDarkOnRow = Math.max(mostDarkOnRow, dark);
  }
  for (let x = Math.floor(width * 0.1); x < width * 0.9; x++) {
    let dark = 0;
    for (let y = Math.floor(height * 0.15); y < height * 0.85; y++) {
      if (matches(x, y, isDark)) dark++;
    }
    mostDarkOnColumn = Math.max(mostDarkOnColumn, dark);
  }
  assert.ok(mostRedOnRow > width * 0.35, `${message}: the zero-profit curve must be a visible red horizontal line`);
  assert.ok(mostDarkOnRow > width * 0.05, `${message}: the horizontal axis must remain visible`);
  assert.ok(mostDarkOnColumn > height * 0.45, `${message}: the vertical axis must remain visible`);
}

function assertValidChart(args, name) {
  const [xs, ys, xticks, yticks, , , xlimits, ylimits] = args;
  for (const values of [xs, ys, xticks, yticks, xlimits, ylimits]) {
    assert.ok(values.every(Number.isFinite), `${name}: chart data must remain finite`);
  }
  assert.strictEqual(xs.length, ys.length, `${name}: each point needs both coordinates`);
  assert.ok(xlimits[0] < xlimits[1], `${name}: the x range must have positive width`);
  assert.ok(ylimits[0] < ylimits[1], `${name}: the y range must have positive height`);
  assert.ok(xs.every(x => x >= xlimits[0] && x <= xlimits[1]), `${name}: x range must contain the curve`);
  assert.ok(ys.every(y => y >= ylimits[0] && y <= ylimits[1]), `${name}: y range must contain the curve`);
  assert.ok(ylimits[0] <= 0 && ylimits[1] >= 0, `${name}: the zero baseline must be in view`);
  assert.ok(yticks.length >= 2 && yticks.length <= 11, `${name}: tick count must stay bounded for large profits`);
  assert.ok(yticks.every((tick, i) => !i || tick > yticks[i - 1]), `${name}: ticks must be distinct and ordered`);
  assert.ok(yticks.every(y => y >= ylimits[0] && y <= ylimits[1]), `${name}: ticks must fit inside the visible range`);
}

function withFiniteDrawingCoordinates(draw) {
  const prototype = Object.getPrototypeOf(createCanvas(1, 1).getContext("2d"));
  const originals = new Map();
  let calls = 0;
  for (const method of ["moveTo", "lineTo", "fillText"]) {
    originals.set(method, prototype[method]);
    prototype[method] = function (...args) {
      const coordinates = method === "fillText" ? args.slice(1) : args;
      assert.ok(coordinates.every(Number.isFinite), `${method} must receive finite drawing coordinates`);
      calls++;
      return originals.get(method).apply(this, args);
    };
  }
  try {
    const result = draw();
    assert.ok(calls > 0, "the real canvas renderer must draw geometry");
    return result;
  } finally {
    for (const [method, original] of originals) prototype[method] = original;
  }
}

async function main() {
  const { LiveReportGenerator } = await import("../src/live-report/src/painter/LiveReportGenerator.js");
  const { getLineDiagram } = await import("../src/live-report/src/charts/LineDiagram.js");
  const { LiveReport } = await import("../src/live-report/src/core/model.js");
  const { PicGenerator } = await import("../src/live-report/src/painter/PicGenerator.js");
  const config = await import("../src/live-report/src/utils/config.js");
  config.use({ RESOURCE_DIR: process.env.STARBOT_RESOURCE_DIR, SAVE_LIVE_REPORT_IMAGE: false,
    DANMU_CLOUD_DICT: "", DANMU_CLOUD_STOP_WORDS: "" });

  const imagePath = process.env.BLIND_BOX_CHART_IMAGE;
  if (imagePath) fs.mkdirSync(path.dirname(imagePath), { recursive: true });
  const samples = [
    ["zero", [0, 0, 0, 0, 0, 0, 0, 0, 0]],
    ["single-zero", [0]],
    ["single-positive", [5]],
    ["positive", [0, 1, 5, 9]],
    ["negative", [0, -1, -5, -9]],
    ["cross-zero", [0, 4, -2, 7, -3]],
    ["decimal", [0, 0.1, 0.35, -0.3, 0.01]],
    ["large", [0, 1000000000, -1000000000]]
  ];
  const realLineDiagram = LiveReportGenerator.__getLineDiagram;
  let captured;
  LiveReportGenerator.__getLineDiagram = function (...args) {
    captured = args;
    return realLineDiagram.apply(this, args);
  };
  try {
    for (const [name, values] of samples) {
      const original = [...values];
      const canvas = withFiniteDrawingCoordinates(() => LiveReportGenerator.__getBoxProfitDiagram(values, 640));
      assertValidChart(captured, name);
      assert.deepStrictEqual(values, original, `${name}: plotting must not modify recorded profits`);
      for (const value of values) assert.ok(captured[1].includes(value), `${name}: recorded profits must remain in the curve`);
      if (name === "zero") assertZeroChartVisible(canvas, name);
      if (imagePath) fs.writeFileSync(path.join(path.dirname(imagePath), `${name}-profit-chart.png`), canvas.toBuffer("image/png"));
    }
  } finally {
    LiveReportGenerator.__getLineDiagram = realLineDiagram;
  }

  // Native canvas silently ignores NaN in some calls, so check the actual
  // coordinates as well as its output when a caller supplies a constant range.
  const equalRangeCanvas = withFiniteDrawingCoordinates(() => getLineDiagram({
    xs: [0, 0], ys: [0, 0], xticks: [0], yticks: [0], xlabels: [], ylabels: [],
    xlimits: [0, 0], ylimits: [0, 0], width: 640
  }));
  const equalPixels = inspectPixels(equalRangeCanvas);
  let longestDarkRow = 0, longestDarkColumn = 0;
  for (let y = 0; y < equalPixels.height; y++) {
    let count = 0;
    for (let x = 0; x < equalPixels.width; x++) if (equalPixels.matches(x, y, isDark)) count++;
    longestDarkRow = Math.max(longestDarkRow, count);
  }
  for (let x = 0; x < equalPixels.width; x++) {
    let count = 0;
    for (let y = 0; y < equalPixels.height; y++) if (equalPixels.matches(x, y, isDark)) count++;
    longestDarkColumn = Math.max(longestDarkColumn, count);
  }
  assert.ok(longestDarkRow > equalPixels.width * 0.5, "equal input ranges must still render the horizontal axis");
  assert.ok(longestDarkColumn > equalPixels.height * 0.45, "equal input ranges must still render the vertical axis");

  // Exercise the real report composition with all-zero profit rankings and
  // all four interaction charts shown in the user's report (plus guard data).
  const avatar = createCanvas(100, 100);
  avatar.getContext("2d").fillStyle = "#00aac0";
  avatar.getContext("2d").fillRect(0, 0, 100, 100);
  const param = {
    uname: "盲盒盈亏回归测试", room_id: 88,
    start_timestamp: 1802268000, end_timestamp: 1802275200,
    start_time: "10/11 14:00:00", end_time: "10/11 16:00:00", hour: 2,
    fans_before: 100, fans_after: 100, guard_before: 20, guard_after: 20,
    danmu_count: 806, danmu_person_count: 43,
    box_count: 8, box_person_count: 3, box_profit: 0,
    gift_profit: 1.7, gift_person_count: 3, sc_profit: 2, sc_person_count: 1,
    box_profit_diagram: [0, 0, 0, 0, 0, 0, 0, 0],
    all_danmu: ["主播唱歌好听", "盲盒快乐", "主播唱歌好听"]
  };
  for (const [prefix, counts] of [["danmu", [94, 76, 68]], ["box", [5, 2, 1]],
    ["box_profit", [0, 0, 0]], ["gift", [1.3, 0.3, 0.1]], ["sc", [2]]]) {
    param[`${prefix}_ranking_counts`] = counts;
    param[`${prefix}_ranking_faces`] = counts.map(() => avatar);
    param[`${prefix}_ranking_unames`] = counts.map((_, i) => `测试观众${i + 1}`);
  }
  for (const prefix of ["danmu", "box", "gift", "sc", "guard"]) {
    param[`${prefix}_diagram`] = [[1802268100, 2], [1802269500, 1], [1802275000, 3]];
  }

  const sections = [], diagrams = [];
  const realSection = PicGenerator.prototype.drawSection;
  PicGenerator.prototype.drawSection = function (title, ...args) {
    sections.push(title);
    return realSection.call(this, title, ...args);
  };
  LiveReportGenerator.__getLineDiagram = function (...args) {
    const canvas = realLineDiagram.apply(this, args);
    diagrams.push(canvas);
    return canvas;
  };
  let report;
  try {
    report = await LiveReportGenerator.generate(param, LiveReport.default());
  } finally {
    PicGenerator.prototype.drawSection = realSection;
    LiveReportGenerator.__getLineDiagram = realLineDiagram;
  }
  for (const title of ["弹幕排行 (Top 3)", "盲盒数量排行 (Top 3)", "盲盒盈亏排行 (Top 3)",
    "礼物排行 (Top 3)", "SC(醒目留言)排行 (Top 1)", "盲盒盈亏折线图", "弹幕互动曲线图",
    "盲盒互动曲线图", "礼物互动曲线图", "SC(醒目留言)互动曲线图", "开通大航海互动曲线图", "弹幕词云"]) {
    assert.ok(sections.includes(title), `the complete report must render ${title}`);
  }
  assert.strictEqual(diagrams.length, 6, "the report must compose the profit chart and five interaction charts");
  assertZeroChartVisible(diagrams[0], "complete report");
  const reportPng = Buffer.from(report, "base64");
  assert.strictEqual(reportPng.subarray(1, 4).toString(), "PNG");
  const decoded = await loadImage(reportPng);
  assert.strictEqual(decoded.width, 1000);
  assert.ok(decoded.height > 5000, "the report must include the chart, rankings and interaction sections");
  if (imagePath) fs.writeFileSync(imagePath, reportPng);
  console.log("blind-box-chart tests passed (8 profit cases, equal ranges, complete report)");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
