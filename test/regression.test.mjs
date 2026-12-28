// 回归测试：node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  maskSecret,
  loadJsonFile,
  saveJsonFile,
  chunkText,
  parseFeed,
  isPublicIp,
  assertPublicUrl,
  safeFetchText,
  readBounded,
  dealSeenPrune,
  dealKey,
  bjDateString,
  bjEightStamp,
  shouldPushCity,
  applyAiHistory,
} from "../lib.mjs";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tgbot-test-"));
}

// ---------- 日志脱敏 ----------
test("maskSecret 遮蔽 token/key/代理地址", () => {
  const s = "https://api.telegram.org/file/bot123456:ABC-def/ photos?key=AQ.abcdef&x=1 sk-BxFsecret";
  const out = maskSecret(s, ["sk-BxFsecret"]);
  assert.ok(!out.includes("ABC-def"));
  assert.ok(!out.includes("AQ.abcdef"));
  assert.ok(!out.includes("sk-BxFsecret"));
  assert.ok(out.includes("***"));
});

// ---------- 原子 JSON 存储 ----------
test("saveJsonFile/loadJsonFile 读写回环 + 原子替换无残留", () => {
  const dir = tmpDir();
  const file = path.join(dir, "a.json");
  saveJsonFile(file, { x: 1 });
  assert.deepEqual(loadJsonFile(file, null), { x: 1 });
  const leftovers = fs.readdirSync(dir).filter((f) => f.startsWith("a.json.tmp"));
  assert.equal(leftovers.length, 0);
});

test("loadJsonFile：JSON 损坏时保留原文件并返回 fallback", () => {
  const dir = tmpDir();
  const file = path.join(dir, "corrupt.json");
  fs.writeFileSync(file, "{not json!!");
  const fallback = { ok: true };
  const got = loadJsonFile(file, fallback);
  assert.deepEqual(got, fallback);
  // 原文件未被覆盖
  assert.equal(fs.readFileSync(file, "utf8"), "{not json!!");
  // 缺失文件返回 fallback
  assert.equal(loadJsonFile(path.join(dir, "missing.json"), 42), 42);
});

// ---------- 长文本分段 ----------
test("chunkText：超长中文按行分段且内容完整", () => {
  const long = ("一二三四五六七八九十\n".repeat(600)); // >4096
  const parts = chunkText(long, 1000);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((p) => p.length <= 1000));
  assert.equal(parts.join("").replace(/\n/g, "").length, long.replace(/\n/g, "").length);
  assert.deepEqual(chunkText("短文本"), ["短文本"]);
});

// ---------- RSS / Atom 解析 ----------
test("parseFeed：RSS item + CDATA 标题 + 频道级 link 不干扰配对", () => {
  const xml = `<?xml version="1.0"?>
  <rss><channel><title>频道标题</title><link>https://channel.example.com</link>
  <item><title><![CDATA[文章 A]]></title><link>https://e.com/a</link><guid>g1</guid></item>
  <item><title>文章 B</title><link>https://e.com/b</link></item>
  </channel></rss>`;
  const items = parseFeed(xml);
  assert.equal(items.length, 2);
  assert.equal(items[0].title, "文章 A");
  assert.equal(items[0].link, "https://e.com/a");
  assert.equal(items[0].guid, "g1");
  assert.equal(items[1].link, "https://e.com/b");
  assert.equal(items[1].guid, "https://e.com/b"); // 缺 guid 用链接兜底
});

test("parseFeed：Atom entry 用 href 取链接", () => {
  const xml = `<feed><title>频道</title>
  <entry><title>E1</title><link rel="alternate" href="https://a.example/1"/><id>i1</id></entry>
  <entry><title>E2</title><link href="https://a.example/2"/></entry>
  </feed>`;
  const items = parseFeed(xml);
  assert.equal(items.length, 2);
  assert.equal(items[0].link, "https://a.example/1");
  assert.equal(items[1].guid, "https://a.example/2");
});

test("parseFeed：条目无链接但有 guid 仍保留", () => {
  const xml = `<rss><channel><item><title>T</title><guid>only-guid</guid></item></channel></rss>`;
  assert.equal(parseFeed(xml).length, 1);
});

// ---------- SSRF 防护 ----------
test("isPublicIp：拒绝环回/内网/链路本地/ULA/组播，放行公网", () => {
  for (const bad of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.9.9", "0.0.0.0", "239.1.1.1", "100.64.0.1", "::1", "fe80::1", "fc00::1", "ff02::1", "::ffff:127.0.0.1", "::"]) {
    assert.equal(isPublicIp(bad), false, bad);
  }
  for (const good of ["8.8.8.8", "114.114.114.114", "2606:4700::1111", "172.32.0.1"]) {
    assert.equal(isPublicIp(good), true, good);
  }
});

