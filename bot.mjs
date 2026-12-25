import { Bot, InlineKeyboard } from "grammy";
import rateLimiterPkg from "@grammyjs/ratelimiter";
const { limit: rateLimiter } = rateLimiterPkg.default ?? rateLimiterPkg;
import { SocksProxyAgent } from "socks-proxy-agent";
import { HttpsProxyAgent } from "https-proxy-agent";

const token = process.env.BOT_TOKEN;
if (!token) {
  console.error("缺少 BOT_TOKEN：请在 .env 里填入从 @BotFather 拿到的 token");
  process.exit(1);
}

// 可选代理：直连不了 Telegram 时在 .env 里设 PROXY_URL
const proxyUrl = process.env.PROXY_URL?.trim();
let client;
if (proxyUrl) {
  const agent = proxyUrl.startsWith("socks")
    ? new SocksProxyAgent(proxyUrl, { timeout: 60_000 })
    : new HttpsProxyAgent(proxyUrl, { timeout: 60_000 });
  client = { baseFetchConfig: { agent, compress: true } };
  console.log(`使用代理：${proxyUrl}`);
}

const bot = new Bot(token, client ? { client } : undefined);

// 防刷屏限流：每分钟每用户最多 20 条，超了提示稍后再试
bot.use(
  rateLimiter({
    timeFrame: 60_000,
    limit: 20,
    onLimitExceeded: (ctx) =>
      ctx.reply("发送太频繁了，请稍后再试（每分钟最多 20 条）"),
  }),
);

const helpText = [
  "命令：",
  "/start - 打招呼（带按钮菜单）",
  "/ping - 测活",
  "/time - 当前时间",
  "/weather <城市> - 查天气，如 /weather 北京",
  "/subscribe <城市> - 每天 8:00 推送该城市天气",
  "/mysubs - 查看订阅；/unsubscribe 取消",
  "/news - 知乎日报热榜",
  "/remind <分钟> <内容> - 提醒我，如 /remind 30 喝水",
  "/ai - 开/关 AI 聊天模式（开启后直接发文字即可对话）",
  "/ask <问题> - 问 AI 一个问题（一次性）",
  "/todo - 待办清单（/todo 加事项、/todo done 编号 完成）",
  "/search <关键词> - 联网搜索（DuckDuckGo）",
  "/rss add <链接> [名称] - 订阅 RSS 源，有更新自动推送；/rss del 编号 删除",
  "/deal add <关键词> [商城] - 订阅好价羊毛，命中京东/淘宝/拼多多等优惠自动推送",
  "/deal find <关键词> - 立即搜最近全平台好价",
  "发图片 - 自动 OCR 识别文字 + AI 解读",
  "",
  "直接发文字我会原样回你（AI 模式下则与 AI 对话）；图片/语音/文件/贴纸也能收到回复。",
].join("\n");

// ---------- 主菜单（内联按钮） ----------
const pendingCity = new Set(); // 等待用户发送城市名
function mainMenu() {
  return new InlineKeyboard()
    .text("🌤️ 天气", "wm").text("📰 知乎热榜", "news").row()
    .text("🔎 联网搜索开关", "web").text("🤖 AI 模式开关", "ai").row()
    .text("🛒 好价羊毛", "deal").row()
    .text("✅ 我的待办", "todo").text("❓ 全部命令", "help");
}

// 天气子菜单：城市来自用户订阅，可动态增删
function weatherMenu(chatId) {
  const subs = loadSubs();
  const entry = subs[String(chatId)];
  const cities = entry?.cities ?? (entry?.city ? [entry.city] : []);
  const kb = new InlineKeyboard();
  cities.forEach((c, i) => {
    kb.text(`🌤️ ${c}`, `w:${c}`);
    if (i % 2 === 1) kb.row();
  });
  if (cities.length % 2 === 1) kb.row();
  kb.text("➕ 添加城市", "addcity").row();
  kb.text("🗑️ 删除城市", "delcity").row().text("« 返回", "back");
  return kb;
}
bot.callbackQuery("wm", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.editMessageText("🌤️ 天气中心：点城市查天气，也可以添加/删除", {
    reply_markup: weatherMenu(ctx.chat.id),
  }).catch(() => ctx.reply("🌤️ 天气中心", { reply_markup: weatherMenu(ctx.chat.id) }));
});
bot.callbackQuery("back", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.editMessageText("主菜单：", { reply_markup: mainMenu() }).catch(() => {});
});
bot.callbackQuery("addcity", async (ctx) => {
  await ctx.answerCallbackQuery();
  pendingCity.add(String(ctx.chat.id));
  ctx.reply("请直接发送城市名（如：杭州），我会查询并加入你的天气菜单。");
});
bot.callbackQuery("delcity", async (ctx) => {
  await ctx.answerCallbackQuery();
  const subs = loadSubs();
  const entry = subs[String(ctx.chat.id)];
  const cities = entry?.cities ?? (entry?.city ? [entry.city] : []);
  if (!cities.length) return ctx.reply("还没有城市可删。");
  const kb = new InlineKeyboard();
  cities.forEach((c, i) => {
    kb.text(`✖️ ${c}`, `dc:${c}`);
    if (i % 2 === 1) kb.row();
  });
  if (cities.length % 2 === 1) kb.row();
  kb.text("« 返回", "wm");
  ctx.reply("点要删除的城市：", { reply_markup: kb });
});
bot.callbackQuery(/^dc:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const city = ctx.match[1];
  const subs = loadSubs();
  const entry = subs[String(ctx.chat.id)];
  if (entry?.cities) {
    entry.cities = entry.cities.filter((c) => c !== city);
    if (!entry.cities.length) delete subs[String(ctx.chat.id)];
  } else if (entry?.city === city) {
    delete subs[String(ctx.chat.id)];
  }
  try {
    saveSubs(subs);
    ctx.reply(`已删除「${city}」`);
  } catch (e) {
    ctx.reply("删除失败：" + e.message);
  }
});

