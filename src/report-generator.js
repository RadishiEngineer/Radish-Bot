"use strict";

/**
 * StarBot 直播报告生成器桥接（CommonJS -> ESM 子包动态导入）
 *
 * 直播报告生成器位于 src/live-report/（ESM 子包，package.json 声明 "type": "module"），
 * 与 StreamBot 的 CommonJS 主体通过动态 import() 桥接。模块加载顺序保证：
 * 先加载 live-report/src/utils/config.js（确定 RESOURCE_DIR 字体/图标目录），
 * 再加载主入口（其内部 WordCloud 模块在加载时会按 RESOURCE_DIR 注册词云字体）。
 */

var _loaded = null;
let renderTail = Promise.resolve();

function ensureLoaded() {
  if (!_loaded) {
    _loaded = (async function () {
      var cfg = await import("./live-report/src/utils/config.js");
      var mod = await import("./live-report/src/index.js");
      return { config: cfg, mod: mod };
    })();
  }
  return _loaded;
}

/** 资源目录（字体/图标），供默认头像等场景使用。 */
async function getResourceDir() {
  var loaded = await ensureLoaded();
  return loaded.config.get("RESOURCE_DIR");
}

/**
 * 生成直播报告图片
 * @param {object} param 直播报告参数（与 Python 版 generate_live_report_param 输出结构一致）
 * @param {object} options 直播报告内容选项（LiveReport 模型的 camelCase 字段）
 * @returns {Promise<string>} 报告 PNG 的 Base64 字符串
 */
function generateLiveReport(param, options) {
  // 预览和自动报告共享原生画布内存，按提交顺序绘制，失败不阻断下一份。
  const task = renderTail.then(() => renderReport(param, options));
  renderTail = task.then(() => undefined, () => undefined);
  return task;
}

async function renderReport(param, options) {
  var loaded = await ensureLoaded();
  var LiveReport = loaded.mod.LiveReport;
  var opts = Object.assign({ enabled: true }, options || {});
  var model = new LiveReport(opts);
  var base64 = await loaded.mod.LiveReportGenerator.generate(param, model);
  if (typeof base64 !== "string" || base64.length < 100) {
    throw new Error("直播报告生成结果异常");
  }
  return base64;
}

module.exports = {
  ensureLoaded: ensureLoaded,
  generateLiveReport: generateLiveReport,
  getResourceDir: getResourceDir
};
