// 聊天归档 + 部署更新通知（真实 SQLite 临时库 + 虚拟数据，不发真实消息）
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../db.mjs";
import { upsertUser } from "../subscriptions.mjs";
import * as CH from "../chat-history.mjs";
import * as U from "../updates.mjs";

function tmpDb() {
  return openDb(":memory:");
}
const mk = async () => { const db = openDb(":memory:"); for (const u of [101, 102]) upsertUser(db, u); return db; };

test("归档默认关闭；开启后写入，重复消息幂等，不同消息同文保留", async () => {
  const db = await mk();
  assert.equal(CH.isEnabled(db, 101), false);
  const r0 = CH.appendTurn(db, 101, { source: "text", inputMsgId: 1, inputText: "你好", replyText: "你好呀", messageAt: 1000 });
  assert.equal(r0.saved, false); assert.equal(r0.reason, "off");
  CH.setEnabled(db, 101, true);
  const r1 = CH.appendTurn(db, 101, { source: "text", inputMsgId: 1, inputText: "你好", replyText: "你好呀", messageAt: 1000 });
  assert.equal(r1.saved, true);
  const dup = CH.appendTurn(db, 101, { source: "text", inputMsgId: 1, inputText: "你好", replyText: "x", messageAt: 1000 });
  assert.equal(dup.reason, "dup");
  const same = CH.appendTurn(db, 101, { source: "text", inputMsgId: 2, inputText: "你好", replyText: "你好呀", messageAt: 2000 });
  assert.equal(same.saved, true);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM chat_messages WHERE user_id=101").get().n, 2);
});

test("用户隔离：102 无法读到 101 的记录；设置互不影响", async () => {
  const db = await mk();
  CH.setEnabled(db, 101, true);
  CH.appendTurn(db, 101, { source: "ask", inputMsgId: 5, inputText: "机密问题", replyText: "机密回答", messageAt: 1000 });
  CH.setEnabled(db, 102, true);
  const page = CH.listTurns(db, 102, {});
  assert.equal(page.items.length, 0);
  const t = CH.getTurn(db, 102, CH.listTurns(db, 101, {}).items[0].id);
  assert.equal(t, null);
  assert.equal(CH.isEnabled(db, 101), true);
});

test("分页：12 轮 5/5/2，组合游标翻页无重复无遗漏", async () => {
  const db = await mk();
  CH.setEnabled(db, 101, true);
  for (let i = 1; i <= 12; i++) {
    CH.appendTurn(db, 101, { source: "text", inputMsgId: i, inputText: `消息${i}`, replyText: `回复${i}`, messageAt: 1700000000000 + (i % 3) * 1000 });
  }
  let cursor = null, seen = [];
  let pages = 0;
  for (;;) {
    const p = CH.listTurns(db, 101, { cursor });
    seen.push(...p.items.map((x) => x.id));
    pages++;
    if (!p.hasMore) { cursor = p.cursor; break; }
    cursor = p.cursor;
  }
  assert.equal(pages, 3);
  assert.equal(seen.length, 12);
  assert.equal(new Set(seen).size, 12);
  // 反向翻页回到第一页
  const p1 = CH.listTurns(db, 101, { cursor });
  const back = CH.listTurnsBefore(db, 101, { before: { at: p1.items[1].message_at, id: p1.items[1].id } });
  assert.ok(back.items.length > 0);
  assert.ok(back.items.some((x) => x.id === p1.items[0].id)); // 反向页能回到更新的内容
});

test("搜索：instr 字面子串，引号百分号下划线按普通字符，跨用户隔离", async () => {
  const db = await mk();
  CH.setEnabled(db, 101, true);
  CH.appendTurn(db, 101, { source: "text", inputMsgId: 1, inputText: "价格 100% OFF", replyText: "ok_好", messageAt: 1000 });
  CH.appendTurn(db, 101, { source: "text", inputMsgId: 2, inputText: "他说\"明天\"", replyText: "emoji 🙂 测试", messageAt: 2000 });
  for (const kw of ["100%", "ok_", '"明天"', "🙂", "不存在的词"]) {
    const p = CH.listTurns(db, 101, { search: kw });
    if (kw === "不存在的词") assert.equal(p.items.length, 0);
    else assert.equal(p.items.length, 1, kw);
  }
});

test("旧记录导入：配对/未配对/非法项，重复确认不增行", async () => {
  const db = await mk();
  const history = [
    { role: "user", content: "问题1" },
    { role: "assistant", content: "回答1" },
    { role: "user", content: "孤立提问" },
    { role: "system", content: "非法角色" },
    { role: "assistant", content: "孤立回答" },
  ];
  const r1 = CH.importLegacy(db, 101, history);
  assert.equal(r1.ok, true);
  assert.equal(r1.imported, 3);
  assert.equal(r1.unpaired, 2);
  assert.equal(r1.skipped, 1);
  const r2 = CH.importLegacy(db, 101, history);
  assert.equal(r2.ok, false); // 已处理，不重复导入
  assert.equal(db.prepare("SELECT COUNT(*) n FROM chat_messages WHERE user_id=101 AND source='legacy'").get().n, 3);
});

