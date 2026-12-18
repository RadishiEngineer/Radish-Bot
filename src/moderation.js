"use strict";
const { safeErrorDetail } = require("./ai-diagnostics");

const DEFAULT_MODERATION_WARNING = "你发送的{{source}}包含群内屏蔽词，{{result}}。请遵守群规，勿再次发送。";
const MAX_WORDS = 500;
const MAX_WORD_LENGTH = 80;

function normalizeWord(value) {
  return String(value || "").normalize("NFKC").toLowerCase().replace(/[\s\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, "");
}

function sanitizeBlockedWords(raw) {
  var words = Array.isArray(raw) ? raw : (typeof raw === "string" ? raw.split(/\r?\n/) : []);
  var result = [], seen = new Set();
  for (var word of words) {
    if (typeof word !== "string") continue;
    word = word.trim().slice(0, MAX_WORD_LENGTH);
    var normalized = normalizeWord(word);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(word);
    if (result.length >= MAX_WORDS) break;
  }
  return result;
}

function validateModerationSettings(raw) {
  if (!raw || typeof raw !== "object") return "";
  for (var key of ["moderationEnabled", "moderationOcrEnabled", "moderationAiFallbackEnabled"]) {
    if (raw[key] !== undefined && typeof raw[key] !== "boolean") return "群管理开关必须是布尔值";
  }
  if (raw.moderationBlockedWords !== undefined) {
    var words = raw.moderationBlockedWords;
    if (typeof words === "string") words = words.split(/\r?\n/);
    if (!Array.isArray(words) || words.some(function (word) { return typeof word !== "string" || word.trim().length > MAX_WORD_LENGTH; })) {
      return "屏蔽词库须为每行一个词的文本或字符串数组，每个词最多 80 字";
    }
    if (new Set(words.filter(function (word) { return normalizeWord(word); }).map(normalizeWord)).size > MAX_WORDS) {
      return "屏蔽词库最多支持 500 个词";
    }
  }
  if (raw.moderationWarningTemplate !== undefined && (typeof raw.moderationWarningTemplate !== "string" || !raw.moderationWarningTemplate.trim() || raw.moderationWarningTemplate.length > 2000)) {
    return "群管理警告文案不能为空，最多 2000 字";
  }
  if (raw.moderationWarningCooldownSec !== undefined && (typeof raw.moderationWarningCooldownSec !== "number" || !Number.isFinite(raw.moderationWarningCooldownSec) || raw.moderationWarningCooldownSec < 0 || raw.moderationWarningCooldownSec > 3600)) {
    return "警告冷却时间必须是 0 到 3600 秒之间的数字";
  }
  if (raw.moderationOcrMinConfidence !== undefined && (typeof raw.moderationOcrMinConfidence !== "number" || !Number.isFinite(raw.moderationOcrMinConfidence) || raw.moderationOcrMinConfidence < 0 || raw.moderationOcrMinConfidence > 1)) {
    return "OCR 置信度阈值必须是 0 到 1 之间的数字";
  }
  return "";
}

// 只把 QQ 图片 CDN 的地址交给 OneBot 服务，拒绝本地文件、内网和任意外部 URL。
function safeImageUrl(value) {
  if (typeof value !== "string" || value.length > 4096 || /[\s\u0000-\u001f]/.test(value)) return "";
  try {
    var url = new URL(value);
    var host = url.hostname.toLowerCase();
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port) return "";
    if (host !== "multimedia.nt.qq.com" && host !== "qpic.cn" && !host.endsWith(".qpic.cn")) return "";
    return url.href;
  } catch (e) { return ""; }
}

function safeImageFile(value) {
  return typeof value === "string" && /^[a-f0-9]{32}\.(?:png|jpe?g|gif|webp)$/i.test(value) ? value : "";
}

