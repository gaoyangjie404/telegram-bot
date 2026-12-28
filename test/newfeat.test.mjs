// 新功能测试：热榜快照兜底 / AI 记忆 / 自检 / 好价关键词过滤 / 重复提醒解析
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../db.mjs";
import { addSubscription } from "../subscriptions.mjs";
import * as HS from "../hotstore.mjs";
import * as MEM from "../memory.mjs";
import * as CK from "../checkup.mjs";
import * as F from "../features.mjs";

function mkDb() {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO users (user_id, created_at) VALUES (?, ?)").run("101", Date.now());
  db.prepare("INSERT INTO users (user_id, created_at) VALUES (?, ?)").run("102", Date.now());
  return db;
}
const ITEMS = [{ id: "1", title: "标题A", url: "https://a.com", hot: "1万" }, { id: "2", title: "标题B", url: "https://b.com" }];

test("热榜快照：成功落库、失败兜底取最近快照、超 24h 不再使用", () => {
  const db = mkDb();
  assert.equal(HS.saveHotSnapshot(db, "weibo", ITEMS), true);
  const snap = HS.getHotSnapshot(db, "weibo");
  assert.ok(snap);
  assert.equal(snap.items.length, 2);
  assert.equal(snap.items[0].title, "标题A");
  // 空/非法不落库
  assert.equal(HS.saveHotSnapshot(db, "zhihu", []), false);
  assert.equal(HS.getHotSnapshot(db, "zhihu"), null);
  // 超 24 小时不可用
  const db2 = mkDb();
  HS.saveHotSnapshot(db2, "weibo", ITEMS, Date.now() - 25 * 3600_000);
  assert.equal(HS.getHotSnapshot(db2, "weibo"), null);
  // 同平台覆盖当天旧份
  const db3 = mkDb();
  HS.saveHotSnapshot(db3, "weibo", ITEMS);
  HS.saveHotSnapshot(db3, "weibo", [{ id: "9", title: "新", url: "https://x.com" }]);
  assert.equal(HS.getHotSnapshot(db3, "weibo").items.length, 1);
});

test("AI 记忆：增删清、去重、上限 20、跨用户隔离", () => {
  const db = mkDb();
  assert.equal(MEM.addMemory(db, 101, "常用城市：杭州").ok, true);
  assert.equal(MEM.addMemory(db, 101, "常用城市：杭州").deduped, true); // 完全重复
  assert.equal(MEM.addMemory(db, 101, "常用城市：上海").ok, true);
  assert.equal(MEM.listMemories(db, 101).length, 2);
  assert.equal(MEM.listMemories(db, 102).length, 0); // 隔离
  const rows = MEM.listMemories(db, 101);
  assert.equal(MEM.deleteMemory(db, 101, rows[0].id), true);
  assert.equal(MEM.deleteMemory(db, 101, rows[0].id), false); // 不能删别人的/不存在的
  // 上限 20
  for (let i = 0; i < 25; i++) MEM.addMemory(db, 102, `偏好${i}`); // 102 无 users 行也可（FK 依赖 users? 有引用则失败）
  const list102 = MEM.listMemories(db, 102);
  assert.ok(list102.length <= 20);
  MEM.clearMemories(db, 102);
  assert.equal(MEM.listMemories(db, 102).length, 0);
  assert.ok(MEM.memoryContext(db, 101).includes("长期偏好"));
});

test("自检：采集器心跳过期报问题、磁盘/内存阈值、正常时 ok", () => {
  const db = mkDb();
  fs.writeFileSync(tmpStatus, JSON.stringify({
    ts: Date.now(), cpuPercent: 5, load1: 0.1,
    memTotal: 8e9, memAvail: 4e9, rootTotal: 100e9, rootAvail: 5e9, uptimeSec: 86400,
  }));
  const r1 = CK.runChecks(db, { statusPath: tmpStatus });
  assert.equal(r1.ok, false);
  assert.ok(r1.issues.some((x) => x.name === "磁盘")); // 95%
  // 心跳过期：只报采集器
  fs.writeFileSync(tmpStatus, JSON.stringify({
    ts: Date.now() - 10 * 3600_000, cpuPercent: 5, load1: 0.1,
    memTotal: 8e9, memAvail: 4e9, rootTotal: 100e9, rootAvail: 5e9, uptimeSec: 86400,
  }));
  const r3 = CK.runChecks(db, { statusPath: tmpStatus });
  assert.ok(r3.issues.some((x) => x.name === "宿主机状态采集器"));
  const text = CK.formatCheckup(r3);
  assert.ok(text.includes("🩺 机器人自检"));
  assert.ok(text.includes("宿主机状态采集器"));
  // 正常
  fs.writeFileSync(tmpStatus, JSON.stringify({
    ts: Date.now(), cpuPercent: 6, load1: 0.2,
    memTotal: 8e9, memAvail: 5e9, rootTotal: 100e9, rootAvail: 60e9, uptimeSec: 3600,
  }));
  const r2 = CK.runChecks(db, { statusPath: tmpStatus });
  assert.equal(r2.ok, true);
  assert.ok(CK.formatCheckup(r2).includes("全部正常"));
});
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const tmpStatus = path.join(os.tmpdir(), `ck-status-${process.pid}.json`);