bot.command("start", async (ctx) => {
  await ctx.reply("你好，我上线了！点下面的按钮直接用：", {
    reply_markup: mainMenu(),
  });
});
bot.command("help", (ctx) => ctx.reply(helpText, { reply_markup: mainMenu() }));

bot.callbackQuery(/^w:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const city = ctx.match[1];
  try {
    const w = await fetchWeather(city);
    if (!w) return ctx.reply(`没找到城市「${city}」`);
    ctx.reply(w.text);
  } catch {
    ctx.reply("天气查询失败，稍后再试。");
  }
});
bot.callbackQuery("news", async (ctx) => {
  await ctx.answerCallbackQuery();
  try {
    const xml = await fetch("https://www.zhihu.com/rss", {
      headers: { "User-Agent": "Mozilla/5.0" },
    }).then((r) => r.text());
    const titles = extractText(xml, "title", 6).slice(1);
    ctx.reply(["📰 知乎日报热榜：", ...titles.map((t, i) => `${i + 1}. ${t}`)].join("\n"));
  } catch {
    ctx.reply("新闻获取失败，稍后再试。");
  }
});
bot.callbackQuery("ai", async (ctx) => {
  await ctx.answerCallbackQuery();
  toggleAI(ctx);
});
bot.callbackQuery("help", async (ctx) => {
  await ctx.answerCallbackQuery();
  ctx.reply(helpText, { reply_markup: mainMenu() });
});
bot.callbackQuery("todo", async (ctx) => {
  await ctx.answerCallbackQuery();
  showTodo(ctx);
});
bot.command("ping", (ctx) => ctx.reply("pong"));

bot.command("time", (ctx) => {
  const now = new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" });
  ctx.reply(`北京时间：${now}`);
});

// ---------- 每日天气推送 ----------
import fs from "node:fs";

const DATA_DIR = "/app/data";
const SUBS_FILE = `${DATA_DIR}/subs.json`;

function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}
function saveJson(file, obj) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(obj, null, 2));
  } catch (e) {
    console.error("保存数据失败：", file, e);
    throw new Error("保存数据失败（数据目录权限问题）");
  }
}

function loadSubs() {
  return loadJson(SUBS_FILE, {});
}
function saveSubs(subs) {
  saveJson(SUBS_FILE, subs);
}

async function fetchWeather(city) {
  const geo = await fetch(
    `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=zh`,
  ).then((r) => r.json());
  const loc = geo.results?.[0];
  if (!loc) return null;
  const w = await fetch(
    `https://api.open-meteo.com/v1/forecast?latitude=${loc.latitude}&longitude=${loc.longitude}` +
      `&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m` +
      `&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=1`,
  ).then((r) => r.json());
  const c = w.current;
  const d = w.daily;
  return {
    text: [
      `🌤️ ${loc.name} 每日天气`,
      `现在：${c.temperature_2m}°C（体感 ${c.apparent_temperature}°C），风 ${c.wind_speed_10m} km/h`,
      `今天：${d.temperature_2m_min[0]} ~ ${d.temperature_2m_max[0]}°C，降水概率 ${d.precipitation_probability_max[0] ?? 0}%`,
    ].join("\n"),
  };
}

bot.command("weather", async (ctx) => {
  const city = (ctx.match ?? "").trim();
  if (!city) return ctx.reply("用法：/weather 北京");
  try {
    const w = await fetchWeather(city);
    if (!w) return ctx.reply(`没找到城市「${city}」`);
    ctx.reply(w.text);
  } catch (e) {
    console.error("weather 出错：", e);
    ctx.reply("天气查询失败，稍后再试。");
  }
});

