// SQLite 订阅/推送/迁移测试（真实 SQLite + 临时目录 + 虚拟数据）
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
const runMigrate = (args) => execFileSync(process.execPath, ["scripts/migrate-json.mjs", ...args], {
  cwd: path.resolve(import.meta.dirname, ".."), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
});
import { openDb } from "../db.mjs";
import { upsertUser, addSubscription, listSubscriptions, getSubscription, cancelSubscription } from "../subscriptions.mjs";
import * as D from "../deliveries.mjs";
import { parseSources } from "../scripts/migrate-json.mjs";

import { DatabaseSync } from "node:sqlite";
function tmpDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tgbot-db-"));
  return { db: openDb(path.join(dir, "bot.sqlite")), dir };
}

test("初始化：空目录建表成功，重复打开幂等且数据保留", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dbtest-"));
  const p = path.join(dir, "bot.sqlite");
  const db1 = openDb(p);
  upsertUser(db1, 101);
  db1.close();
  const db2 = openDb(p); // 再次打开不重建
  assert.equal(db2.prepare("SELECT COUNT(*) AS n FROM schema_migrations").get().n, 7);
  const users = db2.prepare("SELECT user_id FROM users").all();
  assert.equal(users.length, 1);
  const versions = db2.prepare("SELECT version FROM schema_migrations WHERE version='v1-sqlite-subscriptions'").all();
  assert.equal(versions.length, 1);
  db2.close();
});

test("用户隔离：101/102 订阅同一城市/商品，各自查看取消互不影响", () => {
  const { db } = tmpDb();
  for (const uid of [101, 102]) {
    upsertUser(db, uid);
    addSubscription(db, { userId: uid, chatId: uid, kind: "weather", target: "杭州" });
    addSubscription(db, { userId: uid, chatId: uid, kind: "deal", target: "耳机" });
  }
  assert.equal(listSubscriptions(db, { chatId: 101, kind: "weather" }).length, 1);
  assert.equal(listSubscriptions(db, { chatId: 102, kind: "weather" }).length, 1);
  // 101 取消自己的，不影响 102
  const s101 = listSubscriptions(db, { chatId: 101, kind: "weather" })[0];
  assert.ok(cancelSubscription(db, s101.id, { ownerUserId: 101 }));
  assert.equal(listSubscriptions(db, { chatId: 102, kind: "weather" }).length, 1);
});

test("越权操作：102 不能取消/读取 101 的订阅；跨用户推送被组合外键拒绝", () => {
  const { db } = tmpDb();
  upsertUser(db, 101);
  const { id } = addSubscription(db, { userId: 101, chatId: 101, kind: "weather", target: "北京" });
  assert.equal(cancelSubscription(db, id, { ownerUserId: 102 }), null);
  assert.ok(cancelSubscription(db, id, { ownerUserId: 101 }));
  // 外键：delivery 的 (subscription_id, chat_id, kind) 必须匹配订阅
  assert.throws(() =>
    db.prepare("INSERT INTO deliveries (subscription_id, chat_id, kind, event_key, next_attempt_at, created_at, updated_at) VALUES (?,102,'deal','x',1,1,1)")
      .run(id, 102, "x"),
  );
});

test("群共享：负 chatId + 空所有者可建（迁移工具写入），管理需匹配 chatId", () => {
  const { db } = tmpDb();
  assert.throws(() => addSubscription(db, { userId: 101, chatId: -10001, kind: "weather", target: "深圳" }));
  const { id } = addSubscription(db, { userId: null, chatId: -10001, kind: "weather", target: "深圳" });
  // 普通成员（chatId 不匹配/owner 不是 null）拒绝
  assert.equal(cancelSubscription(db, id, { ownerUserId: 102 }), null);
  assert.ok(cancelSubscription(db, id, { ownerUserId: null, chatId: -10001 }));
});

