"use strict";

// Server-side account-specific “今日三餐” data. This is intentionally not
// part of WebUI settings; empty dedicated menus never fall back to MEALS.
const SPECIAL_ACCOUNT_IDS = new Set(["3236064867", "2637410378"]);

const SPECIAL_CHOICES = Object.freeze([
  Object.freeze({ name: "隔夜鼻涕燕麦羹", details: "燕麦、无糖酸奶、黄瓜汁和少许芥末混合，冷藏 8 小时，食用前搅匀。", art: "porridge" }),
  Object.freeze({ name: "尸水泡蛋", details: "水煮蛋剥壳后放入无糖豆浆，加入少许生抽和醋，冷藏浸泡并尽快食用。", art: "eggSoup" }),
  Object.freeze({ name: "胃液风味酸奶", details: "无糖酸奶加入柠檬汁、少许盐和黑胡椒，搅拌均匀即可。", art: "yogurtBanana" }),
  Object.freeze({ name: "腐烂草坪浓汤", details: "菠菜、西兰花和燕麦煮熟后加水打成细糊，趁热食用。", art: "greenNoodles" }),
  Object.freeze({ name: "咸味水泥浆", details: "燕麦加水煮至浓稠，稍微放凉后拌入蛋白粉和少量盐；冷藏后食用。", art: "porridge" }),
  Object.freeze({ name: "鼻涕拌鸡胸", details: "鸡胸肉彻底煮熟后撕碎，拌入切碎的秋葵、少许生抽和醋。", art: "chickenRice" }),
  Object.freeze({ name: "医院走廊绿泥", details: "黄瓜洗净切块，菠菜焯熟放凉，加入无糖酸奶和少许芥末打成糊。", art: "greenNoodles" }),
  Object.freeze({ name: "呕吐物燕麦饭", details: "燕麦煮烂，加入熟鸡蛋、南瓜泥和少量牛奶，搅拌成软糊。", art: "pumpkinPorridge" }),
  Object.freeze({ name: "下水道凉拌菜", details: "白菜、紫甘蓝和黄瓜洗净切丝，海带处理熟后切段，加醋和生抽拌匀。", art: "greenNoodles" }),
  Object.freeze({ name: "凌晨 3:17 从冰箱后面发现的东西", details: "燕麦、鸡胸肉、菠菜和鸡蛋分别煮熟，加入无糖酸奶与洗净的黄瓜，一起打碎后装碗。", art: "tofuPot" }),
  Object.freeze({ name: "一根胡萝卜", details: "胡萝卜洗净，削皮后直接啃；也可以切成条。", art: "carrot" }),
  Object.freeze({ name: "一杯白开水", details: "将饮用水烧开，放至适口温度后倒入杯中。", art: "waterGlass" }),
  Object.freeze({ name: "一杯水煮鸡胸肉的水", details: "鸡胸肉彻底煮熟后，取少量热的煮肉汤盛入杯中饮用。", art: "waterGlass" }),
  Object.freeze({ name: "水煮鸡胸肉", details: "鸡胸肉放入沸水中煮至内部完全熟透，稍微放凉后切片。", art: "boiledChicken" }),
  Object.freeze({ name: "水煮鸡胸肉 + 西蓝花", details: "鸡胸肉煮至完全熟透；西蓝花洗净切小朵并焯熟，搭配食用。", art: "chickenBroccoli" })
]);

const SPECIAL_MENU = Object.freeze({
  早餐: SPECIAL_CHOICES,
  午餐: SPECIAL_CHOICES,
  晚餐: SPECIAL_CHOICES,
  夜宵: SPECIAL_CHOICES
});

// Fixed reply for these accounts; room and global template settings are ignored.
const SPECIAL_REPLY_TEMPLATE = "顾俟你这么胖了，再就胖成🐷了吃，该减减肥了！！\n今日菜单：{{mealName}}\n制作：{{mealDetails}}";

function isSpecialMealAccount(userId) {
  return SPECIAL_ACCOUNT_IDS.has(String(userId == null ? "" : userId));
}

function getSpecialMealChoices(userId, mealType) {
  if (!isSpecialMealAccount(userId)) return null;
  const choices = SPECIAL_MENU[mealType];
  return Array.isArray(choices) && choices.length ? choices : [];
}

module.exports = {
  isSpecialMealAccount: isSpecialMealAccount,
  getSpecialMealChoices: getSpecialMealChoices,
  SPECIAL_REPLY_TEMPLATE: SPECIAL_REPLY_TEMPLATE
};