// /subscribe 城市 -> 加入每日推送列表（多城市）；/unsubscribe 清空；/mysubs 查看
function citiesOf(subs, chatId) {
  const entry = subs[String(chatId)];
  if (entry?.cities) return entry.cities;
  if (entry?.city) return [entry.city];
  return [];
}
bot.command("subscribe", async (ctx) => {
  const city = (ctx.match ?? "").trim();
  if (!city) return ctx.reply("用法：/subscribe 杭州（也可用菜单：/start → 天气 → 添加城市）");
  const w = await fetchWeather(city).catch(() => null);
  if (!w) return ctx.reply(`没找到城市「${city}」`);
  const subs = loadSubs();
  const list = citiesOf(subs, ctx.chat.id);
  if (!list.includes(city)) list.push(city);
  subs[String(ctx.chat.id)] = { cities: list, chatId: ctx.chat.id };
  try {
    saveSubs(subs);
  } catch (e) {
    return ctx.reply("订阅失败：" + e.message);
  }
  ctx.reply(`✅ 已添加「${city}」。当前订阅：${list.join("、")}（每天 8:00 推送）`);
});

bot.command("unsubscribe", (ctx) => {
  const subs = loadSubs();
  delete subs[String(ctx.chat.id)];
  saveSubs(subs);
  ctx.reply("已取消全部天气订阅。");
});

bot.command("mysubs", (ctx) => {
  const list = citiesOf(loadSubs(), ctx.chat.id);
  ctx.reply(list.length ? `当前订阅：${list.join("、")}（每天 8:00）` : "还没有订阅，发 /subscribe 城市 或用 /start 菜单添加。");
});

async function pushDaily() {
  const subs = loadSubs();
  for (const [id, entry] of Object.entries(subs)) {
    const cities = entry?.cities ?? (entry?.city ? [entry.city] : []);
    for (const city of cities) {
      try {
        const w = await fetchWeather(city);
        if (w) await bot.api.sendMessage(id, w.text);
      } catch (e) {
        console.error("推送失败：", e);
      }
    }
  }
}

// 每天北京时间 8:00 检查（容器内用 UTC 时钟，换算为 0 点 UTC）
setInterval(() => {
  const now = new Date();
  const bj = new Date(now.getTime() + 8 * 3600_000);
  if (bj.getUTCHours() === 8 && bj.getUTCMinutes() < 1) pushDaily();
}, 60_000);
// 启动时补跑一次当天的 8 点任务（避免容器在 8 点后重启漏推）
{
  const bj = new Date(Date.now() + 8 * 3600_000);
  if (bj.getUTCHours() >= 8 && bj.getUTCHours() < 9) setTimeout(pushDaily, 15_000);
}

// ---------- 3. 外部能力：新闻 RSS + 提醒 ----------
function extractText(xml, tag, max = 5) {
  const re = new RegExp(`<${tag}[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?<\\/${tag}>`, "g");
  const out = [];
  let m;
  while ((m = re.exec(xml)) && out.length < max) out.push(m[1].trim());
  return out;
}

bot.command("news", async (ctx) => {
  try {
    const xml = await fetch("https://www.zhihu.com/rss", {
      headers: { "User-Agent": "Mozilla/5.0" },
    }).then((r) => r.text());
    const titles = extractText(xml, "title", 6).slice(1); // 第一个是频道名
    const links = extractText(xml, "link", 5);
    const lines = titles.map((t, i) => `${i + 1}. ${t}`);
    ctx.reply(["📰 知乎日报热榜：", ...lines].join("\n"));
  } catch (e) {
    console.error("news 出错：", e);
    ctx.reply("新闻获取失败，稍后再试。");
  }
});

bot.command("remind", (ctx) => {
  const parts = (ctx.match ?? "").trim().match(/^(\d+)\s*(.*)$/);
  if (!parts) return ctx.reply("用法：/remind 30 喝水（30 分钟后提醒你）");
  const minutes = Number(parts[1]);
  const text = parts[2] || "到时间啦！";
  if (minutes < 1 || minutes > 60 * 24 * 7)
    return ctx.reply("提醒时长请在 1 分钟 ~ 7 天之间");
  ctx.reply(`好的，${minutes} 分钟后提醒你：${text}`);
  setTimeout(() => {
    ctx.reply(`⏰ 提醒：${text}`).catch(() => {});
  }, minutes * 60_000);
});

// ---------- 2. 更多消息类型 ----------
bot.on("message:voice", (ctx) => ctx.reply("收到语音 🎤（暂时不支持转文字）"));
bot.on("message:video", (ctx) => ctx.reply("收到视频 🎬"));
bot.on("message:document", (ctx) =>
  ctx.reply(`收到文件：${ctx.message.document.file_name ?? "未命名"}`),
);
bot.on("message:sticker", (ctx) => ctx.reply(`收到贴纸 ${ctx.message.sticker.emoji ?? "🙂"}`));
bot.on("message:location", (ctx) => {
  const l = ctx.message.location;
  ctx.reply(`收到位置：${l.latitude}, ${l.longitude}`);
});
bot.on("edited_message", (ctx) =>
  ctx.reply("看到你改了消息（不会重新处理原内容）").catch(() => {}),
);

