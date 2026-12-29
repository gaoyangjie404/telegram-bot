import { activity, onceAtATime } from "./workspace.mjs";
import { parsePrice, priceTick } from "./features.mjs";
import { PLATFORMS } from "./hot.mjs";

const labels = { price: "价格", express: "物流", hotwatch: "热点" };
const money = (n) => (n / 100).toFixed(2) + " 元";
const help = {
  price: "/price add 商品编号 目标价\n/price history 编号 查看最近价格",
  express: "/express add 快递公司代码 运单号\n/express get 编号 查询最新物流",
  hotwatch: "/hotwatch add 关键词",
};

export function setupTracking({ privateCommand, store, db, defer, httpJson, hot, send, bgError }) {
  const state = store.get(0, "tracking", { next: 1, items: [] });
  function save() {
    try {
      store.put(0, "tracking", state);
    } catch (e) {
      Object.assign(state, store.get(0, "tracking", { next: 1, items: [] }));
      e.persistence = true;
      throw e;
    }
  }
  const list = (uid) =>
    state.items
      .filter((r) => r.uid === uid)
      .map((r) => ({
        kind: r.kind,
        id: r.id,
        enabled: !r.paused,
        label: r.label,
        change(op) {
          if (op === "remove") state.items = state.items.filter((x) => x !== r);
          else r.paused = op === "pause";
          save();
        },
      }));
  const provider = (kind) => process.env[kind.toUpperCase() + "_SOURCE"];
  async function query(r) {
    const url = new URL(provider(r.kind));
    if (url.protocol !== "https:" || url.username || url.password) throw new Error("数据源需使用 HTTPS");
    const key = process.env[r.kind.toUpperCase() + "_KEY"];
    return httpJson(
      url.href,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(key ? { Authorization: "Bearer " + key } : {}) },
        body: JSON.stringify(r.kind === "price" ? { product: r.code } : { carrier: r.carrier, number: r.code }),
      },
      10000,
    );
  }
  async function command(ctx, kind, arg) {
    const uid = ctx.from.id;
    const mine = state.items.filter((r) => r.uid === uid && r.kind === kind);
    const cmd = arg.match(/^(del|history|get) (\d+)$/);
    if (cmd) {
      const r = mine.find((r) => r.id === Number(cmd[2]));
      if (!r) return ctx.reply("没找到该编号。");
      if (cmd[1] === "del") {
        list(uid)
          .find((s) => s.id === r.id)
          .change("remove");
        return ctx.reply("已取消。");
      }
      if (kind === "price")
        return ctx.reply(
          (r.history ?? [])
            .map((x) => new Date(x.ts + 28800000).toISOString().slice(0, 16).replace("T", " ") + " " + money(x.price))
            .join("\n") || "还没有有效报价。",
        );
      if (kind === "express") {
        try {
          return ctx.reply("最新物流 " + statusOf(await query(r)));
        } catch {
          return ctx.reply("物流源暂不可用。");
        }
      }
      return ctx.reply(r.label);
    }
    if (kind !== "hotwatch" && !provider(kind))
      return ctx.reply(labels[kind] + "查询暂未启用，管理员需配置 " + kind.toUpperCase() + "_SOURCE。");
    const match = arg.match(
      kind === "price"
        ? /^add\s+([\w.-]{1,80})\s+(\d{1,8}(?:\.\d{1,2})?)$/
        : kind === "express"
          ? /^add\s+([\w-]{1,30})\s+([\w-]{4,50})$/
          : /^add\s+(.{1,40})$/,
    );
    if (!match)
      return ctx.reply(
        [
          help[kind],
          "/" + kind + " del 编号 取消，/subs 暂停或恢复",
          ...mine.map((r) => `#${r.id} ${r.label}${r.paused ? "（已暂停）" : ""}`),
        ].join("\n"),
      );
    if (mine.length >= 20) return ctx.reply("此类订阅最多 20 条。");
    const r = { kind, uid, code: match[1], label: match[1] };
    if (kind === "express") {
      r.carrier = match[1];
      r.code = match[2];
      r.label = r.carrier + " ****" + r.code.slice(-4);
    }
    if (kind === "price") {
      r.target = parsePrice(match[2]);
      if (!r.target) return ctx.reply("请输入有效目标价。");
      r.label += " ≤ " + money(r.target);
    }
    if (mine.some((x) => x.code === r.code && x.carrier === r.carrier)) return ctx.reply("已订阅同一项目。");
    r.id = state.next++;
    state.items.push(r);
    save();
    return ctx.reply(`已订阅${labels[kind]} #${r.id} ${r.label}，每 30 分钟检查。`);
  }
  for (const kind of Object.keys(labels)) privateCommand(kind, (ctx, arg) => command(ctx, kind, arg));
  function statusOf(j) {
    if (typeof j.status !== "string" || !j.status.trim()) throw new Error("无物流信息");
    return [j.status, j.detail].filter(Boolean).join(" ").slice(0, 600);
  }
  async function tick() {
    let trends;
    for (const r of [...state.items]) {
      const enabled = () => state.items.includes(r) && !r.paused && !defer(r.uid, r.kind, r.id);
      if (!enabled()) continue;
      try {
        let text;
        const patch = {};
        if (r.kind === "hotwatch") {
          if (!trends) {
            const lists = await Promise.allSettled(PLATFORMS.map((p) => hot(p.id)));
            trends = lists
              .filter((x) => x.status === "fulfilled" && x.value.ok && !x.value.stale)
              .flatMap((x) => x.value.items);
          }
          if (!trends.length) throw new Error("无热榜");
          const hits = [
            ...new Map(
              trends.filter((x) => x.title.toLowerCase().includes(r.code.toLowerCase())).map((x) => [x.title, x]),
            ).values(),
          ]
            .filter((x) => !r.seen?.includes(x.title))
            .slice(0, 5);
          if (hits.length) {
            text =
              "热点「" +
              r.label +
              "」\n" +
              hits.map((x) => x.title.slice(0, 100) + "\n" + (x.url ?? "").slice(0, 500)).join("\n");
            patch.seen = [...hits.map((x) => x.title), ...(r.seen ?? [])].slice(0, 150);
          }
        } else {
          const j = await query(r);
          if (r.kind === "price") {
            const price = parsePrice(j.price);
            if (!price || j.outOfStock === true) throw new Error("缺货或无有效报价");
            const result = priceTick({ ...r, price });
            patch.lastPrice = result.lastPrice;
            patch.history = [...(r.history ?? []), { price, ts: Date.now() }].slice(-48);
            if (result.notify) text = r.label + "，当前 " + money(price);
          } else {
            patch.status = statusOf(j);
            if (patch.status !== r.status) text = "物流更新 " + r.label + "\n" + patch.status;
          }
        }
        if (!enabled()) continue;
        if (text) {
          await send(r.uid, text);
          activity(db, r.kind, r.id, "sent");
        }
        if (state.items.includes(r)) {
          Object.assign(r, patch);
          save();
          activity(db, r.kind, r.id);
        }
      } catch {
        activity(db, r.kind, r.id, "数据源或推送暂不可用");
      }
    }
  }
  setInterval(onceAtATime(tick, bgError), 1800000);
  return { list, tick };
}
