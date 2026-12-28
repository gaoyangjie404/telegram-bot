#!/usr/bin/env node
// migrate-json.mjs —— 旧 JSON（subs/rss/deal）→ SQLite 订阅迁移
// 用法：node scripts/migrate-json.mjs --dry-run | --apply | --verify [--dir /app/data] [--db /app/data/bot.sqlite]
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "../db.mjs";
import { upsertUser, addSubscription } from "../subscriptions.mjs";

const args = process.argv.slice(2);
const opt = (n) => args.includes(n);
const argVal = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const DATA_DIR = argVal("--dir", process.env.DATA_DIR ?? path.resolve("data"));
const DB_PATH = argVal("--db", process.env.BOT_DB_PATH ?? path.join(DATA_DIR, "bot.sqlite"));
const MODE = opt("--dry-run") ? "dry" : opt("--apply") ? "apply" : opt("--verify") ? "verify" : null;
const IS_MAIN = process.argv[1] && fs.realpathSync(process.argv[1]) === import.meta.filename;
const MARKER = "legacy-json-v1";
const sha16 = (s) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);
const isSafeInt = (n) => Number.isSafeInteger(n);
const parseId = (key) => (/^-?\d+$/.test(String(key)) && isSafeInt(Number(key)) ? Number(key) : null);

function readJson(file) {
  if (!fs.existsSync(file)) return { missing: true };
  try {
    return { data: JSON.parse(fs.readFileSync(file, "utf8")) };
  } catch (e) {
    throw new Error(`JSON 损坏 ${path.basename(file)}：${e.message}`);
  }
}

