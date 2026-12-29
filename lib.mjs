// lib.mjs —— 纯逻辑工具函数（不含 Telegram/网络副作用，便于单元测试）
import fs from "node:fs";
import net from "node:net";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";

// ---------- 日志脱敏 ----------
export function maskSecret(text, secrets = []) {
  let t = String(text ?? "");
  for (const s of secrets) {
    if (s) t = t.split(String(s)).join("***");
  }
  t = t.replace(/bot\d+:[\w-]+/g, "bot***:***"); // bot token in URL
  t = t.replace(/([?&]key=)[^&\s"']+/g, "$1***"); // ?key=... (Gemini)
  t = t.replace(/((?:https?|socks\w*):\/\/)[^\s/"']+:[^\s/"']+@/gi, "$1***:***@"); // userinfo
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
    // 仅接受全局单播，排除本地地址、IPv4 映射和隧道地址。
    return /^[23][0-9a-f]{3}:/i.test(ip) && !/^(?:2002:|2001:0*:)/i.test(ip) && !ip.includes("%");
  }
  return false;
}

// lookup 可注入用于测试；返回校验后的 URL 字符串，不通过则抛错
async function publicTarget(rawUrl, lookup = (h) => dns.promises.lookup(h, { all: true })) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error("RSS 地址格式无效");
  }
  if (u.username || u.password) throw new Error("网址不能包含登录凭据");
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error("RSS 只支持 http/https 地址");
  }
  const host = u.hostname.startsWith("[") ? u.hostname.slice(1, -1) : u.hostname;
  // 字面量 IP 直接校验；域名解析后校验全部地址
  let addrs;
  if (net.isIP(host)) {
    if (!isPublicIp(host)) throw new Error("拒绝非公网地址");
    addrs = [{ address: host, family: net.isIP(host) }];
  } else {
    if (/^localhost$/i.test(host) || host.endsWith(".local") || host.endsWith(".internal")) {
      throw new Error("拒绝非公网地址");
    }
    try {
      addrs = await lookup(host);
    } catch {
      throw new Error("RSS 地址域名解析失败");
    }
    if (!addrs?.length || !addrs.every((a) => isPublicIp(a.address))) {
      throw new Error("拒绝解析到非公网地址的域名");
    }
  }
  return { u, addrs };
}

export async function assertPublicUrl(rawUrl, { lookup } = {}) {
  return (await publicTarget(rawUrl, lookup)).u.toString();
}

export async function readBounded(body, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of body ?? []) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error("响应过大");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

// 校验和连接使用同一批地址，保留原域名用于 Host 和 TLS。每次跳转单独校验。
export async function safeFetchText(url, timeoutMs = 15_000, { lookup, get, onResponse } = {}) {
  for (let hop = 0; hop <= 3; hop++) {
    const { u, addrs } = await publicTarget(url, lookup);
    const request = get ?? (u.protocol === "https:" ? https.get : http.get);
    const res = await new Promise((resolve, reject) => {
      request(u, {
        agent: false, signal: AbortSignal.timeout(timeoutMs),
        headers: { "User-Agent": "Mozilla/5.0", "Accept-Encoding": "identity" },
        lookup: (_, opts, cb) => {
          if (opts.all) cb(null, addrs);
          else cb(null, addrs[0].address, addrs[0].family);
        },
      }, resolve).on("error", reject);
    });
    onResponse?.(u,res);
    if (res.statusCode >= 300 && res.statusCode < 400) {
      res.destroy();
      if (!res.headers.location) throw new Error("重定向缺少目标");
      url = new URL(res.headers.location, u).href;
      continue;
    }
    if (res.statusCode !== 200) {
      res.destroy();
      throw new Error(`HTTP ${res.statusCode}`);
    }
    return (await readBounded(res, 5 * 1024 * 1024)).toString("utf8");
  }
  throw new Error("重定向次数过多");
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
