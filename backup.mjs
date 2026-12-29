import fs from "node:fs";
import path from "node:path";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { Writable } from "node:stream";
import { bjParts } from "./features.mjs";

const JSON_FILES = ["ai_state", "todo", "reminders", "digest", "readlater", "summary_map", "files", "price"].map(
  (n) => n + ".json",
);
const pattern = /^bot-\d{4}-\d\d-\d\d-[\da-f-]{36}$/;
function isRegular(file) {
  if (!fs.lstatSync(file).isFile()) throw new Error("只允许普通文件");
}
function checkDb(file) {
  const snapshot = new DatabaseSync(file, { readOnly: true });
  try {
    if (
      snapshot.prepare("PRAGMA integrity_check").get().integrity_check !== "ok" ||
      snapshot.prepare("PRAGMA foreign_key_check").get()
    )
      throw new Error("数据库校验失败");
    snapshot.prepare("SELECT version FROM schema_migrations").get();
  } finally {
    snapshot.close();
  }
}
function getKey(key) {
  if (!key) return null;
  if (!/^[a-f0-9]{64}$/i.test(key)) throw new Error("BACKUP_KEY 应为 64 位十六进制字符串");
  return Buffer.from(key, "hex");
}
function validName(name) {
  return (
    name === "bot.sqlite" ||
    JSON_FILES.includes(name) ||
    (/^files\/\d+\/[^/\\:\x00-\x1f]+$/.test(name) && ![".", ".."].includes(name.split("/")[2]))
  );
}
function readManifest(dir) {
  if (!fs.lstatSync(dir).isDirectory()) throw new Error("无效目录");
  const file = path.join(dir, "manifest.json");
  isRegular(file);
  const info = JSON.parse(fs.readFileSync(file, "utf8"));
  if (
    info.format !== "telegram-bot-1" ||
    !Array.isArray(info.entries) ||
    !info.entries.length ||
    new Set(info.entries.map(x=>x.name)).size!==info.entries.length ||
    info.entries.some(x=>typeof x.name!=="string" || !/^[a-f0-9]{64}$/.test(x.hash)) ||
    fs.readdirSync(dir).filter(n=>/^\d+\.bin$/.test(n)).length!==info.entries.length ||
    info.entries[0].name !== "bot.sqlite" ||
    !info.entries.every((r) => validName(r.name)) ||
    !Number.isSafeInteger(info.at)
  )
    throw new Error("无效备份清单");
  return info;
}
export function listBackups(root) {
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root)
    .filter((n) => pattern.test(n))
    .flatMap((name) => {
      try {
        const { at, encrypted, files } = readManifest(path.join(root, name));
        return [{ name, at, encrypted, files }];
      } catch {
        return [];
      }
    })
    .sort((a, b) => b.at - a.at);
}
const sink = () =>
  new Writable({
    write(chunk, enc, done) {
      done();
    },
  });
async function unpack(dir, info, key, target) {
  if (info.encrypted && !key) throw new Error("缺少备份密钥");
  for (const [i, r] of info.entries.entries()) {
    const src = path.join(dir, i + ".bin");
    isRegular(src);
    const steps = [];
    if (info.encrypted) {
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(r.iv, "hex"));
      decipher.setAAD(Buffer.from(r.name));
      decipher.setAuthTag(Buffer.from(r.tag, "hex"));
      steps.push(decipher);
    }
    steps.unshift(fs.createReadStream(src));
    const hash = createHash("sha256");
    steps.at(-1).on("data", (chunk) => hash.update(chunk));
    if (target) {
      const dest = path.join(target, r.name);
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      steps.push(fs.createWriteStream(dest, { flags: "wx", mode: 0o600 }));
    } else steps.push(sink());
    await pipeline(...steps);
    if (hash.digest("hex") !== r.hash) throw new Error("备份校验失败");
  }
  if (target) checkDb(path.join(target, "bot.sqlite"));
}
export async function verifyBackup(dir, key) {
  const info = readManifest(dir);
  await unpack(dir, info, getKey(key));
  return info;
}
export async function restoreBackup(dir, target, key) {
  const info = await verifyBackup(dir, key);
  fs.mkdirSync(target, { mode: 0o700 }); // 目录已存在则拒绝，即便它为空
  await unpack(dir, info, getKey(key), target);
  return info;
}
export async function createBackup(db, { dataDir, root, key, includeFiles = false, days = 7, now = Date.now() }) {
  const secret = getKey(key);
  if (![7, 30].includes(days)) throw new Error("备份保留天数应为 7 或 30");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const name = "bot-" + bjParts(now).date + "-" + randomUUID();
  const dir = path.join(root, "." + name);
  const dbFile = path.join(dir, "snapshot.sqlite");
  const info = { format: "telegram-bot-1", at: now, encrypted: !!secret, files: includeFiles, entries: [] };
  fs.mkdirSync(dir, { mode: 0o700 });
  try {
    // 同一轮事件循环确定 SQLite 快照、业务 JSON 和文件清单。
    db.prepare("VACUUM INTO ?").run(dbFile);
    checkDb(dbFile);
    const sources = [["bot.sqlite", dbFile]];
    for (const n of JSON_FILES) {
      const file = path.join(dataDir, n);
      if (!fs.existsSync(file) || (!includeFiles && n === "files.json")) continue;
      isRegular(file);
      const raw = fs.readFileSync(file);
      const value = JSON.parse(raw.toString("utf8"));
      const copy = path.join(dir, n);
      fs.writeFileSync(copy, raw, { mode: 0o600 });
      sources.push([n, copy]);
      if (n === "files.json") {
        for (const [uid, rows] of Object.entries(value)) {
          if (!/^\d+$/.test(uid)) continue;
          for (const row of rows) {
            const entry = `files/${uid}/${row.diskName ?? row.ts + "_" + row.name}`;
            if (!validName(entry)) throw new Error("文件记录无效");
            const src = path.join(dataDir, entry);
            if (fs.realpathSync(src) !== path.join(fs.realpathSync(dataDir), entry)) throw new Error("不支持符号链接");
            sources.push([entry, src]);
          }
        }
      }
    }
    for (const [i, [n, src]] of sources.entries()) {
      isRegular(src);
      const r = { name: n };
      const hash = createHash("sha256");
      const stream = fs.createReadStream(src);
      stream.on("data", (chunk) => hash.update(chunk));
      const steps = [stream];
      if (secret) {
        r.iv = randomBytes(12).toString("hex");
        const cipher = createCipheriv("aes-256-gcm", secret, Buffer.from(r.iv, "hex"));
        cipher.setAAD(Buffer.from(n));
        steps.push(cipher);
      }
      await pipeline(...steps, fs.createWriteStream(path.join(dir, i + ".bin"), { flags: "wx", mode: 0o600 }));
      if (secret) r.tag = steps[1].getAuthTag().toString("hex");
      r.hash = hash.digest("hex");
      info.entries.push(r);
      if (!n.startsWith("files/")) fs.unlinkSync(src);
    }
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(info), { mode: 0o600 });
    await verifyBackup(dir, key);
    fs.renameSync(dir, path.join(root, name));
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  for (const old of listBackups(root)) {
    if (old.at >= now - days * 86400000 || old.name === name || (old.files && !includeFiles)) continue;
    const target = path.join(root, old.name);
    // 仅清理由本程序生成且没有额外内容的目录。
    if (fs.readdirSync(target).every((n) => /^\d+\.bin$|^manifest\.json$/.test(n)))
      fs.rmSync(target, { recursive: true });
  }
  return { name, ...info };
}
