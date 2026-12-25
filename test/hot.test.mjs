// 热榜模块测试（模拟接口响应，不访问真实网络）
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PLATFORMS,
  resolvePlatform,
  fetchHotList,
  renderHotList,
  hotMenuKeyboard,
  formatHot,
  escapeHtml,
  refreshAllowed,
  __clearCaches,
} from "../hot.mjs";

const BASE = "https://mock.example";

function mockRes(status, body) {
  return {
    ok: status < 400,
    status,
    body: { cancel() {} },
    json: async () => (typeof body === "string" ? JSON.parse(body) : body),
  };
}
const GOOD = {
  code: 200,
  name: "weibo",
  title: "微博",
  updateTime: "2027-01-15T00:30:00Z",
  data: Array.from({ length: 23 }, (_, i) => ({
    id: i,
    title: `话题标题 ${i + 1}`,
    hot: i === 0 ? 12860000 : i === 1 ? 962000 : 0,
    url: `https://s.weibo.com/x/${i + 1}`,
  })),
};

test("resolvePlatform：中英文别名映射，未知平台拒绝", () => {
  assert.equal(resolvePlatform("微博").id, "weibo");
  assert.equal(resolvePlatform("weibo").id, "weibo");
  assert.equal(resolvePlatform("小红书").id, "rednote");
  assert.equal(resolvePlatform("rednote").id, "rednote");
  assert.equal(resolvePlatform("知乎").id, "zhihu");
  assert.equal(resolvePlatform("抖音").id, "douyin");
  assert.equal(resolvePlatform("不存在的平台"), null);
  assert.equal(resolvePlatform("../../etc/passwd"), null);
});

test("fetchHotList：未配置服务时明确报错", async () => {
  const r = await fetchHotList("weibo", { baseUrl: "" });
  assert.ok(!r.ok);
  assert.match(r.message, /HOT_API_BASE_URL/);
});

test("fetchHotList：正常拉取 23 条，缓存命中不重复请求", async () => {
  __clearCaches();
  let calls = 0;
  const fetchImpl = async () => { calls++; return mockRes(200, GOOD); };
  const o = { baseUrl: BASE, fetchImpl };
  const r1 = await fetchHotList("weibo", o);
  assert.ok(r1.ok);
  assert.equal(r1.items.length, 23);
  assert.equal(r1.items[0].rank, 1);
  assert.equal(r1.items[0].hot, "1286.0万");
  const r2 = await fetchHotList("weibo", o);
  assert.equal(calls, 1); // 并发/重复查询合并为一次
  assert.ok(r2.fromCache);
});

test("fetchHotList：并发同平台合并为一次上游请求", async () => {
  __clearCaches();
  let calls = 0;
  const fetchImpl = async () => new Promise((res) => setTimeout(() => { calls++; res(mockRes(200, GOOD)); }, 50));
  const [a, b] = await Promise.all([
    fetchHotList("douyin", { baseUrl: BASE, fetchImpl }),
    fetchHotList("douyin", { baseUrl: BASE, fetchImpl }),
  ]);
  assert.ok(a.ok && b.ok);
  assert.equal(calls, 1);
});

test("fetchHotList：HTTP 500 / 超时 / 空榜 → 无缓存时失败；有缓存返回旧数据并标注", async () => {
  __clearCaches();
  const r = await fetchHotList("baidu", { baseUrl: BASE, fetchImpl: async () => mockRes(500, {}) });
  assert.ok(!r.ok);
  assert.match(r.message, /500/);
  // 先成功一次，再模拟上游挂掉 → 返回缓存 + stale
  const good = await fetchHotList("toutiao", { baseUrl: BASE, fetchImpl: async () => mockRes(200, GOOD) });
  assert.ok(good.ok);
  const stale = await fetchHotList("toutiao", { baseUrl: BASE, refresh: true, fetchImpl: async () => mockRes(500, {}) });
  assert.ok(stale.ok && stale.stale === true);
  const empty = await fetchHotList("rednote", { baseUrl: BASE, fetchImpl: async () => mockRes(200, { code: 200, data: [] }) });
  assert.ok(!empty.ok); // 无缓存 → 失败，不返回假数据
});

test("fetchHotList：非法 JSON / 业务码异常", async () => {
  __clearCaches();
  const bad = await fetchHotList("zhihu", { baseUrl: BASE, fetchImpl: async () => mockRes(200, "<html>错误页</html>") });
  assert.ok(!bad.ok);
  const bad2 = await fetchHotList("zhihu", { baseUrl: BASE, fetchImpl: async () => mockRes(200, { code: 403, message: "limit" }) });
  assert.ok(!bad2.ok);
});

