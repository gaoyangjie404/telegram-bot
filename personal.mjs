import { bjParts, parsePrice } from "./features.mjs";
import { pomoPlan } from "./extras.mjs";
import { onceAtATime } from "./workspace.mjs";

const day = 86400000;
function streak(days, today) {
  let n = 0,
    t = Date.parse(today);
  const dates = new Set(days);
  if (!dates.has(today)) t -= day;
  while (dates.has(new Date(t).toISOString().slice(0, 10))) {
    n++;
    t -= day;
  }
  return n;
}
export function setupPersonal({ bot, privateCommand, store, bgError, validDate }) {
  const send = (id, text) => bot.api.sendMessage(id, text);
  const read = (uid) => store.get(uid, "personal", { next: 1, bills: [], habits: [], dates: [], checkins: [] });
  const save = (uid, data) => store.put(uid, "personal", data);
  for (const cmd of ["bill", "habit", "countdown", "checkin"])
    privateCommand(cmd, (ctx, arg) => {
      const uid = ctx.from.id,
        today = bjParts().date;
      const data = read(uid);
      const list = { bill: data.bills, habit: data.habits, countdown: data.dates }[cmd];
      function done(text) {
        save(uid, data);
        return ctx.reply(text);
      }
      if (cmd === "checkin") {
        const exists = data.checkins.includes(today);
        if (!exists) data.checkins.push(today);
        return done(
          `${exists ? "今天已经签到" : "签到成功"}，连续 ${streak(data.checkins, today)} 天，累计 ${data.checkins.length} 天。`,
        );
      }
      const del = arg.match(/^del (\d+)$/);
      if (del) {
        const i = list.findIndex((x) => x.id === Number(del[1]));
        if (i < 0) return ctx.reply("没找到该编号。");
        list.splice(i, 1);
        return done("已删除。");
      }
      if (cmd === "bill") {
        const m = arg.match(/^(?:(收入|支出)\s*)?([+-]?)(\d{1,8}(?:\.\d{1,2})?)\s+(.{1,80})$/);
        if (m && parsePrice(m[3]) && !(m[1] && m[2])) {
          const cents = parsePrice(m[3]) * (m[1] === "收入" || m[2] === "+" ? 1 : -1);
          const id = data.next++;
          list.push({ id, date: today, cents, note: m[4] });
          return done(`已记账 #${id} ${m[4]} ${(cents / 100).toFixed(2)} 元`);
        }
        if (arg && !/^\d{4}-(0[1-9]|1[0-2])$/.test(arg))
          return ctx.reply("/bill 18.50 午餐 或 /bill +500 工资，/bill 2027-01 查月报");
        const month = arg || today.slice(0, 7);
        const rows = list.filter((x) => x.date.startsWith(month));
        const sum = (sign) => rows.reduce((n, x) => n + Math.max(0, x.cents * sign), 0);
        return ctx.reply(
          [
            month + " 月账单",
            `收入 ${(sum(1) / 100).toFixed(2)} 元，支出 ${(sum(-1) / 100).toFixed(2)} 元，结余 ${((sum(1) - sum(-1)) / 100).toFixed(2)} 元`,
            ...rows
              .slice(-15)
              .reverse()
              .map((x) => `#${x.id} ${x.date} ${(x.cents / 100).toFixed(2)} ${x.note}`),
            "最近 15 笔，/bill del 编号 删除，/bill 18 午餐 记支出，正号记收入",
          ].join("\n"),
        );
      }
      const add = arg.match(cmd === "habit" ? /^add (.{1,40})$/ : /^add (\d{4}-\d\d-\d\d) (.{1,40})$/);
      if (add) {
        if (list.length >= 30) return ctx.reply("最多 30 条。");
        if (cmd === "countdown" && (!validDate(add[1]) || add[1] < today))
          return ctx.reply("请使用有效的未来日期或今天。");
        const name = add.at(-1);
        if (list.some((r) => r.name === name)) return ctx.reply("名称重复。");
        list.push({ id: data.next++, name, ...(cmd === "habit" ? { days: [] } : { date: add[1] }) });
        return done("已添加 " + name + " #" + list.at(-1).id);
      }
      if (cmd === "habit") {
        const hit = arg.match(/^(?:done )?(\d+)$/);
        if (hit) {
          const r = list.find((x) => x.id === Number(hit[1]));
          if (!r) return ctx.reply("没找到习惯。");
          if (!r.days.includes(today)) r.days.push(today);
          return done(r.name + " 今日已打卡，连续 " + streak(r.days, today) + " 天。");
        }
        return ctx.reply(
          [
            "/habit add 阅读、/habit done 编号、/habit del 编号",
            ...list.map(
              (r) =>
                `#${r.id} ${r.name} ${r.days.includes(today) ? "已打卡" : "未打卡"}，连续 ${streak(r.days, today)} 天`,
            ),
          ].join("\n"),
        );
      }
      return ctx.reply(
        [
          "/countdown add 2027-10-01 国庆，/countdown del 编号",
          ...list.map((r) => {
            const days = (Date.parse(r.date) - Date.parse(today)) / day;
            return `#${r.id} ${r.name} ${r.date} ${days < 0 ? "已过 " + -days + " 天" : days === 0 ? "今天" : "还有 " + days + " 天"}`;
          }),
        ].join("\n"),
      );
    });
  privateCommand("timezone", (ctx, arg) => {
    try {
      const lines = (arg || "Asia/Shanghai Asia/Tokyo Europe/London America/New_York")
        .split(/\s+/)
        .slice(0, 10)
        .map((timeZone) => timeZone + "  " + new Date(Date.now()).toLocaleString("zh-CN", { timeZone, hour12: false }));
      return ctx.reply(lines.join("\n"));
    } catch {
      return ctx.reply("时区无效，例如 /timezone Asia/Shanghai Europe/London");
    }
  });
  const key = (ctx) => ctx.chat.id + ":" + ctx.from.id;
  const sessions = new Map(store.get(0, "pomo", []));
  function persist() {
    try {
      store.put(0, "pomo", [...sessions]);
    } catch (e) {
      sessions.clear();
      for (const [k, v] of store.get(0, "pomo", [])) sessions.set(k, v);
      e.persistence = true;
      throw e;
    }
  }
  bot.command("pomo", (ctx) => {
    const k = key(ctx),
      prev = sessions.get(k),
      arg = ctx.match.trim();
    if (arg === "stop") {
      sessions.delete(k);
      persist();
      return ctx.reply("番茄钟已结束。");
    }
    if (prev && !prev.ready)
      return ctx.reply(
        `第 ${prev.round} 轮${prev.rest ? "休息" : "专注"}中，剩余 ${Math.max(0, Math.ceil((prev.until - Date.now()) / 60000))} 分钟。/pomo stop 结束。`,
      );
    const min = Number(arg || 25);
    if (!Number.isInteger(min) || min < 5 || min > 90) return ctx.reply("请填写 5~90 分钟。");
    const round = (prev?.round ?? 0) + 1;
    sessions.set(k, { chat: ctx.chat.id, min, round, until: Date.now() + min * 60000 });
    persist();
    return ctx.reply(`🍅 第 ${round} 轮专注 ${min} 分钟，/pomo stop 结束。`);
  });
  let nextCountdownCheck=0;
  async function tick() {
    for (const [k, r] of sessions) {
      if (r.ready || Date.now() < r.until) continue;
      const rest = pomoPlan(r.min, r.round).breakMin;
      const over = r.rest || Date.now() >= r.until + rest * 60000;
      try {
        await send(
          r.chat,
          over
            ? `第 ${r.round} 轮休息结束，/pomo ${r.min} 开始下一轮。`
            : `🍅 第 ${r.round} 轮完成，休息 ${rest} 分钟。`,
        );
        if (sessions.get(k) !== r) continue;
        if (over) r.ready = true;
        else {
          r.rest = true;
          r.until = Date.now() + rest * 60000;
        }
        persist();
      } catch (e) {
        bgError(e);
      }
    }
    const p = bjParts();
    if (p.h < 9 || Date.now()<nextCountdownCheck) return;
    nextCountdownCheck=Date.now()+300000;
    for (const [uid, data] of store.all("personal")) {
      for (const r of data.dates.filter((x) => x.date === p.date && !x.sent)) {
        try {
          await send(uid, "今天是 " + r.name + "，倒计时结束。");
          const latest = read(uid);
          const target = latest.dates.find((x) => x.id === r.id);
          if (target) {
            target.sent = true;
            save(uid, latest);
          }
        } catch (e) {
          bgError(e);
        }
      }
    }
  }
  setInterval(onceAtATime(tick, bgError), 15000);
  return sessions;
}
