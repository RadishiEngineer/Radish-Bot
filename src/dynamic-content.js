"use strict";

const { roomSetting } = require("./config");
const { allowedQQText, allowedQQImage, dynamicPreviewBody } = require("./qq-content");

function getForwardOpts(room, config) {
  const enabled = key => roomSetting(room, key, config) !== false;
  return {
    duration: enabled("showVideoDuration"),
    desc: enabled("showVideoDesc"),
    cover: enabled("showVideoCover"),
    text: enabled("showDynamicText"),
    pic: enabled("showDynamicPic"),
    original: enabled("showDynamicOriginal"),
    blockedWords: roomSetting(room, "moderationBlockedWords", config)
  };
}

function formatSeconds(total) {
  if (!(total > 0)) return "";
  const hours = Math.floor(total / 3600);
  const pad = n => String(n).padStart(2, "0");
  return (hours ? hours + ":" : "") + pad(Math.floor(total / 60) % 60) + ":" + pad(Math.floor(total % 60));
}

function truncate(text, limit) {
  if (text.length <= limit) return text;
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

// 按群生成引用，不改动同一 UID 在多个群之间共享的原始数据。
function originalContent(dyn, opts = {}) {
  if (dyn.type !== "DYNAMIC_TYPE_FORWARD" || opts.original === false) return null;
  const card = dyn.original;
  if (!card) {
    const text = "【原动态】已删除或暂不可见";
    return opts.text !== false && allowedQQText(text, opts.blockedWords) ? { text } : null;
  }

  const video = card.type === "DYNAMIC_TYPE_AV" || !!card.bvid;
  const pic = opts.pic !== false && (!video || opts.cover !== false) && allowedQQImage(card.pic) ? card.pic : "";
  const link = video && /^BV[a-zA-Z0-9]+$/.test(card.bvid)
    ? "https://www.bilibili.com/video/" + card.bvid
    : (/^[1-9]\d{0,19}$/.test(card.id) ? "https://t.bilibili.com/" + card.id : "");
  const lines = [];
  if (opts.text !== false) {
    const clean = (value, limit) => truncate(dynamicPreviewBody(value), limit);
    lines.push("【原动态】" + clean(card.author, 80));
    if (card.text) lines.push(clean(card.text, 500));
    if (card.title) lines.push(clean(card.title, 300));
    if (video && opts.duration !== false && card.duration > 0) lines.push("时长：" + formatSeconds(card.duration));
    if (video && opts.desc !== false && card.desc && card.desc !== card.text && card.desc !== card.title) {
      lines.push(clean(card.desc, 300));
    }
  }
  const original = { text: lines.join("\n"), pic, link };
  if (!original.text && !pic && !link) return null;
  // 引用命中屏蔽词或含 CQ 指令时，单独舍弃引用和原图，保留主播的转发语。
  if (!allowedQQText(originalText(original), opts.blockedWords)) return null;
  return original;
}

function originalText(original) {
  if (!original) return "";
  return [original.text, original.link && "原文链接：" + original.link].filter(Boolean).join("\n");
}

// 动态类型 -> 中文动作描述（用于转发文案）
const DYNAMIC_TYPE_LABEL = {
  "DYNAMIC_TYPE_DRAW": "发布了图文动态",
  "DYNAMIC_TYPE_WORD": "发布了文字动态",
  "DYNAMIC_TYPE_AV": "发布了视频",
  "DYNAMIC_TYPE_FORWARD": "转发了动态",
  "DYNAMIC_TYPE_LIVE": "发布了直播动态",
  "DYNAMIC_TYPE_LIVE_RCMD": "发布了直播动态",
  "DYNAMIC_TYPE_ARTICLE": "发布了专栏",
  "DYNAMIC_TYPE_MUSIC": "发布了音乐",
  "DYNAMIC_TYPE_COMMON_SQUARE": "发布了动态"
};

// 先生成可展示的字段，再拼成 QQ 文案。预览使用相同字段，避免返回截断前的原文。
function renderDynamic(dyn, opts = {}) {
  const video = dyn.type === "DYNAMIC_TYPE_AV";
  const showImage = video ? opts.cover !== false : opts.pic !== false;
  const post = {
    id: dyn.id, type: dyn.type, time: dyn.time, ts: dyn.ts,
    pic: showImage && allowedQQImage(dyn.pic) ? dyn.pic : ""
  };
  if (video) {
    post.bvid = dyn.bvid;
    post.text = [...new Set([dyn.text, dyn.title].filter(Boolean))].join("\n").trim();
    if (opts.duration !== false && dyn.duration > 0) post.duration = dyn.duration;
    if (opts.desc !== false && dyn.desc && dyn.desc !== dyn.text && dyn.desc !== dyn.title) {
      post.desc = truncate(dyn.desc, 300);
    }
    let text = "【投稿】主播发布了新视频";
    if (post.text) text += "\n\n" + post.text;
    if (post.duration) text += "\n时长：" + formatSeconds(post.duration);
    if (post.desc) text += "\n" + post.desc;
    const link = post.bvid ? "https://www.bilibili.com/video/" + post.bvid : "https://t.bilibili.com/" + post.id;
    return { post, text: text + "\n\n链接：" + link };
  }

  post.text = opts.text === false ? "" : truncate(String(dyn.text || "").replace(/\s+/g, " ").trim(), 500);
  if (dyn.type === "DYNAMIC_TYPE_FORWARD") post.original = originalContent(dyn, opts);
  const quoted = originalText(post.original);
  let text = "【动态】主播" + (DYNAMIC_TYPE_LABEL[dyn.type] || "发布了新动态");
  if (post.text) text += "\n\n" + post.text;
  if (quoted) text += "\n\n" + quoted;
  text += (quoted ? "\n主播动态：" : "\n\n链接：") + "https://t.bilibili.com/" + post.id;
  return { post, text };
}

function formatDynamic(dyn, opts) {
  return renderDynamic(dyn, opts).text;
}

function prepareDynamic(dyn, room, config) {
  if (!dyn) return null;
  const opts = getForwardOpts(room, config);
  const result = renderDynamic(dyn, opts);
  return allowedQQText(result.text, opts.blockedWords) ? result : null;
}

function publicDynamic(dyn, room, config) {
  return prepareDynamic(dyn, room, config)?.post || null;
}

module.exports = { getForwardOpts, formatDynamic, originalContent, originalText, prepareDynamic, publicDynamic };
