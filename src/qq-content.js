"use strict";

const { normalizeWord, sanitizeBlockedWords } = require("./moderation");

const QQ_LINK_PATTERN = /(?:[a-z][a-z0-9+.-]*:\/\/|(?<!:)\/\/)[^\s<>"'\x60，。！、；）\])]+|\b(?:(?:[a-z0-9-]+\.)+[a-z]{2,}|(?:\d{1,3}\.){3}\d{1,3})(?=[.:/\s?#，。！、；）\])]|$)[^\s<>"'\x60，。！、；）\])]*/gi;

function allowedUrl(value, domains) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.port && !url.username && !url.password &&
      domains.some(domain => url.hostname === domain || url.hostname.endsWith("." + domain));
  } catch (_) {
    return false;
  }
}

function allowedQQImage(value) {
  return allowedUrl(value, ["hdslb.com"]);
}

function allowedQQText(value, blockedWords) {
  const text = String(value || "").normalize("NFKC").replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, "");
  const normalized = normalizeWord(text);
  if (sanitizeBlockedWords(blockedWords).some(word => normalized.includes(normalizeWord(word)))) return false;
  // Disallow CQ instructions and check written or bare links, including IP hosts.
  const links = text.match(QQ_LINK_PATTERN) || [];
  return !/\[CQ:/i.test(text) && links.every(allowedQQLink);
}

function allowedQQLink(link) {
  const url = link.includes("://") ? link : "https://" + link.replace(/^\/\//, "");
  return allowedUrl(url.replace(/[.,;!]+$/, ""), ["bilibili.com"]);
}

function dynamicPreviewBody(value) {
  return String(value || "").trim().replace(QQ_LINK_PATTERN, link =>
    allowedQQLink(link) ? link : "（外部链接已省略）");
}

module.exports = { allowedQQText, allowedQQImage, dynamicPreviewBody };
