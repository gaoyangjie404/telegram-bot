import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createBackup, verifyBackup, restoreBackup } from "../backup.mjs";

const [, , action, source, target] = process.argv;
const dataDir = process.env.DATA_DIR || path.resolve("data");
const key = process.env.BACKUP_KEY;
try {
  if (action === "create") {
    const db = new DatabaseSync(process.env.BOT_DB_PATH || path.join(dataDir, "bot.sqlite"), { readOnly: true });
    try {
      const info = await createBackup(db, {
        dataDir,
        root: process.env.BACKUP_DIR || path.join(dataDir, "backups"),
        key,
        includeFiles: process.env.BACKUP_FILES === "true",
        days: Number(process.env.BACKUP_DAYS || 7),
      });
      console.log("备份成功", info.name);
    } finally {
      db.close();
    }
  } else if (action === "verify" && source) {
    const info = await verifyBackup(source, key);
    console.log("校验通过，条目数", info.entries.length);
  } else if (action === "restore" && source && target) {
    const info = await restoreBackup(source, target, key);
    console.log("已恢复到新目录，数据库校验通过。", info.files ? "含云盘文件。" : "不含云盘文件及索引。");
  } else throw new Error("用法 node scripts/backup.mjs create 或 verify 备份目录 或 restore 备份目录 全新目录");
} catch (e) {
  console.error("备份操作失败，请勿使用未完成的目录。", e.message);
  process.exitCode = 1;
}