// 只读解析三个源文件 → 归一化订阅列表（不去重前）
export function parseSources(dir = DATA_DIR) {
  const anomalies = [];
  const subsF = readJson(path.join(dir, "subs.json"));
  const rssF = readJson(path.join(dir, "rss.json"));
  const dealF = readJson(path.join(dir, "deal.json"));
  if (subsF.missing) anomalies.push("subs.json 缺失（跳过天气）");
  if (rssF.missing) anomalies.push("rss.json 缺失（跳过 RSS）");
  if (dealF.missing) anomalies.push("deal.json 缺失（跳过好价）");
  const subsData = subsF.missing ? {} : subsF.data;
  const rssData = rssF.missing ? {} : rssF.data;
  const dealData = dealF.missing ? {} : dealF.data;
  if (typeof subsData !== "object" || subsData === null) throw new Error("subs.json 顶层必须是对象");
  if (typeof rssData !== "object" || rssData === null) throw new Error("rss.json 顶层必须是对象");
  if (typeof dealData !== "object" || dealData === null) throw new Error("deal.json 顶层必须是对象");

  const subs = []; // {chatId, kind, target, mall, name, seen}
  // 天气：优先 cities，兼容旧 city；chatId 冲突中止
  for (const [key, entry] of Object.entries(subsData)) {
    const chatId = parseId(key);
    if (chatId == null) { anomalies.push(`subs.json 非法聊天键「${key}」，跳过`); continue; }
    if (entry?.chatId != null && entry.chatId !== chatId) throw new Error(`subs.json 冲突：键 ${key} 与内层 chatId ${entry.chatId} 不一致`);
    const rawCities = Array.isArray(entry?.cities) ? entry.cities : (entry?.city ? [entry.city] : []);
    for (const c of rawCities) {
      const city = String(c ?? "").trim();
      if (city) subs.push({ chatId, kind: "weather", target: city, mall: "", name: null, seen: null });
    }
  }
  // RSS：seen 去重 → origin=legacy；有旧链接视为已建基线
  for (const [key, list] of Object.entries(rssData)) {
    const chatId = parseId(key);
    if (chatId == null) throw new Error(`rss.json 非法聊天键「${key}」`);
    if (!Array.isArray(list)) throw new Error(`rss.json 结构异常：键 ${key} 不是数组`);
    for (const [i, f] of list.entries()) {
      const url = String(f?.url ?? "").trim();
      if (!/^https?:\/\//.test(f?.url ?? "")) { anomalies.push(`rss.json[${key}][${i}] URL 非法，跳过`); continue; }
      const seen = [...new Set((Array.isArray(f?.seen) ? f.seen : []).filter((x) => typeof x === "string" && x))];
      subs.push({ chatId, kind: "rss", target: url, mall: "", name: String(f?.name ?? "未命名").slice(0, 60), seen });
    }
  }
  // 好价
  for (const [key, list] of Object.entries(dealData)) {
    const chatId = parseId(key);
    if (chatId == null) throw new Error(`deal.json 非法聊天键「${key}」`);
    if (!Array.isArray(list)) throw new Error(`deal.json 结构异常：键 ${key} 不是数组`);
    for (const r of list) {
      const kw = String(r?.kw ?? "").trim();
      if (kw) subs.push({ chatId, kind: "deal", target: kw, mall: String(r?.mall ?? ""), name: null });
      else anomalies.push(`deal.json[${key}] 空关键词，跳过`);
    }
  }
  // 同 chat+kind+target+mall 合并（RSS 已见链接取并集，名称保留首个）
  const merged = new Map();
  for (const s of subs) {
    const k = `${s.chatId}|${s.kind}|${s.target}|${s.mall}`;
    const prev = merged.get(k);
    if (!prev) merged.set(k, { ...s, seen: s.seen ? [...s.seen] : null });
    else {
      if (s.kind === "rss") {
        prev.seen = [...new Set([...(prev.seen ?? []), ...(s.seen ?? [])])];
        if (!prev.name && s.name) prev.name = s.name;
      }
    }
  }
  const list = [...merged.values()];
  return {
    anomalies,
    counts: {
      users: new Set(list.filter((s) => s.chatId > 0).map((s) => s.chatId)).size,
      weather: list.filter((s) => s.kind === "weather").length,
      rss: list.filter((s) => s.kind === "rss").length,
      deal: list.filter((s) => s.kind === "deal").length,
      rssSeen: list.reduce((n, s) => n + (s.seen?.length ?? 0), 0),
      groupShared: list.filter((s) => s.chatId < 0).length,
      deliveries: 0,
    },
    subsList: list,
    sourceHash: sha16(JSON.stringify([subsData, rssData, dealData])),
  };
}

function dryRun() {
  const { anomalies, counts, sourceHash } = parseSources(DATA_DIR);
  let marker = "none";
  if (fs.existsSync(DB_PATH)) {
    const db = new DatabaseSync(DB_PATH, { readOnly: true });
    try {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get()) {
        marker = checkMarkerState(db, sourceHash);
      }
    } finally { db.close(); }
  }
  console.log("== 预检（只读，未修改任何文件） ==");
  console.log(`异常/提示：${anomalies.length ? anomalies.join("；") : "无"}`);
  console.log(`预计导入：用户 ${counts.users}，天气 ${counts.weather}，RSS ${counts.rss}，好价 ${counts.deal}，RSS 已见 ${counts.rssSeen} 条，群共享 ${counts.groupShared}，推送记录 0 条（不生成历史送达）`);
  console.log(`源摘要：${sourceHash}；迁移标记状态：${marker}`);
  if (marker === "changed") console.error("⚠️ 已导入过但源文件已变化——正式导入将停止（避免恢复已取消订阅），请人工核对。");
  if (marker === "done") console.log("该库已完成迁移，--apply 不会重复导入。");
}

function checkMarkerState(db, sourceHash) {
  const row = db.prepare("SELECT source_hash FROM schema_migrations WHERE version = ?").get(MARKER);
  if (!row) return "none";
  if (row.source_hash && row.source_hash !== sourceHash) return "changed";
  return "done";
}