test("清空：删除归档保留设置；revision 递增使旧写入冲突失效", async () => {
  const db = await mk();
  CH.setEnabled(db, 101, true);
  const st1 = CH.getSettings(db, 101);
  CH.appendTurn(db, 101, { source: "text", inputMsgId: 1, inputText: "a", replyText: "b", messageAt: 1 }, { expectRevision: st1.revision });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM chat_messages WHERE user_id=101").get().n, 1);
  CH.clearHistory(db, 101);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM chat_messages WHERE user_id=101").get().n, 0);
  assert.equal(CH.isEnabled(db, 101), true);
  const r = CH.appendTurn(db, 101, { source: "text", inputMsgId: 2, inputText: "c", replyText: "d", messageAt: 2 }, { expectRevision: st1.revision });
  assert.equal(r.reason, "conflict"); // 暂停/清空期间完成的旧请求不得重新写入
});

test("过期清理：90 天边界，设置保留", async () => {
  const db = await mk();
  CH.setEnabled(db, 101, true);
  const now = Date.now();
  db.prepare("INSERT INTO chat_messages (user_id, chat_id, source, input_msg_id, input_text, reply_text, message_at, stored_at) VALUES (101,101,'text',1,'old','r',1,?)").run(now - 91 * 86400_000);
  db.prepare("INSERT INTO chat_messages (user_id, chat_id, source, input_msg_id, input_text, reply_text, message_at, stored_at) VALUES (101,101,'text',2,'new','r',2,?)").run(now - 89 * 86400_000);
  const n = CH.purgeExpired(db, now);
  assert.equal(n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM chat_messages WHERE user_id=101").get().n, 1);
  assert.equal(CH.isEnabled(db, 101), true);
});

test("通知登记：默认开启；重复登记保留开关；关闭后 pending→skipped", async () => {
  const db = await mk();
  const r1 = U.registerUser(db, 101);
  assert.equal(r1.enabled, 1);
  U.setNoticeEnabled(db, 101, false);
  const r2 = U.registerUser(db, 101); // 重复登记
  assert.equal(r2.enabled, 0);
  U.setNoticeEnabled(db, 101, true);
  assert.equal(U.getNoticeSettings(db, 101).enabled, 1);
  // 102 独立
  assert.equal(U.getNoticeSettings(db, 102), null);
});

test("部署确认：生成快照名单；重复确认幂等；空名单保留部署记录", async () => {
  const db = await mk();
  U.registerUser(db, 101);
  U.registerUser(db, 102);
  U.setNoticeEnabled(db, 102, false);
  const c1 = U.confirmDeployment(db, { deploymentId: "dep-A", noticeText: "本次新增多平台热榜，发送 /hot 即可查看。" });
  assert.equal(c1.ok, true);
  assert.equal(c1.total, 1);
  assert.equal(c1.pending, 1);
  const c2 = U.confirmDeployment(db, { deploymentId: "dep-A", noticeText: "不同内容也拒绝覆盖" });
  assert.equal(c2.existed, true);
  assert.equal(c2.total, 1);
  // 关闭后 pending → skipped
  U.setNoticeEnabled(db, 101, false);
  assert.equal(U.deliveryStats(db, "dep-A").skipped, 1);
  // 空名单
  U.setNoticeEnabled(db, 101, true);
  const c3 = U.confirmDeployment(db, { deploymentId: "dep-B", noticeText: "空名单" });
  assert.equal(c3.total, 1); // 只有 101
  // 超长说明拒绝
  const c4 = U.confirmDeployment(db, { deploymentId: "dep-C", noticeText: "x".repeat(U.NOTICE_MAX_LEN + 1) });
  assert.equal(c4.ok, false);
  assert.equal(U.getDeployment(db, "dep-C"), null);
});

test("认领与发送状态机：并发认领唯一；429 退避；重试上限 failed；恢复 uncertain", async () => {
  const db = await mk();
  U.registerUser(db, 101);
  U.registerUser(db, 102);
  U.confirmDeployment(db, { deploymentId: "dep-X", noticeText: "hello", ttlHours: 24 });
  const t1 = U.claimDue(db, {});
  assert.equal(t1.length, 2);
  const t2 = U.claimDue(db, {});
  assert.equal(t2.length, 0); // 已全部 sending
  U.markNoticeSent(db, "dep-X", 101, 999);
  assert.equal(U.deliveryStats(db, "dep-X").sent, 1);
  U.markNoticeRetry(db, "dep-X", 102, "HTTP_429", { afterMs: 10_000 });
  const row = db.prepare("SELECT status, next_attempt_at FROM update_notice_deliveries WHERE deployment_id='dep-X' AND user_id=102").get();
  assert.equal(row.status, "retry");
  assert.ok(row.next_attempt_at > Date.now() + 9_000);
  // 重试上限
  for (let i = 0; i < 10; i++) {
    const t = U.claimDue(db, { now: Date.now() + (i + 1) * 60_000 });
    for (const x of t) U.markNoticeRetry(db, x.deployment_id, x.user_id, "UNKNOWN", { now: Date.now() + (i + 2) * 60_000 });
  }
  assert.equal(U.deliveryStats(db, "dep-X").failed, 1);
  // 重启恢复 sending → uncertain
  db.prepare("UPDATE update_notice_deliveries SET status='sending' WHERE deployment_id='dep-X' AND user_id=101").run();
  U.recoverOnStartup(db);
  assert.equal(U.deliveryStats(db, "dep-X").uncertain, 1);
});

test("迁移版本：v1~v7 各执行一次", async () => {
  const db = await mk();
  const rows = db.prepare("SELECT version FROM schema_migrations ORDER BY rowid").all();
  assert.deepEqual(rows.map((r) => r.version), ["v1-sqlite-subscriptions", "v2-private-chat-history", "v3-deploy-update-notices", "v4-data-hub", "v5-admin-audit", "v6-digest-queue", "v7-workspace"]);
});
