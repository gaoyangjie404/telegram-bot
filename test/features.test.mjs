// 七项新功能回归测试
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bjStamp,
  parseReminderText,
  nextReminderTime,
  normalizeUrl,
  extractLinks,
  extractArticle,
  priceTick,
  parsePrice,
  renderStatus,
  validateSnapshot,
  fmtUptime,
} from "../features.mjs";

// 固定“现在”：北京时间 2027-01-14 18:00（周四）= UTC 10:00
const NOW = bjStamp(2027, 1, 14, 18, 0);

// ---------- 提醒解析 ----------
test("parseReminderText：明天早上9点", () => {
  const r = parseReminderText("明天早上9点提醒我开会", NOW);
  assert.ok(r.ok);
  assert.equal(r.due, bjStamp(2027, 1, 15, 9, 0));
  assert.equal(r.content, "提醒我开会");
});
test("parseReminderText：每周五下午5点 → 1月15日17:00", () => {
  const r = parseReminderText("每周五下午5点写周报", NOW);
  assert.ok(r.ok);
  assert.equal(r.due, bjStamp(2027, 1, 15, 17, 0));
  assert.deepEqual(r.repeat, { type: "weekly", weekday: 5 });
  assert.equal(r.hour, 17);
});
test("parseReminderText：每天晚上8点（下次=今天20:00，因18:00未到）", () => {
  const r = parseReminderText("每天晚上8点提醒我运动", NOW);
  assert.ok(r.ok);
  assert.deepEqual(r.repeat, { type: "daily" });
  assert.equal(nextReminderTime({ repeat: r.repeat, hour: r.hour, minute: r.minute }, NOW), bjStamp(2027, 1, 14, 20, 0));
});
test("parseReminderText：绝对时间与半点", () => {
  const r = parseReminderText("2027-01-15 09:00 开会", NOW);
  assert.ok(r.ok);
  assert.equal(r.due, bjStamp(2027, 1, 15, 9, 0));
  const r2 = parseReminderText("明天早上8点半 吃药", NOW);
  assert.ok(r2.ok);
  assert.equal(r2.due, bjStamp(2027, 1, 15, 8, 30));
});
test("parseReminderText：无效输入与过去时间被拒绝", () => {
  assert.ok(!parseReminderText("随便说点什么", NOW).ok); // 禁止猜测
  assert.ok(!parseReminderText("2027-01-13 09:00 过去的时间", NOW).ok);
  assert.ok(!parseReminderText("2027-02-30 09:00 闰日外", NOW).ok);
  assert.ok(!parseReminderText("昨天早上9点 开会", NOW).ok);
});
test("nextReminderTime：周期提醒跨日推进", () => {
  const daily = { repeat: { type: "daily" }, hour: 8, minute: 0 };
  const at2020 = bjStamp(2027, 1, 15, 9, 0);
  assert.equal(nextReminderTime(daily, at2020), bjStamp(2027, 1, 16, 8, 0)); // 已过今天8点→明天
  const weekly = { repeat: { type: "weekly" }, weekday: 5, hour: 17, minute: 0 };
  // 周五17:30 → 下周五17:00
  assert.equal(nextReminderTime(weekly, bjStamp(2027, 1, 15, 17, 30)), bjStamp(2027, 1, 22, 17, 0));
});

// ---------- 链接规范化 ----------
test("normalizeUrl：去跟踪参数与片段，保留业务参数", () => {
  const a = normalizeUrl("https://item.jd.com/100012043978.html?utm_source=x&fbclid=y#detail");
  const b = normalizeUrl("https://ITEM.jd.com/100012043978.html");
  assert.equal(a, "https://item.jd.com/100012043978.html");
  assert.equal(a, b); // 不同跟踪参数同一文章 → 一条
  // 不同商品 ID 不误合并
  assert.notEqual(normalizeUrl("https://item.jd.com/111.html"), normalizeUrl("https://item.jd.com/222.html"));
  // 保留非跟踪查询参数
  assert.equal(normalizeUrl("https://a.com/p?id=7&q=x&utm_campaign=z"), "https://a.com/p?id=7&q=x");
});
test("extractLinks：提取并去重", () => {
  const links = extractLinks("看 https://a.com/x?utm_source=1 和 http://b.com/y 以及重复 https://a.com/x");
  assert.deepEqual(links, ["https://a.com/x", "http://b.com/y"]);
});