// ---------- AI 聊天（OpenAI 兼容） ----------
const LLM_BASE = process.env.LLM_BASE_URL?.replace(/\/$/, "");
const LLM_KEY = process.env.LLM_API_KEY;
const LLM_MODEL = process.env.LLM_MODEL || "xing4.1-preview";
const aiState = loadJson(`${DATA_DIR}/ai_state.json`, {}); // { chatId: { enabled, history: [] } }
const AI_SYSTEM =
  "你是 Telegram 群里的 AI 助手，用简体中文简洁回答，必要时可用 Markdown。";

function aiOf(chatId) {
  const id = String(chatId);
  if (!aiState[id]) aiState[id] = { enabled: false, history: [] };
  return aiState[id];
}
function saveAiState() {
  saveJson(`${DATA_DIR}/ai_state.json`, aiState);
}
function toggleAI(ctx) {
  const s = aiOf(ctx.chat.id);
  if (s.enabled) {
    s.enabled = false;
    s.history = [];
    saveAiState();
    ctx.reply("AI 聊天模式已关闭，恢复原样回显。");
  } else {
    s.enabled = true;
    saveAiState();
    ctx.reply(
      `🤖 AI 聊天模式已开启（模型：${LLM_MODEL}）。\n现在直接发文字就是和 AI 对话，上下文连续。再发 /ai 关闭。`,
    );
  }
}

