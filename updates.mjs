// updates.mjs —— 部署更新通知（独立于 deliveries，按部署+用户一条任务）
const MAX_ATTEMPTS = 5;
const BACKOFF_MS = 60_000;

export const NOTICE_MAX_LEN = 3800;

export function registerUser(db, userId, now = Date.now()) {
  db.exec("BEGIN");
  try {
    const u = db.prepare("SELECT user_id FROM users WHERE user_id = ?").get(userId);
    if (u) {
      db.prepare("UPDATE users SET last_seen_at = ? WHERE user_id = ?").run(now, userId);
    } else {
      db.prepare("INSERT INTO users (user_id, first_seen_at, last_seen_at, created_at) VALUES (?, ?, ?, ?)")
        .run(userId, now, now, now);
    }
    db.prepare(
      `INSERT INTO update_notice_settings (user_id, private_chat_id, enabled, reachable, registered_at, updated_at)
       VALUES (?, ?, 1, 1, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET updated_at = excluded.updated_at`
    ).run(userId, userId, now, now);
    db.exec("COMMIT");
    const row = db.prepare("SELECT enabled, reachable FROM update_notice_settings WHERE user_id = ?").get(userId);
    return { existed: !!u, ...row };
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  }
}
export function getNoticeSettings(db, userId) {
  return db.prepare("SELECT * FROM update_notice_settings WHERE user_id = ?").get(userId) ?? null;
}
export function setNoticeEnabled(db, userId, enabled, now = Date.now()) {
  db.exec("BEGIN");
  try {
    db.prepare("UPDATE update_notice_settings SET enabled = ?, updated_at = ? WHERE user_id = ?").run(enabled ? 1 : 0, now, userId);
    if (!enabled) {
      db.prepare(
        `UPDATE update_notice_deliveries SET status = 'skipped', updated_at = ?
         WHERE user_id = ? AND status IN ('pending', 'retry')`
      ).run(now, userId);
    }
    db.exec("COMMIT");
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  }
}
export function markReachable(db, userId, now = Date.now()) {
  db.prepare("UPDATE update_notice_settings SET reachable = 1, updated_at = ? WHERE user_id = ?").run(now, userId);
}

// 确认部署：同一事务插入部署记录 + 生成收件人快照；重复确认返回已有统计，不追加用户
export function confirmDeployment(db, { deploymentId, noticeText, releaseLabel = null, ttlHours = 24, now = Date.now() }) {
  const text = String(noticeText ?? "").trim();
  if (!text) return { ok: false, reason: "empty" };
  if (text.length > NOTICE_MAX_LEN) return { ok: false, reason: "too_long" };
  db.exec("BEGIN IMMEDIATE");
  try {
    const exists = db.prepare("SELECT deployment_id FROM deployments WHERE deployment_id = ?").get(deploymentId);
    if (exists) {
      const stats = deliveryStats(db, deploymentId);
      db.exec("COMMIT");
      return { ok: true, existed: true, ...stats };
    }
    db.prepare(
      "INSERT INTO deployments (deployment_id, release_label, notice_text, confirmed_at, expires_at) VALUES (?, ?, ?, ?, ?)"
    ).run(deploymentId, releaseLabel, text, now, now + ttlHours * 3600_000);
    const recipients = db.prepare(
      "SELECT user_id FROM update_notice_settings WHERE enabled = 1 AND reachable = 1"
    ).all();
    for (const r of recipients) {
      db.prepare(
        `INSERT OR IGNORE INTO update_notice_deliveries
         (deployment_id, user_id, status, next_attempt_at, updated_at)
         VALUES (?, ?, 'pending', ?, ?)`
      ).run(deploymentId, r.user_id, now, now);
    }
    db.exec("COMMIT");
    return { ok: true, existed: false, ...deliveryStats(db, deploymentId) };
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    if (/UNIQUE constraint failed/.test(String(e.message)) &&
        db.prepare("SELECT 1 FROM deployments WHERE deployment_id = ?").get(deploymentId)) {
      return { ok: true, existed: true, ...deliveryStats(db, deploymentId) };
    }
    throw e;
  }
}
export function deliveryStats(db, deploymentId) {
  const rows = db.prepare(
    "SELECT status, COUNT(*) AS n FROM update_notice_deliveries WHERE deployment_id = ? GROUP BY status"
  ).all(deploymentId);
  const s = { total: 0, pending: 0, sending: 0, retry: 0, sent: 0, skipped: 0, failed: 0, uncertain: 0 };
  for (const r of rows) { s[r.status] = r.n; s.total += r.n; }
  return s;
}
export function getDeployment(db, deploymentId) {
  return db.prepare("SELECT * FROM deployments WHERE deployment_id = ?").get(deploymentId) ?? null;
}