test("重复订阅：唯一约束只保留一条；取消后可重新订阅", () => {
  const { db } = tmpDb();
  upsertUser(db, 101);
  const a = addSubscription(db, { userId: 101, chatId: 101, kind: "deal", target: "耳机", mall: "京东" });
  const b = addSubscription(db, { userId: 101, chatId: 101, kind: "deal", target: "耳机", mall: "京东" });
  assert.ok(b.existed && b.id === a.id);
  cancelSubscription(db, a.id, { ownerUserId: 101 });
  const c = addSubscription(db, { userId: 101, chatId: 101, kind: "deal", target: "耳机", mall: "京东" });
  assert.ok(!c.existed && c.id !== a.id); // 新记录，历史保留
});

test("推送：事件去重、认领并发一次、重试 5 次转 failed、启动恢复 uncertain", () => {
  const { db } = tmpDb();
  upsertUser(db, 101);
  const { id } = addSubscription(db, { userId: 101, chatId: 101, kind: "deal", target: "耳机" });
  const ek = D.dealEventKey({ article_id: 123, article_url: "https://x" });
  assert.ok(D.enqueueDelivery(db, { subscriptionId: id, chatId: 101, kind: "deal", eventKey: ek, payload: "{}" }));
  assert.equal(D.enqueueDelivery(db, { subscriptionId: id, chatId: 101, kind: "deal", eventKey: ek }), null); // 幂等
  // 同用户另一规则命中同一商品 → 事件去重也只一条
  const { id: id2 } = addSubscription(db, { userId: 101, chatId: 101, kind: "deal", target: "耳机", mall: "" });
  assert.equal(D.enqueueDelivery(db, { subscriptionId: id2, chatId: 101, kind: "deal", eventKey: ek }), null);
  // 认领
  const claimed = D.claimDueDeliveries(db, {});
  assert.equal(claimed.length, 1);
  assert.equal(D.claimDueDeliveries(db, {}).length, 0); // sending 不会被再次认领
  D.markRetry(db, claimed[0].id, { errorCode: "HTTP_429" });
  // 重试 5 次后 failed
  for (let i = 0; i < 6; i++) {
    const c = D.claimDueDeliveries(db, { now: Date.now() + 31 * 60_000 }); // 跳过退避等待
    if (!c.length) break;
    D.markRetry(db, c[0].id, { errorCode: "HTTP_500" });
  }
  assert.equal(db.prepare("SELECT status FROM deliveries WHERE id=?").get(claimed[0].id).status, "failed");
  // 尝试记录数 = attempt_count
  const attempts = db.prepare("SELECT COUNT(*) AS n FROM delivery_attempts WHERE delivery_id=?").get(claimed[0].id).n;
  assert.ok(attempts >= 2);
  // 启动恢复：sending → uncertain
  db.prepare("UPDATE deliveries SET status='sending' WHERE id=?").run(claimed[0].id);
  assert.equal(D.recoverOnStartup(db), 1);
  assert.equal(db.prepare("SELECT status FROM deliveries WHERE id=?").get(claimed[0].id).status, "uncertain");
});

test("取消订阅：待发任务转 cancelled，不再发送", () => {
  const { db } = tmpDb();
  upsertUser(db, 101);
  const { id } = addSubscription(db, { userId: 101, chatId: 101, kind: "weather", target: "杭州" });
  D.enqueueDelivery(db, { subscriptionId: id, chatId: 101, kind: "weather", eventKey: D.weatherEventKey("2027-01-15", "杭州"), payload: "杭州" });
  cancelSubscription(db, id, { ownerUserId: 101 });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE status='pending'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE status='cancelled'").get().n, 1);
  // 已取消的待发记录允许新订阅重新入队同一事件
  const { id: id2 } = addSubscription(db, { userId: 101, chatId: 101, kind: "weather", target: "杭州" });
  assert.ok(D.enqueueDelivery(db, { subscriptionId: id2, chatId: 101, kind: "weather", eventKey: D.weatherEventKey("2027-01-15", "杭州") }));
});