async function chatAI(messages) {
  const r = await fetch(`${LLM_BASE}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${LLM_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model: LLM_MODEL, messages }),
  }).then((res) => res.json());
  if (r.error) throw new Error(r.error.message ?? JSON.stringify(r));
  const msg = r.choices?.[0]?.message;
  const text = (msg?.content || "").trim();
  if (!text) throw new Error("AI 返回为空");
  return text;
}

function pushHistory(chatId, role, content) {
  const s = aiOf(chatId);
  s.history.push({ role, content });
  while (s.history.length > 20) s.history.shift();
  saveAiState();
}

bot.command("ai", (ctx) => toggleAI(ctx));

bot.command("ask", async (ctx) => {
  const q = (ctx.match ?? "").trim();
  if (!q) return ctx.reply("用法：/ask 北京有什么好吃的");
  if (!LLM_KEY) return ctx.reply("未配置 LLM_API_KEY");
  await ctx.reply("思考中…");
  try {
    const answer = await chatAI([
      { role: "system", content: AI_SYSTEM },
      { role: "user", content: q },
    ]);
    ctx.reply(answer);
  } catch (e) {
    console.error("ask 出错：", e);
    ctx.reply("AI 调用失败：" + (e.message ?? e));
  }
});

// 普通文本消息：待添加城市 → AI 模式对话（可联网）→ 回显
bot.on("message:text", async (ctx) => {
  const id = String(ctx.chat.id);
  // 1) 正在等待城市名（点过「添加城市」）
  if (pendingCity.has(id)) {
    const city = ctx.message.text.trim();
    pendingCity.delete(id);
    const w = await fetchWeather(city).catch(() => null);
    if (!w) {
      ctx.reply(`没找到城市「${city}」，请确认名字后重试（点菜单 ➕ 添加城市）`);
      return;
    }
    const subs = loadSubs();
    const list = citiesOf(subs, ctx.chat.id);
    if (!list.includes(city)) list.push(city);
    subs[id] = { cities: list, chatId: ctx.chat.id };
    try {
      saveSubs(subs);
    } catch (e) {
      return ctx.reply("保存失败：" + e.message);
    }
    return ctx.reply(`${w.text}\n\n✅ 已加入你的天气菜单`, {
      reply_markup: weatherMenu(ctx.chat.id),
    });
  }
  // 2) 正在等待好价订阅（点过「添加订阅」）
  if (pendingDeal.has(id)) {
    const parts = ctx.message.text.trim().split(/\s+/);
    pendingDeal.delete(id);
    const list = dealsOf(ctx.chat.id);
    const rule = { kw: parts[0], mall: parts[1] || "" };
    if (list.some((r) => r.kw === rule.kw && r.mall === rule.mall)) {
      return ctx.reply("这个订阅已经存在了。");
    }
    list.push(rule);
    saveDeals();
    return ctx.reply(`✅ 已订阅好价：关键词「${rule.kw}」${rule.mall ? `｜商城「${rule.mall}」` : "｜全平台"}，命中后自动推送。`, {
      reply_markup: mainMenu(),
    });
  }
  // 3) AI 模式
  const s = aiOf(ctx.chat.id);
  if (!s.enabled) return ctx.reply("你说的是：" + ctx.message.text);
  if (!LLM_KEY) return ctx.reply("未配置 LLM_API_KEY");
  let contextMsgs = [];
  if (s.web) {
    try {
      const results = await webSearch(ctx.message.text, 5);
      if (results.length) {
        contextMsgs = [{
          role: "system",
          content: `以下是联网搜索到的参考资料（可能有时效信息），回答时酌情引用：\n${results.join("\n")}`,
        }];
      }
    } catch (e) {
      console.error("联网搜索失败：", e.message);
    }
  }
  pushHistory(ctx.chat.id, "user", ctx.message.text);
  try {
    const answer = await chatAI([
      { role: "system", content: AI_SYSTEM },
      ...contextMsgs,
      ...aiOf(ctx.chat.id).history,
    ]);
    pushHistory(ctx.chat.id, "assistant", answer);
    ctx.reply(answer);
  } catch (e) {
    console.error("AI 对话出错：", e);
    aiOf(ctx.chat.id).history.pop(); // 失败不留下坏上下文
    saveAiState();
    ctx.reply("AI 调用失败：" + (e.message ?? e));
  }
});

// ---------- 待办清单（持久化） ----------
const TODO_FILE = `${DATA_DIR}/todo.json`;
const todos = loadJson(TODO_FILE, {}); // { chatId: [{text, done}] }
function todosOf(chatId) {
  const id = String(chatId);
  if (!todos[id]) todos[id] = [];
  return todos[id];
}
function saveTodos() {
  try {
    saveJson(TODO_FILE, todos);
  } catch (e) {
    console.error("保存待办失败：", e);
  }
}
function todoKeyboard(chatId) {
  const list = todosOf(chatId);
  if (!list.length) return undefined;
  const kb = new InlineKeyboard();
  list.forEach((t, i) => kb.text(t.done ? `✅ ${i + 1}` : `⬜ ${i + 1}`, `td:${i}`));
  kb.row().text("🗑️ 清除已完成", "td:clear");
  return kb;
}
function showTodo(ctx) {
  const list = todosOf(ctx.chat.id);
  if (!list.length) return ctx.reply("待办清单是空的。加一条：/todo 买牛奶");
  const lines = list.map(
    (t, i) => `${t.done ? "✅" : "⬜"} ${i + 1}. ${t.text}`,
  );
  ctx.reply(["📋 我的待办：", ...lines, "", "点按钮切换完成状态"].join("\n"), {
    reply_markup: todoKeyboard(ctx.chat.id),
  });
}
bot.command("todo", (ctx) => {
  const arg = (ctx.match ?? "").trim();
  const list = todosOf(ctx.chat.id);
  if (!arg) return showTodo(ctx);
  const doneMatch = arg.match(/^(done|del)\s+(\d+)$/);
  if (doneMatch) {
    const i = Number(doneMatch[2]) - 1;
    if (i < 0 || i >= list.length) return ctx.reply("编号不存在");
    if (doneMatch[1] === "del") list.splice(i, 1);
    else list[i].done = true;
    saveTodos();
    return showTodo(ctx);
  }
  if (arg === "clear") {
    todosOf(ctx.chat.id);
    todos[String(ctx.chat.id)] = list.filter((t) => !t.done);
    saveTodos();
    return showTodo(ctx);
  }
  list.push({ text: arg, done: false });
  saveTodos();
  showTodo(ctx);
});
bot.callbackQuery(/^td:(.+)$/, (ctx) => {
  const list = todosOf(ctx.chat.id);
  const arg = ctx.match[1];
  if (arg === "clear") {
    todos[String(ctx.chat.id)] = list.filter((t) => !t.done);
  } else {
    const i = Number(arg);
    if (list[i]) list[i].done = !list[i].done;
  }
  saveTodos();
  ctx.answerCallbackQuery();
  if (list.length) {
    const lines = todosOf(ctx.chat.id).map(
      (t, i) => `${t.done ? "✅" : "⬜"} ${i + 1}. ${t.text}`,
    );
    ctx.editMessageText(["📋 我的待办：", ...lines].join("\n"), {
      reply_markup: todoKeyboard(ctx.chat.id),
    }).catch(() => showTodo(ctx));
  } else {
    ctx.reply("待办清单清空了 🎉");
  }
});

// ---------- 联网搜索（DuckDuckGo）+ /search ----------
async function webSearch(query, max = 5) {
  const html = await fetch(
    `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`,
    { headers: { "User-Agent": "Mozilla/5.0" } },
  ).then((r) => r.text());
  const out = [];
  const re = /<a[^>]*class=['"]result-link['"][^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html)) && out.length < max) {
    out.push(m[1].replace(/<[^>]+>/g, "").trim());
  }
  if (!out.length) {
    // 兜底：抓普通链接
    const re2 = /<a[^>]*href=['"](https?:\/\/[^'"]+)['"][^>]*>([\s\S]*?)<\/a>/g;
    while ((m = re2.exec(html)) && out.length < max) {
      const t = m[2].replace(/<[^>]+>/g, "").trim();
      if (t && !m[1].includes("duckduckgo")) out.push(t);
    }
  }
  return out;
}
bot.command("search", async (ctx) => {
  const q = (ctx.match ?? "").trim();
  if (!q) return ctx.reply("用法：/search 今天新闻");
  await ctx.reply("搜索中…");
  try {
    const results = await webSearch(q);
    ctx.reply(
      results.length
        ? ["🔎 搜索结果：", ...results.map((r, i) => `${i + 1}. ${r}`)].join("\n")
        : "没搜到结果。",
    );
  } catch (e) {
    console.error("search 出错：", e);
    ctx.reply("搜索失败，稍后再试。");
  }
});
bot.callbackQuery("web", async (ctx) => {
  await ctx.answerCallbackQuery();
  const s = aiOf(ctx.chat.id);
  s.web = !s.web;
  saveAiState();
  ctx.reply(
    s.web
      ? "🔎 AI 联网已开启：AI 对话前会先搜索资料再回答（需要先开 AI 模式）"
      : "AI 联网已关闭。",
  );
});

// ---------- RSS 任意源订阅 ----------
const RSS_FILE = `${DATA_DIR}/rss.json`;
const rssFeeds = loadJson(RSS_FILE, {}); // { chatId: [{name, url, seen: [link...]}] }
function rssOf(chatId) {
  const id = String(chatId);
  if (!rssFeeds[id]) rssFeeds[id] = [];
  return rssFeeds[id];
}
function saveRss() {
  try {
    saveJson(RSS_FILE, rssFeeds);
  } catch (e) {
    console.error("保存 RSS 失败：", e);
  }
}
bot.command("rss", (ctx) => {
  const arg = (ctx.match ?? "").trim();
  const list = rssOf(ctx.chat.id);
  if (!arg) {
    return ctx.reply(
      list.length
        ? ["📡 你的 RSS 订阅：", ...list.map((f, i) => `${i + 1}. ${f.name}（每 15 分钟检查更新）`)].join("\n")
        : "用法：/rss add <RSS链接> 添加订阅；/rss del 编号 删除",
    );
  }
  const add = arg.match(/^add\s+(\S+)\s*(.*)$/);
  if (add) {
    list.push({ name: add[2] || "未命名", url: add[1], seen: [] });
    saveRss();
    return ctx.reply(`✅ 已订阅 RSS（${add[2] || add[1]}），有更新会推送。`);
  }
  const del = arg.match(/^del\s+(\d+)$/);
  if (del) {
    const i = Number(del[1]) - 1;
    if (i < 0 || i >= list.length) return ctx.reply("编号不存在");
    const [gone] = list.splice(i, 1);
    saveRss();
    return ctx.reply(`已删除：${gone.name}`);
  }
  ctx.reply("用法：/rss add <RSS链接> [名称] 或 /rss del 编号");
});
async function checkRss() {
  for (const [id, list] of Object.entries(rssFeeds)) {
    for (const feed of list) {
      try {
        const xml = await fetch(feed.url, {
          headers: { "User-Agent": "Mozilla/5.0" },
        }).then((r) => r.text());
        const titles = extractText(xml, "title", 10);
        const links = extractText(xml, "link", 10);
        if (!feed.seen.length) {
          feed.seen = links.slice(0, 10); // 首次只记住，不推旧文
          saveRss();
          continue;
        }
        const fresh = [];
        for (let i = 0; i < links.length; i++) {
          if (links[i] && !feed.seen.includes(links[i])) {
            fresh.push(`${fresh.length + 1}. ${titles[i] ?? ""}\n${links[i]}`);
          }
        }
        feed.seen = [...links.slice(0, 10), ...feed.seen].slice(0, 50);
        saveRss();
        if (fresh.length) {
          await bot.api.sendMessage(
            id,
            `📡 ${feed.name} 更新：\n${fresh.slice(0, 5).join("\n\n")}`,
          );
        }
      } catch (e) {
        console.error("RSS 检查失败：", feed.name, e.message);
      }
    }
  }
}
setInterval(checkRss, 15 * 60_000);

// ---------- 好价/羊毛订阅（什么值得买，覆盖京东/淘宝/拼多多等全平台） ----------
const pendingDeal = new Set(); // 等待用户发送「关键词 商城」
bot.callbackQuery("deal", async (ctx) => {
  await ctx.answerCallbackQuery();
  const list = dealsOf(ctx.chat.id);
  const kb = new InlineKeyboard()
    .text("➕ 添加订阅", "dealadd").row().text("« 返回", "back");
  const body = list.length
    ? ["🛒 你的好价订阅（每 15 分钟扫描全平台优惠）：",
       ...list.map((r, i) => `${i + 1}. 关键词「${r.kw}」${r.mall ? `｜商城「${r.mall}」` : ""}`)].join("\n")
    : "🛒 还没有订阅。\n点「添加订阅」，发「关键词 商城」（如：耳机 京东）即可盯梢全平台优惠。";
  await ctx.editMessageText(body.join ? body.join("\n") : body, {
    reply_markup: kb,
  }).catch(() => ctx.reply(Array.isArray(body) ? body.join("\n") : body, { reply_markup: kb }));
});
bot.callbackQuery("dealadd", async (ctx) => {
  await ctx.answerCallbackQuery();
  pendingDeal.add(String(ctx.chat.id));
  ctx.reply("请发送：关键词 商城（商城可省略，如：耳机 京东 或 只发 耳机）");
});
const DEAL_FILE = `${DATA_DIR}/deal.json`;
const dealRules = loadJson(DEAL_FILE, {}); // { chatId: [{kw, mall}] }
const dealSeen = new Set(); // 本次运行内已推过的 article_id
function dealsOf(chatId) {
  const id = String(chatId);
  if (!dealRules[id]) dealRules[id] = [];
  return dealRules[id];
}
function saveDeals() {
  try {
    saveJson(DEAL_FILE, dealRules);
  } catch (e) {
    console.error("保存好价规则失败：", e);
  }
}
async function fetchDeals(pages = 3) {
  const rows = [];
  for (let p = 1; p <= pages; p++) {
    try {
      const r = await fetch(
        `https://api.smzdm.com/v1/list?limit=20&page_no=${p}`,
        { headers: { "User-Agent": "Mozilla/5.0" } },
      ).then((x) => x.json());
      const list = r?.data?.rows ?? r?.data?.list ?? [];
      if (!list.length) break;
      rows.push(...list);
    } catch (e) {
      console.error("抓取好价失败：", e.message);
      break;
    }
  }
  return rows;
}
function dealLine(r) {
  return [
    `💰 ${r.article_title}`,
    `价格：${r.article_price || "见正文"}｜商城：${r.article_mall || "未知"}｜值 👍${r.article_worthy ?? "?"}`,
    r.article_url,
  ].join("\n");
}
function matchDeal(r, kw, mall) {
  const title = r.article_title ?? "";
  if (kw && !title.includes(kw)) return false;
  if (mall && (r.article_mall ?? "") !== mall) return false;
  return true;
}
bot.command("deal", (ctx) => {
  const arg = (ctx.match ?? "").trim();
  const list = dealsOf(ctx.chat.id);
  if (!arg) {
    return ctx.reply(
      list.length
        ? ["🛒 你的好价订阅（每 15 分钟扫描全平台优惠）：",
           ...list.map((r, i) => `${i + 1}. 关键词「${r.kw}」${r.mall ? `｜商城「${r.mall}」` : ""}`)].join("\n")
        : "用法：\n/deal add <关键词> [商城] — 订阅，如 /deal add 耳机 京东\n/deal find <关键词> — 立即搜最近好价\n/deal del 编号 — 删除订阅",
    );
  }
  const add = arg.match(/^add\s+(\S+)\s*(\S*)$/);
  if (add) {
    list.push({ kw: add[1], mall: add[2] || "" });
    saveDeals();
    return ctx.reply(`✅ 已订阅好价：关键词「${add[1]}」${add[2] ? `｜商城「${add[2]}」` : "｜全平台"}，命中后自动推送。`);
  }
  const del = arg.match(/^del\s+(\d+)$/);
  if (del) {
    const i = Number(del[1]) - 1;
    if (i < 0 || i >= list.length) return ctx.reply("编号不存在");
    const [gone] = list.splice(i, 1);
    saveDeals();
    return ctx.reply(`已删除：${gone.kw}${gone.mall ? `（${gone.mall}）` : ""}`);
  }
  const find = arg.match(/^find\s+(.+)$/);
  if (find) {
    const kw = find[1];
    return ctx.reply("搜索中…").then(async () => {
      const rows = await fetchDeals(5);
      const hits = rows.filter((r) => (r.article_title ?? "").includes(kw)).slice(0, 5);
      ctx.reply(
        hits.length
          ? [`🛒 「${kw}」最近的全平台好价：`, ...hits.map(dealLine)].join("\n\n")
          : `最近好价流里没搜到「${kw}」，可以 /deal add ${kw} 持续盯梢。`,
      );
    });
  }
  ctx.reply("用法：/deal add <关键词> [商城] / find <关键词> / del 编号 / list");
});
async function checkDeals() {
  const rules = Object.entries(dealRules);
  if (!rules.length) return;
  const rows = await fetchDeals(3);
  for (const [id, list] of rules) {
    for (const rule of list) {
      const hits = rows.filter((r) => matchDeal(r, rule.kw, rule.mall) && !dealSeen.has(r.article_id));
      for (const r of hits.slice(0, 3)) {
        dealSeen.add(r.article_id);
        try {
          await bot.api.sendMessage(id, dealLine(r));
        } catch (e) {
          console.error("好价推送失败：", e.message);
        }
      }
    }
  }
  if (dealSeen.size > 500) dealSeen.clear();
}
setInterval(checkDeals, 15 * 60_000);

