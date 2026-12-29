// 用真实 grammY 中间件分发模拟更新。禁用轮询和外网，写入隔离目录。
import { before, after, test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { InputFile } from "grammy";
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
    BACKUP_DIR:path.join(dir,"backups"),BACKUP_KEY:"",BACKUP_ENABLED:"false",MONITOR_ENABLED:"false",MONITOR_URLS:"",
    PRICE_SOURCE:"", EXPRESS_SOURCE:"",LLM_MODELS:"demo,demo2",LLM_RATES:"{}",LLM_API_KEY: "", GEMINI_API_KEY: "test", DEPLOY_NOTICE_ENABLED: "false", HOT_API_BASE_URL: "https://hot.invalid",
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
  ({bot}=await import("../bot.mjs"));
  {
    bot.botInfo = { id: 123, is_bot: true, username: "test_bot", first_name: "test" };
    bot.api.config.use(async (_, method, payload) => {
      calls.push({ method, ...payload });
      if (failSend && method === "sendMessage") throw new Error("模拟发送失败");
      const result = method === "getFile" ? { file_path: "mock" } :
        method === "getChatMember" ? { status: "member" } : { message_id: ++seq };
      return { ok: true, result };
    });
  }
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

test("工作台、跨库查询和详情重新授权，不跨群或跨用户",async()=>{
  const uid=201;
  await dispatch(uid,"/todo Docker文档");
  await dispatch(uid,"/save https://example.org/Docker #Docker");
  const full="X".repeat(2200)+"Docker精选";
  await dispatch(uid,{text:full,forward_origin:{type:"user"}});
  const page=await dispatch(uid,"/dashboard");
  assert.match(page.text,/未完成共 1 项.*\n.*1 篇未读/);
  const search=await dispatch(uid,"/find docker");
  assert.match(search.text,/全部 3 条/);
  assert.match(search.text,/Docker精选/);
  const view=button(search,"hub:f:");
  assert.match((await dispatch(202,view)).text,/失效/);
  assert.match((await dispatch(202,"/find Docker")).text,/没有匹配/);
  assert.match((await dispatch(uid,"/dashboard",-11)).text,/私聊/);
  assert.match((await dispatch(uid,"/find Docker",-11)).text,/私聊/);
  assert.match((await dispatch(uid,view,-11)).text,/私聊/);
  const note=(await dispatch(uid,"/saved")).reply_markup.inline_keyboard[0][0].callback_data;
  assert.equal((await dispatch(uid,"#"+note)).text,full);
  await dispatch(uid,button(page,"hub:find"));
  assert.match((await dispatch(uid,"Docker")).text,/全部 3 条/);
});
test("助理写操作需本人确认，防重复、超时和提前提醒",async()=>{
  const uid=203;
  const plan=await dispatch(uid,"记个待办 交周报");
  const yes=button(plan,"hub:yes:");
  assert.match((await dispatch(uid,"/todo")).text,/空的/);
  assert.match((await dispatch(204,yes)).text,/失效/);
  assert.match((await dispatch(uid,yes)).text,/已添加/);
  assert.match((await dispatch(uid,yes)).text,/失效/);
  assert.match((await dispatch(uid,"帮我看看今天还有什么没完成的事情")).text,/交周报/);
  assert.match((await dispatch(uid,"明天下午三点提醒我开会，提前半小时通知我")).text,/14:30.*\n.*15:00/);
  const expired=button(await dispatch(uid,"/assist 添加待办 过期"),"hub:yes:");
  clock+=600001;
  try{assert.match((await dispatch(uid,expired)).text,/失效/);}finally{clock=now;}
  assert.match((await dispatch(uid,"每天早上八点给我推送杭州天气和科技新闻")).text,/08:00.*杭州.*科技/);
});
test("跨来源订阅、暂停恢复和取消确认、偏好设置",async()=>{
  const uid=205;
  await dispatch(uid,"/deal add 大米");
  await dispatch(uid,"/fx add USD 7.30");
  const list=await dispatch(uid,"/subs");
  assert.match(list.text,/好价.*\n.*\n\n.*汇率/);
  const pause=button(list,"hub:pause:fx");
  assert.match((await dispatch(206,pause)).text,/失效/);
  const stopped=await dispatch(uid,pause);
  assert.match(stopped.text,/已暂停/);
  assert.doesNotMatch((await dispatch(uid,button(stopped,"hub:resume:fx"))).text,/已暂停/);
  const remove=await dispatch(uid,button(list,"hub:remove:deal"));
  assert.match((await dispatch(uid,button(remove,"hub:yes:"))).text,/共 1 条/);
  assert.match((await dispatch(uid,"/settings quiet 22:00-07:00")).text,/22:00-07:00/);
  assert.match((await dispatch(uid,"/memory")).text,/已关闭/);
  assert.match((await dispatch(uid,"/memory on")).text,/已开启/);
  assert.match((await dispatch(uid,"/model demo2")).text,/当前模型 demo2/);
  assert.match((await dispatch(uid,"/usage")).text,/暂无记录/);
});
test("备份与监控仅管理员可用，使用隔离数据库，简报关闭时必须选择",async()=>{
  assert.match((await dispatch(207,"/backup now")).text,/仅管理员/);
  assert.match((await dispatch(101,"/backup now")).text,/校验通过/);
  assert.match((await dispatch(101,"/backup verify")).text,/校验通过/);
  assert.match((await dispatch(207,"/monitor")).text,/仅管理员/);
  assert.match((await dispatch(101,"/monitor")).text,/未开启/);
  await dispatch(207,"#dgtAll");
  const choice=await dispatch(207,"/digest off");
  assert.match(choice.text,/如何处理/);
  await dispatch(207,button(choice,"dgtS:stop:off"));
  assert.match((await dispatch(207,"/digest")).text,/天气=关闭/);
  assert.match((await dispatch(207,"/evening")).text,/明日提醒/);
  assert.match((await dispatch(207,"/evening time 20:15")).text,/20:15/);
});
test("个人工具统计、只读提取、文件问答授权及查询源开关",async()=>{
  const uid=208;
  await dispatch(uid,"/bill 12.50 午饭");
  await dispatch(uid,"/bill +100 退款");
  assert.match((await dispatch(uid,"/bill")).text,/结余 87.50/);
  await dispatch(uid,"/habit add 跑步");
  await dispatch(uid,"/habit done 3");
  assert.match((await dispatch(uid,"/habit done 3")).text,/连续 1 天/);
  await dispatch(uid,"/countdown add 2027-01-17 考试");
  assert.match((await dispatch(uid,"/countdown")).text,/还有 2 天/);
  await dispatch(uid,"/checkin");
  assert.match((await dispatch(uid,"/checkin")).text,/已经签到/);
  assert.match((await dispatch(uid,"/timezone Europe/London")).text,/Europe\/London/);
  assert.match((await dispatch(uid,"/price")).text,/暂未启用/);
  assert.match((await dispatch(uid,"/express")).text,/暂未启用/);
  fetchMock=async()=>new Response("正文内容");
  await dispatch(uid,{document:{file_id:"demo",file_name:"abc.txt",file_size:20}});
  fetchMock=null;
  assert.match((await dispatch(uid,"/doc 1 原文")).text,/正文内容/);
  assert.match((await dispatch(uid,"/doc 1")).text,/尚未配置/);
  assert.match((await dispatch(uid,"/files abc")).text,/abc.txt/);
  assert.match((await dispatch(uid,"/pomo 5")).text,/第 1 轮/);
  assert.match((await dispatch(uid,"/pomo")).text,/剩余 5 分钟/);
});


test("同一用户新文件不受旧清空确认影响，点取消即作废",async()=>{
  const uid=209;
  fetchMock=async()=>new Response("mock");
  const doc={document:{file_id:"mock",file_name:"sample.txt",file_size:4}};
  await dispatch(uid,doc);
  const clear=button(await dispatch(uid,"/files clear"),"library:clear:");
  await dispatch(uid,doc);
  assert.match((await dispatch(uid,clear)).text,/列表已变化/);
  const again=button(await dispatch(uid,"/files clear"),"library:clear:");
  await dispatch(uid,again.replace("clear","cancel"));
  assert.match((await dispatch(uid,again)).text,/失效/);
  assert.equal(json("files")[uid].length,2);
  fetchMock=null;
});

test("天气临时失败走重试，暂停后的订阅不会再次触发",async()=>{
  const uid=210;
  const weather=async url=>url.includes("geocoding")
    ? Response.json({results:[{name:"测试城市",latitude:1,longitude:2}]})
    : Response.json({current:{apparent_temperature:22,temperature_2m:20},daily:{temperature_2m_max:[23],temperature_2m_min:[10],precipitation_probability_max:[40]}});
  fetchMock=weather;
  await dispatch(uid,"/subscribe 测试城市");
  const next=Date.now()+2*86400000;
  clock=next;
  try {
    fetchMock=async()=>{throw new Error("暂时中断");};
    await jobs.get("weatherTick")();
    assert.match((await dispatch(uid,"/subs")).text,/天气接口暂不可用/);
    fetchMock=weather;
    clock+=61000;
    calls.length=0;
    await jobs.get("processDeliveries")();
    assert.ok(calls.some(c=>c.chat_id===uid&&c.text.includes("测试城市")));
    await dispatch(uid,button(await dispatch(uid,"/subs"),"hub:pause:weather"));
    clock+=86400000;
    calls.length=0;
    await jobs.get("weatherTick")();
    assert.ok(!calls.some(c=>c.chat_id===uid));
  } finally {clock=now;fetchMock=null;}
});