function createModerator(client, recognizeWithAi, recognizeLocally) {
  const { getImageDataUrl } = require("./image-input");
  const localRecognizer = recognizeLocally || require("./local-ocr").recognizeModerationImage;
  var warningTimes = new Map();
  var groupWarnings = new Map();
  var activeOcr = 0, ocrWaiters = [];

  function providerDetails(settings) {
    var provider = settings.aiProviderConfig || settings.globalAiProviderConfig || {};
    var secrets = [provider.apiKey, provider.token];
    return {
      secrets: secrets,
      label: safeErrorDetail((provider.provider || "cloudflare") + " / " + (provider.model || "默认模型"), secrets)
    };
  }

  async function recognize(image, file, settings, payload, matches, allowed) {
    if (activeOcr >= 2) {
      if (ocrWaiters.length >= 40) throw new Error("图片识别队列已满");
      await new Promise(function (resolve) { ocrWaiters.push(resolve); });
    } else activeOcr++;
    // 同一次识别及 AI 重试复用图片字节，避免再次读取缓存或下载。
    var imageData;
    var context = {
      aiProviderConfig: settings.aiProviderConfig, globalAiProviderConfig: settings.globalAiProviderConfig,
      loadImageData: function () {
        if (!imageData) imageData = getImageDataUrl({ url: image, file: file }, client).catch(function (error) { imageData = null; throw error; });
        return imageData;
      }
    };
    try {
      try {
        if (!allowed()) return { text: "" };
        var result = await localRecognizer(image, context);
        if (!result || !Array.isArray(result.texts)) throw new Error("OCR 返回格式无效");
        var threshold = typeof settings.moderationOcrMinConfidence === "number" ? settings.moderationOcrMinConfidence : 0.8;
        var valid = result.texts.filter(function (entry) {
          return entry && typeof entry.text === "string" && entry.text.trim() && Number.isFinite(entry.confidence) && entry.confidence >= threshold && entry.confidence <= 1;
        });
        var text = valid.map(function (entry) { return entry.text; }).join("\n");
        // 已可靠识别到屏蔽词时无需 AI；其余行不可靠则仍交给 AI 兜底。
        if (matches(text)) return { text: text, source: "图片中的文字" };
        if (!valid.length) throw new Error("本地 OCR 未识别出可信文字");
        if (valid.length !== result.texts.length) throw new Error("本地 OCR 含低置信度或无效识别结果");
        return { text: text, source: "图片中的文字" };
      } catch (error) {
        if (!allowed()) return { text: "" };
        if (settings.moderationAiFallbackEnabled === false || typeof recognizeWithAi !== "function") throw error;
        log(payload, "本地 OCR 需要 AI 兜底（" + safeErrorDetail(error && error.message) + "），尝试使用该群配置的大模型识别图片");
        var started = Date.now();
        try {
          var content = await recognizeWithAi(image, context);
          if (!content || typeof content.text !== "string" || typeof content.description !== "string") throw new Error("图像识别结果缺少文字或内容描述");
          var aiText = content.text.trim(), description = content.description.trim();
          if (!aiText && !description) throw new Error("图像识别未返回可用文字或画面描述");
          var combined = aiText + "\n" + description;
          var outcome = matches(combined) ? "命中屏蔽词，准备撤回消息" : "未命中屏蔽词，保留消息";
          log(payload, "AI 兜底识别完成（" + providerDetails(settings).label + "，耗时 " + (Date.now() - started) + " ms）：文字 " + aiText.length + " 字，画面描述 " + description.length + " 字；" + outcome);
          return { text: combined, source: "图片内容" };
        } catch (aiError) {
          throw new Error("AI 兜底识别失败（耗时 " + (Date.now() - started) + " ms）：" + (aiError && aiError.message || "未知错误"));
        }
      }
    }
    finally {
      if (ocrWaiters.length) ocrWaiters.shift()();
      else activeOcr--;
    }
  }

  function log(payload, reason) {
    // 不记录违禁原文、图片地址或 OCR 返回内容。
    console.warn("[群管理] 群 " + payload.group_id + " 消息 " + payload.message_id + "：" + reason);
  }

  return {
    check: async function (payload, settings, allowed = () => true) {
      var receivedAt = Date.now();
      if (!settings.moderationEnabled || !Array.isArray(payload.message)) return false;
      var words = sanitizeBlockedWords(settings.moderationBlockedWords).map(normalizeWord);
      if (!words.length) return false;
      function matches(text) {
        var value = normalizeWord(text);
        return words.some(function (word) { return value.includes(word); });
      }
      var source = "文字消息";
      var hit = matches(payload.message.filter(function (seg) { return seg && seg.type === "text"; }).map(function (seg) { return seg.data && seg.data.text || ""; }).join(""));
      if (!hit && settings.moderationOcrEnabled) {
        var seen = new Set();
        for (var seg of payload.message) {
          if (!seg || seg.type !== "image") continue;
          var image = safeImageUrl(seg.data && seg.data.url) || safeImageUrl(seg.data && seg.data.file);
          if (!image) { log(payload, "图片缺少可识别的 QQ 图片地址，请检查 OneBot 服务 图片 URL 上报设置"); continue; }
          if (seen.has(image)) continue;
          seen.add(image);
          try {
            if (!allowed()) return true;
            var result = await recognize(image, safeImageFile(seg.data && seg.data.file), settings, payload, matches, allowed);
            if (matches(result.text)) { hit = true; source = result.source; break; }
          } catch (e) {
            var provider = providerDetails(settings);
            log(payload, "图片识别失败（" + provider.label + "）：" + safeErrorDetail(e && e.message, provider.secrets) + "；已跳过该图片");
          }
        }
      }
      if (!allowed()) return true;
      if (!hit) return false;
      var recalled = false;
      try { await client.deleteMessage(payload.message_id); recalled = true; }
      catch (e) { log(payload, "命中词库但撤回失败，请检查群管理员权限和撤回限制"); }
      var outcome = recalled ? "已撤回" : "撤回失败，请管理员处理";
      console.log("[群管理] 群 " + payload.group_id + " 消息 " + payload.message_id + "：" + source + "命中词库，" + outcome);

      var sendControl = client.qqOutbox?.control();
      if (sendControl?.paused || !allowed()) return true;
      var now = Date.now(), key = String(payload.group_id) + ":" + String(payload.user_id || "anonymous");
      for (var entry of warningTimes) if (now - entry[1] >= 3600000) warningTimes.delete(entry[0]);
      var cooldown = Math.max(0, Math.min(3600, Number(settings.moderationWarningCooldownSec) || 0)) * 1000;
      var group = String(payload.group_id);
      var previous = groupWarnings.get(group);
      if (previous?.at < (sendControl?.resumeAfter || 0)) previous = undefined;
      if ((recalled || previous?.failureAnnounced) && warningTimes.has(key) && now - warningTimes.get(key) < cooldown) return true;
      var previousWarningAt = warningTimes.get(key);
      warningTimes.set(key, now);
      if (warningTimes.size > 5000) warningTimes.delete(warningTimes.keys().next().value);
      if (previous && now - previous.at < 30_000 && (recalled || previous.failureAnnounced)) {
        previous.merged++;
        previous.failed += recalled ? 0 : 1;
        return true;
      }
      var template = settings.moderationWarningTemplate || DEFAULT_MODERATION_WARNING;
      var warning = String(template).replace(/\{\{(source|result|userId|groupId)\}\}/g, function (_, name) {
        return { source: source, result: outcome, userId: String(payload.user_id || "未知成员"), groupId: String(payload.group_id) }[name];
      }).slice(0, 2000);
      // 即便用户的模板没写 result，也不得把失败显示成成功。
      if (!recalled) warning = "【撤回失败，请管理员处理】\n" + warning;
      if (previous?.merged && now - previous.at < 90_000) {
        warning += "\n近期另有 " + previous.merged + " 条警告已合并" +
          (previous.failed ? "，其中 " + previous.failed + " 条撤回失败，请管理员核对" : "") + "。";
      }
      var segments = [];
      if (/^[1-9]\d{4,10}$/.test(String(payload.user_id || ""))) segments.push({ type: "at", data: { qq: String(payload.user_id) } });
      segments.push({ type: "text", data: { text: " " + warning } });
      var reservation = { at: now, merged: 0, failed: 0, failureAnnounced: !recalled };
      groupWarnings.set(group, reservation);
      if (groupWarnings.size > 1000) groupWarnings.delete(groupWarnings.keys().next().value);
      var occurredAt = Number.isSafeInteger(payload.time) && payload.time > 0 ? payload.time * 1000 : receivedAt;
      var metadata = {
        source: "moderation", allowed, eventId: ["moderation", String(payload.message_id)],
        occurredAt, expiresAt: Math.min(receivedAt, occurredAt) + 60_000, dedupeMs: 120_000
      };
      try {
        try {
          await client.sendGroupMsg(payload.group_id, segments, metadata);
        } catch (error) {
          if (error?.code !== "QQ_CAPACITY" || Date.now() + 2000 >= metadata.expiresAt) throw error;
          await new Promise(resolve => setTimeout(resolve, 2000));
          await client.sendGroupMsg(payload.group_id, segments, metadata);
        }
      } catch (error) {
        if (["QQ_CAPACITY", "QQ_EXPIRED", "QQ_PAUSED", "QQ_UNAUTHORIZED", "QQ_STOPPED"].includes(error?.code)) {
          if (warningTimes.get(key) === now) {
            if (previousWarningAt === undefined) warningTimes.delete(key);
            else warningTimes.set(key, previousWarningAt);
          }
          if (groupWarnings.get(group) === reservation) {
            if (previous) groupWarnings.set(group, previous);
            else groupWarnings.delete(group);
          }
        }
        log(payload, "警告投递未确认 [" + (error?.code || "UNKNOWN") + "]");
      }
      return true;
    }
  };
}

module.exports = { DEFAULT_MODERATION_WARNING, normalizeWord, sanitizeBlockedWords, validateModerationSettings, safeImageUrl, safeImageFile, createModerator };