// ---------- Gemini 多模态（看图 + 听语音） ----------
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { unlink } from "node:fs/promises";
const execFileAsync = promisify(execFile);
const GEMINI_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = "gemini-3.5-flash-lite";
async function geminiChat(parts) {
  const r = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_KEY}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig: { temperature: 0.7 },
      }),
    },
  ).then((x) => x.json());
  const text = r?.candidates?.[0]?.content?.parts
    ?.map((p) => p.text ?? "")
    .join("")
    .trim();
  if (!text) throw new Error(r?.error?.message ?? "Gemini 返回为空");
  return text;
}
async function downloadTgFile(ctx, fileId) {
  const file = await ctx.api.getFile(fileId);
  const url = `https://api.telegram.org/file/bot${token}/${file.file_path}`;
  return Buffer.from(await fetch(url).then((r) => r.arrayBuffer()));
}

bot.on("message:photo", async (ctx) => {
  const msg = await ctx.reply("📷 收到图片，AI 看图中…");
  try {
    const photos = ctx.message.photo;
    const buf = await downloadTgFile(ctx, photos[photos.length - 1].file_id);
    const caption = ctx.message.caption || "";
    // 1) Gemini 只做看图转述，不回答
    const desc = await geminiChat([
      { inline_data: { mime_type: "image/jpeg", data: buf.toString("base64") } },
      {
        text:
          "请详细客观地描述这张图片：内容包括场景物体、画面中出现的一切文字（逐字转写）、图表数据等，供后续 AI 回答问题使用，不要自己回答或评价。",
      },
    ]);
    // 2) 原文字 AI（星辰）基于描述回答
    const question = caption || "请解读这张图片的内容和要点。";
    const answer = await chatAI([
      { role: "system", content: AI_SYSTEM },
      { role: "user", content: `一张图片的内容描述如下：\n【图片描述】${desc.slice(0, 3000)}\n\n用户的问题/请求：${question}` },
    ]);
    await ctx.reply(`👁️ 图片内容：${desc.slice(0, 800)}\n\n─────────\n🤖 AI 回答：\n${answer.slice(0, 2500)}`);
    await ctx.api.deleteMessage(ctx.chat.id, msg.message_id).catch(() => {});
  } catch (e) {
    console.error("gemini 看图出错：", e);
    // 回退 OCR
    try {
      const photos = ctx.message.photo;
      const buf = await downloadTgFile(ctx, photos[photos.length - 1].file_id);
      const tmp = `/tmp/img_${Date.now()}.png`;
      fs.writeFileSync(tmp, buf);
      const { stdout } = await execFileAsync("tesseract", [tmp, "stdout", "-l", "chi_sim+eng"], {
        maxBuffer: 10 * 1024 * 1024,
      });
      await unlink(tmp).catch(() => {});
      const text = stdout.trim();
      await ctx.api.editMessageText(
        ctx.chat.id,
        msg.message_id,
        text ? `📝 识别结果（AI 看图失败，回退 OCR）：\n${text.slice(0, 3000)}` : "图片处理失败，稍后再试。",
      ).catch(() => {});
    } catch {
      ctx.api.editMessageText(ctx.chat.id, msg.message_id, "图片处理失败，稍后再试。").catch(() => {});
    }
  }
});

