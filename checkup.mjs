// checkup.mjs —— 管理员自检：容器/宿主机/数据库/推送队列/定时任务，返回结构化结果与报告文本
import fs from "node:fs";

const HOST_STALE_MS = 5 * 60_000;   // 采集器心跳超过 5 分钟判异常
const DISK_WARN_PCT = 85;
const MEM_WARN_PCT = 90;

function pct(a, b) { return b > 0 ? Math.round((a / b) * 100) : 0; }

export function runChecks(db, { statusPath = "/app/host-status/status.json" } = {}) {
  const issues = [];
  const info = {};

  // 1) 宿主机采集器心跳 + 资源
  let host = null;
  try { host = JSON.parse(fs.readFileSync(statusPath, "utf8")); } catch {}
  if (!host?.ts) {
    issues.push({ name: "宿主机状态采集器", detail: "无数据（status.json 不存在或为空）" });
  } else if (Date.now() - host.ts > HOST_STALE_MS) {
    const ageH = Math.round((Date.now() - host.ts) / 3600_000 * 10) / 10;
    issues.push({ name: "宿主机状态采集器", detail: `已停止更新 ${ageH} 小时（最后更新 ${new Date(host.ts + 8 * 3600_000).toISOString().slice(5, 16).replace("T", " ")}）` });
  } else {
    if (host.memTotal > 0) info.mem = pct(host.memTotal - host.memAvail, host.memTotal);
    if (host.rootTotal > 0) info.disk = pct(host.rootTotal - host.rootAvail, host.rootTotal);
    info.cpu = host.cpuPercent;
    info.load = host.load1;
    info.uptimeHours = host.uptimeSec != null ? Math.round(host.uptimeSec / 3600) : null;
    if (info.disk >= DISK_WARN_PCT) issues.push({ name: "磁盘", detail: `使用率 ${info.disk}%（剩余 ${Math.round(host.rootAvail / 1e9 * 10) / 10}G）` });
    if (info.mem >= MEM_WARN_PCT) issues.push({ name: "内存", detail: `使用率 ${info.mem}%` });
  }

  // 2) 数据库可写 + 待办
  try {
    db.prepare("CREATE TABLE IF NOT EXISTS _ck (x INTEGER)").run();
    db.prepare("INSERT INTO _ck (x) VALUES (1)").run();
    db.prepare("DELETE FROM _ck").run();
    db.exec("DROP TABLE _ck");
    info.db = "可写";
  } catch (e) {
    issues.push({ name: "数据库", detail: `写入失败：${e.message}` });
  }
  info.migrations = db.prepare("SELECT COUNT(*) n FROM schema_migrations").get().n;

  // 3) 推送队列积压
  const pending = db.prepare("SELECT COUNT(*) n FROM deliveries WHERE status='pending'").get().n;
  const retry = db.prepare("SELECT COUNT(*) n FROM deliveries WHERE status='retry'").get().n;
  const uncertain = db.prepare("SELECT COUNT(*) n FROM deliveries WHERE status='uncertain'").get().n;
  info.pending = pending; info.retry = retry; info.uncertain = uncertain;
  if (pending + retry > 50) issues.push({ name: "推送队列", detail: `积压 ${pending + retry} 条` });

  // 4) 活跃订阅
  info.subs = db.prepare("SELECT COUNT(*) n FROM subscriptions WHERE enabled=1 AND cancelled_at IS NULL").get().n;

  // 5) 通知队列滞留
  const noticeDue = db.prepare("SELECT COUNT(*) n FROM update_notice_deliveries WHERE status IN ('pending','retry') AND next_attempt_at < ?").get(Date.now()).n;
  info.noticeDue = noticeDue;
  if (noticeDue > 0) issues.push({ name: "更新通知", detail: `${noticeDue} 条到期未发（检查 DEPLOY_NOTICE_ENABLED）` });

  return { ok: issues.length === 0, issues, info };
}

// 生成报告文本（okAll=true → 全部正常版式；否则列出问题）
export function formatCheckup(r, now = Date.now()) {
  const bj = new Date(now + 8 * 3600_000);
  const head = `🩺 机器人自检 · ${bj.getUTCMonth() + 1} 月 ${bj.getUTCDate()} 日 ${String(bj.getUTCHours()).padStart(2, "0")}:${String(bj.getUTCMinutes()).padStart(2, "0")}`;
  const i = r.info;
  const hostLine = i.cpu != null
    ? `CPU ${i.cpu}% · 内存 ${i.mem}% · 磁盘 ${i.disk}% · 负载 ${i.load ?? "?"}`
    : "无数据";
  const lines = [head, ""];
  if (r.ok) {
    lines.push("全部正常 ✅", "");
  } else {
    lines.push(`⚠️ 发现 ${r.issues.length} 个问题：`, "");
    r.issues.forEach((x, idx) => lines.push(`${idx + 1}. ${x.name}\n   ${x.detail}`));
    lines.push("");
  }
  lines.push(`宿主机    ${hostLine}`);
  lines.push(`数据库    迁移 ${i.migrations} 套 · ${i.db}`);
  lines.push(`订阅      活跃 ${i.subs} 条`);
  lines.push(`推送队列  待发 ${i.pending} · 重试 ${i.retry} · 结果不明 ${i.uncertain}`);
  lines.push(`更新通知  到期待发 ${i.noticeDue}`);
  return lines.join("\n");
}

// 每日检查：异常才发管理员，同类问题一天最多 1 条
export function checkupNoticeText(r, dayKey) {
  if (r.ok) return null;
  return formatCheckup(r);
}
