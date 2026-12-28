// hotstore.mjs —— 热榜快照 SQLite 持久化：抓取成功落库，接口失败时取库内最近快照兜底
import { bjDateString } from "./lib.mjs";

const SNAPSHOT_MAX_AGE_H = 24; // 兜底快照最长可用 24 小时
const KEEP_DAYS = 7;           // 每平台只保留最近 7 天快照

function bjDay(ts = Date.now()) {
  return bjDateString(new Date(ts)).slice(0, 10); // YYYY-MM-DD（北京时间）
}

// 抓取成功后调用：按平台存当天最新一份（覆盖当天旧份），顺带清理过期天
export function saveHotSnapshot(db, platform, items, now = Date.now()) {
  if (!Array.isArray(items) || !items.length) return false;
  db.exec("BEGIN");
  try {
    db.prepare(
      `INSERT INTO hot_snapshots (platform, day, items, item_count, fetched_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(platform) DO UPDATE SET day=excluded.day, items=excluded.items,
         item_count=excluded.item_count, fetched_at=excluded.fetched_at`
    ).run(platform, bjDay(now), JSON.stringify(items), items.length, now);
    const cutoff = now - KEEP_DAYS * 24 * 3600_000;
    db.prepare("DELETE FROM hot_snapshots WHERE fetched_at < ?").run(cutoff);
    db.exec("COMMIT");
    return true;
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    console.error("[热榜快照保存失败]", e?.message ?? e);
    return false;
  }
}

// 接口失败时兜底：返回该平台最近一份快照（<=24h），无则 null
export function getHotSnapshot(db, platform, now = Date.now()) {
  const row = db.prepare("SELECT day, items, fetched_at FROM hot_snapshots WHERE platform = ?").get(platform);
  if (!row) return null;
  if (now - row.fetched_at > SNAPSHOT_MAX_AGE_H * 3600_000) return null;
  let items;
  try { items = JSON.parse(row.items); } catch { return null; }
  if (!Array.isArray(items) || !items.length) return null;
  return { platform, items, fetchedAt: row.fetched_at, day: row.day, count: items.length };
}

export function __clearHotSnapshots(db) {
  db.exec("DELETE FROM hot_snapshots");
}