test("迁移：任务书虚拟样例导入 2 用户/4 天气/1 RSS/2 好价/2 已见/0 推送，幂等", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mig-"));
  fs.writeFileSync(path.join(dir, "subs.json"), JSON.stringify({
    "101": { city: "北京" },
    "102": { chatId: 102, cities: ["杭州", "上海", "杭州"] },
    "-10001": { cities: ["深圳"] },
  }));
  fs.writeFileSync(path.join(dir, "rss.json"), JSON.stringify({
    "101": [{ name: "技术资讯", url: "https://example.org/feed", seen: ["https://example.org/a", "https://example.org/b"] }],
  }));
  fs.writeFileSync(path.join(dir, "deal.json"), JSON.stringify({
    "101": [{ kw: "耳机", mall: "京东" }],
    "102": [{ kw: "耳机", mall: "" }],
  }));
  const src = parseSources(dir);
  assert.equal(src.counts.users, 2);
  assert.equal(src.counts.weather, 4); // 北京 + 杭州 + 上海 + 深圳（群共享）
  assert.equal(src.counts.rss, 1);
  assert.equal(src.counts.deal, 2);
  assert.equal(src.counts.rssSeen, 2);
  assert.equal(src.counts.groupShared, 1);
  assert.equal(src.counts.deliveries, 0);
  // apply
  const dbp = path.join(dir, "bot.sqlite");
  const opts = ["--dir", dir, "--db", dbp];
  assert.match(runMigrate(["--dry-run", ...opts]), /预计导入/);
  assert.equal(fs.existsSync(dbp), false);
  assert.match(runMigrate(["--apply", ...opts]), /导入完成/);
  assert.match(runMigrate(["--verify", ...opts]), /核对通过/);
  const db = new DatabaseSync(dbp);
  const q = (sql) => db.prepare(sql).get().n ?? 0;
  assert.equal(q("SELECT COUNT(*) AS n FROM users"), 2);
  assert.equal(q("SELECT COUNT(*) AS n FROM subscriptions WHERE kind='weather'"), 4);
  assert.equal(q("SELECT COUNT(*) AS n FROM subscriptions WHERE kind='rss'"), 1);
  assert.equal(q("SELECT COUNT(*) AS n FROM subscriptions WHERE kind='deal'"), 2);
  assert.equal(q("SELECT COUNT(*) AS n FROM rss_seen WHERE origin='legacy'"), 2);
  assert.equal(q("SELECT COUNT(*) AS n FROM deliveries"), 0);
  assert.equal(q("SELECT COUNT(*) AS n FROM subscriptions WHERE chat_id=-10001 AND user_id IS NULL"), 1);
  // 幂等：重复 apply 不新增
  runMigrate(["--apply", "--dir", dir, "--db", dbp]);
  assert.equal(q("SELECT COUNT(*) AS n FROM subscriptions"), 7);
  // 取消一条后，apply 仍幂等（不恢复）
  cancelSubscription(db, db.prepare("SELECT id FROM subscriptions WHERE kind='weather' LIMIT 1").get().id, { ownerUserId: 101 });
  runMigrate(["--apply", "--dir", dir, "--db", dbp]);
  assert.equal(q("SELECT COUNT(*) AS n FROM subscriptions WHERE cancelled_at IS NULL"), 6);
  // 损坏 JSON 报错
  fs.writeFileSync(path.join(dir, "deal.json"), "{bad json");
  assert.throws(() => runMigrate(["--apply", ...opts]), /损坏|失败/);
  // integrity
  const ic = db.prepare("PRAGMA integrity_check").get();
  assert.equal(ic.integrity_check, "ok");
  const fk = db.prepare("PRAGMA foreign_key_check").all();
  assert.equal(fk.length, 0);
  db.close();
});

// 1000 用户批量入队/查询性能
test("多用户负载：1000 虚拟用户入队/查询", () => {
  const { db } = tmpDb();
  const t0 = Date.now();
  for (let u = 1; u <= 1000; u++) {
    upsertUser(db, u);
    const { id } = addSubscription(db, { userId: u, chatId: u, kind: "deal", target: `kw${u % 50}` });
    D.enqueueDelivery(db, { subscriptionId: id, chatId: u, kind: "deal", eventKey: `smzdm:${u}` });
  }
  const claimed = D.claimDueDeliveries(db, { limit: 2000 });
  assert.equal(claimed.length, 1000);
  for (const c of claimed.slice(0, 10)) D.markSent(db, c.id);
  db.close();
});

