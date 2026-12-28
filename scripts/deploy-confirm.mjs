#!/usr/bin/env node
// deploy-confirm.mjs —— 部署成功确认：插入部署记录并生成通知收件人快照（同一数据库，短事务）
// 用法：
//   npm run deploy:confirm -- --id <部署ID> [--notes-file <说明文件> | --notes <文字>] [--label <版本标签>] [--dry-run]
// --dry-run：仅预览收件人数与通知正文，不写部署记录、不建任务、不发送。
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "../db.mjs";
import * as U from "../updates.mjs";

const args = process.argv.slice(2);
function argOf(name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
}
const id = argOf("--id");
const notesFile = argOf("--notes-file");
const notesInline = argOf("--notes");
const label = argOf("--label");
const dryRun = args.includes("--dry-run");
const DB_PATH = process.env.BOT_DB_PATH || `${process.env.DATA_DIR || "data"}/bot.sqlite`;

function fail(msg) {
  console.error(`[部署确认失败] ${msg}`);
  process.exit(1);
}
if (!id || !id.trim()) fail("缺少 --id <部署ID>（建议 UUID，重试同一次部署时复用原 ID）");
if (!notesFile && !notesInline) fail("缺少更新说明：--notes-file <文件> 或 --notes <文字>（未填写时默认文案请在 notes 里给「机器人已重新部署，服务运行正常。」）");

let noticeText = notesInline ?? "";
if (notesFile) {
  try {
    noticeText = fs.readFileSync(notesFile === "-" ? 0 : notesFile, "utf8").trim();
  } catch (e) {
    fail(`说明文件读取失败：${e.message}`);
  }
}
if (!noticeText) noticeText = "机器人已重新部署，服务运行正常。";

let db;
try {
  db = dryRun ? new DatabaseSync(DB_PATH, { readOnly: true }) : openDb(DB_PATH);
} catch (e) {
  fail(`数据库无法打开（${DB_PATH}）：${e.message}`);
}

const enabled = process.env.DEPLOY_NOTICE_ENABLED === "true";
if (dryRun) {
  const recipients = db.prepare("SELECT COUNT(*) n FROM update_notice_settings WHERE enabled=1 AND reachable=1").get().n;
  const existed = U.getDeployment(db, id.trim());
  console.log(`[预览模式] 收件人数：${recipients}`);
  console.log(`[预览模式] 部署 ID：${id.trim()}${existed ? "（已确认过，重复确认不会追加用户）" : ""}`);
  console.log(`[预览模式] 通知正文（${noticeText.length} 字）：\n${noticeText}`);
  process.exit(0);
}
if (!enabled) {
  console.error("[部署确认] DEPLOY_NOTICE_ENABLED=false：总开关关闭，不发送更新通知（部署本身继续）。");
  console.error("如需启用：在 .env 设 DEPLOY_NOTICE_ENABLED=true 并重建容器。");
  process.exit(2);
}
const r = U.confirmDeployment(db, { deploymentId: id.trim(), noticeText, releaseLabel: label, ttlHours: Number(process.env.DEPLOY_NOTICE_TTL_HOURS || 24) || 24 });
if (!r.ok) {
  fail(r.reason === "too_long" ? `通知正文超过 ${U.NOTICE_MAX_LEN} 字符上限，请缩短说明。` : "通知正文为空。");
}
if (r.existed) {
  console.log(`[部署确认] 部署 ${id.trim()} 已确认过，返回已有批次统计（不追加用户、不重置发送记录）。`);
} else {
  console.log(`[部署确认] 部署 ${id.trim()} 已登记，收件人 ${r.total} 人。`);
}
console.log(`[统计] 总数=${r.total} 待发=${r.pending} 重试=${r.retry} 已发=${r.sent} 跳过=${r.skipped} 失败=${r.failed} 结果不明=${r.uncertain}`);
