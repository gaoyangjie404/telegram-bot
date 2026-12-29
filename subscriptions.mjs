// subscriptions.mjs —— 订阅操作（所有者校验 / 软删除 / 稳定 ID）
// 所有者模型：私聊 chat_id === user_id（个人订阅）；群共享 chat_id < 0 且 user_id 为 NULL。

export function upsertUser(db, userId, displayName = null) {
  if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error(`非法用户 ID：${userId}`);
  const now = Date.now();
  db.prepare(`INSERT INTO users (user_id, display_name, first_seen_at, last_seen_at, created_at)
              VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(user_id) DO UPDATE SET last_seen_at = excluded.last_seen_at,
                display_name = COALESCE(excluded.display_name, users.display_name)`)
    .run(userId, displayName ?? null, now, now, now);
}

export function addSubscription(db, { userId, chatId, kind, target, mall = "", name = null, firstDueAt = null, dealBaselinePending = 0, keywords = "", excludeKeywords = "" }) {
  if (!Number.isInteger(chatId)) throw new Error(`非法聊天 ID：${chatId}`);
  const isGroup = chatId < 0;
  if (isGroup && userId != null) throw new Error("群共享订阅所有者必须为空");
  if (!isGroup && chatId !== userId) throw new Error("个人订阅的 chat_id 必须等于用户 ID");
  const existing = findActive(db, { chatId, kind, target, mall });
  if (existing) return { id: existing.id, existed: true };
  const now = Date.now();
  db.prepare(
    `INSERT INTO subscriptions (user_id, chat_id, kind, target, mall, name, enabled, created_at, updated_at, first_due_at, deal_baseline_pending, keywords, exclude_keywords)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
  ).run(userId ?? null, chatId, kind, target, mall, name, now, now, firstDueAt, dealBaselinePending, keywords ?? "", excludeKeywords ?? "");
  const id = db.prepare("SELECT last_insert_rowid() AS id").get().id;
  return { id, existed: false };
}

function findActive(db, { chatId, kind, target, mall = "" }) {
  return db.prepare(
    `SELECT id, user_id, chat_id, kind, target, mall, name, enabled, created_at, first_due_at, rss_baseline_at, deal_baseline_pending
     FROM subscriptions WHERE chat_id = ? AND kind = ? AND target = ? AND mall = ? AND cancelled_at IS NULL`,
  ).get(chatId, kind, target, mall);
}

// 列出当前用户（或群共享）某类型的有效订阅
export function listSubscriptions(db, { chatId, kind }) {
  return db.prepare(
    `SELECT id, user_id, chat_id, kind, target, mall, name, enabled, created_at, first_due_at, rss_baseline_at, deal_baseline_pending, keywords, exclude_keywords
     FROM subscriptions WHERE chat_id = ? AND kind = ? AND cancelled_at IS NULL ORDER BY id`,
  ).all(chatId, kind);
}
export function getSubscription(db, id) {
  return db.prepare(
    `SELECT id, user_id, chat_id, kind, target, mall, name, enabled, created_at, updated_at, cancelled_at, first_due_at, rss_baseline_at, deal_baseline_pending, keywords, exclude_keywords
     FROM subscriptions WHERE id = ? AND cancelled_at IS NULL`,
  ).get(id);
}

// 按稳定 ID + 所有者上下文取消（软删除）。
// 个人：ownerUserId 必须匹配 user_id 且 chat_id === user_id。
// 群共享：ownerUserId=null 且传入的 chatId 必须等于记录 chat_id（调用方需先核实管理员身份）。
export function cancelSubscription(db, id, { ownerUserId = null, chatId = null } = {}) {
  const row = getSubscription(db, id);
  if (!row) return null;
  if (ownerUserId === null) {
    if (!chatId || row.chat_id !== chatId || row.user_id !== null) return null;
  } else {
    if (row.user_id !== ownerUserId || row.chat_id !== ownerUserId) return null;
  }
  const now = Date.now();
  db.exec("BEGIN");
  try {
    db.prepare("UPDATE subscriptions SET enabled = 0, cancelled_at = ?, updated_at = ? WHERE id = ? AND cancelled_at IS NULL").run(now, now, id);
    db.prepare("UPDATE deliveries SET status = 'cancelled', updated_at = ? WHERE subscription_id = ? AND status IN ('pending','retry')").run(now, id);
    db.prepare("UPDATE deliveries SET digest_payload=NULL WHERE subscription_id=? AND digest_payload IS NOT NULL").run(id);
    db.exec("COMMIT");
    return row;
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  }
}

// 暂停/恢复（软暂停：待发任务转为 cancelled，历史保留）
export function setEnabled(db, id, enabled) {
  const row = db.prepare("SELECT * FROM subscriptions WHERE id = ? AND cancelled_at IS NULL").get(id);
  if (!row) return null;
  const now = Date.now();
  db.exec("BEGIN");
  try {
    db.prepare("UPDATE subscriptions SET enabled = ?, updated_at = ? WHERE id = ?").run(enabled ? 1 : 0, now, id);
    if (!enabled) db.prepare("UPDATE deliveries SET status = 'cancelled', digest_payload = NULL, updated_at = ? WHERE subscription_id = ? AND status IN ('pending','retry')").run(now, id);
    db.exec("COMMIT");
  } catch(e) {
    db.exec("ROLLBACK");
    throw e;
  }
  return row;
}
