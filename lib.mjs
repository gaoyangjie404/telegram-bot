// lib.mjs —— 纯逻辑工具函数（不含 Telegram/网络副作用，便于单元测试）
import fs from "node:fs";
import net from "node:net";
import dns from "node:dns";

// ---------- 日志脱敏 ----------
export function maskSecret(text, secrets = []) {
  let t = String(text ?? "");
  for (const s of secrets) {
    if (s) t = t.split(String(s)).join("***");
  }
  t = t.replace(/bot\d+:[\w-]+/g, "bot***:***"); // bot token in URL
  t = t.replace(/([?&]key=)[^&\s"']+/g, "$1***"); // ?key=... (Gemini)
  t = t.replace(/(https?:\/\/)[^\s/"']+:[^\s/"']+@/g, "$1***:***@"); // userinfo
  return t.slice(0, 600);
}

// ---------- 原子化 JSON 存储 ----------
export function loadJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return fallback;
    // 损坏：保留原文件不覆盖，留一份 .corrupt 供人工恢复，并返回 fallback
    try {
      fs.copyFileSync(file, `${file}.corrupt-${Date.now()}`);
    } catch { /* ignore */ }
    console.warn(`JSON 文件损坏，已保留原文件并启用默认值：${file}`);
    return fallback;
  }
}

export function saveJsonFile(file, obj) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.mkdirSync(file.split("/").slice(0, -1).join("/") || ".", { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file); // 同目录原子替换
}

// ---------- 长文本分段（Telegram 上限 4096 字符） ----------
export function chunkText(text, max = 3800) {
  const s = String(text ?? "");
  if (s.length <= max) return [s];
  const out = [];
  let rest = s;
  while (rest.length > max) {
    // 优先按换行切，避免截断半行
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max * 0.5) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  if (rest) out.push(rest);
  return out;
}

// ---------- RSS / Atom 解析 ----------
function firstTag(block, tag) {
  const re = new RegExp(
    `<${tag}(?:\\s[^>]*)?>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?<\\/${tag}>`,
    "i",
  );
  const m = block.match(re);
  return m ? m[1].trim() : "";
}
export function firstTagExport(block, tag) {
  return firstTag(block, tag);
}
export function parseFeed(xml) {
  const blocks = [...xml.matchAll(/<(item|entry)[\s\S]*?<\/\1>/gi)].map((m) => m[0]);
  const entries = [];
  for (const b of blocks) {
    const title = firstTag(b, "title");
    // Atom 用 <link href="...">，RSS 用 <link>text</link>
    const href = b.match(/<link\s[^>]*href=['"]([^'"]+)['"]/i)?.[1];
    const link = href ?? firstTag(b, "link");
    const guid = firstTag(b, "guid") || firstTag(b, "id") || link;
    if (link || guid) entries.push({ title, link, guid: guid || link });
  }
  return entries;
}

// ---------- SSRF 防护：仅允许公网 http/https ----------
export function isPublicIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    if (a === 0 || a === 10 || a === 127) return false; // 本机/内网/环回
    if (a === 169 && b === 254) return false; // 链路本地
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
    if (a >= 224) return false; // 组播/保留
    return true;
  }
  if (net.isIPv6(ip)) {
    const low = ip.toLowerCase();
    if (low === "::" || low === "::1") return false;
    if (low.startsWith("fe8") || low.startsWith("fe9") || low.startsWith("fea") || low.startsWith("feb")) return false; // 链路本地
    if (/^f[cd]/.test(low)) return false; // ULA（fc00::/7）
    if (low.startsWith("ff")) return false; // 组播
    const v4 = low.match(/::ffff:(\d+\.\d+\.\d+\.\d+)/);
    if (v4) return isPublicIp(v4[1]); // IPv4-mapped
    return true;
  }
  return false;
}

// lookup 可注入用于测试；返回校验后的 URL 字符串，不通过则抛错
export async function assertPublicUrl(rawUrl, { lookup = (h) => dns.promises.lookup(h, { all: true }) } = {}) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error("RSS 地址格式无效");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error("RSS 只支持 http/https 地址");
  }
  const host = u.hostname.startsWith("[") ? u.hostname.slice(1, -1) : u.hostname;
  // 字面量 IP 直接校验；域名解析后校验全部地址
  if (net.isIP(host)) {
    if (!isPublicIp(host)) throw new Error("拒绝非公网地址");
  } else {
    if (/^localhost$/i.test(host) || host.endsWith(".local") || host.endsWith(".internal")) {
      throw new Error("拒绝非公网地址");
    }
    let addrs;
    try {
      addrs = await lookup(host);
    } catch {
      throw new Error("RSS 地址域名解析失败");
    }
    if (!addrs?.length || !addrs.every((a) => isPublicIp(a.address))) {
      throw new Error("拒绝解析到非公网地址的域名");
    }
  }
  return u.toString();
}

// ---------- 好价去重（持久化 + TTL 淘汰） ----------
const DEAL_SEEN_TTL = 7 * 24 * 3600_000;
const DEAL_SEEN_CAP = 2000;
export function dealSeenPrune(map, now = Date.now()) {
  const out = {};
  for (const [k, ts] of Object.entries(map)) {
    if (now - ts < DEAL_SEEN_TTL) out[k] = ts;
  }
  const entries = Object.entries(out).sort((a, b) => a[1] - b[1]);
  while (entries.length > DEAL_SEEN_CAP) entries.shift();
  return Object.fromEntries(entries);
}
export function dealKey(chatId, item) {
  return `${chatId}:${item?.article_id || item?.article_url || ""}`;
}

// ---------- 天气推送判定 ----------
// 北京时间日期字符串（用 UTC 时钟换算）
export function bjDateString(now = new Date()) {
  const bj = new Date(now.getTime() + 8 * 3600_000);
  return bj.toISOString().slice(0, 10);
}
// 当天北京时间 08:00 对应的 UTC 时间戳
export function bjEightStamp(now = new Date()) {
  const bj = new Date(now.getTime() + 8 * 3600_000);
  return (
    Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate(), 8, 0, 0) -
    8 * 3600_000
  );
}
// 该城市今天是否应推送：当天 08:00 之后新增的订阅从次日开始
export function shouldPushCity(addedAt, now = new Date()) {
  return !addedAt || addedAt <= bjEightStamp(now);
}

// ---------- AI 历史（成功才保存完整问答） ----------
export function applyAiHistory(history, userMsg, answer) {
  const next = [...history, { role: "user", content: userMsg }];
  if (answer === null || answer === undefined) return next; // 失败：保留旧历史（已含失败前不入库的 user，由调用方决定不入盘）
  next.push({ role: "assistant", content: answer });
  while (next.length > 20) next.shift();
  return next;
}
