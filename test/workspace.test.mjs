import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "../db.mjs";
import { createBackup, restoreBackup, verifyBackup, listBackups } from "../backup.mjs";
import { quietUntil, stateStore, recordUsage, usageSummary } from "../workspace.mjs";
import { decodeQr, extractFile } from "../documents.mjs";
import QRCode from "qrcode";
import { setupTracking } from "../tracking.mjs";
import { enqueueDelivery, cleanup, claimDueDeliveries } from "../deliveries.mjs";
import { addSubscription, upsertUser } from "../subscriptions.mjs";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tgbot-bak-"));
  const db = openDb(path.join(dir, "bot.sqlite"));
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { db, dir };
}
test("完整加密快照包括 WAL 最新数据、JSON 及云盘，拒绝错密钥、覆盖及损坏内容", async (t) => {
  const { db, dir } = fixture(t);
  const root = path.join(dir, "backups");
  const key = "12".repeat(32);
  stateStore(db).put(1, "prefs", { model: "demo" });
  fs.mkdirSync(path.join(dir, "files", "1"), { recursive: true });
  fs.writeFileSync(path.join(dir, "files", "1", "demo"), "示例内容");
  fs.writeFileSync(path.join(dir, "files.json"), JSON.stringify({ 1: [{ diskName: "demo" }] }));
  fs.writeFileSync(path.join(dir, ".env"), "excluded");
  fs.writeFileSync(path.join(dir, "todo.json"), '{"a":1}');
  const info = await createBackup(db, { root, dataDir: dir, includeFiles: true, key });
  const src = path.join(root, info.name),
    dest = path.join(dir, "restore");
  assert.equal(info.entries.length, 4);
  await assert.rejects(verifyBackup(src, "13".repeat(32)));
  await restoreBackup(src, dest, key);
  assert.equal(fs.readFileSync(path.join(dest, "files", "1", "demo"), "utf8"), "示例内容");
  assert.ok(!fs.existsSync(path.join(dest, ".env")));
  const restored = openDb(path.join(dest, "bot.sqlite"));
  try {
    assert.equal(stateStore(restored).get(1, "prefs").model, "demo");
  } finally {
    restored.close();
  }
  await assert.rejects(restoreBackup(src, dest, key));
  fs.appendFileSync(path.join(src, "0.bin"), "x");
  await assert.rejects(verifyBackup(src, key));
});
test("备份保留期、只读 CLI 快照和业务数据备份", async (t) => {
  const { dir } = fixture(t);
  const root = path.join(dir, "backups");
  const db = new DatabaseSync(path.join(dir, "bot.sqlite"), { readOnly: true });
  try {
    fs.writeFileSync(path.join(dir, "files.json"), "{}");
    for (const now of [Date.now() - 9 * 86400000, Date.now()]) {
      const info = await createBackup(db, { root, dataDir: dir, now });
      assert.deepEqual(
        info.entries.map((r) => r.name),
        ["bot.sqlite"],
      );
    }
    assert.equal(listBackups(root).length, 1);
  } finally {
    db.close();
  }
});
test("跨天静默窗口、用量隔离与模型单价", (t) => {
  const { db } = fixture(t);
  const opts = { quiet: "22:00-07:00" };
  for (const time of ["2027-01-01T22:00", "2027-01-02T06:59"])
    assert.equal(quietUntil(opts, Date.parse(time + "+08:00")), Date.parse("2027-01-02T07:00+08:00"));
  assert.equal(quietUntil(opts, Date.parse("2027-01-02T07:00+08:00")), 0);
  recordUsage(db, 1, "demo", { prompt_tokens: 100000, completion_tokens: 300000 });
  recordUsage(db, 1, "demo", null);
  assert.match(usageSummary(db, 1, { demo: [2, 5] }), /1.7000.*1 次用量不完整/);
  assert.match(usageSummary(db, 2), /暂无/);
});
test("暂停窗口不消耗重试次数，历史清理不删除待发简报", (t) => {
  const { db } = fixture(t);
  upsertUser(db, 7);
  const { id } = addSubscription(db, { userId: 7, chatId: 7, kind: "rss", target: "demo" });
  for (const mode of ["digest", "independent"])
    enqueueDelivery(db, { subscriptionId: id, chatId: 7, kind: "rss", eventKey: mode, payload: "{}", mode });
  assert.equal(claimDueDeliveries(db, { deferUntil: () => Date.now() + 60000 }).length, 0);
  db.exec("UPDATE deliveries SET updated_at=1");
  cleanup(db);
  assert.equal(db.prepare("SELECT count(*) n FROM deliveries WHERE attempt_count=0").get().n, 2);
});
test("二维码往返与有界文本提取", async (t) => {
  const { dir } = fixture(t);
  assert.equal(decodeQr(await QRCode.toBuffer("测试文字")), "测试文字");
  const src = path.join(dir, "abc");
  fs.writeFileSync(src, "a".repeat(99999));
  assert.equal((await extractFile(src, "a.csv")).length, 16001);
});
test("行情与物流状态变化、热点去重、暂停、发送失败重试", async (t) => {
  const { db } = fixture(t);
  t.mock.method(globalThis, "setInterval", () => null);
  const env = { PRICE_SOURCE: process.env.PRICE_SOURCE, EXPRESS_SOURCE: process.env.EXPRESS_SOURCE };
  t.after(() => {
    for (const [k, v] of Object.entries(env))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  });
  process.env.PRICE_SOURCE = "https://example.test/price";
  process.env.EXPRESS_SOURCE = "https://example.test/express";
  const commands = {},
    out = [];
  let fail = true;
  const tracking = setupTracking({
    db,
    store: stateStore(db),
    defer: () => 0,
    privateCommand: (k, fn) => (commands[k] = fn),
    httpJson: async () => ({ price: 15, status: "运输中" }),
    hot: async () => ({ ok: true, items: [{ title: "新款手机" }] }),
    send: async (id, text) => {
      if (fail) throw new Error("send");
      out.push(text);
    },
    bgError: assert.fail,
  });
  const ctx = { from: { id: 7 }, reply: async (s) => s };
  await commands.price(ctx, "add product 16");
  await commands.express(ctx, "add sf ABC12345");
  await commands.hotwatch(ctx, "add 手机");
  assert.equal(tracking.list(8).length, 0);
  tracking.list(7)[0].change("pause");
  await tracking.tick();
  fail = false;
  await tracking.tick();
  assert.equal(out.length, 2);
  tracking.list(7)[0].change("resume");
  await tracking.tick();
  await tracking.tick();
  assert.equal(out.length, 3);
  assert.match(await commands.price(ctx, "history 1"), /15.00 元/);
});

