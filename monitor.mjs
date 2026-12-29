import fs from "node:fs";
import { safeFetchText } from "./lib.mjs";
import { onceAtATime } from "./workspace.mjs";

export function evaluate(prev, problems) {
  const changed = [],
    state = {};
  for (const [name, reason] of Object.entries(problems)) {
    const count = (prev[name]?.count ?? 0) + 1;
    state[name] = { reason, count };
    if (count === 2) changed.push("异常 " + name + "，" + reason);
  }
  for (const [name, r] of Object.entries(prev)) {
    if (!state[name] && r.count >= 2) changed.push("恢复 " + name);
  }
  return { state, changed };
}
export function setupMonitor({ privateCommand, admin, notify, store, statusPath, bgError }) {
  const urls = (process.env.MONITOR_URLS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 10);
  const enabled = process.env.MONITOR_ENABLED === "true";
  async function collect() {
    const problems = {},
      lines = [];
    try {
      const s = JSON.parse(fs.readFileSync(statusPath, "utf8"));
      if (!Number.isFinite(s.ts) || Date.now() - s.ts > 300000) throw new Error();
      for (const [name, value, threshold] of [
        ["CPU", s.cpuPercent, 90],
        ["内存", 100 * (1 - s.memAvail / s.memTotal), 90],
        ["磁盘", 100 * (1 - s.rootAvail / s.rootTotal), 85],
      ]) {
        if (!Number.isFinite(value)) throw new Error();
        lines.push(name + " " + Math.round(value) + "%");
        if (value >= threshold) problems[name] = "使用率 " + Math.round(value) + "%";
      }
    } catch {
      problems["宿主机采集"] = "未启用或数据过期";
    }
    await Promise.all(
      urls.map(async (url, i) => {
        const start = Date.now(),
          name = "站点 " + (i + 1);
        try {
          const host = new URL(url).hostname;
          let expires = Infinity;
          await safeFetchText(url, 10000, {
            onResponse(u, r) {
              const end = Date.parse(r.socket?.getPeerCertificate?.().valid_to);
              if (Number.isFinite(end)) expires = Math.min(expires, Math.floor((end - Date.now()) / 86400000));
            },
          });
          const elapsed = Date.now() - start;
          lines.push(
            name +
              " " +
              host +
              " " +
              elapsed +
              "ms" +
              (Number.isFinite(expires) ? "，证书剩余 " + expires + " 天" : ""),
          );
          if (expires <= 14) problems[name + " 证书"] = "有效期剩余 " + expires + " 天";
          if (elapsed > 3000) problems[name] = "响应时间 " + elapsed + "ms";
        } catch {
          problems[name] = "站点不可用或返回异常";
        }
      }),
    );
    return { lines, problems };
  }
  privateCommand("monitor", async (ctx) => {
    if (!admin(ctx)) return ctx.reply("仅管理员私聊可用。");
    const { lines, problems } = await collect();
    return ctx.reply(
      [
        "主动监控" + (enabled ? "已开启" : "未开启"),
        ...lines,
        ...Object.entries(problems).map(([n, v]) => n + " " + v),
      ].join("\n"),
    );
  });
  if (enabled)
    setInterval(
      onceAtATime(async () => {
        const { problems } = await collect();
        const { state, changed } = evaluate(store.get(0, "monitor"), problems);
        if (changed.length) await notify("监控状态变化\n" + changed.join("\n"));
        store.put(0, "monitor", state);
      }, bgError),
      300000,
    );
}
