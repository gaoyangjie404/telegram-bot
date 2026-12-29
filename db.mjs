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
  {
    version: "v2-private-chat-history",
    summary: "chat_history_settings/chat_messages（私聊聊天归档，默认关闭）",
    sql: `
CREATE TABLE IF NOT EXISTS chat_history_settings (
  user_id             INTEGER PRIMARY KEY REFERENCES users(user_id),
  enabled             INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  revision            INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  legacy_handled_at   INTEGER,
  updated_at          INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS chat_messages (
  id                  INTEGER PRIMARY KEY,
  user_id             INTEGER NOT NULL REFERENCES chat_history_settings(user_id),
  chat_id             INTEGER NOT NULL CHECK (chat_id = user_id),
  source              TEXT NOT NULL CHECK (source IN (
    'text', 'echo', 'ask', 'article_ask', 'voice', 'audio', 'video_note', 'photo', 'legacy'
  )),
  input_msg_id        INTEGER,
  input_text          TEXT NOT NULL,
  reply_text          TEXT NOT NULL,
  message_at          INTEGER,
  stored_at           INTEGER NOT NULL,
  CHECK (length(input_text) > 0 OR length(reply_text) > 0),
  CHECK (
    (source = 'legacy' AND input_msg_id IS NULL AND message_at IS NULL)
    OR
    (source <> 'legacy' AND input_msg_id IS NOT NULL AND input_msg_id > 0
      AND message_at IS NOT NULL)
  ),
  UNIQUE (user_id, input_msg_id)
) STRICT;

CREATE INDEX IF NOT EXISTS ix_chat_messages_page
  ON chat_messages(user_id, message_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS ix_chat_messages_expiry
  ON chat_messages(stored_at);
`,
  },
  {
    version: "v3-deploy-update-notices",
    summary: "update_notice_settings/deployments/update_notice_deliveries（部署更新通知）",
    sql: `
CREATE TABLE IF NOT EXISTS update_notice_settings (
  user_id          INTEGER PRIMARY KEY REFERENCES users(user_id),
  private_chat_id  INTEGER NOT NULL UNIQUE CHECK (private_chat_id = user_id),
  enabled          INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  reachable        INTEGER NOT NULL DEFAULT 1 CHECK (reachable IN (0, 1)),
  registered_at    INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS deployments (
  deployment_id  TEXT PRIMARY KEY CHECK (length(trim(deployment_id)) > 0),
  release_label  TEXT,
  notice_text    TEXT NOT NULL CHECK (length(trim(notice_text)) > 0),
  confirmed_at   INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL CHECK (expires_at > confirmed_at)
) STRICT;

CREATE TABLE IF NOT EXISTS update_notice_deliveries (
  deployment_id  TEXT NOT NULL REFERENCES deployments(deployment_id),
  user_id        INTEGER NOT NULL REFERENCES update_notice_settings(user_id),
  status         TEXT NOT NULL CHECK (status IN (
                   'pending', 'sending', 'retry', 'sent',
                   'skipped', 'failed', 'uncertain')),
  attempt_count  INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at INTEGER,
  last_error_code TEXT,
  telegram_msg_id INTEGER,
  sent_at         INTEGER,
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (deployment_id, user_id),
  CHECK (status NOT IN ('pending', 'retry') OR next_attempt_at IS NOT NULL),
  CHECK (status <> 'sent' OR (sent_at IS NOT NULL AND telegram_msg_id IS NOT NULL))
) STRICT;

CREATE INDEX IF NOT EXISTS ix_update_notice_due
  ON update_notice_deliveries(next_attempt_at, deployment_id, user_id)
  WHERE status IN ('pending', 'retry');

CREATE INDEX IF NOT EXISTS ix_update_notice_user
  ON update_notice_deliveries(user_id, deployment_id);
`,
  },
  {
    version: "v4-data-hub",
    summary: "热榜快照持久化、AI 长期记忆、好价关键词过滤（subscriptions 扩列）",
    sql: `
CREATE TABLE IF NOT EXISTS hot_snapshots (
  platform TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  items TEXT NOT NULL,
  item_count INTEGER NOT NULL,
  fetched_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS user_memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS ix_user_memories ON user_memories(user_id, updated_at);

ALTER TABLE subscriptions ADD COLUMN keywords TEXT NOT NULL DEFAULT '';
ALTER TABLE subscriptions ADD COLUMN exclude_keywords TEXT NOT NULL DEFAULT '';
`,
  },
  {
    version: "v5-admin-audit",
    summary: "管理员查看审计日志（谁、何时、看了谁的归档）",
    sql: `
CREATE TABLE IF NOT EXISTS admin_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id INTEGER NOT NULL,
  target_user_id TEXT NOT NULL,
  action TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS ix_admin_audit_target ON admin_audit(target_user_id, created_at);
`,
  },
  {
    version: "v6-digest-queue",
    summary: "简报与即时推送分开确认，保留未发送的 RSS 和好价正文",
    sql: `
ALTER TABLE deliveries ADD COLUMN digest_payload TEXT;
CREATE INDEX ix_digest_pending ON deliveries(chat_id, kind, id) WHERE digest_payload IS NOT NULL;
`,
  },
  {
    version: "v7-workspace",
    summary: "个人设置、工具数据、订阅运行记录和模型用量",
    sql: `
CREATE TABLE workspace_state (
  owner INTEGER NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL CHECK(json_valid(value)),
  PRIMARY KEY(owner, name)
) STRICT;
CREATE TABLE subscription_activity (
  kind TEXT NOT NULL, sub_id INTEGER NOT NULL, checked_at INTEGER, sent_at INTEGER,
  errors INTEGER NOT NULL DEFAULT 0, reason TEXT,
  PRIMARY KEY(kind, sub_id)
) STRICT;
CREATE TABLE model_usage (
  user_id INTEGER NOT NULL, day TEXT NOT NULL, model TEXT NOT NULL, calls INTEGER NOT NULL,
  input INTEGER NOT NULL, output INTEGER NOT NULL, unmetered INTEGER NOT NULL,
  PRIMARY KEY(user_id, day, model)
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
