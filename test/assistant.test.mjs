import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "../db.mjs";
import { stateStore } from "../workspace.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-assist-"));
let bot,
  seq = 0,
  answer;
const calls = [],
  requests = [];
before(async () => {
  Object.assign(process.env, {
    BOT_TOKEN: "123:mock",
    PROXY_URL: "",
    ALLOWED_USER_IDS: "",
    ADMIN_USER_IDS: "",
    DATA_DIR: dir,
    BOT_DB_PATH: ":memory:",
    LLM_API_KEY: "fake",
    LLM_BASE_URL: "https://test.invalid",
    LLM_MODEL: "basic",
    LLM_MODELS: "advanced",
    LLM_RATES: "{}",
    DEPLOY_NOTICE_ENABLED: "false",
    BACKUP_ENABLED: "false",
    MONITOR_ENABLED: "false",
  });
  mock.method(globalThis, "setTimeout", () => ({ unref() {} }));
  mock.method(globalThis, "setInterval", () => ({ unref() {} }));
  mock.method(globalThis, "fetch", async (url, opts) => {
    if (url.includes("api.telegram.org/file/")) return new Response("测试文件的文字");
    assert.equal(url, "https://test.invalid/chat/completions");
    const req = JSON.parse(opts.body);
    requests.push(req);
    const content = await answer(req);
    return Response.json({ choices: [{ message: { content } }], usage: { prompt_tokens: 11, completion_tokens: 22 } });
  });
  ({ bot } = await import("../bot.mjs"));
  bot.botInfo = { id: 123, is_bot: true, username: "demo_bot", first_name: "demo" };
  bot.api.config.use(async (_, method, payload) => {
    const result = method === "getFile" ? { file_path: "mock" } : { message_id: ++seq };
    if (method === "sendMessage") calls.push({ ...payload, ...result });
    return { ok: true, result };
  });
});
after(() => {
  mock.restoreAll();
  fs.rmSync(dir, { recursive: true, force: true });
});
async function dispatch(id, input, replyId) {
  const from = { id, is_bot: false, first_name: "demo" };
  const message = { message_id: ++seq, date: Math.floor(Date.now() / 1000), from, chat: { id, type: "private" } };
  const update = { update_id: seq };
  if (typeof input === "string" && input.startsWith("#")) {
    update.callback_query = { id: String(seq), from, message, data: input.slice(1), chat_instance: "mock" };
  } else {
    if (typeof input === "string") {
      message.text = input;
      if (input.startsWith("/"))
        message.entities = [{ type: "bot_command", offset: 0, length: input.split(" ")[0].length }];
    } else Object.assign(message, input);
    if (replyId) message.reply_to_message = { message_id: replyId };
    update.message = message;
  }
  await bot.handleUpdate(update);
  return calls.findLast((c) => c.chat_id === id);
}
const confirm = (msg) => "#" + msg.reply_markup.inline_keyboard[0][0].callback_data;

test("模型识别只接受白名单，用户确认后执行，普通对话默认不提取记忆", async () => {
  answer = () => JSON.stringify({ action: "remove", value: "weather" });
  assert.match((await dispatch(301, "/assist 帮我处理")).text, /未识别/);
  answer = () => JSON.stringify({ action: "todo", value: "带电脑" });
  const msg = await dispatch(301, "/assist 我想记一件重要的事");
  assert.match((await dispatch(301, "/todo")).text, /空的/);
  await dispatch(301, confirm(msg));
  assert.match((await dispatch(301, "/todo")).text, /带电脑/);
  await dispatch(301, "/ai");
  const n = requests.length;
  await dispatch(301, "我平时很喜欢清晨打篮球");
  assert.equal(requests.length, n + 1);
  assert.match((await dispatch(301, "/usage")).text, /输入 33/);
});
test("慢请求不会阻塞其他聊天，同一聊天保持顺序且模型配置隔离", async () => {
  const block = Promise.withResolvers(),
    started = Promise.withResolvers();
  answer = async (req) => {
    if (req.messages.at(-1).content === "慢请求") {
      started.resolve();
      await block.promise;
    }
    return req.model;
  };
  await dispatch(302, "/model advanced");
  const slow = dispatch(302, "/ask 慢请求");
  await started.promise;
  const queued = dispatch(302, "/ping");
  try {
    assert.equal((await dispatch(303, "/ask 普通")).text, "basic");
    assert.ok(!calls.some((c) => c.chat_id === 302 && c.text === "pong"));
  } finally {
    block.resolve();
  }
  await Promise.all([slow, queued]);
  assert.deepEqual(
    calls
      .filter((c) => c.chat_id === 302)
      .slice(-2)
      .map((c) => c.text),
    ["advanced", "pong"],
  );
});
test("解析文件必须确认，取消不发送，追问和归档搜索只对本人有效", async () => {
  answer = () => "文件摘要";
  const n = requests.length;
  await dispatch(304, { document: { file_id: "a", file_name: "原文.txt", file_size: 50 } });
  const first = confirm(await dispatch(304, "/doc 1"));
  await dispatch(304, first.replace("yes", "no"));
  await dispatch(304, first);
  assert.equal(requests.length, n);
  const yes = confirm(await dispatch(304, "/doc 1 总结"));
  assert.match((await dispatch(305, yes)).text, /失效/);
  const summary = await dispatch(304, yes);
  assert.equal(requests.length, n + 1);
  await dispatch(304, "/ask 解释", summary.message_id);
  assert.match(JSON.stringify(requests.at(-1)), /测试文件的文字.*文件摘要.*解释/);
  await dispatch(304, "#hist:enable");
  await dispatch(304, "/ask 专属内容");
  const search = await dispatch(304, "/find 专属内容");
  assert.match(search.text, /聊天归档/);
  assert.match((await dispatch(305, "/find 专属内容")).text, /没有匹配/);
  await dispatch(304, "#hist:disable");
  assert.match((await dispatch(304, confirm(search))).text, /失效/);
});
test("JSON 首次迁移后 SQLite 为准，重启不重复导入", () => {
  const file = path.join(dir, "legacy.json"),
    dbPath = path.join(dir, "persist.sqlite");
  fs.writeFileSync(file, JSON.stringify({ nextId: 2, items: [{ id: 1 }] }));
  const db = openDb(dbPath);
  const store = stateStore(db);
  const rows = store.importFile("gh", file, { items: [] });
  rows.items[0].paused = true;
  store.put(0, "gh", rows);
  db.close();
  const again = openDb(dbPath);
  assert.equal(stateStore(again).importFile("gh", file, { items: [] }).items[0].paused, true);
  again.close();
});
