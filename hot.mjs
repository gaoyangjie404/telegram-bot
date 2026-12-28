// hot.mjs —— 多平台热榜：数据获取/缓存/分页/渲染（fetch 可注入，便于测试）
const BJ = 8 * 3600_000;

// 平台注册表：新增平台只需在这里登记
export const PLATFORMS = [
  { id: "weibo",    name: "微博热搜",  aliases: ["微博", "weibo"], fallback: "https://v3.alapi.cn/api/new/wbtop" },
  { id: "douyin",   name: "抖音热点",  aliases: ["抖音", "douyin"] },
  { id: "zhihu",    name: "知乎热榜",  aliases: ["知乎", "zhihu"] },
  { id: "rednote",  name: "小红书热点", aliases: ["小红书", "红书", "rednote", "xiaohongshu"] },
  { id: "baidu",    name: "百度热搜",  aliases: ["百度", "baidu"] },
  { id: "bilibili", name: "B站热搜",   aliases: ["b站", "bilibili", "哔哩哔哩"] },
  { id: "toutiao",  name: "今日头条",  aliases: ["头条", "今日头条", "toutiao"] },
];
export function resolvePlatform(input) {
  const s = String(input ?? "").trim().toLowerCase();
  if (!s) return null;
  for (const p of PLATFORMS) {
    if (p.id === s || p.aliases.some((a) => a.toLowerCase() === s)) return p;
  }
  return null; // 未登记的平台一律拒绝，禁止拼任意请求地址
}
export const PAGE_SIZE = 10;
const CACHE_TTL = 5 * 60_000;      // 默认缓存 5 分钟
const CACHE_MAX = 30 * 60_000;     // 旧数据最多保留 30 分钟
const REFRESH_COOLDOWN = 30_000;   // 同一用户同平台刷新间隔

// 每平台独立缓存；并发请求合并
const cache = new Map();     // platform -> {items, updatedAt, source, stale}
const inflight = new Map();  // platform -> Promise
const lastRefresh = new Map(); // `${userId}:${platform}` -> ts

