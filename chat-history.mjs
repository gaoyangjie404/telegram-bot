// chat-history.mjs —— 私聊聊天归档（默认关闭，仅本人可读）
// 设计：chat_history_settings 一行一用户（无行=关闭）；chat_messages 一行一轮对话。
// 所有查询强制 user_id 过滤 + 有效期过滤；分页用 (message_at, id) 组合游标。

const DAY = 24 * 3600 * 1000;
export const RETENTION_DAYS = 90;
const PAGE_SIZE = 5;
const BODY_BUDGET = 3500;

// ---------- 设置 ----------
export function getSettings(db, userId) {
  return db.prepare("SELECT * FROM chat_history_settings WHERE user_id = ?").get(userId) ?? null;
}
function ensureSettings(db, userId, now = Date.now()) {
  db.prepare(
    "INSERT OR IGNORE INTO chat_history_settings (user_id, enabled, revision, updated_at) VALUES (?, 0, 0, ?)"
  ).run(userId, now);
  return getSettings(db, userId);
}
export function isEnabled(db, userId) {
  const s = getSettings(db, userId);
  return !!(s && s.enabled);
}
export function setEnabled(db, userId, enabled, now = Date.now()) {
  db.exec("BEGIN");
  try {
    const s = ensureSettings(db, userId, now);
    db.prepare(
      "UPDATE chat_history_settings SET enabled = ?, revision = revision + 1, updated_at = ? WHERE user_id = ?"
    ).run(enabled ? 1 : 0, now, userId);
    db.exec("COMMIT");
    return { ok: true, wasEnabled: !!s.enabled, revision: s.revision + 1 };
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  }
}
// 清空：删除归档与 AI 上下文交给调用方；这里保留设置与 legacy_handled_at，仅递增 revision 让旧令牌失效
export function bumpRevision(db, userId, now = Date.now()) {
  ensureSettings(db, userId, now);
  db.prepare("UPDATE chat_history_settings SET revision = revision + 1, updated_at = ? WHERE user_id = ?").run(now, userId);
}
export function markLegacyHandled(db, userId, now = Date.now()) {
  ensureSettings(db, userId, now);
  db.prepare(
    "UPDATE chat_history_settings SET legacy_handled_at = COALESCE(legacy_handled_at, ?), revision = revision + 1, updated_at = ? WHERE user_id = ?"
  ).run(now, now, userId);
}