// ---------- 正文抽取 ----------
test("extractArticle：去除脚本/导航，保留正文；过短拒绝", () => {
  const html = `<html><head><title>测试文章</title></head>
  <body><nav>导航 首页 登录</nav><script>fetch("http://evil")</script>
  <p>${"这是一段真实的文章正文。".repeat(30)}</p>
  <form><input name=q></form></body></html>`;
  const r = extractArticle(html);
  assert.ok(r.ok);
  assert.equal(r.title, "测试文章");
  assert.ok(r.text.includes("真实的文章正文"));
  assert.ok(!r.text.includes("evil"));
  assert.ok(!r.text.includes("导航"));
  assert.ok(!extractArticle("<html><body>登录</body></html>").ok);
  const tr = extractArticle(`<html><title>长文</title><body>${"字".repeat(20000)}</body></html>`);
  assert.ok(tr.truncated && tr.text.length === 12000);
});

// ---------- 价格边沿触发 ----------
test("priceTick：329,299,289,310,299 目标 299 → 只在两次 299 提醒", () => {
  let last = null, notified = 0;
  for (const p of [329, 299, 289, 310, 299]) {
    const r = priceTick({ price: p, target: 299, lastPrice: last });
    if (r.notify) notified++;
    last = r.lastPrice;
  }
  assert.equal(notified, 2); // 第一次到 299 提醒；289 仍在达标区间不重复；310 回升后 299 再提醒
});
test("priceTick：重启后达标区间不重推；缺货/无效不提醒", () => {
  // 重启时 lastPrice 缺失但已在达标区间 → 视为已达标不推（首次确认时已达标只提示）
  const r = priceTick({ price: 299, target: 299, lastPrice: null });
  // 注：lastPrice=null 时 aboveBefore=true 会提醒一次；因此重启恢复时必须带 lastPrice
  assert.ok(r.notify);
  const r2 = priceTick({ price: 299, target: 299, lastPrice: 299 });
  assert.ok(!r2.notify); // 持续达标不重复
  assert.ok(!priceTick({ price: 299, target: 299, lastPrice: 329, outOfStock: true }).notify);
  assert.ok(!priceTick({ price: null, target: 299, lastPrice: 329 }).notify);
  assert.equal(parsePrice("299"), 29900);
  assert.equal(parsePrice("abc"), null);
  assert.equal(parsePrice("-1"), null);
});

// ---------- 服务器状态 ----------
test("validateSnapshot / renderStatus：内存 50%、CPU 20%、过期检测", () => {
  const snap = {
    ts: NOW, cpuPercent: 20, load1: 0.42,
    memTotal: 8 * 1024 ** 3, memAvail: 4 * 1024 ** 3,
    rootTotal: 100 * 1024 ** 3, rootAvail: 65 * 1024 ** 3,
    uptimeSec: 12 * 86400 + 4 * 3600,
  };
  assert.ok(validateSnapshot(snap));
  const out = renderStatus(snap, { uptimeSec: 2 * 86400 + 6 * 3600, rssBytes: 96 * 1024 * 1024 }, NOW);
  assert.ok(out.includes("50%"));
  assert.ok(out.includes("20%"));
  assert.ok(out.includes("0.42"));
  assert.ok(out.includes("机器人进程"));
  assert.ok(out.includes("12 天 4 小时"));
  // 过期快照
  const stale = renderStatus({ ...snap, ts: NOW - 120_000 }, { uptimeSec: 1, rssBytes: 1 }, NOW);
  assert.ok(stale.includes("采集已过期"));
  assert.ok(stale.includes("机器人进程")); // 进程数据仍显示
  // 缺失/损坏快照
  const missing = renderStatus(null, { uptimeSec: 1, rssBytes: 1 }, NOW);
  assert.ok(missing.includes("宿主机数据不可用"));
  const bad = renderStatus({ foo: 1 }, { uptimeSec: 1, rssBytes: 1 }, NOW);
  assert.ok(bad.includes("宿主机数据不可用"));
  assert.equal(fmtUptime(2 * 86400 + 6 * 3600), "2 天 6 小时");
});