bot.on(["message:voice", "message:audio", "message:video_note"], async (ctx) => {
  const m = ctx.message;
  const fileId = m.voice?.file_id ?? m.audio?.file_id ?? m.video_note?.file_id;
  const mime = m.audio?.mime_type || "audio/ogg";
  const msg = await ctx.reply("🎤 收到语音，AI 听写中…");
  try {
    if (!GEMINI_KEY) return ctx.api.editMessageText(ctx.chat.id, msg.message_id, "未配置 GEMINI_API_KEY");
    const buf = await downloadTgFile(ctx, fileId);
    // 1) Gemini 只做语音转写
    const transcript = await geminiChat([
      { inline_data: { mime_type: mime, data: buf.toString("base64") } },
      { text: "只输出这段语音的简体中文文字转写，保留原意，不要回答、不要解释、不要添加任何其他内容。" },
    ]);
    // 2) 原文字 AI（星辰）基于转写回答
    const s = aiOf(ctx.chat.id);
    const useHistory = s.enabled;
    if (useHistory) pushHistory(ctx.chat.id, "user", transcript);
    const answer = await chatAI([
      { role: "system", content: AI_SYSTEM },
      ...(useHistory ? aiOf(ctx.chat.id).history : [{ role: "user", content: transcript }]),
    ]);
    if (useHistory) pushHistory(ctx.chat.id, "assistant", answer);
    await ctx.reply(`🎤 你说的是：${transcript.slice(0, 800)}\n\n─────────\n🤖 AI 回答：\n${answer.slice(0, 2500)}`);
    await ctx.api.deleteMessage(ctx.chat.id, msg.message_id).catch(() => {});
  } catch (e) {
    console.error("gemini 语音出错：", e);
    ctx.api.editMessageText(ctx.chat.id, msg.message_id, "语音处理失败：" + (e.message ?? e)).catch(() => {});
  }
});

bot.command("vision", async (ctx) => {
  ctx.reply(
    GEMINI_KEY
      ? "多模态已开启：直接发图片 = AI 看图（可配文字提问，如发送带说明的照片）；发语音 = AI 听写并回答。"
      : "未配置 GEMINI_API_KEY，请在 .env 配置后重启。",
  );
});

// 出错不崩，记日志继续跑
bot.catch((err) => {
  console.error("处理消息出错：", err.error ?? err);
});

// 容器停止时优雅退出
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, () => {
    console.log(`收到 ${signal}，正在停止机器人…`);
    bot.stop();
  });
}

// 长轮询启动，不需要域名/公网端口
bot.start({
  onStart: (me) => console.log(`机器人 @${me.username} 已启动`),
});
