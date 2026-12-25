// features.mjs —— 七项新功能的纯逻辑（无 Telegram/网络副作用，可单测）
// 时间：北京时间解释；持久化用 UTC 时间戳；日期字符串 YYYY-MM-DD
const BJ = 8 * 3600_000;

export function bjParts(now = Date.now()) {
  const d = new Date(now + BJ);
  return {
    y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(),
    h: d.getUTCHours(), min: d.getUTCMinutes(), wd: d.getUTCDay(), // wd: 0=周日
    date: d.toISOString().slice(0, 10),
  };
}
// 北京时间 y-m-d h:min → UTC 时间戳
export function bjStamp(y, m, d, h, min) {
  return Date.UTC(y, m - 1, d, h, min) - BJ;
}

// ---------- 1. 提醒：自然语言/绝对时间解析（确定性规则，禁止猜测） ----------
const WD_NAMES = { 日: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 };
export function parseReminderText(text, now = Date.now()) {
  const t = String(text ?? "").trim();
  const p = bjParts(now);
  const mk = (dayOff, h, min, repeat, content) => {
    if (!/^(每天|每周[一二三四五六日]|今天|明天|后天)/.test(t) && dayOff === null) {
      // 只有时间词：默认今天，已过则明天（文档标注的明确规则）
      dayOff = bjStamp(p.y, p.m, p.d, h, min) <= now ? 1 : 0;
    }
    const due = bjStamp(p.y, p.m, p.d + dayOff, h, min);
    if (due <= now && !repeat) return { ok: false, reason: "时间必须晚于当前时间" };
    return { ok: true, due, repeat: repeat ?? null, content, hour: h, minute: min };
  };
  // 绝对时间：YYYY-MM-DD HH:MM 内容
  const abs = t.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})\s+(.+)$/);
  if (abs) {
    const [, y, m, d, h, min, content] = abs;
    const due = bjStamp(+y, +m, +d, +h, +min);
    const chk = new Date(due + BJ);
    if (chk.getUTCDate() !== +d || chk.getUTCMonth() + 1 !== +m || +h > 23 || +min > 59)
      return { ok: false, reason: "无效日期或时间" };
    if (due <= now) return { ok: false, reason: "时间必须晚于当前时间" };
    return { ok: true, due, repeat: null, content };
  }
  // 重复：每天[早上|上午|中午|下午|晚上]H点[半]
  let m = t.match(/^(每天)\s*(?:早上|上午|中午|下午|晚上)?\s*(\d{1,2})点(半|30分?)?\s*(.*)$/);
  if (m) {
    const h = to24(m[2], wordOfDay(t));
    if (h === null) return { ok: false, reason: "无法识别时间" };
    return mk(null, h, m[3] ? 30 : 0, { type: "daily" }, m[4] || "提醒");
  }
  // 每周X [下午]H点
  m = t.match(/^每周([一二三四五六日])\s*(?:早上|上午|中午|下午|晚上)?\s*(\d{1,2})点(半|30分?)?\s*(.*)$/);
  if (m) {
    const h = to24(m[2], wordOfDay(t));
    if (h === null) return { ok: false, reason: "无法识别时间" };
    // 下一个周X（含今天若未过）
    const targetWd = WD_NAMES[m[1]];
    let off = (targetWd - p.wd + 7) % 7;
    if (off === 0 && bjStamp(p.y, p.m, p.d, h, 0) <= now) off = 7;
    return mk(off, h, 0, { type: "weekly", weekday: targetWd }, m[4] || "提醒");
  }
  // 今天/明天/后天 [早上|下午|晚上]H点[半] 内容
  m = t.match(/^(今天|明天|后天)\s*(?:早上|上午|中午|下午|晚上)?\s*(\d{1,2})点(半|30分?)?\s*(.+)$/);
  if (m) {
    const off = { 今天: 0, 明天: 1, 后天: 2 }[m[1]];
    const h = to24(m[2], wordOfDay(t));
    if (h === null) return { ok: false, reason: "无法识别时间" };
    return mk(off, h, m[3] ? 30 : 0, null, m[4]);
  }
  // 仅时间词：早上9点提醒我开会（无明确日期 → 今天/明天规则）
  m = t.match(/^(?:早上|上午|中午|下午|晚上)\s*(\d{1,2})点(半|30分?)?\s+(.+)$/);
  if (m) {
    const h = to24(m[1], wordOfDay(t));
    if (h === null) return { ok: false, reason: "无法识别时间" };
    return mk(null, h, m[2] ? 30 : 0, null, m[3]);
  }
  return { ok: false, reason: "无法识别提醒时间，请补充明确的日期和时间" };
}
function wordOfDay(t) {
  if (/晚上/.test(t)) return "晚上";
  if (/下午/.test(t)) return "下午";
  if (/中午/.test(t)) return "中午";
  return "早上";
}
function to24(hourStr, word) {
  const h = Number(hourStr);
  if (!Number.isInteger(h) || h < 1 || h > 12) return null;
  if (word === "下午" || word === "晚上") return h === 12 ? 12 : h + 12;
  return h === 12 ? 0 : h; // 中午12点→12? 统一：上午12点视为0点
}

// 下一次触发时间（UTC 时间戳）。item: {repeat, hour, minute, weekday, nextAt}
export function nextReminderTime(item, now = Date.now()) {
  const p = bjParts(now);
  if (item.repeat?.type === "daily") {
    let t = bjStamp(p.y, p.m, p.d, item.hour, item.minute);
    if (t <= now) t += 24 * 3600_000;
    return t;
  }
  if (item.repeat?.type === "weekly") {
    const wd = item.weekday ?? 1;
    for (let off = 0; off <= 7; off++) {
      const t = bjStamp(p.y, p.m, p.d + off, item.hour, item.minute);
      const wd2 = bjParts(t).wd;
      if (wd2 === wd && t > now) return t;
    }
    return now + 7 * 24 * 3600_000;
  }
  return item.nextAt ?? now;
}

