// deliveries.mjs —— 推送记录：入队（事件去重）、认领、状态流转、尝试记录、清理
import { createHash } from "node:crypto";
const sha1 = (s) => createHash("sha1").update(String(s)).digest("hex").slice(0, 16);
const MAX_ATTEMPTS = 5;

// 事件标识生成（任务书 3.2 节；标识只用摘要，不含完整链接）
export const weatherEventKey = (bjDate, city) => `${bjDate}:${sha1(city.trim().toLowerCase()).slice(0, 8)}`;
export const rssEventKey = (feedUrl, article) => `${sha1(feedUrl).slice(0, 8)}:${sha1(article.guid || article.link || "")}`;
export const dealEventKey = (article) => {
  const id = String(article?.article_id ?? "").trim();
  return id && /^\d+$/.test(id) ? `smzdm:${id}` : `smzdm:${sha1(article?.article_url ?? "")}`;
};

// 入队：同一 (chat, kind, event) 只一条有效记录（唯一索引兜底）；重复返回 null
export function enqueueDelivery(db, { subscriptionId, chatId, kind, eventKey, payload = null, nextAttemptAt = null }) {
  const now = Date.now();
  try {
    db.prepare(
      `INSERT INTO deliveries (subscription_id, chat_id, kind, event_key, payload, status, next_attempt_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
    ).run(subscriptionId, chatId, kind, eventKey, payload ?? null, nextAttemptAt ?? now, now, now);
    return db.prepare("SELECT last_insert_rowid() AS id").get().id;
  } catch (e) {
    if (/uq_delivery_event|UNIQUE constraint failed: deliveries\.chat_id/i.test(String(e?.message ?? ""))) return null; // 已入队，幂等
    throw e;
  }
}

// 认领到期任务：条件 UPDATE 保证并发只认领一次
export function claimDueDeliveries(db, { limit = 20, now = Date.now() } = {}) {
  const rows = db.prepare(
    `SELECT id, subscription_id, chat_id, kind, event_key, payload, attempt_count
     FROM deliveries WHERE status IN ('pending','retry') AND next_attempt_at <= ?
     ORDER BY next_attempt_at, id LIMIT ?`,
  ).all(now, limit);
  const claimed = [];
  db.exec("BEGIN");
  try {
    for (const r of rows) {
      const res = db.prepare(
        `UPDATE deliveries SET status = 'sending', attempt_count = attempt_count + 1, last_attempt_at = ?, updated_at = ?
         WHERE id = ? AND status IN ('pending','retry')`,
      ).run(now, now, r.id);
      if (Number(res.changes) !== 1) continue; // 并发被其他调度器认领
      db.prepare("INSERT INTO delivery_attempts (delivery_id, attempt_no, started_at, outcome) VALUES (?, ?, ?, 'sending')")
        .run(r.id, r.attempt_count + 1, now);
      claimed.push(r);
    }
    db.exec("COMMIT");
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  }
  return claimed;
}

// 发送成功；msgId=0 表示已并入其他渠道（如简报），正文按需清空
export function markSent(db, id, { msgId = 0, clearPayload = true } = {}) {
  const now = Date.now();
  db.exec("BEGIN");
  try {
    db.prepare(
      `UPDATE deliveries SET status = 'sent', sent_at = ?, telegram_msg_id = ?, last_attempt_at = ?, updated_at = ?
       ${clearPayload ? ", payload = NULL" : ""} WHERE id = ?`,
    ).run(now, msgId, now, now, id);
    db.prepare("UPDATE delivery_attempts SET outcome = 'sent', finished_at = ? WHERE delivery_id = ? AND outcome = 'sending'").run(now, id);
    db.exec("COMMIT");
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  }
}

// 可重试失败：指数退避，最多 5 次尝试后转 failed
export function markRetry(db, id, { errorCode = "UNKNOWN" } = {}) {
  const now = Date.now();
  const { attempt_count } = db.prepare("SELECT attempt_count FROM deliveries WHERE id = ?").get(id);
  if (attempt_count >= 5) return markFinal(db, id, "failed", errorCode);
  const nextAt = now + Math.min(60_000 * 2 ** (attempt_count - 1), 30 * 60_000);
  db.exec("BEGIN");
  try {
    db.prepare("UPDATE deliveries SET status = 'retry', next_attempt_at = ?, last_error_code = ?, updated_at = ? WHERE id = ?")
      .run(nextAt, errorCode, now, id);
    db.prepare("UPDATE delivery_attempts SET outcome = 'retry', error_code = ?, finished_at = ? WHERE delivery_id = ? AND outcome = 'sending'")
      .run(errorCode, now, id);
    db.exec("COMMIT");
    return "retry";
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  }
}

// 永久失败 / 不确定
export function markFinal(db, id, status, errorCode = null) {
  const now = Date.now();
  db.prepare("UPDATE deliveries SET status = ?, last_error_code = ?, updated_at = ? WHERE id = ?").run(status, errorCode, now, id);
  db.prepare("UPDATE delivery_attempts SET outcome = ?, error_code = ?, finished_at = ? WHERE delivery_id = ? AND outcome = 'sending'")
    .run(status === "failed" ? "failed" : "uncertain", errorCode, now, id);
}

// 启动恢复：遗留 sending → uncertain（不确定是否已送达，禁止盲目重发）
export function recoverOnStartup(db, now = Date.now()) {
  const rows = db.prepare("SELECT id FROM deliveries WHERE status = 'sending'").all();
  for (const r of rows) {
    db.prepare("UPDATE deliveries SET status = 'uncertain', updated_at = ? WHERE id = ?").run(now, r.id);
    db.prepare("UPDATE delivery_attempts SET outcome = 'uncertain', finished_at = ? WHERE delivery_id = ? AND outcome = 'sending'")
      .run(now, r.id);
  }
  return rows.length;
}

export function pendingCount(db, chatId, kind) {
  return db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE chat_id = ? AND kind = ? AND status IN ('pending','retry')").get(chatId, kind)?.n ?? 0;
}
export function chatHistory(db, chatId, limit = 20) {
  return db.prepare("SELECT * FROM deliveries WHERE chat_id = ? ORDER BY created_at DESC, id DESC LIMIT ?").all(chatId, limit);
}

// 清理：已结束状态超过保留期（默认 90 天）的记录及尝试
export function cleanup(db, { retentionMs = 90 * 24 * 3600_000, now = Date.now() } = {}) {
  const cutoff = now - retentionMs;
  db.exec("BEGIN");
  try {
    db.prepare(`DELETE FROM delivery_attempts WHERE delivery_id IN
                (SELECT id FROM deliveries WHERE status IN ('sent','failed','cancelled','uncertain') AND updated_at < ?)`).run(cutoff);
    db.prepare("DELETE FROM deliveries WHERE status IN ('sent','failed','cancelled','uncertain') AND updated_at < ?").run(cutoff);
    db.exec("COMMIT");
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  }
}