test("v5 升级保留待发任务，预检不改表", () => {
  const { db, dir } = tmpDb();
  const dbp = path.join(dir, "bot.sqlite");
  upsertUser(db, 101);
  const sub = addSubscription(db, { userId: 101, chatId: 101, kind: "rss", target: "https://example.org" });
  D.enqueueDelivery(db, { subscriptionId: sub.id, chatId: 101, kind: "rss", eventKey: "old", payload: "legacy" });
  // 仅在临时测试库中还原 v5 表结构。
  db.exec("DROP INDEX ix_digest_pending; ALTER TABLE deliveries DROP COLUMN digest_payload; DROP TABLE workspace_state; DROP TABLE subscription_activity; DROP TABLE model_usage; DELETE FROM schema_migrations WHERE version IN ('v6-digest-queue','v7-workspace')");
  db.close();
  runMigrate(["--dry-run", "--dir", dir, "--db", dbp]);
  const old = new DatabaseSync(dbp, { readOnly: true });
  assert.equal(old.prepare("SELECT COUNT(*) AS n FROM schema_migrations").get().n, 5);
  old.close();
  const upgraded = openDb(dbp);
  const row = upgraded.prepare("SELECT status, payload, digest_payload FROM deliveries").get();
  assert.equal(row.status, "pending");
  assert.equal(row.payload, "legacy");
  assert.equal(row.digest_payload, null);
  assert.deepEqual(upgraded.prepare("PRAGMA foreign_key_check").all(), []);
  upgraded.close();
});

test("RSS 基线、50 条上限、入队回滚、双渠道、每批 5 条不消耗多余重试", () => {
  const db = openDb(":memory:");
  upsertUser(db, 101);
  const { id } = addSubscription(db, { userId: 101, chatId: 101, kind: "rss", target: "https://example.org" });
  const sub = getSubscription(db, id);
  const entries = Array.from({ length: 50 }, (_, i) => ({ title: "内容" + i, guid: String(i), link: "https://example.org/" + i }));
  D.queueFeed(db, sub, entries, "both");
  assert.equal(D.pendingCount(db, 101, "rss"), 0);
  const next = entries.map((e, i) => ({ ...e, guid: "next" + i }));
  assert.throws(() => D.queueFeed(db, { ...sub, chat_id: 102 }, next, "both"), /FOREIGN KEY/);
  D.queueFeed(db, sub, next, "both");
  D.queueFeed(db, sub, next, "both");
  assert.equal(db.prepare("SELECT COUNT(*) n FROM rss_seen").get().n, 50);
  assert.equal(D.pendingCount(db, 101, "rss"), 50);
  for (let batch = 0; batch < 10; batch++) {
    const rows = D.claimDueDeliveries(db, { limit: 30 });
    assert.equal(rows.length, 5);
    for (const r of rows) D.markSent(db, r.id, { msgId: 99 });
  }
  assert.equal(db.prepare("SELECT COUNT(*) n FROM delivery_attempts").get().n, 50);
  const items = D.digestItems(db, 101, "rss");
  assert.equal(items.length, 5);
  assert.match(items[0].payload, /内容0/);
  D.acknowledgeDigest(db, 101, items.map((r) => r.id));
  assert.equal(D.digestItems(db, 101, "rss", 50).length, 45);
  D.queueFeed(db, sub, [{ ...entries[0], guid: "digest-only" }], "digest");
  D.queueFeed(db, sub, [{ ...entries[0], guid: "off" }], "off");
  assert.equal(D.digestItems(db, 101, "rss", 50).length, 46);
  assert.equal(D.pendingCount(db, 101, "rss"), 0);
  db.close();
});