// ---------- 归档写入 ----------
// 仅在 enabled=1 且 revision 未变时写入；重复消息（user_id, input_msg_id）幂等跳过。
// 返回 { saved: bool, reason: 'off'|'conflict'|'dup'|'saved' }
export function appendTurn(db, userId, { source, inputMsgId, inputText, replyText, messageAt }, opts = {}) {
  const now = Date.now();
  const s = ensureSettings(db, userId, now);
  if (!s.enabled) return { saved: false, reason: "off" };
  if (opts.expectRevision != null && s.revision !== opts.expectRevision) return { saved: false, reason: "conflict" };
  if (!inputText && !replyText) return { saved: false, reason: "empty" };
  try {
    const r = db.prepare(
      `INSERT OR IGNORE INTO chat_messages
       (user_id, chat_id, source, input_msg_id, input_text, reply_text, message_at, stored_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(userId, userId, source, inputMsgId ?? null,
      String(inputText ?? ""), String(replyText ?? ""), messageAt ?? null, now);
    return { saved: r.changes > 0, reason: r.changes > 0 ? "saved" : "dup" };
  } catch (e) {
    if (/UNIQUE constraint failed/.test(String(e.message))) return { saved: false, reason: "dup" };
    throw e;
  }
}

// ---------- 过期清理 ----------
export function purgeExpired(db, now = Date.now()) {
  const cutoff = now - RETENTION_DAYS * DAY;
  return db.prepare("DELETE FROM chat_messages WHERE stored_at < ?").run(cutoff).changes;
}
function validCond() {
  return `(stored_at >= ${Date.now() - RETENTION_DAYS * DAY})`;
}

// ---------- 分页与搜索 ----------
// cursor: { upperId, after } —— after = { at, id }（该游标之前的数据），首页 after=null
export function listTurns(db, userId, { cursor = null, search = null, limit = PAGE_SIZE } = {}) {
  const valid = validCond();
  const params = [userId];
  let where = `user_id = ? AND ${valid}`;
  if (search != null && search !== "") {
    where += " AND (instr(input_text, ?) > 0 OR instr(reply_text, ?) > 0)";
    params.push(search, search);
  }
  if (!cursor?.upperId) {
    const top = db.prepare(
      `SELECT MAX(id) AS m FROM chat_messages WHERE user_id = ? AND ${valid}${search != null && search !== "" ? " AND (instr(input_text, ?) > 0 OR instr(reply_text, ?) > 0)" : ""}`
    );
    const args = search != null && search !== "" ? [userId, search, search] : [userId];
    const upper = top.get(...args).m;
    if (!upper) return { items: [], hasMore: false, upperId: null, cursor };
    cursor = { upperId: upper, after: null };
  }
  if (cursor.after) {
    where += " AND (COALESCE(message_at, -1) < ? OR (COALESCE(message_at, -1) = ? AND id < ?))";
    params.push(cursor.after.at, cursor.after.at, cursor.after.id);
  }
  where += " AND id <= ?";
  params.push(cursor.upperId);
  const rows = db.prepare(
    `SELECT * FROM chat_messages WHERE ${where}
     ORDER BY COALESCE(message_at, -1) DESC, id DESC LIMIT ?`
  ).all(...params, limit + 1);
  const hasMore = rows.length > limit;
  const items = rows.slice(0, limit).map((r) => ({ ...r, summary: makeSummary(r) }));
  const nextAfter = hasMore
    ? { at: rows[limit - 1].message_at == null ? -1 : rows[limit - 1].message_at, id: rows[limit - 1].id }
    : null;
  return { items, hasMore, upperId: cursor.upperId, cursor: { upperId: cursor.upperId, after: nextAfter } };
}
// 反向翻页：取出 at/id 游标之后（更新）的 limit 条，再倒序还原
export function listTurnsBefore(db, userId, { before, search = null, limit = PAGE_SIZE } = {}) {
  const valid = validCond();
  const params = [userId];
  let where = `user_id = ? AND ${valid}`;
  if (search != null && search !== "") { where += " AND (instr(input_text, ?) > 0 OR instr(reply_text, ?) > 0)"; params.push(search, search); }
  where += " AND (COALESCE(message_at, -1) > ? OR (COALESCE(message_at, -1) = ? AND id > ?))";
  params.push(before.at, before.at, before.id);
  const rows = db.prepare(
    `SELECT * FROM chat_messages WHERE ${where} ORDER BY COALESCE(message_at, -1) ASC, id ASC LIMIT ?`
  ).all(...params, limit);
  const items = rows.reverse().map((r) => ({ ...r, summary: makeSummary(r) }));
  return { items, hasMore: items.length === limit, before };
}
export function getTurn(db, userId, id) {
  return db.prepare(`SELECT * FROM chat_messages WHERE user_id = ? AND id = ? AND ${validCond()}`).get(userId, id) ?? null;
}

function truncFor(s, max) {
  if (s.length <= max) return s;
  return s.slice(0, max) + "…";
}
function makeSummary(r) {
  const src = SOURCE_NAMES[r.source] ?? "消息";
  const when = r.message_at
    ? new Date(r.message_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit" })
    : "旧记录 · 时间未知";
  return {
    id: r.id, when, source: src,
    input: truncFor(r.input_text, 120) || (r.source === "photo" ? "图片" : "（仅回答）"),
    reply: truncFor(r.reply_text, 220) || (r.reply_text === "" ? "（仅提问）" : ""),
    long: r.input_text.length > 120 || r.reply_text.length > 220 ||
      r.input_text.length + r.reply_text.length > BODY_BUDGET / 2,
  };
}
export const SOURCE_NAMES = {
  text: "文字", echo: "文字", ask: "提问", article_ask: "文章追问",
  voice: "语音", audio: "音频", video_note: "视频", photo: "图片", legacy: "旧记录",
};

// ---------- 旧记录导入 ----------
// history: aiState["uid:uid"]（优先）或 aiState["uid"] 数组 [{role, content}]
// 返回 { imported, unpaired, skipped, items }
export function importLegacy(db, userId, history, now = Date.now()) {
  const s = ensureSettings(db, userId, now);
  if (s.legacy_handled_at) return { ok: false, reason: "handled" };
  const pairs = pairLegacy(history);
  db.exec("BEGIN");
  try {
    let imported = 0;
    for (const p of pairs) {
      if (p.skip) continue;
      db.prepare(
        `INSERT INTO chat_messages (user_id, chat_id, source, input_msg_id, input_text, reply_text, message_at, stored_at)
         VALUES (?, ?, 'legacy', NULL, ?, ?, NULL, ?)`
      ).run(userId, userId, p.input, p.reply, now);
      imported++;
    }
    db.prepare(
      "UPDATE chat_history_settings SET legacy_handled_at = ?, revision = revision + 1, updated_at = ? WHERE user_id = ?"
    ).run(now, now, userId);
    db.exec("COMMIT");
    return { ok: true, imported, unpaired: pairs.filter((p) => p.unpaired && !p.skip).length, skipped: pairs.filter((p) => p.skip).length };
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  }
}
// 相邻 user/assistant 配对；非法/空内容跳过并统计
export function pairLegacy(history) {
  const pairs = [];
  let pending = null;
  for (const it of Array.isArray(history) ? history : []) {
    const role = it?.role, text = typeof it?.content === "string" ? it.content.trim() : "";
    if (role === "user") {
      if (pending) pairs.push({ input: pending, reply: "", unpaired: true });
      pending = text || null;
    } else if (role === "assistant") {
      if (pending != null) {
        pairs.push({ input: pending, reply: text, duplicate: false });
        pending = null;
      } else if (text) {
        pairs.push({ input: "", reply: text, unpaired: true });
      }
    } else if (text) {
      if (pending) { pairs.push({ input: pending, reply: "", unpaired: true }); pending = null; } // 非法项打断相邻配对
      pairs.push({ skip: true });
    }
  }
  if (pending) pairs.push({ input: pending, reply: "", unpaired: true });
  return pairs;
}

// ---------- 清空 ----------
export function clearHistory(db, userId, now = Date.now()) {
  db.exec("BEGIN");
  try {
    ensureSettings(db, userId, now);
    const n = db.prepare("DELETE FROM chat_messages WHERE user_id = ?").run(userId).changes;
    db.prepare("UPDATE chat_history_settings SET revision = revision + 1, updated_at = ? WHERE user_id = ?").run(now, userId);
    db.exec("COMMIT");
    return n;
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  }
}
export { PAGE_SIZE };