test("好价规则：关键词包含/排除落库并生效于 dealKeywordsOk 逻辑", () => {
  const db = mkDb();
  const r = addSubscription(db, { userId: 101, chatId: 101, kind: "deal", target: "耳机", keywords: "降噪 无线", excludeKeywords: "二手" });
  assert.equal(r.existed, false);
  const row = db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(r.id);
  assert.equal(row.keywords, "降噪 无线");
  assert.equal(row.exclude_keywords, "二手");
  // 过滤逻辑（从 bot.mjs 内联复制验证语义）
  const ok = (title, rule) => {
    const exc = (rule.exclude_keywords ?? "").split(/\s+/).filter(Boolean);
    if (exc.some((w) => title.includes(w))) return false;
    const inc = (rule.keywords ?? "").split(/\s+/).filter(Boolean);
    if (inc.length && !inc.some((w) => title.includes(w))) return false;
    return true;
  };
  assert.equal(ok("索尼降噪耳机上新", row), true);
  assert.equal(ok("蓝牙耳机普通款", row), false);   // 无包含词命中
  assert.equal(ok("二手降噪耳机", row), false);      // 命中排除词
  // 重复添加幂等
  const r2 = addSubscription(db, { userId: 101, chatId: 101, kind: "deal", target: "耳机" });
  assert.equal(r2.existed, true);
});

test("提醒解析：每周一三五 / 每月X日 / 每天多时间点 / 下次触发", () => {
  const now = new Date("2027-01-15T02:00:00Z").getTime(); // 北京周五 10:00
  const p1 = F.parseReminderText("每周一、三、五 9点 喝水", now);
  assert.equal(p1.ok, true);
  assert.deepEqual(p1.repeat, { type: "weekly_multi", weekdays: [1, 3, 5] });
  assert.equal(p1.content, "喝水");
  const n1 = F.nextReminderTime({ repeat: p1.repeat, weekdays: [1, 3, 5], hour: 9, minute: 0 }, now);
  const p1n = new Date(n1 + 8 * 3600_000);
  assert.ok([1, 3, 5].includes(p1n.getUTCDay()));
  assert.ok(n1 > now);

  const p2 = F.parseReminderText("每月1日 09:00 交房租", now);
  assert.equal(p2.ok, true);
  assert.deepEqual(p2.repeat, { type: "monthly", monthday: 1 });
  const n2 = F.nextReminderTime({ repeat: p2.repeat, monthday: 1, hour: 9, minute: 0 }, now);
  const p2n = new Date(n2 + 8 * 3600_000);
  assert.equal(p2n.getUTCDate(), 1);
  assert.ok(n2 > now);

  const p3 = F.parseReminderText("每天 10:00 14:00 18:30 喝水", now);
  assert.equal(p3.ok, true);
  assert.equal(p3.multi, true);
  assert.equal(p3.times.length, 3);
  assert.equal(p3.times[2].minute, 30);
  assert.equal(p3.content, "喝水");

  // 每周一三五（顿号分隔）与老格式每周五互不影响
  const p4 = F.parseReminderText("每周五下午5点写周报", now);
  assert.deepEqual(p4.repeat, { type: "weekly", weekday: 5 });
});

