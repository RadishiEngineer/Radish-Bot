"use strict";

function safeErrorDetail(value, secrets) {
  var text = String(value == null ? "未知错误" : value);
  (secrets || []).filter(function (secret) { return typeof secret === "string" && secret; }).sort(function (a, b) { return b.length - a.length; }).forEach(function (secret) {
    text = text.split(secret).join("[密钥已隐藏]");
  });
  return text
    .replace(/data:[^,\s]*;base64,[A-Za-z0-9+/=\r\n]+/gi, "[图片数据已隐藏]")
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[地址已隐藏]")
    .replace(/\bBearer\s+[^\s"',;]+/gi, "Bearer [密钥已隐藏]")
    .replace(/\bsk-[A-Za-z0-9_-]+/g, "[密钥已隐藏]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 300);
}

function aiRequestError(label, status, body, secrets) {
  var parsed = body;
  if (typeof body === "string") {
    try { parsed = JSON.parse(body); } catch (e) { parsed = null; }
  }
  var error = parsed && (parsed.error || (Array.isArray(parsed.errors) && parsed.errors[0]));
  var detail = typeof error === "string" ? error : error && (error.message || error.msg);
  var code = error && typeof error === "object" ? error.code : undefined;
  var message = label + "（HTTP " + status + (code !== undefined && code !== null ? "，code=" + safeErrorDetail(code, secrets) : "") + "）";
  if (detail) message += "：" + safeErrorDetail(detail, secrets);
  return new Error(message);
}

module.exports = { safeErrorDetail, aiRequestError };
