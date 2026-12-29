import fs from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { bjParts } from "./features.mjs";

export function stateStore(db) {
  const read = db.prepare("SELECT value FROM workspace_state WHERE owner=? AND name=?");
  const write = db.prepare(
    "INSERT INTO workspace_state VALUES(?,?,?) ON CONFLICT(owner,name) DO UPDATE SET value=excluded.value",
  );
  return {
    get(uid, name, fallback = {}) {
      const row = read.get(uid, name);
      return row ? JSON.parse(row.value) : fallback;
    },
    put(uid, name, value) {
      try {
        write.run(uid, name, JSON.stringify(value));
      } catch (e) {
        e.persistence = true;
        throw e;
      }
    },
    all(name) {
      return db
        .prepare("SELECT owner,value FROM workspace_state WHERE name=?")
        .all(name)
        .map((r) => [r.owner, JSON.parse(r.value)]);
    },
    // 仅首次导入，原件保留。无效数据中止启动，防止用空列表覆盖旧记录。
    importFile(name, file, fallback) {
      const old = this.get(0, name, null);
      if (old !== null) return old;
      const obj = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : fallback;
      if (
        !Number.isSafeInteger(obj?.nextId) ||
        obj.nextId < 1 ||
        !obj.items ||
        typeof obj.items !== "object" ||
        Array.isArray(obj.items) !== Array.isArray(fallback.items)
      )
        throw new Error("请检查旧数据 " + name);
      this.put(0, name, obj);
      return obj;
    },
  };
}

export const aiContext = new AsyncLocalStorage();
export function recordUsage(db, uid, model, usage) {
  if (!uid) return;
  const a = usage?.prompt_tokens ?? usage?.promptTokenCount;
  const b = usage?.completion_tokens ?? usage?.candidatesTokenCount;
  const valid = (n) => Number.isSafeInteger(n) && n >= 0;
  db.prepare(
    `INSERT INTO model_usage VALUES(?,?,?,1,?,?,?)
    ON CONFLICT(user_id,day,model) DO UPDATE SET calls=calls+1,input=input+excluded.input,
    output=output+excluded.output,unmetered=unmetered+excluded.unmetered`,
  ).run(uid, bjParts().date, model, valid(a) ? a : 0, valid(b) ? b : 0, valid(a) && valid(b) ? 0 : 1);
}
export function usageSummary(db, uid, rates = {}) {
  const month = bjParts().date.slice(0, 7);
  const rows = db
    .prepare(
      `SELECT model,sum(calls) calls,sum(input) i,sum(output) o,sum(unmetered) missed
    FROM model_usage WHERE user_id=? AND substr(day,1,7)=? GROUP BY model`,
    )
    .all(uid, month);
  return [
    "本月 AI 用量 " + month,
    ...rows.map((r) => {
      const rate = rates?.[r.model];
      const cost =
        Array.isArray(rate) && rate.length === 2 && rate.every((n) => Number.isFinite(n) && n >= 0)
          ? `已知用量估算 ¥${((rate[0] * r.i + rate[1] * r.o) / 1e6).toFixed(4)}`
          : "未配置单价";
      return `${r.model}  ${r.calls} 次\n输入 ${r.i} / 输出 ${r.o} tokens，${cost}，${r.missed} 次用量不完整`;
    }),
    ...(rows.length ? [] : ["暂无记录"]),
  ].join("\n");
}

export function quietUntil(prefs, now = Date.now()) {
  if (!prefs.quiet) return 0;
  const [a, b] = prefs.quiet.split("-").map((s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(-2)));
  const { h, min } = bjParts(now);
  const m = h * 60 + min;
  if (!(a < b ? m >= a && m < b : m >= a || m < b)) return 0;
  return Math.floor(now / 60000) * 60000 + ((b - m + 1440) % 1440) * 60000;
}

export function activity(db, kind, id, result = "ok") {
  if (result === "sent") {
    db.prepare(
      `INSERT INTO subscription_activity(kind,sub_id,sent_at) VALUES(?,?,?)
      ON CONFLICT(kind,sub_id) DO UPDATE SET sent_at=excluded.sent_at`,
    ).run(kind, id, Date.now());
    return;
  }
  const reason = result === "ok" ? null : result;
  db.prepare(
    `INSERT INTO subscription_activity(kind,sub_id,checked_at,errors,reason) VALUES(?,?,?,?,?)
    ON CONFLICT(kind,sub_id) DO UPDATE SET checked_at=excluded.checked_at,reason=excluded.reason,
    errors=CASE WHEN excluded.reason IS NULL THEN 0 ELSE errors+1 END`,
  ).run(kind, id, Date.now(), reason ? 1 : 0, reason);
}

export function draftCache(ttl = 600000) {
  const items = new Map();
  return {
    add(uid, value) {
      const id = crypto.randomUUID().replaceAll("-", "");
      items.set(id, { uid, value, until: Date.now() + ttl });
      if (items.size > 1000) items.delete(items.keys().next().value);
      return id;
    },
    read(uid, id, consume = false) {
      const r = items.get(id);
      if (!r || uid !== r.uid || r.until <= Date.now()) return null;
      if (consume) items.delete(id);
      return r.value;
    },
    clean() {
      for (const [id, r] of items) if (r.until <= Date.now()) items.delete(id);
    },
  };
}

export function onceAtATime(fn, onError) {
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      await fn();
    } catch (e) {
      onError(e);
    } finally {
      running = false;
    }
  };
}