// 遗留 sending → uncertain（重启恢复，不自动重发）
export function recoverOnStartup(db, now = Date.now()) {
  db.prepare(
    `UPDATE update_notice_deliveries SET status = 'uncertain', updated_at = ?
     WHERE status = 'sending'`
  ).run(now);
}

// 认领到期任务：带状态条件更新，并发只认领一次
export function claimDue(db, { limit = 15, now = Date.now() } = {}) {
  const due = db.prepare(
    `SELECT d.deployment_id, d.user_id, dp.notice_text, dp.release_label, dp.expires_at
     FROM update_notice_deliveries d JOIN deployments dp ON dp.deployment_id = d.deployment_id
     WHERE d.status IN ('pending', 'retry') AND d.next_attempt_at <= ?
     ORDER BY d.next_attempt_at LIMIT ?`
  ).all(now, limit);
  const out = [];
  for (const t of due) {
    const r = db.prepare(
      `UPDATE update_notice_deliveries SET status = 'sending', attempt_count = attempt_count + 1,
       updated_at = ? WHERE deployment_id = ? AND user_id = ? AND status IN ('pending', 'retry')`
    ).run(now, t.deployment_id, t.user_id);
    if (r.changes > 0) out.push(t);
  }
  return out;
}
export function markNoticeSent(db, deploymentId, userId, msgId, now = Date.now()) {
  db.prepare(
    `UPDATE update_notice_deliveries SET status = 'sent', telegram_msg_id = ?, sent_at = ?, updated_at = ?
     WHERE deployment_id = ? AND user_id = ?`
  ).run(msgId ?? 0, now, now, deploymentId, userId);
}
export function markNoticeRetry(db, deploymentId, userId, errorCode, { afterMs = BACKOFF_MS, now = Date.now() } = {}) {
  const row = db.prepare(
    `SELECT d.attempt_count, dp.expires_at FROM update_notice_deliveries d
     JOIN deployments dp ON dp.deployment_id = d.deployment_id
     WHERE d.deployment_id = ? AND d.user_id = ?`
  ).get(deploymentId, userId);
  if (!row) return;
  if (row.attempt_count >= MAX_ATTEMPTS || now + afterMs > row.expires_at) {
    db.prepare(
      `UPDATE update_notice_deliveries SET status = 'failed', last_error_code = ?, updated_at = ?
       WHERE deployment_id = ? AND user_id = ?`
    ).run(errorCode, now, deploymentId, userId);
  } else {
    db.prepare(
      `UPDATE update_notice_deliveries SET status = 'retry', next_attempt_at = ?, last_error_code = ?, updated_at = ?
       WHERE deployment_id = ? AND user_id = ?`
    ).run(now + afterMs, errorCode, now, deploymentId, userId);
  }
}
export function markNoticeUncertain(db, deploymentId, userId, errorCode, now = Date.now()) {
  db.prepare(
    `UPDATE update_notice_deliveries SET status = 'uncertain', last_error_code = ?, updated_at = ?
     WHERE deployment_id = ? AND user_id = ? AND status = 'sending'`
  ).run(errorCode, now, deploymentId, userId);
}
export function skipStale(db, deploymentId, userId, now = Date.now()) {
  db.prepare(
    `UPDATE update_notice_deliveries SET status = 'skipped', last_error_code = 'EXPIRED', updated_at = ?
     WHERE deployment_id = ? AND user_id = ? AND status IN ('pending', 'retry', 'sending')`
  ).run(now, deploymentId, userId);
}
