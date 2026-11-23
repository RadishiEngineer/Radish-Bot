"use strict";

const { normalizeWord, sanitizeBlockedWords } = require("./moderation");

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
  const links = text.match(/(?:[a-z][a-z0-9+.-]*:\/\/|(?<!:)\/\/)[^\s<>"'\x60，。！、；）\])]+|\b(?:(?:[a-z0-9-]+\.)+[a-z]{2,}|(?:\d{1,3}\.){3}\d{1,3})(?=[.:/\s?#，。！、；）\])]|$)[^\s<>"'\x60，。！、；）\])]*/gi) || [];
  return !/\[CQ:/i.test(text) && links.every(link => {
    const url = /:\/\//.test(link) ? link : "https://" + link.replace(/^\/\//, "");
    return allowedUrl(url.replace(/[.,;!]+$/, ""), ["bilibili.com"]);
  });
}

module.exports = { allowedQQText, allowedQQImage };
