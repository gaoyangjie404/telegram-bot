// 用真实 grammY 中间件分发模拟更新。禁用轮询和外网，写入隔离目录。
import { before, after, test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Bot, InputFile } from "grammy";
import { bjStamp, parseReminderText, nextReminderTime } from "../features.mjs";
import { parseVoiceIntent, todaysReminders } from "../extras.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-routes-"));
const json = (name) => JSON.parse(fs.readFileSync(path.join(dir, name + ".json"), "utf8"));
const calls = [];
const jobs = new Map();
let bot, seq = 0, failSend = false;
const now = bjStamp(2027, 1, 15, 10, 0);
let clock = now;
let fetchMock;
before(async () => {
  Object.assign(process.env, {
    DATA_DIR: dir, BOT_DB_PATH: ":memory:", BOT_TOKEN: "123:test", ADMIN_USER_IDS: "101",
    HOST_STATUS_FILE: path.join(dir, "test-status.json"), ALLOWED_USER_IDS: "", PROXY_URL: "",
    LLM_API_KEY: "", GEMINI_API_KEY: "test", DEPLOY_NOTICE_ENABLED: "false", HOT_API_BASE_URL: "https://hot.invalid",
  });
  fs.writeFileSync(path.join(dir, "ai_state.json"), JSON.stringify({
    102: { enabled: false, history: [{ role: "user", content: "旧问题" }, { role: "assistant", content: "旧答复" }] },
  }));
  fs.writeFileSync(path.join(dir, "reminders.json"), JSON.stringify({ nextId: 3, items: [
    { id: 1, chatId: 110, ownerId: 110, nextAt: now, text: "一次" },
    { id: 2, chatId: 111, ownerId: 111, nextAt: now, text: "每日", repeat: { type: "daily" }, hour: 10, minute: 0 },
  ] }));
  mock.method(Date, "now", () => clock);
  mock.method(globalThis, "setInterval", (fn) => {
    if (fn.name) jobs.set(fn.name, fn);
    return { unref() {} };
  });
  mock.method(globalThis, "setTimeout", () => ({ unref() {} }));
  mock.method(globalThis, "fetch", (...args) => {
    if (!fetchMock) throw new Error("测试未配置网络响应");
    return fetchMock(...args);
  });
  mock.method(Bot.prototype, "start", async function () {
    bot = this;
    bot.botInfo = { id: 123, is_bot: true, username: "test_bot", first_name: "test" };
    bot.api.config.use(async (_, method, payload) => {
      calls.push({ method, ...payload });
      if (failSend && method === "sendMessage") throw new Error("模拟发送失败");
      const result = method === "getFile" ? { file_path: "mock" } :
        method === "getChatMember" ? { status: "member" } : { message_id: ++seq };
      return { ok: true, result };
    });
  });
  await import("../bot.mjs");
});
after(() => {
  mock.restoreAll();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function dispatch(uid, input, chatId = uid) {
  calls.length = 0;
  const from = { id: uid, is_bot: false, first_name: "test" };
  const chat = { id: chatId, type: chatId < 0 ? "group" : "private" };
  const message = { message_id: ++seq, date: Math.floor(clock / 1000), from, chat };
  const update = { update_id: seq };
  if (typeof input === "string" && input.startsWith("#")) {
    update.callback_query = { id: String(seq), from, message, data: input.slice(1), chat_instance: "chat" };
  } else {
    if (typeof input === "string") {
      message.text = input;
      if (input.startsWith("/")) message.entities = [{ type: "bot_command", offset: 0, length: input.split(" ")[0].length }];
    } else Object.assign(message, input);
    update.message = message;
  }
  await bot.handleUpdate(update);
  return calls.at(-1) ?? {};
}
function button(call, prefix) {
  const data = call.reply_markup.inline_keyboard.flat().find((b) => b.callback_data.startsWith(prefix))?.callback_data;
  assert.ok(data && Buffer.byteLength(data) <= 64, prefix);
  return "#" + data;
}

test("命令与菜单均可达，管理员权限和归档私聊隔离", async () => {
  assert.match((await dispatch(101, "/admin stats")).text, /用户概况/);
  assert.match((await dispatch(101, "/checkup")).text, /机器人自检/);
  assert.match((await dispatch(101, "/status")).text, /<pre>/);
  assert.match((await dispatch(101, "/admin", -90)).text, /仅管理员私聊/);
  assert.match((await dispatch(102, "/checkup")).text, /仅管理员私聊/);
  assert.match((await dispatch(102, "/updates off")).text, /已关闭/);
  assert.match((await dispatch(102, "/history")).text, /保存已关闭/);
  assert.match((await dispatch(102, "#hist:import")).text, /可配对 1 轮/);
  assert.match((await dispatch(102, "#hist:importok")).text, /已导入 1 轮/);
  const page = await dispatch(102, "#hist:enable");
  assert.match(page.text, /旧问题.*\n.*旧答复/);
  assert.doesNotMatch(page.text, /undefined/);
  assert.match((await dispatch(101, "/admin hist 102")).text, /仅本人/);
  assert.equal((await dispatch(102, "#hist:full:1", -90)).method, "answerCallbackQuery");
  assert.equal((await dispatch(102, "#hist:clearok", -90)).method, "answerCallbackQuery");
  assert.match((await dispatch(102, "/history")).text, /旧问题/);
  assert.match((await dispatch(102, "#dc:1", -90)).text, /只有群管理员/);
  assert.match((await dispatch(102, "#ddeal:1", -90)).text, /只有群管理员/);
});

test("重复规则首次和后续均按北京日历计算，中文语音、半点、跨短月、晨报过滤", () => {
  const cases = [
    ["每天9点喝水", [1, 16, 9, 0]], ["每周一三五 9点 喝水", [1, 18, 9, 0]],
    ["每周五上午10点半例会", [1, 15, 10, 30]], ["每月1日 09:00 交租", [2, 1, 9, 0]],
    ["每天中午12点吃饭", [1, 15, 12, 0]], ["每天 10:00 14:00 喝水", [1, 16, 10, 0]],
  ];
  for (const [text, date] of cases) {
    const r = parseReminderText(text, now);
    assert.equal(r.due, bjStamp(2027, ...date), text);
    assert.equal(nextReminderTime(r, now), r.due);
  }
  const m = parseReminderText("每月31日9点开会", now);
  assert.equal(nextReminderTime(m, m.due), bjStamp(2027, 3, 31, 9, 0));
  assert.equal(parseVoiceIntent("明天下午三点开会", now).due, bjStamp(2027, 1, 16, 15, 0));
  assert.deepEqual(todaysReminders([{ nextAt: now, done: true }, { nextAt: now - 86400_000 }], now), []);
});

test("一次性提醒延后有效且不可重放，重复提醒失败后仍可重试", async () => {
  calls.length = 0;
  await jobs.get("scanReminders")();
  const snooze = button(calls.find((r) => r.chat_id === 110), "rp:");
  assert.match((await dispatch(111, snooze)).text, /失效/);
  assert.match((await dispatch(110, snooze)).text, /已延后/);
  assert.match((await dispatch(110, snooze)).text, /失效/);
  assert.equal(json("reminders").items[0].nextAt, now + 600_000);
  assert.equal(json("reminders").items[0].done, false);
  clock += 86400_000;
  failSend = true;
  await jobs.get("scanReminders")();
  assert.equal(json("reminders").items[1].nextAt, clock);
  failSend = false;
  clock += 61000;
  await jobs.get("scanReminders")();
  assert.equal(json("reminders").items[1].nextAt, now + 2 * 86400_000);
  clock = now;
});

test("自然语言预览和取消绑定会话，多时点确认只创建一次", async () => {
  const msg = await dispatch(112, "明天下午三点开会");
  const ok = button(msg, "rc:");
  assert.match(msg.text, /15:00/);
  await dispatch(112, button(msg, "rc:cancel:"));
  assert.match((await dispatch(112, ok)).text, /失效/);
  const create = button(await dispatch(112, "/remind 每天 10:00 14:00 喝水"), "rc:");
  assert.match((await dispatch(112, create, -4)).text, /失效/);
  await dispatch(112, create);
  assert.match((await dispatch(112, create)).text, /失效/);
  assert.match((await dispatch(112, "#reminders")).text, /14:00/);
  assert.equal(json("reminders").items.filter((r) => r.ownerId === 112).length, 2);
});

test("转发文字、文件保存取回、删除再添加、照片短按钮", async () => {
  assert.match((await dispatch(120, { text: "备忘", forward_origin: { type: "user" } })).text, /已保存/);
  assert.match((await dispatch(120, "/saved")).text, /备忘/);
  fetchMock = (url) => Promise.resolve(url.includes("generateContent")
    ? Response.json({ candidates: [{ content: { parts: [{ text: "图片描述" }] } }] })
    : new Response("abc"));
  const doc = { document: { file_id: "a", file_name: "测试.txt", file_size: 3 } };
  await dispatch(120, doc);
  await dispatch(120, doc);
  assert.equal((await dispatch(120, "/files get 1")).method, "sendDocument");
  assert.ok(calls.at(-1).document instanceof InputFile);
  assert.match((await dispatch(120, "/files get 1", -18)).text, /私聊/);
  await dispatch(120, "/files del 1");
  await dispatch(120, doc);
  assert.deepEqual(json("files")[120].map((f) => f.id), [2, 3]);
  assert.equal(fs.readdirSync(path.join(dir, "files", "120")).length, 2);
  const photo = await dispatch(120, { photo: [{ file_id: "a".repeat(120), file_size: 3 }] });
  const cb = button(photo, "files:photo:");
  assert.match((await dispatch(121, cb)).text, /过期/);
  assert.match((await dispatch(120, cb)).text, /已保存/);
  fetchMock = null;
});

test("稍后读筛选翻页、汇率方向和指定编号删除", async () => {
  for (let i = 1; i <= 6; i++) await dispatch(130, `/save https://example.com/${i} #文档`);
  const first = await dispatch(130, "/readlater tag 文档");
  assert.match(first.text, /匹配 6 条/);
  const next = button(first, "rlp:");
  assert.match((await dispatch(131, next)).text, /失效/);
  assert.match((await dispatch(130, next)).text, /6\. /);
  assert.match((await dispatch(130, "/fx add USD 高于 7.30")).text, /高于/);
  assert.match((await dispatch(130, "/fx del 1")).text, /已删除/);
});

test("好价命令和按钮使用同一过滤规则，双渠道、简报预览及失败重试保留队列", async () => {
  const uid = 140;
  await dispatch(uid, "/todo 喝水");
  await dispatch(uid, "/todo due 1 2027-01-15");
  await dispatch(uid, "/deal add 耳机 京东 降噪 无线 排除:二手 数据线");
  const list = (await dispatch(uid, "/deal")).text;
  assert.match(list, /耳机.*京东.*包含「降噪 无线」.*排除「二手 数据线」/);
  await dispatch(uid, "#dealadd");
  assert.match((await dispatch(uid, "音箱 包含 蓝牙｜排除 二手")).text, /音箱.*包含「蓝牙」.*排除「二手」/);
  await dispatch(uid, "/digest on");
  await dispatch(uid, "#dgtS:deals:both");
  const rows = ["降噪耳机", "无线耳机数据线", "二手降噪耳机", "普通耳机"].map((article_title, article_id) =>
    ({ article_id, article_title, article_mall: "京东", article_url: "https://example.com/" + article_id }));
  fetchMock = async () => Response.json({ data: { rows } });
  calls.length = 0;
  await jobs.get("checkDeals")();
  assert.equal(calls.length, 1);
  assert.match(calls[0].text, /降噪耳机/);
  const preview = (await dispatch(uid, "#digest")).text;
  assert.match(preview, /喝水/);
  assert.match(preview, /降噪耳机/);
  assert.doesNotMatch(preview, /二手|数据线|普通耳机/);
  failSend = true;
  await jobs.get("digestTick")();
  failSend = false;
  assert.match((await dispatch(uid, "/digest")).text, /降噪耳机/);
  await jobs.get("digestTick")();
  assert.doesNotMatch((await dispatch(uid, "/digest")).text, /降噪耳机/);
  fetchMock = null;
});

test("热榜故障快照保留平台名与可用的翻页、刷新按钮", async () => {
  fetchMock = async () => Response.json({ code: 200, data: Array.from({ length: 12 }, (_, n) => ({ title: "热榜" + n })) });
  await dispatch(150, "/hot 微博");
  clock += 3600_000;
  fetchMock = async () => new Response("", { status: 500 });
  const fallback = await dispatch(150, "/hot 微博");
  assert.match(fallback.text, /微博热搜/);
  assert.match(fallback.text, /快照/);
  assert.equal(button(fallback, "hot:refresh:"), "#hot:refresh:weibo");
  assert.match((await dispatch(150, button(fallback, "hot:weibo:1"))).text, /热榜11/);
  clock = now;
  fetchMock = null;
});