test("管理员面板数据：stats/sub/hist 前提与审计日志", () => {
  const db = mkDb();
  addSubscription(db, { userId: 101, chatId: 101, kind: "deal", target: "耳机" });
  const subs = db.prepare("SELECT kind, target FROM subscriptions WHERE user_id = ?").all(101);
  assert.equal(subs.length, 1);
  assert.equal(subs[0].target, "耳机");
  // 未开启归档的用户不可查看（getSettings 为空）
  assert.equal(!!db.prepare("SELECT * FROM chat_history_settings WHERE user_id = ?").get("101"), false);
  // 审计写入与按目标查询
  db.prepare("INSERT INTO admin_audit (admin_id, target_user_id, action, created_at) VALUES (?, ?, ?, ?)")
    .run(999, "101", "hist_view", Date.now());
  const a = db.prepare("SELECT admin_id, target_user_id, action FROM admin_audit WHERE target_user_id = ? ORDER BY created_at DESC LIMIT 1").get("101");
  assert.equal(a.action, "hist_view");
  assert.equal(a.admin_id, 999);
  // stats 汇总字段存在
  const agg = db.prepare("SELECT (SELECT COUNT(*) FROM users) u, (SELECT COUNT(*) FROM subscriptions WHERE enabled=1 AND cancelled_at IS NULL) s").get();
  assert.ok(agg.u >= 2 && agg.s >= 1);
});

test("extras：汇率/GH/监控/番茄钟/语音意图/翻译/文件配额/随手存/今日提醒", async () => {
  const EX = await import("../extras.mjs");
  // 汇率
  const r = { base: "USD", quote: "CNY", dir: "below", target: 7.3, lastAlert: null };
  assert.ok(EX.fxShouldAlert(r, 7.25, "2026-12-26"));
  assert.equal(EX.fxShouldAlert({ ...r, lastAlert: "2026-12-26" }, 7.25, "2026-12-26"), false);
  assert.equal(EX.fxIsCrypto("BTC"), true);
  assert.equal(EX.fxIsCrypto("USD"), false);
  assert.equal(EX.fxPairId({ base: "BTC" }), "BTCUSDT");
  // GH
  assert.deepEqual(EX.parseGhRepo("gaoyangjie404/telegram-bot"), { owner: "gaoyangjie404", repo: "telegram-bot" });
  assert.deepEqual(EX.parseGhRepo("https://github.com/a/b.git/"), { owner: "a", repo: "b" });
  assert.equal(EX.parseGhRepo("not a repo"), null);
  assert.equal(EX.ghLatestOf({ tag_name: "v1.2", html_url: "u" }, null).tag, "v1.2");
  assert.equal(EX.ghLatestOf(null, [{ name: "v3" }]).tag, "v3");
  // 网页监控
  const w = { keyword: "价格", lastHash: null };
  const first = EX.watchChanged(w, "这里是价格 199 元 促销页面内容");
  assert.equal(first.changed, false);
  const same = EX.watchChanged(w, "这里是价格 199 元 促销页面内容");
  assert.equal(same.changed, false);
  const chg = EX.watchChanged(w, "这里是价格 299 元 促销页面内容");
  assert.equal(chg.changed, true);
  assert.equal(EX.watchSegment("abc", "不存在的词"), null);
  // 番茄钟
  assert.deepEqual(EX.pomoPlan(25, 1), { workMin: 25, breakMin: 5, long: false });
  assert.equal(EX.pomoPlan(25, 4).long, true);
  // 语音意图
  const vi = EX.parseVoiceIntent("明天早上9点提醒我开会");
  assert.equal(vi.type, "reminder");
  assert.equal(vi.content, "开会");
  assert.equal(EX.parseVoiceIntent("买牛奶").type, "todo");
  // 翻译
  assert.equal(EX.trLangOf("/tr 日语"), "日语");
  assert.equal(EX.trLangOf("英语"), "英语");
  // 文件配额
  assert.equal(EX.fileCanSave({}, 1, 21 * 1024 * 1024).ok, false);
  assert.equal(EX.fileCanSave({ 1: [{ size: 10 }] }, 1, 1024).ok, true);
  assert.equal(EX.fmtBytes(2.5 * 1024 * 1024), "2.5MB");
  // 随手存
  assert.equal(EX.savedMatch({ text: "Hello World", title: null }, "hello"), true);
  assert.equal(EX.savedMatch({ text: "abc", title: "价格" }, "价"), true);
  // 今日提醒
  const now = new Date("2026-12-26T10:00:00+08:00").getTime();
  const tr = EX.todaysReminders([{ id: 1, nextAt: new Date("2026-12-26T15:00:00+08:00").getTime(), text: "开会" }, { id: 2, nextAt: new Date("2026-12-27T09:00:00+08:00").getTime(), text: "明天" }], now);
  assert.equal(tr.length, 1);
  assert.equal(tr[0].at, "15:00");
});