test("主动监控需两次异常，只通知故障和恢复", async () => {
  const {evaluate}=await import("../monitor.mjs");
  const one=evaluate({}, {CPU:"过高"});
  assert.equal(one.changed.length,0);
  const two=evaluate(one.state, {CPU:"过高"});
  assert.deepEqual(two.changed,["异常 CPU，过高"]);
  assert.deepEqual(evaluate(two.state,{CPU:"过高"}).changed,[]);
  assert.deepEqual(evaluate(two.state,{}).changed,["恢复 CPU"]);
});

test("晚报发送失败不记已发，重试成功后当日去重",async t=>{
  const {setupBriefing}=await import("../briefing.mjs");
  t.mock.method(globalThis,"setInterval",()=>null);
  const config={enabled:true,time:"00:00",news:true,ai:true};
  let attempts=0;
  const api=setupBriefing({
    settings:{evenings:{77:config}},save:()=>{},privateCommand:()=>{},hasModel:true,
    hot:async()=>({ok:true,items:[{title:"测试热点"}]}),
    chat:async (messages,uid)=>{
      assert.equal(uid,77);
      assert.doesNotMatch(JSON.stringify(messages),/私密任务/);
      return "新闻汇总";
    },
    tasks:()=>[{text:"私密任务",done:false}],reminders:{items:[]},
    send:async(id,s)=>{
      assert.equal(id,77);
      assert.match(s,/私密任务/);
      assert.match(s,/新闻汇总/);
      if(++attempts===1) throw new Error("网络失败");
    }, bgError:e=>assert.match(e.message,/网络失败/),
  });
  await api.tick();
  assert.equal(config.sent,undefined);
  await api.tick(); await api.tick();
  assert.ok(config.sent);
  assert.equal(attempts,2);
});

test("番茄钟按持久化截止时间恢复专注与休息阶段",async t=>{
  const {setupPersonal}=await import("../personal.mjs");
  const {db}=fixture(t);
  const store=stateStore(db);
  let tick,cmd,now=Date.now();
  t.mock.method(globalThis,"setInterval",fn=>{tick=fn;});
  t.mock.method(Date,"now",()=>now);
  const notices=[];
  const start=()=>setupPersonal({bot:{command:(k,fn)=>{cmd=fn;},api:{sendMessage:(uid,text)=>notices.push(text)}},
    privateCommand:()=>{},store,bgError:assert.fail});
  start();
  const ctx={chat:{id:18},from:{id:18},match:"5",reply:text=>text};
  cmd(ctx);
  now+=300001;
  start();
  await tick();
  assert.match(notices[0],/第 1 轮完成/);
  now+=300001;
  start();
  await tick();
  assert.match(notices[1],/休息结束/);
  assert.match(cmd(ctx),/第 2 轮/);
});