test("fetchHotList：refresh=1 绕过缓存但受 30 秒限频", async () => {
  __clearCaches();
  let calls = 0;
  const fetchImpl = async () => { calls++; return mockRes(200, GOOD); };
  const r1 = await fetchHotList("weibo", { baseUrl: BASE, fetchImpl });
  assert.ok(r1.ok);
  const p = resolvePlatform("weibo");
  const u1 = refreshAllowed(42, p.id);
  assert.ok(u1.ok);
  const u2 = refreshAllowed(42, p.id);
  assert.ok(!u2.ok && u2.waitSec >= 29); // 30 秒内重复刷新提示等待
  const other = refreshAllowed(43, p.id);
  assert.ok(other.ok); // 其他用户不受影响
});

test("renderHotList：23 条分 3 页 10/10/3，排名连续，按钮正确", () => {
  const snap = { name: "微博热搜", platform: "weibo", updatedAt: "2027-01-15T00:30:00Z", fetchedAt: Date.now(), items: GOOD.data.map((d, i) => ({ rank: i + 1, title: d.title, hot: d.hot ? "128.6万" : null, url: d.url })) };
  const p0 = renderHotList(snap, 0);
  assert.ok(p0.text.includes("第 1/3 页 · 共 23 条"));
  assert.ok(p0.keyboard[0].length === 1 && p0.keyboard[0][0].cb === "hot:weibo:1"); // 第一页无上一页
  const p2 = renderHotList(snap, 2);
  assert.ok(p2.text.includes("话题标题 23"));
  assert.ok(p2.keyboard[0][0].cb === "hot:weibo:1" && p2.keyboard[0].length === 1); // 最后一页无下一页
  const p1 = renderHotList(snap, 1);
  assert.ok(p1.keyboard[0].length === 2); // 中间页有上下页
  // 回调数据 ≤64 字节
  for (const row of p0.keyboard) for (const b of row) assert.ok(b.cb.length <= 64);
});

test("renderHotList：HTML 转义、链接保留、无热度不显示、超长标题截断", () => {
  const snap = {
    name: "测试<榜> & 特殊", platform: "weibo", updatedAt: "2027-01-15T00:30:00Z", fetchedAt: Date.now(),
    items: [
      { rank: 1, title: "标题<>&\"emoji🔥", hot: "128.6万", url: "https://s.weibo.com/a?x=1&y=2" },
      { rank: 2, title: "B".repeat(100), hot: null, url: null },
      { rank: 3, title: "无链接条目", hot: 96200, url: "not-a-url" },
    ],
  };
  const r = renderHotList(snap, 0);
  assert.ok(!r.text.includes("<>&") || r.text.includes("&lt;&gt;&amp;"));
  assert.ok(r.text.includes("&lt;&gt;&amp;"));
  assert.ok(r.text.includes('href="https://s.weibo.com/a?x=1&amp;y=2"'));
  assert.ok(r.text.includes("🔥9.6万")); // 无链接但有热度仍显示
  assert.ok(r.text.includes("BBBBBB…"));
  assert.ok(!r.text.includes("B".repeat(100)));
  assert.ok(r.text.includes("无链接条目")); // url 非法 → 纯文本
});

test("renderHotList：stale 标注与更新时间", () => {
  const snap = { name: "微博热搜", platform: "weibo", updatedAt: "2027-01-15T00:30:00Z", fetchedAt: Date.now(), stale: true, staleReason: "接口异常 HTTP 500", items: [{ rank: 1, title: "x", hot: null, url: null }] };
  const r = renderHotList(snap, 0);
  assert.ok(r.text.includes("更新失败") && r.text.includes("HTTP 500"));
  assert.ok(r.text.includes("08:30")); // 北京时间
});

test("hotMenuKeyboard：平台齐全，含知乎日报与返回", () => {
  const kb = hotMenuKeyboard();
  const cbs = kb.flat().map((b) => b.cb);
  for (const p of PLATFORMS) assert.ok(cbs.some((c) => c.startsWith(`hot:${p.id}:`)), p.id);
  assert.ok(cbs.includes("zhihudaily"));
  assert.ok(cbs.includes("back"));
  for (const row of kb) for (const b of row) assert.ok(b.cb.length <= 64);
});

test("formatHot / escapeHtml", () => {
  assert.equal(formatHot(12860000), "1286.0万");
  assert.equal(formatHot(30000), "3.0万");
  assert.equal(formatHot(150000000), "1.5亿");
  assert.equal(escapeHtml("a<b>&c"), "a&lt;b&gt;&amp;c");
});