test("assertPublicUrl：拒绝非 http(s) 与字面量私网 IP", async () => {
  await assert.rejects(() => assertPublicUrl("ftp://e.com/x"), /http/);
  await assert.rejects(() => assertPublicUrl("file:///etc/passwd"), /http/);
  await assert.rejects(() => assertPublicUrl("http://127.0.0.1/rss.xml"), /非公网/);
  await assert.rejects(() => assertPublicUrl("http://169.254.169.254/latest"), /非公网/);
  await assert.rejects(() => assertPublicUrl("http://[::1]/x"), /非公网/);
  await assert.rejects(() => assertPublicUrl("http://localhost/rss"), /非公网/);
});

test("assertPublicUrl：域名解析到内网被拒绝（注入 lookup）", async () => {
  const lookup = async () => [{ address: "10.0.0.5", family: 4 }];
  await assert.rejects(() => assertPublicUrl("http://evil.example/rss", { lookup }), /非公网/);
  const lookup2 = async () => [{ address: "192.168.1.2", family: 4 }, { address: "8.8.8.8", family: 4 }];
  await assert.rejects(() => assertPublicUrl("http://mixed.example/rss", { lookup: lookup2 }), /非公网/); // 任一地址非公网即拒绝
});

test("assertPublicUrl：公网域名通过并返回规范化 URL", async () => {
  const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
  const out = await assertPublicUrl("http://ok.example/rss", { lookup });
  assert.equal(out, "http://ok.example/rss");
});

test("网页抓取复用已校验的地址，逐跳检查，流式读取限制大小", async () => {
  const hosts = [];
  const lookup = async (host) => {
    hosts.push(host);
    return [{ address: "93.184.216.34", family: 4 }];
  };
  const get = (url, opts, cb) => {
    opts.lookup(url.hostname, { all: true }, (err, addresses) => {
      assert.equal(err, null);
      assert.equal(addresses[0].address, "93.184.216.34");
    });
    if (url.hostname === "first.example") {
      cb({ statusCode: 302, headers: { location: "https://second.example/" }, destroy() {} });
    } else {
      cb(Object.assign([Buffer.from("a"), Buffer.from("b")], { statusCode: 200 }));
    }
    return { on() {} };
  };
  assert.equal(await safeFetchText("https://first.example", 1000, { lookup, get }), "ab");
  assert.deepEqual(hosts, ["first.example", "second.example"]);
  await assert.rejects(readBounded([Buffer.alloc(2), Buffer.alloc(3)], 4), /响应过大/);
  await assert.rejects(assertPublicUrl("https://user:pass@example.org"), /凭据/);
  assert.equal(isPublicIp("::ffff:7f00:1"), false);
});

// ---------- 好价去重 ----------
test("dealSeenPrune：TTL 淘汰 + 数量上限 + dealKey 备选标识", () => {
  const now = Date.now();
  const map = { old: now - 8 * 24 * 3600_000, fresh: now - 1000 };
  const pruned = dealSeenPrune(map, now);
  assert.deepEqual(Object.keys(pruned), ["fresh"]);
  const many = {};
  for (let i = 0; i < 2500; i++) many[`k${i}`] = now - 1000 - (2500 - i);
  const capped = dealSeenPrune(many, now);
  assert.equal(Object.keys(capped).length, 2000);
  assert.ok(!("k0" in capped)); // 最旧的被淘汰
  assert.equal(dealKey("chat1", { article_id: "a1" }), "chat1:a1");
  assert.equal(dealKey("chat1", { article_url: "https://x/1" }), "chat1:https://x/1"); // 缺 ID 用链接
  assert.equal(dealKey("chat1", {}), "chat1:");
});

// ---------- 天气推送判定 ----------
test("bjDateString / bjEightStamp / shouldPushCity", () => {
  // UTC 2026-12-25 00:30 = 北京 08:30
  const d = new Date(Date.UTC(2026, 11, 25, 0, 30));
  assert.equal(bjDateString(d), "2026-12-25");
  assert.equal(bjEightStamp(d), Date.UTC(2026, 11, 25, 0, 0)); // 北京 08:00 = UTC 00:00
  assert.equal(shouldPushCity(0, d), true); // 旧订阅/无记录 → 推
  assert.equal(shouldPushCity(Date.UTC(2026, 11, 24), d), true); // 昨天订阅 → 推
  assert.equal(shouldPushCity(Date.UTC(2026, 11, 25, 0, 10), d), false); // 北京 08:10 后订阅 → 不推
  assert.equal(shouldPushCity(Date.UTC(2026, 11, 25, 0, 0), d), true); // 08:00 前订阅 → 推
});

// ---------- AI 历史 ----------
test("applyAiHistory：成功保存完整问答并限 20 条；失败保留旧历史", () => {
  const h = [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }];
  const ok = applyAiHistory(h, "问题", "回答");
  assert.deepEqual(ok, [...h, { role: "user", content: "问题" }, { role: "assistant", content: "回答" }]);
  const fail = applyAiHistory(h, "问题", null);
  assert.deepEqual(fail, [...h, { role: "user", content: "问题" }]); // 调用方失败时不落盘
  let big = [];
  for (let i = 0; i < 25; i++) big = applyAiHistory(big, `u${i}`, `a${i}`);
  assert.equal(big.length, 20);
  assert.equal(big[0].content, "u15"); // 只保留最近 10 组问答
});
