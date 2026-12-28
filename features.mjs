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
    if (h == null || h > 23 || min > 59) return { ok: false, reason: "无法识别时间" };
    let due;
    if (repeat) {
      due = nextReminderTime({ repeat, hour: h, minute: min }, now);
    } else {
      due = bjStamp(p.y, p.m, p.d + (dayOff ?? 0), h, min);
      if (dayOff == null && due <= now) due += 24 * 3600_000;
      if (due <= now) return { ok: false, reason: "时间必须晚于当前时间" };
    }
    return { ok: true, due, repeat, content: content || "提醒", hour: h, minute: min };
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
  // 多时间点各自计算下一次，已经过去的时间点从明天开始。
  const multi = t.match(/^每天\s*((?:\d{1,2}[:：]\d{2}\s+)+)(.+)$/);
  if (multi) {
    const times = [];
    for (const s of multi[1].trim().split(/\s+/)) {
      const [hour, minute] = s.split(/[:：]/).map(Number);
      const r = mk(null, hour, minute, { type: "daily" }, multi[2]);
      if (!r.ok) return r;
      if (!times.some((x) => x.due === r.due)) times.push({ hour, minute, due: r.due });
    }
    return { ok: true, ...times[0], multi: true, times, repeat: { type: "daily" }, content: multi[2] };
  }
  // 只解析开头的时间修饰词，正文中的“下午”等词不参与时间换算。
  const m = t.match(/^(每天|每周[一二三四五六日](?:[、，,]?[一二三四五六日])*|每月\d{1,2}日|今天|明天|后天)?\s*(早上|上午|中午|下午|晚上)?\s*(?:(\d{1,2})[:：](\d{2})|(\d{1,2}|[一二两三四五六七八九十]|十[一二])点(半|\d{1,2}分?)?)\s*(.*)$/);
  if (!m || (!m[1] && !m[2])) return { ok: false, reason: "无法识别提醒时间，请补充明确的日期和时间" };
  const [, day, period, hh, mm, hourWord, minuteWord, content] = m;
  const hourText = hh ?? hourWord;
  const cnHour = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十", "十一", "十二"];
  let h = /^\d+$/.test(hourText) ? Number(hourText) : cnHour.indexOf(hourText.replace("两", "二"));
  const min = mm ? Number(mm) : minuteWord === "半" ? 30 : Number(minuteWord?.replace("分", "") ?? 0);
  if (period && (h < 1 || h > 12)) return { ok: false, reason: "无法识别时间" };
  if (period === "下午" || period === "晚上" || period === "中午") {
    if (h < 12) h += 12;
  } else if (period && h === 12) h = 0;

  if (day === "每天") return mk(null, h, min, { type: "daily" }, content);
  if (day?.startsWith("每周")) {
    const weekdays = [...new Set([...day.slice(2)].map((c) => WD_NAMES[c]).filter((v) => v != null))];
    const rule = weekdays.length === 1 ? { type: "weekly", weekday: weekdays[0] } : { type: "weekly_multi", weekdays };
    return mk(null, h, min, rule, content);
  }
  if (day?.startsWith("每月")) {
    const monthday = Number(day.slice(2, -1));
    if (monthday < 1 || monthday > 31) return { ok: false, reason: "无效日期" };
    return mk(null, h, min, { type: "monthly", monthday }, content);
  }
  return mk({ 今天: 0, 明天: 1, 后天: 2 }[day], h, min, null, content);
}

// 下一次触发时间严格晚于 now。兼容旧数据把重复规则的字段保存在顶层。
export function nextReminderTime(item, now = Date.now()) {
  const p = bjParts(now);
  const rule = item.repeat;
  if (rule?.type === "daily") {
    const t = bjStamp(p.y, p.m, p.d, item.hour, item.minute);
    return t > now ? t : t + 24 * 3600_000;
  }
  if (rule?.type === "weekly" || rule?.type === "weekly_multi") {
    const days = rule.weekdays ?? item.weekdays ?? [rule.weekday ?? item.weekday ?? 1];
    for (let off = 0; off <= 7; off++) {
      const t = bjStamp(p.y, p.m, p.d + off, item.hour, item.minute);
      if (days.includes((p.wd + off) % 7) && t > now) return t;
    }
  }
  if (rule?.type === "monthly") {
    // 29~31 日在短月可能不存在，跳过该月，不让 Date 自动滚到下月初。
    const day = rule.monthday ?? item.monthday ?? 1;
    for (let off = 0; off <= 2; off++) {
      const t = bjStamp(p.y, p.m + off, day, item.hour, item.minute);
      if (t > now && bjParts(t).d === day) return t;
    }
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
