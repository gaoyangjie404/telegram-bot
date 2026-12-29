import { InlineKeyboard } from "grammy";
import { bjParts, parseReminderText } from "./features.mjs";
import { fileQuotaOf, fmtBytes, FILE_QUOTA, todaysReminders } from "./extras.mjs";
import { isEnabled, RETENTION_DAYS } from "./chat-history.mjs";
import { cancelSubscription, setEnabled } from "./subscriptions.mjs";
import { usageSummary } from "./workspace.mjs";

const types = {
  weather: "天气",
  rss: "RSS",
  deal: "好价",
  fx: "汇率",
  gh: "GitHub",
  watch: "网页",
  hotwatch: "热点",
  price: "价格",
  express: "物流",
};
const categories = {
  file: "文件",
  saved: "随手存",
  read: "稍后读",
  todo: "待办",
  reminder: "提醒",
  history: "聊天归档",
};
const keyboard = () => new InlineKeyboard();
const fmt = (ts) => (ts ? new Date(ts + 28800000).toISOString().slice(5, 16).replace("T", " ") : "暂无");
const expired = "操作已失效，请重新打开。";
const DAY = 86400000;

export function installHub(api) {
  const {
    db,
    privateCommand,
    button,
    drafts,
    prefs,
    updatePrefs,
    models,
    files,
    notes,
    reading,
    tasks,
    alarms,
    extraSubs,
    replyLong,
  } = api;
  const pending = new Map();
  const keyOf = (s) => s.kind + s.id;
  function subscriptions(uid) {
    const rows = db
      .prepare(
        `SELECT id,kind,enabled,coalesce(name,target) label FROM subscriptions
      WHERE user_id=? AND chat_id=? AND cancelled_at IS NULL ORDER BY id`,
      )
      .all(uid, uid);
    return rows.concat(extraSubs(uid));
  }
  function subs(ctx, page = 0) {
    const uid = ctx.from.id;
    const list = subscriptions(uid);
    const kb = keyboard();
    page = Math.min(page, Math.max(0, Math.ceil(list.length / 5) - 1));
    const lines = [`📡 我的订阅（共 ${list.length} 条）`];
    if (!list.length) lines.push("用 /subscribe、/rss、/deal、/gh、/watch、/fx 或 /hotwatch 添加。");
    for (const row of list.slice(page * 5, page * 5 + 5)) {
      const { kind, id, label, enabled } = row;
      const a = db.prepare("SELECT * FROM subscription_activity WHERE kind=? AND sub_id=?").get(kind, id);
      const key = keyOf(row);
      lines.push(
        `\n${enabled ? "▶" : "Ⅱ"} ${types[kind]} #${id}  ${label.slice(0, 100)}${enabled ? "" : "（已暂停）"}`,
        `检查 ${fmt(a?.checked_at)}  推送 ${fmt(a?.sent_at)}${a?.errors ? "\n连续失败 " + a.errors + " 次，" + a.reason : ""}`,
      );
      kb.text((enabled ? "暂停 " : "恢复 ") + types[kind] + id, `hub:${enabled ? "pause" : "resume"}:${key}:${page}`)
        .text("取消订阅", `hub:remove:${key}:${page}`)
        .row();
    }
    if (page) kb.text("上一页", "hub:subs:" + (page - 1));
    if (list.length > (page + 1) * 5) kb.text("下一页", "hub:subs:" + (page + 1));
    kb.row().text("推送设置", "hub:settings").text("工作台", "hub:home");
    return ctx.reply(lines.join("\n"), { reply_markup: kb, link_preview_options: { is_disabled: true } });
  }

  function results(ctx, q, scope = "all", since = 0, before = Infinity) {
    const uid = ctx.from.id;
    const hits = [];
    const add = (type, id, text, time) => {
      if (scope !== "all" && scope !== type) return;
      const value = String(text);
      if ((time || 0) >= since && (time || 0) < before && value.toLowerCase().includes(q.toLowerCase()))
        hits.push({ type, id, text: value, time: time || 0 });
    };
    for (const f of files[uid] ?? []) add("file", f.id, f.name, f.ts);
    for (const n of notes(ctx)) add("saved", n.id, [n.title, n.text].filter(Boolean).join("\n"), n.ts);
    for (const r of reading(ctx)) add("read", r.id, [r.title, r.url, ...(r.tags ?? [])].join(" "), r.createdAt);
    tasks(ctx).forEach((t, i) =>
      add("todo", t.id, `${i + 1}. ${t.done ? "已完成" : "待办"} ${t.text} ${t.dueDate ?? ""}`, t.createdAt),
    );
    for (const a of alarms(ctx)) add("reminder", a.id, fmt(a.nextAt) + " " + a.text, a.nextAt);
    if (isEnabled(db, uid) && (scope === "all" || scope === "history")) {
      const rows = db
        .prepare(
          `SELECT id,input_text,reply_text,stored_at FROM chat_messages WHERE user_id=? AND stored_at>=?
        AND stored_at<? AND (instr(lower(input_text),lower(?))>0 OR instr(lower(reply_text),lower(?))>0)
        ORDER BY stored_at DESC LIMIT 201`,
        )
        .all(uid, Math.max(since, Date.now() - RETENTION_DAYS * DAY), Math.min(before, Number.MAX_SAFE_INTEGER), q, q);
      for (const r of rows) add("history", r.id, r.input_text + "\n" + r.reply_text, r.stored_at);
    }
    return hits.sort((a, b) => b.time - a.time);
  }
  function find(ctx, q, scope = "all", page = 0, since = 0, before = Infinity) {
    const uid = ctx.from.id;
    if (!q || q.length > 80) return ctx.reply("请输入 1~80 字关键词，如 /find Docker");
    if(scope!=="all" && !Object.hasOwn(categories,scope)) return ctx.reply(expired);
    const all = results(ctx, q, "all", since, before);
    const rows = scope === "all" ? all : all.filter((r) => r.type === scope);
    page=Math.max(0,Math.min(page,Math.ceil(rows.length/5)-1));
    const view = drafts.add(uid, { type: "find", q, since, before });
    const kb = keyboard();
    const lines = [`🔎 搜索「${q}」  ${categories[scope] ?? "全部"} ${rows.length} 条`];
    if (!rows.length) lines.push("没有匹配结果。");
    if (all.filter((r) => r.type === "history").length >= 201) lines.push("聊天归档仅展示最近 201 条匹配。");
    for (const r of rows.slice(page * 5, page * 5 + 5)) {
      const offset = Math.max(0, r.text.toLowerCase().indexOf(q.toLowerCase()) - 12);
      lines.push(`${categories[r.type]} #${r.id}  ${r.text.slice(offset, offset + 90).replace(/\s+/g, " ")}`);
      const token = drafts.add(uid, { type: "detail", q, kind: r.type, id: r.id });
      kb.text((r.type === "file" ? "取回" : "查看") + categories[r.type] + " #" + r.id, "hub:detail:" + token).row();
    }
    if (page) kb.text("上一页", `hub:f:${view}:${scope}:${page - 1}`);
    if (rows.length > page * 5 + 5) kb.text("下一页", `hub:f:${view}:${scope}:${page + 1}`);
    kb.row();
    let count = 0;
    for (const [k, v] of Object.entries(categories)) {
      const n = all.filter((r) => r.type === k).length;
      if (n) {
        kb.text(v + " " + n, `hub:f:${view}:${k}:0`);
        if (++count % 3 === 0) kb.row();
      }
    }
    kb.row()
      .text("全部", "hub:f:" + view + ":all:0")
      .text("工作台", "hub:home");
    return ctx.reply(lines.join("\n\n"), { reply_markup: kb, link_preview_options: { is_disabled: true } });
  }
  async function home(ctx) {
    const uid = ctx.from.id,
      today = bjParts().date;
    const open = tasks(ctx).filter((t) => !t.done),
      list = subscriptions(uid);
    const lines = [
      "🏠 我的工作台   " + today + "（北京时间）",
      `今日待办 ${open.filter((t) => t.dueDate === today).length} 项，逾期 ${open.filter((t) => t.dueDate && t.dueDate < today).length} 项，未完成共 ${open.length} 项`,
      `今日提醒 ${todaysReminders(alarms(ctx)).length} 条，稍后读 ${reading(ctx).filter((r) => !r.readAt).length} 篇未读`,
      `订阅 ${list.filter((s) => s.enabled).length} / ${list.length} 启用，随手存 ${notes(ctx).length} 条`,
      `云盘 ${fmtBytes(fileQuotaOf(files, uid))} / ${fmtBytes(FILE_QUOTA)}`,
    ];
    const city = list.find((s) => s.kind === "weather" && s.enabled);
    if (city) {
      const w = await api.weather(city.label).catch(() => null);
      lines.splice(1, 0, w ? city.label + "  " + w.text.split("\n")[4].trim() : "天气暂不可用");
    }
    const kb = keyboard()
      .text("我的待办", "todo")
      .text("提醒", "reminders")
      .text("稍后读", "readlater")
      .row()
      .text("我的订阅", "hub:subs:0")
      .text("我的文件", "hub:files")
      .text("随手存", "hub:saved")
      .row()
      .text("全局搜索", "hub:find")
      .text("智能助理", "hub:assist")
      .text("热榜", "news")
      .row()
      .text("设置", "hub:settings")
      .text("AI 用量", "hub:usage")
      .text("刷新", "hub:home")
      .row()
      .text("更多命令", "help")
      .text("主菜单", "back");
    return ctx.reply(lines.join("\n"), { reply_markup: kb });
  }
  const usage = (ctx) => ctx.reply(usageSummary(db, ctx.from.id, api.rates));
  function settings(ctx, arg = "") {
    const uid = ctx.from.id;
    if (arg === "quiet off") updatePrefs(uid, { quiet: null });
    else if (
      /^quiet (?:[01]\d|2[0-3]):[0-5]\d-(?:[01]\d|2[0-3]):[0-5]\d$/.test(arg) &&
      arg.slice(6, 11) !== arg.slice(12)
    )
      updatePrefs(uid, { quiet: arg.slice(6) });
    else if (/^interval (0|30|60|180)$/.test(arg)) updatePrefs(uid, { interval: Number(arg.split(" ")[1]) });
    else if (arg)
      return ctx.reply("用法 /settings quiet 22:00-07:00 或 quiet off，/settings interval 0、30、60 或 180");
    const p = prefs(uid);
    const kb = keyboard()
      .text(p.memory ? "关闭长期记忆" : "开启长期记忆", "hub:memory:" + (p.memory ? "off" : "on"))
      .row()
      .text("切换模型", "hub:models")
      .text("聊天归档", "hist")
      .text("简报设置", "dgtSet")
      .row()
      .text("工作台", "hub:home");
    return ctx.reply(
      `⚙ 个人设置\n长期记忆${p.memory ? "已开启" : "已关闭"}，归档${isEnabled(db, uid) ? "已开启" : "已关闭"}\n模型 ${api.model(uid)}\n订阅免打扰 ${p.quiet ?? "关"}（北京时间）\n同一订阅推送间隔 ${p.interval || 0} 分钟\n/settings quiet 22:00-07:00 或 /settings quiet off\n/settings interval 0、30、60 或 180\n不影响提醒、简报和管理员告警。`,
      { reply_markup: kb },
    );
  }
  function chooseModel(ctx, arg = "") {
    if (arg) {
      const selected = models.find((m, i) => m === arg || String(i + 1) === arg);
      if (!selected) return ctx.reply("模型无效，请用 /model 查看列表。");
      updatePrefs(ctx.from.id, { model: selected });
    }
    const kb = keyboard();
    models.forEach((m, i) => kb.text(m, "hub:model:" + (i + 1)).row());
    return ctx.reply("当前模型 " + api.model(ctx.from.id) + "\n点击切换，或 /model 编号", { reply_markup: kb });
  }
  function propose(ctx, plan, summary) {
    const token = drafts.add(ctx.from.id, { type: "plan", plan });
    return ctx.reply("确认操作\n" + summary + "\n10 分钟内有效。", {
      reply_markup: keyboard()
        .text("确认执行", "hub:yes:" + token)
        .text("取消", "hub:no:" + token),
    });
  }
  async function apply(ctx, plan) {
    if (plan.action === "todo") return api.addTask(ctx, plan.value);
    if (plan.action === "weather") return api.subscribe(ctx, plan.value);
    if (plan.action === "daily") return api.scheduleNews(ctx, plan);
    const row = subscriptions(ctx.from.id).find((s) => keyOf(s) === plan.key);
    if (!row || !["remove", "pause", "resume"].includes(plan.action)) return ctx.reply(expired);
    if (row.change) row.change(plan.action);
    else if (plan.action === "remove") cancelSubscription(db, row.id, { ownerUserId: ctx.from.id });
    else setEnabled(db, row.id, plan.action === "resume");
    await ctx.reply(
      { remove: "已取消订阅", pause: "已暂停", resume: "已恢复" }[plan.action] + " " + row.label.slice(0, 100),
    );
    return subs(ctx, plan.page);
  }
  async function assist(ctx, text, explicit = true) {
    const clean = text
      .trim()
      .replace(/^(请|麻烦)?(帮我|给我|请)/, "")
      .replace(/[。！？?]$/, "");
    if (!clean)
      return ctx.reply(
        "例如 /assist 明天下午三点开会，提前半小时通知我\n/assist 记个待办 买菜\n/assist 找一下上周保存的关于 Docker 的文章",
      );
    if (
      /^(看看|查看|列出|查询)?(我)?(今天|今日)?(还有什么|有哪些|还有哪些|的)?(未完成|没完成|待办)(的事情|事项|任务|清单)?$/.test(
        clean,
      )
    )
      return api.openTasks(ctx);
    if (/^(看看|查看|列出)?(我的)?订阅(列表)?$/.test(clean)) return subs(ctx);
    const search = clean.match(
      /^(?:找一下|查找|搜索|找找|搜一下)\s*(上周)?(?:保存的)?(?:关于)?\s*(.+?)(?:\s*的文章)?$/,
    );
    if (search) {
      const { date, wd } = bjParts();
      const monday = Date.parse(date + "T00:00:00+08:00") - ((wd + 6) % 7) * DAY;
      return search[1] ? find(ctx, search[2].trim(), "all", 0, monday - 7 * DAY, monday) : find(ctx, search[2].trim());
    }
    const task = clean.match(/^(?:新增待办|添加待办|记个待办|待办|记下待办)[：:\s]*(.{1,300})$/);
    if (task) return propose(ctx, { action: "todo", value: task[1] }, "添加待办「" + task[1] + "」");
    const daily = clean.match(
      /^(每天(?:早上|上午|下午|晚上)?(?:\d{1,2}[:：]\d\d|[一二三四五六七八九十\d]{1,2}点半?))\s*(?:给我)?(?:推送|发送)(.{1,20}?)天气(?:和|及)(.{1,20}?)新闻$/,
    );
    if (daily) {
      const t = parseReminderText(daily[1] + " 简报");
      if (!t.ok) return ctx.reply("请写清每天的推送时间。");
      const time = new Date(t.due + 28800000).toISOString().slice(11, 16);
      return propose(
        ctx,
        { action: "daily", city: daily[2], topic: daily[3], time },
        `开启每日简报并改为 ${time}，订阅 ${daily[2]} 天气，天气改为仅简报，增加热榜关键词「${daily[3]}」。`,
      );
    }
    const weather = clean.match(/^订阅(.{1,30}?)天气$/);
    if (weather) return propose(ctx, { action: "weather", value: weather[1].trim() }, "订阅天气 " + weather[1]);
    const change = clean.match(/^(暂停|恢复|取消)(?:订阅)?\s*(.+)$/);
    if (change && !clean.startsWith("取消提醒") && change[2].trim()) {
      const needle = change[2].trim().toLowerCase();
      const rows = subscriptions(ctx.from.id).filter(
        (s) => keyOf(s) === needle || (types[s.kind] + s.label).toLowerCase().includes(needle),
      );
      if (rows.length === 1)
        return propose(
          ctx,
          { action: { 暂停: "pause", 恢复: "resume", 取消: "remove" }[change[1]], key: keyOf(rows[0]) },
          change[1] + " " + types[rows[0].kind] + " " + rows[0].label,
        );
      if (explicit) return ctx.reply("未能唯一匹配，请在 /subs 中选择具体订阅。");
    }
    const early = clean.match(/[，,\s]*提前(半小时|\d{1,3}分钟)(?:通知我|提醒我)?$/);
    const r = parseReminderText((early ? clean.slice(0, early.index) : clean).replace(/^提醒我/, ""));
    if (r.ok) {
      if (early) {
        if (r.repeat) return ctx.reply("重复提醒请直接填写实际提醒时间。");
        const mins = early[1] === "半小时" ? 30 : parseInt(early[1]);
        r.content = fmt(r.due) + " " + r.content;
        r.due -= mins * 60000;
        if (r.due <= Date.now()) return ctx.reply("提前提醒时间已过，请调整时间。");
      }
      return api.preview(ctx, r);
    }
    if (!explicit) return false;
    if (!api.hasModel) return ctx.reply("没有识别出指令。可使用 /todo、/find、/remind 或 /subs。");
    try {
      const raw = await api.chat([
        {
          role: "system",
          content:
            '只输出 JSON {"action":"todo|weather|reminder|unknown","value":"内容"}。仅在明确要求创建时提取，否则 unknown。提醒保留原文时间，示例 明天下午三点开会。天气只输出城市。',
        },
        { role: "user", content: clean.slice(0, 500) },
      ]);
      const plan = JSON.parse(raw);
      if (typeof plan.value === "string" && plan.value.trim() && plan.value.length <= 300) {
        if (plan.action === "todo") return propose(ctx, plan, "添加待办 " + plan.value);
        if (plan.action === "weather" && plan.value.length < 31) return propose(ctx, plan, "订阅天气 " + plan.value);
        if (plan.action === "reminder") {
          const parsed = parseReminderText(plan.value);
          if (parsed.ok) return api.preview(ctx, parsed);
        }
      }
    } catch {}
    return ctx.reply("未识别出明确操作，未写入任何任务。请补充时间、城市或待办内容。");
  }
  privateCommand("dashboard", (ctx) => home(ctx));
  privateCommand("subs", (ctx) => subs(ctx));
  privateCommand("settings", settings);
  privateCommand("usage", (ctx) => usage(ctx));
  privateCommand("model", chooseModel);
  privateCommand("find", (ctx, arg) => find(ctx, arg));
  privateCommand("assist", (ctx, arg) => assist(ctx, arg));
  button("hub", async (ctx, [op, id, arg, p]) => {
    const uid = ctx.from.id;
    if (op === "home") return home(ctx);
    if (op === "subs") return subs(ctx, Number(id) || 0);
    if (op === "settings") return settings(ctx);
    if (op === "files") return api.showFiles(ctx, "");
    if (op === "saved") return api.showSaved(ctx, "");
    if (op === "usage") return usage(ctx);
    if (op === "models" || op === "model") return chooseModel(ctx, id);
    if (op === "memory" && ["on","off"].includes(id)) {
      api.memory(uid, id === "on");
      return settings(ctx);
    }
    if (op === "find" || op === "assist") {
      api.cancelPending(ctx);
      pending.set(uid, { op, until: Date.now() + 600000 });
      return ctx.reply(
        op === "find"
          ? "请发搜索关键词，/cancel 取消"
          : "请发指令，如「明天下午三点开会，提前半小时提醒我」。/cancel 取消",
      );
    }
    if (["pause", "resume", "remove"].includes(op)) {
      const row = subscriptions(uid).find((s) => keyOf(s) === id);
      if (!row) return ctx.reply(expired);
      const plan = { action: op, key: id, page: Number(arg) || 0 };
      return op === "remove" ? propose(ctx, plan, "取消订阅 " + types[row.kind] + " " + row.label) : apply(ctx, plan);
    }
    const d = drafts.read(uid, id, op === "yes" || op === "no");
    if (!d) return ctx.reply(expired);
    if (op === "no") return ctx.reply("已取消。");
    if (op === "yes" && d.type === "plan") return apply(ctx, d.plan);
    if (op === "f" && d.type === "find") return find(ctx, d.q, arg, Number(p) || 0, d.since, d.before);
    if (op === "detail" && d.type === "detail") {
      const row = results(ctx, d.q, d.kind).find((r) => r.id === d.id);
      if (!row) return ctx.reply(expired);
      return row.type === "file" ? api.showFiles(ctx, "get " + row.id) : replyLong(ctx, row.text);
    }
    return ctx.reply(expired);
  });
  return {
    cancel: (uid) => pending.delete(uid),
    clean() {
      for (const [uid, r] of pending) if (r.until <= Date.now()) pending.delete(uid);
    },
    async handle(ctx) {
      const entry = pending.get(ctx.from.id);
      if (entry) {
        pending.delete(ctx.from.id);
        if (entry.until <= Date.now()) return ctx.reply(expired);
        return entry.op === "find" ? find(ctx, ctx.message.text.trim()) : assist(ctx, ctx.message.text);
      }
      return assist(ctx, ctx.message.text, false);
    },
  };
}
