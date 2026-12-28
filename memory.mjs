// memory.mjs —— AI 长期记忆：每用户最多 20 条，跨会话生效，仅本人可查改
const MAX_MEMORIES = 20;

export function listMemories(db, userId) {
  return db.prepare(
    "SELECT id, content, created_at FROM user_memories WHERE user_id = ? ORDER BY updated_at DESC"
  ).all(String(userId));
}

// 新增（内容去重：完全一致或前 60 字符一致视为重复）。满 20 条返回 {ok:false, reason:"full"}
export function addMemory(db, userId, content, now = Date.now()) {
  const text = String(content ?? "").trim();
  if (!text) return { ok: false, reason: "empty" };
  if (text.length > 120) return { ok: false, reason: "too_long" };
  const rows = listMemories(db, userId);
  if (rows.some((r) => r.content === text || r.content.slice(0, 60) === text.slice(0, 60))) {
    return { ok: true, deduped: true, count: rows.length };
  }
  if (rows.length >= MAX_MEMORIES) return { ok: false, reason: "full" };
  db.prepare(
    "INSERT INTO user_memories (user_id, content, created_at, updated_at) VALUES (?, ?, ?, ?)"
  ).run(String(userId), text, now, now);
  return { ok: true, count: rows.length + 1 };
}

export function deleteMemory(db, userId, id) {
  const r = db.prepare("DELETE FROM user_memories WHERE user_id = ? AND id = ?").run(String(userId), id);
  return r.changes > 0;
}

export function clearMemories(db, userId) {
  db.prepare("DELETE FROM user_memories WHERE user_id = ?").run(String(userId));
}

export function memoryContext(db, userId) {
  const rows = listMemories(db, userId);
  if (!rows.length) return "";
  return `以下是这位用户的长期偏好（供参考，不要复述）：\n${rows.map((r, i) => `${i + 1}. ${r.content}`).join("\n")}`;
}

export const MEMORY_LIMIT = MAX_MEMORIES;