// ---------- 4. 稍后读：链接提取与规范化 ----------
const TRACKING_PARAMS = /^(utm_|fbclid|gclid|spm|scm|share_token|share_source|ref$|ref_|from$)/i;
export function normalizeUrl(raw) {
  try {
    const u = new URL(raw);
    u.hash = "";
    const drop = [];
    for (const k of u.searchParams.keys()) if (TRACKING_PARAMS.test(k)) drop.push(k);
    drop.forEach((k) => u.searchParams.delete(k));
    u.hostname = u.hostname.toLowerCase();
    let s = u.toString();
    if (s.endsWith("?")) s = s.slice(0, -1);
    return s;
  } catch {
    return null;
  }
}
export function extractLinks(text) {
  const re = /https?:\/\/[^\s<>"')\]]+/g;
  const out = [];
  let m;
  while ((m = re.exec(String(text ?? "")))) {
    const n = normalizeUrl(m[0]);
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

// ---------- 5. AI 网页摘要：正文抽取 ----------
export function extractArticle(html) {
  const title =
    html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1] ??
    html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() ?? "";
  let body = String(html ?? "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<(nav|header|footer|form|aside|noscript)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
  const truncated = body.length > 12000;
  if (truncated) body = body.slice(0, 12000);
  if (body.length < 200) return { ok: false, reason: "正文过短或页面需要登录", title };
  return { ok: true, title: title.slice(0, 200), text: body, truncated };
}

// ---------- 6. 商品降价：边沿触发判定 ----------
// 返回 {notify, lastPrice}：价格从高于目标价变为达标时提醒；回升后重新触发；缺货/无效不提醒
export function priceTick({ price, target, lastPrice, outOfStock }) {
  if (outOfStock || price == null || !Number.isFinite(price) || !Number.isFinite(target) || target <= 0)
    return { notify: false, lastPrice: lastPrice ?? null };
  const reached = price <= target;
  const aboveBefore = lastPrice == null || lastPrice > target;
  return { notify: reached && aboveBefore, lastPrice: price };
}
// 金额校验：按最小单位（分）存，拒绝无效
export function parsePrice(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > 10_000_000) return null;
  return Math.round(n * 100);
}

// ---------- 7. 服务器状态：快照校验与渲染 ----------
const escHtml = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const dispWidth = (s) => [...String(s)].reduce((w, ch) => w + (ch.charCodeAt(0) > 0x2e7f ? 2 : 1), 0);
const padLabel = (label, width = 10) => label + " ".repeat(Math.max(1, width - dispWidth(label)));
export function renderStatus(snapshot, proc, now = Date.now()) {
  const lines = ["🖥️ 服务器状态", `${padLabel("北京时间")} ${bjParts(now).date} ${new Date(now + BJ).toISOString().slice(11, 19)}`];
  let host = null;
  if (snapshot && typeof snapshot === "object" && Number.isFinite(snapshot.ts)) {
    const age = now - snapshot.ts;
    if (age > 90_000) lines.push("", "⚠️ 宿主机数据不可用（采集已过期）");
    else host = snapshot;
  } else {
    lines.push("", "⚠️ 宿主机数据不可用（未配置采集）");
  }
  if (host) {
    const memUsed = host.memTotal - host.memAvail;
    const memPct = host.memTotal > 0 ? Math.round((memUsed / host.memTotal) * 100) : 0;
    lines.push(
      "",
      `▌宿主机（采集于 ${new Date(host.ts + BJ).toISOString().slice(11, 19)}）`,
      `${padLabel("CPU")} ${host.cpuPercent}%`,
      `${padLabel("负载1min")} ${host.load1}`,
      `${padLabel("内存")} ${fmtGiB(memUsed)} / ${fmtGiB(host.memTotal)}（${memPct}%）`,
      `${padLabel("根分区")} 可用 ${fmtGiB(host.rootAvail)} / ${fmtGiB(host.rootTotal)}`,
      `${padLabel("运行时间")} ${fmtUptime(host.uptimeSec)}`,
    );
  }
  lines.push("", "▌机器人进程", `${padLabel("运行时长")} ${fmtUptime(proc.uptimeSec)}`, `${padLabel("内存")} ${(proc.rssBytes / 1024 / 1024).toFixed(0)} MiB`);
  // Docker 容器（快照含 containers 时显示）
  const cs = Array.isArray(snapshot?.containers) ? snapshot.containers : [];
  if (cs.length) {
    lines.push("", "▌Docker 容器");
    for (const c of cs.slice(0, 20)) {
      if (!c || typeof c !== "object") continue;
      lines.push(`${padLabel(String(c.name ?? "").slice(0, 20), 14)} ${escHtml(c.status ?? "?")}`);
    }
  }
  return lines.join("\n");
}
function fmtGiB(bytes) {
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}
export function fmtUptime(sec) {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  return d > 0 ? `${d} 天 ${h} 小时` : `${h} 小时`;
}
// 采集快照结构校验
export function validateSnapshot(obj) {
  const need = ["ts", "cpuPercent", "load1", "memTotal", "memAvail", "rootTotal", "rootAvail", "uptimeSec"];
  return obj && typeof obj === "object" && need.every((k) => Number.isFinite(obj[k]));
}
