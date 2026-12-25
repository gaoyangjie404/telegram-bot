// db.mjs —— SQLite：建库、版本迁移、订阅与推送记录（node:sqlite DatabaseSync）
import { DatabaseSync } from "node:sqlite";

const MIGRATIONS = [
  {
    version: "v1-sqlite-subscriptions",
    summary: "users/subscriptions/rss_seen/deal_baseline/deliveries/delivery_attempts/schema_migrations",
    sql: `
CREATE TABLE IF NOT EXISTS users (
  user_id       INTEGER PRIMARY KEY CHECK (user_id > 0),
  display_name  TEXT,
  first_seen_at INTEGER,
  last_seen_at  INTEGER,
  created_at    INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS subscriptions (
  id               INTEGER PRIMARY KEY,
  user_id          INTEGER REFERENCES users(user_id),
  chat_id          INTEGER NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('weather', 'rss', 'deal')),
  target           TEXT NOT NULL CHECK (length(trim(target)) > 0),
  mall             TEXT NOT NULL DEFAULT '',
  name             TEXT,
  enabled          INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  cancelled_at     INTEGER,
  first_due_at     INTEGER,
  rss_baseline_at  INTEGER,
  deal_baseline_pending INTEGER NOT NULL DEFAULT 0 CHECK (deal_baseline_pending IN (0, 1)),
  UNIQUE (id, chat_id, kind),
  CHECK ((user_id IS NOT NULL AND chat_id = user_id)
      OR (user_id IS NULL AND chat_id < 0)),
  CHECK (kind = 'deal' OR mall = ''),
  CHECK (kind = 'rss' OR (name IS NULL AND rss_baseline_at IS NULL)),
  CHECK (kind = 'weather' OR first_due_at IS NULL),
  CHECK (kind = 'deal' OR deal_baseline_pending = 0),
  CHECK (cancelled_at IS NULL OR enabled = 0)
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS uq_active_subscription
  ON subscriptions(chat_id, kind, target, mall) WHERE cancelled_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_owner_subscriptions
  ON subscriptions(user_id, kind, id) WHERE cancelled_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_job_subscriptions
  ON subscriptions(kind, id) WHERE enabled = 1 AND cancelled_at IS NULL;

CREATE TABLE IF NOT EXISTS rss_seen (
  subscription_id INTEGER NOT NULL REFERENCES subscriptions(id),
  item_key        TEXT NOT NULL,
  link            TEXT,
  origin          TEXT NOT NULL CHECK (origin IN ('legacy', 'baseline', 'queued')),
  recorded_at     INTEGER NOT NULL,
  PRIMARY KEY (subscription_id, item_key)
) STRICT;

CREATE TABLE IF NOT EXISTS deal_baseline (
  subscription_id INTEGER NOT NULL REFERENCES subscriptions(id),
  event_key       TEXT NOT NULL,
  recorded_at     INTEGER NOT NULL,
  PRIMARY KEY (subscription_id, event_key)
) STRICT;

CREATE TABLE IF NOT EXISTS deliveries (
  id                INTEGER PRIMARY KEY,
  subscription_id   INTEGER NOT NULL,
  chat_id           INTEGER NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('weather', 'rss', 'deal')),
  event_key         TEXT NOT NULL CHECK (length(event_key) > 0),
  payload           TEXT,
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'sending', 'retry', 'sent',
                                      'failed', 'cancelled', 'uncertain')),
  attempt_count     INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at   INTEGER,
  last_attempt_at   INTEGER,
  sent_at           INTEGER,
  telegram_msg_id   INTEGER,
  last_error_code   TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  FOREIGN KEY (subscription_id, chat_id, kind)
    REFERENCES subscriptions(id, chat_id, kind),
  CHECK (status <> 'sent' OR (sent_at IS NOT NULL AND telegram_msg_id IS NOT NULL)),
  CHECK (status NOT IN ('pending', 'retry') OR next_attempt_at IS NOT NULL)
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS uq_delivery_event
  ON deliveries(chat_id, kind, event_key) WHERE status <> 'cancelled';
CREATE INDEX IF NOT EXISTS ix_delivery_due
  ON deliveries(next_attempt_at, id) WHERE status IN ('pending', 'retry');
CREATE INDEX IF NOT EXISTS ix_delivery_history
  ON deliveries(subscription_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS ix_chat_history
  ON deliveries(chat_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS delivery_attempts (
  delivery_id     INTEGER NOT NULL REFERENCES deliveries(id),
  attempt_no      INTEGER NOT NULL CHECK (attempt_no > 0),
  started_at      INTEGER NOT NULL,
  finished_at     INTEGER,
  outcome         TEXT NOT NULL CHECK (outcome IN ('sending', 'sent', 'retry', 'failed', 'uncertain')),
  error_code      TEXT,
  PRIMARY KEY (delivery_id, attempt_no)
) STRICT;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version       TEXT PRIMARY KEY,
  applied_at    INTEGER NOT NULL,
  source_hash   TEXT,
  summary_json  TEXT
) STRICT;
`,
  },
];

// 打开并初始化数据库。失败抛错（调用方停止启动）。
export function openDb(path) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  const wm = path === ":memory:" ? "memory" : "wal";
  db.exec(`PRAGMA journal_mode = ${wm}`);
  db.exec("PRAGMA synchronous = NORMAL");
  migrate(db);
  return db;
}
function migrate(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY, applied_at INTEGER NOT NULL, source_hash TEXT, summary_json TEXT) STRICT`);
  const doneStmt = db.prepare("SELECT 1 FROM schema_migrations WHERE version = ?");
  for (const m of MIGRATIONS) {
    if (doneStmt.get(m.version)) continue;
    db.exec("BEGIN");
    try {
      db.exec(m.sql);
      db.prepare("INSERT INTO schema_migrations (version, applied_at, source_hash, summary_json) VALUES (?, ?, ?, ?)")
        .run(m.version, Date.now(), m.source_hash ?? null, JSON.stringify({ summary: m.summary }));
      db.exec("COMMIT");
    } catch (e) {
      try { db.exec("ROLLBACK"); } catch {}
      throw e;
    }
  }
}
