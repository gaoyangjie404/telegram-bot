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
export function enqueueDelivery(db, { subscriptionId, chatId, kind, eventKey, payload = null, nextAttemptAt = null, mode = "independent" }) {
  if (mode === "off") return null;
  const now = Date.now();
  // msg_id=0 沿用仅并入简报的约定。即时发送完成只清理 payload。
  const onlyDigest = mode === "digest";
  const digestPayload = onlyDigest || mode === "both" ? payload : null;
  try {
    db.prepare(
      `INSERT INTO deliveries (subscription_id, chat_id, kind, event_key, payload, digest_payload, status,
         next_attempt_at, sent_at, telegram_msg_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(subscriptionId, chatId, kind, eventKey, onlyDigest ? null : payload, digestPayload,
      onlyDigest ? "sent" : "pending", onlyDigest ? null : nextAttemptAt ?? now,
      onlyDigest ? now : null, onlyDigest ? 0 : null, now, now);
    return db.prepare("SELECT last_insert_rowid() AS id").get().id;
  } catch (e) {
    if (/uq_delivery_event|UNIQUE constraint failed: deliveries\.chat_id/i.test(String(e?.message ?? ""))) return null; // 已入队，幂等
    throw e;
  }
}

export function digestItems(db, chatId, kind, limit = 5) {
  return db.prepare(`SELECT d.id, d.digest_payload AS payload FROM deliveries d
    JOIN subscriptions s ON s.id=d.subscription_id
    WHERE d.chat_id=? AND d.kind=? AND d.digest_payload IS NOT NULL AND d.status <> 'cancelled'
      AND s.enabled=1 AND s.cancelled_at IS NULL ORDER BY d.id LIMIT ?`).all(chatId, kind, limit);
}

export function acknowledgeDigest(db, chatId, ids) {
  if (!ids.length) return;
  db.prepare(`INSERT INTO subscription_activity(kind,sub_id,sent_at)
    SELECT kind,subscription_id,? FROM deliveries WHERE chat_id=? AND id IN (${ids.map(()=>"?").join(",")})
    ON CONFLICT(kind,sub_id) DO UPDATE SET sent_at=excluded.sent_at`).run(Date.now(),chatId,...ids);
  db.prepare(`UPDATE deliveries SET digest_payload=NULL WHERE chat_id=? AND id IN (${ids.map(() => "?").join(",")})`)
    .run(chatId, ...ids);
}

// RSS 已见标记与推送入队必须同时成功，否则下一轮还要能重试。
export function queueFeed(db, sub, entries, mode) {
  db.exec("BEGIN");
  try {
    const active = db.prepare("SELECT rss_baseline_at FROM subscriptions WHERE id=? AND enabled=1 AND cancelled_at IS NULL").get(sub.id);
    if (active && entries.length) {
      const baseline = active.rss_baseline_at == null;
      const seen = db.prepare("INSERT OR IGNORE INTO rss_seen (subscription_id, item_key, link, origin, recorded_at) VALUES (?, ?, ?, ?, ?)");
      const now = Date.now();
      for (const e of entries.slice(0, 50)) {
        const added = seen.run(sub.id, e.guid, e.link, baseline ? "baseline" : "queued", now);
        if (baseline || !added.changes) continue;
        enqueueDelivery(db, {
          subscriptionId: sub.id, chatId: sub.chat_id, kind: "rss", mode,
          eventKey: rssEventKey(sub.target, e), payload: JSON.stringify({ title: e.title, link: e.link, name: sub.name }),
        });
      }
      if (baseline) db.prepare("UPDATE subscriptions SET rss_baseline_at=? WHERE id=?").run(now, sub.id);
      db.prepare(`DELETE FROM rss_seen WHERE rowid IN (
        SELECT rowid FROM rss_seen WHERE subscription_id=? ORDER BY recorded_at DESC, rowid DESC LIMIT -1 OFFSET 50
      )`).run(sub.id);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

// 认领到期任务：条件 UPDATE 保证并发只认领一次
export function claimDueDeliveries(db, { limit = 20, now = Date.now(), deferUntil = null } = {}) {
  const rows = db.prepare(
    `SELECT id, subscription_id, chat_id, kind, event_key, payload, attempt_count
     FROM deliveries WHERE status IN ('pending','retry') AND next_attempt_at <= ?
     ORDER BY next_attempt_at, id LIMIT ?`,
  ).all(now, limit);
  const claimed = [];
  const rssPerChat = new Map();
  const delivering = new Set();
  db.exec("BEGIN");
  try {
    for (const r of rows) {
      const later = deferUntil?.(r, delivering.has(r.subscription_id));
      if (later > now) {
        db.prepare("UPDATE deliveries SET next_attempt_at=? WHERE id=? AND status IN ('pending','retry')").run(later, r.id);
        continue;
      }
      // 同聊天每批最多发送 5 条 RSS，其余留待下一批，不占失败重试次数。
      if (r.kind === "rss" && rssPerChat.get(r.chat_id) >= 5) continue;
      const res = db.prepare(
        `UPDATE deliveries SET status = 'sending', attempt_count = attempt_count + 1, last_attempt_at = ?, updated_at = ?
         WHERE id = ? AND status IN ('pending','retry')`,
      ).run(now, now, r.id);
      if (Number(res.changes) !== 1) continue; // 并发被其他调度器认领
      if (r.kind === "rss") rssPerChat.set(r.chat_id, (rssPerChat.get(r.chat_id) ?? 0) + 1);
      db.prepare("INSERT INTO delivery_attempts (delivery_id, attempt_no, started_at, outcome) VALUES (?, ?, ?, 'sending')")
        .run(r.id, r.attempt_count + 1, now);
      delivering.add(r.subscription_id);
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
  if (attempt_count >= MAX_ATTEMPTS) return markFinal(db, id, "failed", errorCode);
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
                (SELECT id FROM deliveries WHERE status IN ('sent','failed','cancelled','uncertain') AND digest_payload IS NULL AND updated_at < ?)`).run(cutoff);
    db.prepare("DELETE FROM deliveries WHERE status IN ('sent','failed','cancelled','uncertain') AND digest_payload IS NULL AND updated_at < ?").run(cutoff);
    db.exec("COMMIT");
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  }
}
