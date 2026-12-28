// extras.mjs —— 批量新增功能的纯逻辑（汇率/GH/网页监控/番茄钟/翻译/语音识别辅助）
import { parseReminderText, bjParts } from "./features.mjs";

// ---------- 汇率/币价 ----------
// 规则：{ base, quote, dir: "below"|"above", target, lastAlert: "YYYY-MM-DD" }
export function fxLabel(r) {
  return `${r.base}${r.quote ? "/" + r.quote : ""} → ${r.dir === "above" ? "高于" : "低于"} ${r.target}`;
}
export function fxShouldAlert(r, price, today) {
  const hit = r.dir === "above" ? price >= r.target : price <= r.target;
  return hit && r.lastAlert !== today;
}
// 判断币种类型：加密币走币安（对 USDT），法币走 frankfurter
export function fxIsCrypto(base) {
  return /^(BTC|ETH|SOL|BNB|DOGE|XRP|ADA|AVAX|DOT|TON)$/i.test(base);
}
export function fxPairId(r) {
  return fxIsCrypto(r.base) ? `${r.base.toUpperCase()}USDT` : null;
}

// ---------- GitHub 版本监听 ----------
export function parseGhRepo(arg) {
  const m = String(arg ?? "").trim().match(/^(?:https?:\/\/github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
  return m ? { owner: m[1], repo: m[2] } : null;
}
export function ghLatestOf(rel, tags) {
  // 优先 release.tag_name，无 release 用 tags[0]
  if (rel && rel.tag_name) return { tag: rel.tag_name, url: rel.html_url || null, name: rel.name || rel.tag_name };
  if (Array.isArray(tags) && tags.length) {
    const t = tags[0];
    return { tag: t.name, url: `https://github.com/`, name: t.name };
  }
  return null;
}

// ---------- 网页变化监控 ----------
// item: { url, keyword, lastHash }
export function watchSegment(text, keyword, radius = 200) {
  const t = String(text ?? "");
  if (!keyword) return t.slice(0, 400);
  const idx = t.indexOf(keyword);
  if (idx < 0) return null; // 关键词消失视为异常，不比较
  const s = Math.max(0, idx - radius);
  return t.slice(s, idx + keyword.length + radius);
}
export function watchChanged(item, body) {
  const seg = watchSegment(body, item.keyword);
  if (seg == null) return { changed: false, seg: null };
  let hash = 0;
  for (let i = 0; i < seg.length; i++) hash = (hash * 31 + seg.charCodeAt(i)) | 0;
  const prev = item.lastHash;
  item.lastHash = hash;
  return { changed: prev != null && prev !== hash, seg };
}

// ---------- 番茄钟 ----------
export const POMO_WORK_DEFAULT = 25;
export const POMO_BREAK = 5;
export const POMO_LONG_BREAK_EVERY = 4;
export function pomoPlan(workMin, round) {
  const isLong = round % POMO_LONG_BREAK_EVERY === 0;
  return { workMin, breakMin: isLong ? 15 : POMO_BREAK, long: isLong };
}

// ---------- 语音快捷指令 ----------
// 从语音转写文本识别意图：提醒 / 待办；识别不出返回 { type: "none", text }
export function parseVoiceIntent(text, now = Date.now()) {
  const t = String(text ?? "").trim().replace(/^(请|帮我)?(设置?一?个?|添加?一?个?)?(提醒我?|待办|任务)/, "").trim();
  if (!t) return { type: "none", text: String(text ?? "").trim() };
  const cleaned = t.replace(/提醒我|^(记得|记录一?下?)/, "").trim();
  const parsed = parseReminderText(cleaned, now);
  if (parsed.ok) {
    if (parsed.multi) {
      return { type: "reminders", content: parsed.content, times: parsed.times, repeat: parsed.repeat };
    }
    return { type: "reminder", content: parsed.content, due: parsed.due, repeat: parsed.repeat ?? null, hour: parsed.hour, minute: parsed.minute };
  }
  return { type: "todo", text: cleaned || t };
}

// ---------- 翻译 ----------
export const TR_LANGS = ["英语", "日语", "韩语", "法语", "德语", "西班牙语", "俄语", "中文", "粤语"];
export function trLangOf(arg) {
  const a = String(arg ?? "").trim();
  if (!a) return null;
  const hit = TR_LANGS.find((l) => a.includes(l) || l.toLowerCase() === a.toLowerCase());
  return hit ?? null;
}

// ---------- 文件云盘 ----------
export const FILE_MAX_BYTES = 20 * 1024 * 1024;
export const FILE_QUOTA = 500 * 1024 * 1024;
export function fmtBytes(n) {
  if (n >= 1024 * 1024 * 1024) return `${(n / 1024 / 1024 / 1024).toFixed(1)}GB`;
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${n}B`;
}
export function fileQuotaOf(registry, uid) {
  const items = registry[String(uid)] ?? [];
  return items.reduce((a, f) => a + (f.size || 0), 0);
}
export function fileCanSave(registry, uid, size) {
  if (size > FILE_MAX_BYTES) return { ok: false, reason: `单文件最大 ${fmtBytes(FILE_MAX_BYTES)}` };
  const used = fileQuotaOf(registry, uid);
  if (used + size > FILE_QUOTA) return { ok: false, reason: `个人配额 ${fmtBytes(FILE_QUOTA)} 已用 ${fmtBytes(used)}` };
  return { ok: true };
}

// ---------- 随手存 ----------
export function savedMatch(item, kw) {
  if (!kw) return true;
  const k = kw.toLowerCase();
  return (item.text || "").toLowerCase().includes(k) || (item.title || "").toLowerCase().includes(k);
}

// ---------- 晨报今日提醒 ----------
export function todaysReminders(items, now = Date.now()) {
  const today = bjParts(now).date; // YYYY-MM-DD
  const start = Date.parse(`${today}T00:00:00+08:00`);
  const out = [];
  for (const r of items) {
    if (r.done || !Number.isFinite(r.nextAt) || r.nextAt < start || r.nextAt >= start + 86400_000) continue;
    const hm = new Date(r.nextAt).toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false, hour: "2-digit", minute: "2-digit" });
    out.push({ id: r.id, at: hm, text: r.text });
  }
  out.sort((a, b) => a.at.localeCompare(b.at));
  return out;
}