export function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ---------- 数据获取 ----------
export async function fetchHotList(platformId, opts = {}) {
  const baseUrl = (opts.baseUrl ?? "").replace(/\/$/, "");
  if (!baseUrl) {
    return { ok: false, code: "NO_CONFIG", message: "未配置热榜聚合服务（HOT_API_BASE_URL）" };
  }
  const plat = PLATFORMS.find((p) => p.id === platformId);
  if (!plat) return { ok: false, code: "BAD_PLATFORM", message: "未知平台" };
  // 并发合并：同平台进行中的请求直接复用
  const key = `${platformId}:${opts.refresh ? "r" : "c"}`;
  if (inflight.has(key)) return inflight.get(key);
  const job = doFetch(plat, baseUrl, opts)
    .catch(async (e) => {
      // 主接口异常时用 ALAPI 兜底（仅登记了 fallback 的平台）
      if (plat.fallback && opts.alapiToken) {
        const r = await fetchFromAlapi(plat, opts.alapiToken, opts.fetchImpl);
        if (r) return r;
      }
      throw e;
    })
    .then(async (r) => {
      if (!r.ok && opts.alapiToken && plat.fallback) {
        const r2 = await fetchFromAlapi(plat, opts.alapiToken, opts.fetchImpl);
        if (r2) return r2;
      }
      return r;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
}
// ALAPI 兜底（如微博 wbtop）
async function fetchFromAlapi(plat, token, fetchImpl) {
  const url = plat.fallback;
  if (!url || !token) return null;
  const f = fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const res = await f(`${url}?token=${encodeURIComponent(token)}`, { headers: { "User-Agent": "Mozilla/5.0" }, signal: controller.signal });
    if (!res.ok) { res.body?.cancel(); return null; }
    const body = await res.json();
    if (body?.code !== 200 || !Array.isArray(body?.data)) return null;
    const items = [];
    for (const r of body.data) {
      const title = String(r?.hot_word ?? "").trim();
      if (!title) continue;
      items.push({
        rank: items.length + 1,
        title,
        hot: r?.hot_num != null && Number(r.hot_num) > 0 ? formatHot(r.hot_num) : null,
        url: /^https?:\/\//.test(String(r?.url ?? "")) ? r.url : null,
      });
    }
    if (!items.length) return null;
    const snap = { platform: plat.id, name: plat.name, updatedAt: new Date().toISOString(), fetchedAt: Date.now(), items, via: "alapi" };
    cache.set(plat.id, snap);
    return { ok: true, fromCache: false, ...snap };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
async function doFetch(plat, baseUrl, opts) {
  const ttl = (opts.cacheTtlSeconds ?? 300) * 1000;
  const cached = cache.get(plat.id);
  if (!opts.refresh && cached && Date.now() - cached.fetchedAt < ttl) {
    return { ok: true, fromCache: true, ...cached };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("请求超时")), opts.timeoutMs ?? 8_000);
  try {
    const headers = { "User-Agent": "Mozilla/5.0" };
    if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`;
    const url = `${baseUrl}/${plat.id}?cache=${opts.refresh ? "false" : "true"}`;
    const f = opts.fetchImpl ?? fetch;
    const res = await f(url, { headers, signal: controller.signal });
    if (!res.ok) {
      res.body?.cancel();
      // 上游失败但有缓存（<30 分钟）→ 返回旧数据并标注
      if (cached && Date.now() - cached.fetchedAt < CACHE_MAX) {
        return { ok: true, ...cached, stale: true, staleReason: `接口异常 HTTP ${res.status}` };
      }
      return { ok: false, code: `HTTP_${res.status}`, message: `接口返回 HTTP ${res.status}` };
    }
    const body = await res.json();
    if (body?.code !== 200 || !Array.isArray(body?.data)) {
      if (cached && Date.now() - cached.fetchedAt < CACHE_MAX) {
        return { ok: true, ...cached, stale: true, staleReason: "接口返回异常" };
      }
      return { ok: false, code: "BAD_RESPONSE", message: "接口返回异常" };
    }
    // 统一格式；过滤空标题与完全重复
    const seen = new Set();
    const items = [];
    for (const r of body.data) {
      const title = String(r?.title ?? "").trim();
      if (!title) continue;
      if (seen.has(title)) continue;
      seen.add(title);
      items.push({
        rank: items.length + 1,
        title,
        hot: r?.hot != null && Number(r.hot) > 0 ? formatHot(r.hot) : null,
        url: /^https?:\/\//.test(String(r?.url ?? "")) ? r.url : null,
      });
    }
    if (!items.length) {
      if (cached && Date.now() - cached.fetchedAt < CACHE_MAX) {
        return { ok: true, ...cached, stale: true, staleReason: "上游返回空榜" };
      }
      return { ok: false, code: "EMPTY", message: "上游返回空榜" };
    }
    const snap = {
      platform: plat.id,
      name: plat.name,
      updatedAt: body?.updateTime ?? null,
      fetchedAt: Date.now(),
      items,
    };
    cache.set(plat.id, snap);
    return { ok: true, fromCache: false, ...snap };
  } catch (e) {
    if (cached && Date.now() - cached.fetchedAt < CACHE_MAX) {
      return { ok: true, ...cached, stale: true, staleReason: maskErr(e) };
    }
    return { ok: false, code: "FETCH_ERROR", message: maskErr(e) };
  } finally {
    clearTimeout(timer);
  }
}
function maskErr(e) {
  const m = String(e?.message ?? e);
  return m.replace(/(key|token)=[^&\s]+/gi, "$1=***").slice(0, 120);
}
export function formatHot(n) {
  const v = Number(n);
  if (v >= 1_0000_0000) return `${(v / 1_0000_0000).toFixed(1)}亿`;
  if (v >= 10_000) return `${(v / 10_000).toFixed(1)}万`;
  return String(v);
}
// 刷新限频：同一用户同平台 30 秒；返回剩余等待秒数
export function refreshAllowed(userId, platformId, now = Date.now()) {
  const key = `${userId}:${platformId}`;
  const last = lastRefresh.get(key) ?? 0;
  const wait = REFRESH_COOLDOWN - (now - last);
  if (wait > 0) return { ok: false, waitSec: Math.ceil(wait / 1000) };
  lastRefresh.set(key, now);
  return { ok: true };
}

// ---------- 渲染 ----------
// cbToken: 回调里平台用短 id；标题链接用 HTML <a>；整体 <pre> 等宽对齐
export function renderHotList(snap, page = 0, now = Date.now()) {
  const items = snap.items ?? [];
  const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  page = Math.min(Math.max(0, page), pages - 1);
  const slice = items.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  const bj = new Date((snap.updatedAt ? Date.parse(snap.updatedAt) : snap.fetchedAt) + BJ);
  const timeStr = `${String(bj.getUTCHours()).padStart(2, "0")}:${String(bj.getUTCMinutes()).padStart(2, "0")}`;
  const headPlain = `🔥 ${snap.name}\n更新于 ${timeStr} · 北京时间 · 第 ${page + 1}/${pages} 页 · 共 ${items.length} 条\n${snap.stale ? `⚠️ 更新失败，以下为缓存${snap.staleReason ? `（${snap.staleReason}）` : ""}\n` : ""}`;
  const dispWidth = (s) => [...s].reduce((w, ch) => w + (ch.charCodeAt(0) > 0x2e7f ? 2 : 1), 0);
  const trunc = (s, w) => {
    if (dispWidth(s) <= w) return s;
    let n = 0, out = "";
    for (const ch of s) { const cw = ch.charCodeAt(0) > 0x2e7f ? 2 : 1; if (n + cw > w - 1) return out + "…"; out += ch; n += cw; }
    return out;
  };
  const padD = (s, w) => s + " ".repeat(Math.max(0, w - dispWidth(s)));
  const TITLE_W = 22;
  const lines = slice.map((it) => {
    const title = trunc(it.title, TITLE_W);
    const body = it.url && /^https?:\/\//.test(it.url)
      ? `<a href="${escapeHtml(it.url)}">${escapeHtml(padD(title, TITLE_W))}</a>`
      : escapeHtml(padD(title, TITLE_W));
    const hot = typeof it.hot === "number" ? formatHot(it.hot) : it.hot;
    return `${String(it.rank).padStart(2)}  ${body}${hot ? ` 🔥${escapeHtml(hot)}` : ""}`;
  });
  const text = `<pre>${escapeHtml(headPlain)}${lines.join("\n")}\n</pre>`;
  const kb = [];
  const row = [];
  if (page > 0) row.push({ text: "« 上一页", cb: `hot:${snap.platform}:${page - 1}` });
  if (page < pages - 1) row.push({ text: "下一页 »", cb: `hot:${snap.platform}:${page + 1}` });
  if (row.length) kb.push(row);
  kb.push([{ text: "🔄 刷新", cb: `hot:refresh:${snap.platform}` }]);
  kb.push([{ text: "« 返回热榜", cb: "hot:menu" }, { text: "🏠 主菜单", cb: "back" }]);
  return { text, keyboard: kb, page, pages, total: items.length };
}

// ---------- 热榜中心菜单 ----------
export function hotMenuKeyboard() {
  const kb = [];
  for (let i = 0; i < PLATFORMS.length; i += 2) {
    kb.push([
      { text: PLATFORMS[i].name, cb: `hot:${PLATFORMS[i].id}:0` },
      ...(PLATFORMS[i + 1] ? [{ text: PLATFORMS[i + 1].name, cb: `hot:${PLATFORMS[i + 1].id}:0` }] : []),
    ]);
  }
  kb.push([{ text: "知乎日报（每日推荐文章）", cb: "zhihudaily" }]);
  kb.push([{ text: "« 返回主菜单", cb: "back" }]);
  return kb;
}
export function hotMenuText() {
  return "🔥 热榜中心\n\n请选择要查看的平台";
}

// ---------- 供测试：清空缓存 ----------
export function __clearCaches() {
  cache.clear();
  inflight.clear();
  lastRefresh.clear();
}