function apply() {
  const { anomalies, counts, subsList, sourceHash } = parseSources(DATA_DIR);
  const db = openDb(DB_PATH);
  const state = checkMarkerState(db, sourceHash);
  if (state !== "none") {
    db.close();
    if (state === "changed") throw new Error("已导入过但源文件发生变化：为避免恢复已取消的订阅，已停止自动导入，请人工核对后处理。");
    console.log("✔ 已导入过相同数据（幂等）：本次新增 0 条。");
    return;
  }
  // 备份源文件（不可变副本）
  const backupDir = path.join(DATA_DIR, `migrate-backup-${Date.now()}`);
  fs.mkdirSync(backupDir, { recursive: true });
  for (const f of ["subs.json", "rss.json", "deal.json"]) {
    const src = path.join(DATA_DIR, f);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(backupDir, f));
      console.log(`备份 ${f} → ${backupDir}（sha256=${sha16(fs.readFileSync(src))}）`);
    }
  }
  // 单事务导入
  db.exec("BEGIN");
  try {
    for (const s of subsList) {
      const userId = s.chatId > 0 ? s.chatId : null;
      if (userId != null) upsertUser(db, userId);
      const { id } = addSubscription(db, {
        userId: s.chatId > 0 ? s.chatId : null,
        chatId: s.chatId,
        kind: s.kind,
        target: s.target,
        mall: s.mall ?? "",
        name: s.kind === "rss" ? s.name : null,
        dealBaselinePending: s.kind === "deal" ? 1 : 0,
      });
      if (s.kind === "rss" && s.seen?.length) {
        // 有旧链接 → 已建基线；无旧链接 → 等首次成功抓取再建（rss_baseline_at 留空）
        const now = Date.now();
        const insSeen = db.prepare("INSERT OR IGNORE INTO rss_seen (subscription_id, item_key, link, origin, recorded_at) VALUES (?, ?, ?, 'legacy', ?)");
        for (const link of s.seen) insSeen.run(id, String(link), String(link), now);
        if (s.seen.length) db.prepare("UPDATE subscriptions SET rss_baseline_at = ? WHERE id = ?").run(now, id);
      }
      if (s.kind === "weather" && s.chatId > 0) {
        // first_due_at 在导入时不设：由 bot 启动后按创建时间逻辑处理（迁移记录沿用旧订阅，视为已过首推时间）
      }
    }
    db.prepare("INSERT INTO schema_migrations (version, applied_at, source_hash, summary_json) VALUES (?, ?, ?, ?)")
      .run(MARKER, Date.now(), sourceHash, JSON.stringify(counts));
    db.exec("COMMIT");
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    console.error("导入失败，已回滚：", e.message);
    db.close();
    process.exitCode = 1;
    return;
  }
  console.log(`导入完成：用户 ${counts.users}，天气 ${counts.weather}，RSS ${counts.rss}，好价 ${counts.deal}，RSS 已见 ${counts.rssSeen}。推送记录 0 条。`);
  console.log(`异常提示：${anomalies.length ? anomalies.join("；") : "无"}`);
  console.log("运行 --verify 核对。原 JSON 保留为只读备份。");
  db.close();
}

function verify() {
  const { counts, sourceHash } = parseSources(DATA_DIR);
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  const ic = db.prepare("PRAGMA integrity_check").get();
  const fk = db.prepare("PRAGMA foreign_key_check").all();
  console.log(`integrity_check: ${ic.integrity_check}`);
  console.log(`foreign_key_check: ${fk.length === 0 ? "OK（无异常）" : JSON.stringify(fk)}`);
  const marker = checkMarkerState(db, sourceHash);
  const q = (sql) => db.prepare(sql).get().n ?? 0;
  const actual = {
    users: q(`SELECT COUNT(*) AS n FROM users`),
    weather: q(`SELECT COUNT(*) AS n FROM subscriptions WHERE kind='weather'`),
    rss: q(`SELECT COUNT(*) AS n FROM subscriptions WHERE kind='rss'`),
    deal: q(`SELECT COUNT(*) AS n FROM subscriptions WHERE kind='deal'`),
    rssSeen: q(`SELECT COUNT(*) AS n FROM rss_seen`),
    deliveries: q(`SELECT COUNT(*) AS n FROM deliveries`),
  };
  console.log("源 → 库：", JSON.stringify({ expected: counts, db: actual }));
  const mism = actual.users !== counts.users || actual.weather !== counts.weather
    || actual.rss !== counts.rss || actual.deal !== counts.deal || actual.rssSeen !== counts.rssSeen;
  db.close();
  if (mism || ic.integrity_check !== "ok" || fk.length || marker !== "done") {
    console.error(`❌ 核对失败，请检查数量、完整性及迁移标记（${marker}）`);
    process.exitCode = 1;
  } else console.log(`✅ 核对通过（当前推送记录 ${actual.deliveries} 条）`);
}

function main() {
  try {
    if (MODE === "dry") dryRun();
    else if (MODE === "apply") apply();
    else verify();
  } catch (e) {
    console.error("失败：", e.message);
    process.exitCode = 1;
  }
}
if (IS_MAIN) {
  if (!MODE) {
    console.error("用法：node scripts/migrate-json.mjs --dry-run | --apply | --verify [--dir DIR] [--db FILE]");
    process.exit(2);
  }
  main();
}
