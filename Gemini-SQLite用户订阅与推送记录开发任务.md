# Telegram 机器人开发任务｜SQLite 用户订阅与推送记录

请直接在当前项目中引入 SQLite，将天气、RSS 和好价订阅及其推送记录按用户独立保存。完成数据迁移工具、命令和菜单接入、定时推送、回归测试与文档更新。

先阅读 `bot.mjs`、`package.json`、`Dockerfile`、`docker-compose.yml`、`README.md`、`Gemini-机器人优化任务.md` 和 `Gemini-机器人新功能开发任务.md`。以当前工作区为准，保留已有修改。如果已实现部分功能，复用现有实现并兼容其数据。

## 1. 范围与业务规则

- 一个机器人实例使用一个 SQLite 文件。每个用户拥有独立订阅、推送记录和重试状态。相同订阅可以由多人同时持有。
- 本期迁移 `subs.json`、`rss.json`、`deal.json`。保留 AI、待办及其他功能现有存储。若已接入简报或其他订阅渠道，先核对其持久化和去重规则，避免丢失待发内容或重复通知。
- 保留天气每日北京时间 08:00、RSS 和好价每 15 分钟检查的行为。保留现有命令、菜单、限流、代理及 Docker 单实例部署。
- 个人订阅以 `ctx.from.id` 为所有者。私聊的 `ctx.chat.id` 为接收地址。第一版只允许在私聊创建和管理个人订阅。群聊中提示用户进入私聊，避免向群内公开个人清单。
- 旧群聊订阅保留原接收地址，作为群共享记录，所有者为空。群管理员可在对应群内管理原有共享订阅，操作前校验管理员身份。身份无法核实时拒绝修改。保留旧群推送，禁止自动将记录分给群成员。
- 订阅取消采用软删除，保留历史。取消后停止待发任务。重新订阅创建新记录，保留旧记录及原推送归属。
- 仅记录订阅业务所需数据。禁止保存机器人令牌、模型密钥、代理凭据、完整聊天记录或原始接口错误。测试使用虚拟用户、临时目录和模拟接口。未经授权禁止迁移真实数据、部署、提交代码或向真实用户发送消息。

## 2. SQLite 接入

1. 默认数据库路径为 `/app/data/bot.sqlite`，通过 `BOT_DB_PATH` 覆盖。沿用 `./data:/app/data` 目录挂载，确保容器内非 root 的 `node` 用户可读写目录及 SQLite 附属文件。将 `data/`、数据库、备份及日志文件排除在 Git 和 Docker 构建上下文之外。
2. 优先使用内置 `node:sqlite` 的 `DatabaseSync`。项目当前声明 Node.js >=20，采用内置模块时将最低版本调整到 22.13.0，并核实 Docker 实际版本。Node.js 22 中该模块仍属实验性功能。若必须保留 Node.js 20 兼容性，选择兼容驱动并同步更新锁文件和构建配置。 [Node.js SQLite 说明](https://nodejs.org/api/sqlite.html)
3. 每个连接启用 `PRAGMA foreign_keys = ON`、`PRAGMA busy_timeout = 5000`。本地磁盘启用 `PRAGMA journal_mode = WAL`，核对设置结果。写事务保持简短，禁止在事务内等待网络请求。使用参数绑定，避免拼接用户输入。 [SQLite WAL](https://sqlite.org/wal.html) · [外键](https://sqlite.org/foreignkeys.html)
4. 将数据库初始化、版本迁移、订阅查询和推送记录操作从 `bot.mjs` 拆出。建议使用 `db.mjs`、`subscriptions.mjs`、`deliveries.mjs` 和 `scripts/migrate-json.mjs`。同步更新 Dockerfile 的复制清单、启动入口和测试命令。
5. 在启动长轮询和定时器前完成数据库初始化、版本检查和迁移状态检查。数据库无法打开、结构不兼容或存在未导入的旧数据时，给出明确错误并停止启动，避免产生空库或重复推送。
6. 时间统一存 UTC 毫秒时间戳。天气业务日期按 `Asia/Shanghai` 计算。Telegram 用户、聊天和消息 ID 使用整数，解析时验证精度。旧数据的数字字符串需先校验再转换。

## 3. 表结构

以下 SQL 为第一版建表基准。通过版本化迁移执行，建表和记录版本放在同一事务内。已有数据库按版本逐步升级，禁止每次启动重建表。

| 表 | 用途 |
|---|---|
| `users` | 用户身份与首次、最近使用时间 |
| `subscriptions` | 每条订阅的所有者、接收地址、类型、条件和状态 |
| `rss_seen` | RSS 已见条目及来源，区分旧记录、首次基线和已入队文章 |
| `deal_baseline` | 迁移后首次抓取时已有的好价文章标识 |
| `deliveries` | 每个接收方每次业务事件的推送状态与重试信息 |
| `delivery_attempts` | 每次实际发送尝试的时间、结果和错误分类 |
| `schema_migrations` | 数据库版本和旧 JSON 导入标记 |

```sql
PRAGMA foreign_keys = ON;

CREATE TABLE users (
  user_id       INTEGER PRIMARY KEY CHECK (user_id > 0),
  display_name  TEXT,
  first_seen_at INTEGER,
  last_seen_at  INTEGER,
  created_at    INTEGER NOT NULL
) STRICT;

CREATE TABLE subscriptions (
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
  deal_baseline_pending INTEGER NOT NULL DEFAULT 0
                        CHECK (deal_baseline_pending IN (0, 1)),
  UNIQUE (id, chat_id, kind),
  CHECK ((user_id IS NOT NULL AND chat_id = user_id)
      OR (user_id IS NULL AND chat_id < 0)),
  CHECK (kind = 'deal' OR mall = ''),
  CHECK (kind = 'rss' OR (name IS NULL AND rss_baseline_at IS NULL)),
  CHECK (kind = 'weather' OR first_due_at IS NULL),
  CHECK (kind = 'deal' OR deal_baseline_pending = 0),
  CHECK (cancelled_at IS NULL OR enabled = 0)
) STRICT;

CREATE UNIQUE INDEX uq_active_subscription
  ON subscriptions(chat_id, kind, target, mall)
  WHERE cancelled_at IS NULL;
CREATE INDEX ix_owner_subscriptions
  ON subscriptions(user_id, kind, id) WHERE cancelled_at IS NULL;
CREATE INDEX ix_job_subscriptions
  ON subscriptions(kind, id) WHERE enabled = 1 AND cancelled_at IS NULL;

CREATE TABLE rss_seen (
  subscription_id INTEGER NOT NULL REFERENCES subscriptions(id),
  item_key        TEXT NOT NULL,
  link            TEXT,
  origin          TEXT NOT NULL CHECK (origin IN ('legacy', 'baseline', 'queued')),
  recorded_at     INTEGER NOT NULL,
  PRIMARY KEY (subscription_id, item_key)
) STRICT;

CREATE TABLE deal_baseline (
  subscription_id INTEGER NOT NULL REFERENCES subscriptions(id),
  event_key       TEXT NOT NULL,
  recorded_at     INTEGER NOT NULL,
  PRIMARY KEY (subscription_id, event_key)
) STRICT;

CREATE TABLE deliveries (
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

CREATE UNIQUE INDEX uq_delivery_event
  ON deliveries(chat_id, kind, event_key) WHERE status <> 'cancelled';
CREATE INDEX ix_delivery_due
  ON deliveries(next_attempt_at, id) WHERE status IN ('pending', 'retry');
CREATE INDEX ix_delivery_history
  ON deliveries(subscription_id, created_at DESC, id DESC);
CREATE INDEX ix_chat_history
  ON deliveries(chat_id, created_at DESC, id DESC);

CREATE TABLE delivery_attempts (
  delivery_id     INTEGER NOT NULL REFERENCES deliveries(id),
  attempt_no      INTEGER NOT NULL CHECK (attempt_no > 0),
  started_at      INTEGER NOT NULL,
  finished_at     INTEGER,
  outcome         TEXT NOT NULL CHECK (outcome IN ('sending', 'sent', 'retry',
                                                   'failed', 'uncertain')),
  error_code      TEXT,
  PRIMARY KEY (delivery_id, attempt_no)
) STRICT;

CREATE TABLE schema_migrations (
  version       TEXT PRIMARY KEY,
  applied_at    INTEGER NOT NULL,
  source_hash   TEXT,
  summary_json  TEXT
) STRICT;
```

### 3.1 字段与唯一性

- `users.user_id` 使用 Telegram 数字 ID。昵称只用于展示，允许为空和更新。迁移时无法确认的首次、最近使用时间留空，`created_at` 记录入库时间。
- `subscriptions.user_id` 为空仅表示旧群共享订阅。个人订阅的 `chat_id` 等于用户 ID。若将来支持个人订阅发送到其他聊天，需先升级表约束及权限校验。
- `kind = 'weather'` 时，`target` 为城市名，`first_due_at` 为首次允许推送的时间。每个城市一条记录。
- `kind = 'rss'` 时，`target` 为订阅 URL，`name` 为显示名称。首次成功解析有效源后记录 `rss_baseline_at`。URL 规范化只处理明确等价的部分，保留业务查询参数。
- `kind = 'deal'` 时，`target` 为关键词，`mall` 为商城，空字符串代表全平台。相同关键词在不同商城可独立订阅。迁移的规则设置 `deal_baseline_pending = 1`，首次成功采集时在同一事务写入 `deal_baseline` 并清除标记。新建规则沿用原有匹配行为。
- `enabled = 0` 且 `cancelled_at` 为空表示暂停。取消订阅时设置 `enabled = 0` 并填入取消时间。唯一索引限制同一接收方重复创建相同的未取消规则。
- `deliveries` 通过组合外键保证订阅、接收地址和类型一致。查询个人推送历史时关联 `subscriptions` 并按当前用户 ID 过滤。群共享记录独立查询。
- `payload` 只保存重试所需的最少内容，例如标题、链接及已生成的通知文本。发送完成后可清空正文，保留事件标识与状态。错误只记录脱敏分类，例如 `HTTP_429`、`TG_FORBIDDEN`、`TIMEOUT`。
- 同一接收方、同一类型、同一事件只允许一条有效推送。已取消的待发记录保留历史，允许后续有效订阅重新入队。多个用户收到同一个事件时各有一条记录。

### 3.2 推送事件标识

| 类型 | `event_key` 生成规则 | 举例 |
|---|---|---|
| 天气 | 北京时间业务日期 + 规范化城市 | `2027-01-15:杭州` |
| RSS | 规范化订阅源标识 + 稳定文章 ID，缺少 ID 时用文章链接 | `feedHash:articleHash` |
| 好价 | 来源平台 + 商品文章 ID，缺失时使用稳定商品链接 | `smzdm:123456` |

RSS 的 `guid` 或 Atom 的 `id` 优先用于识别文章。兼容旧链接记录时同时比对规范化链接。含敏感参数的 URL 只在必要的订阅字段保存，事件标识用摘要，日志和错误信息不得输出完整链接。

## 4. JSON 数据迁移

### 4.1 旧数据映射

以下均为虚拟样例。外层键表示旧聊天 ID。

```json
{
  "101": { "city": "北京" },
  "102": { "chatId": 102, "cities": ["杭州", "上海", "杭州"] },
  "-10001": { "cities": ["深圳"] }
}
```

```json
{
  "101": [
    {
      "name": "技术资讯",
      "url": "https://example.org/feed",
      "seen": ["https://example.org/a", "https://example.org/b"]
    }
  ]
}
```

```json
{
  "101": [{ "kw": "耳机", "mall": "京东" }],
  "102": [{ "kw": "耳机", "mall": "" }]
}
```

| 来源 | 转换规则 |
|---|---|
| `subs.json` | 优先读取 `cities` 数组，兼容旧 `city` 单值。去除空白和重复城市。内层 `chatId` 与外层键冲突时中止并报告。 |
| `rss.json` | 每个源一条订阅。保留名称和 URL。将 `seen` 去重后导入 `rss_seen`，标记 `origin = 'legacy'`。有有效旧链接时视为已建立基线，空列表在首次成功抓取后建立基线。 |
| `deal.json` | 每个关键词与商城组合一条订阅。缺失商城按全平台处理。相同用户的重复规则合并，保留不同用户的相同规则。 |
| 正数聊天 ID | 按旧私聊记录创建用户和订阅，用户 ID 与聊天 ID 相同。若已有证据表明属于其他聊天类型，暂停该项迁移并人工核对。 |
| 负数聊天 ID | 保留原聊天地址，`user_id = NULL`。不创建虚拟用户。 |

旧 RSS 的 `seen` 既可能包含首次读取的旧文，也可能包含发送失败的文章。旧好价 `dealSeen` 只存在于内存。**导入时不生成任何历史发送成功记录。** 无法核实的历史送达情况列为未知。

### 4.2 迁移工具与执行顺序

实现以下命令，并在 README 中写明本地及容器内的使用方法。

```bash
npm run migrate:json -- --dry-run
npm run migrate:json -- --apply
npm run migrate:json -- --verify
```

1. **预检**。只读解析三个源文件，核对类型、ID、必填字段、URL 和重复项。输出各文件的源记录数、预计导入数、合并数、异常数及群共享数量。预检不写数据库、不修改源文件、不调用 Telegram 或外部接口。
2. **异常处理**。允许未使用功能对应的文件缺失，明确报告缺失文件。存在损坏 JSON、非法 ID、无法判定归属或未知结构时停止正式导入，列出文件和记录位置。旧 RSS 地址仍需通过现有安全校验，无法安全抓取的源保留为暂停状态并报告。
3. **备份**。正式迁移前停止旧实例及定时任务，确认没有其他写入。备份三个原 JSON 及已存在的 SQLite 数据库，记录文件校验值。SQLite 使用一致性备份方式，运行中的 WAL 数据库不能只复制主文件。 [SQLite 备份说明](https://sqlite.org/backup.html)
4. **导入**。从同一份不可变备份读取数据，计算源文件组合摘要。使用单个写事务依次插入用户、订阅和 RSS 已见条目。重复 RSS 订阅合并其已见链接，显示名称冲突时保留首个有效名称并报告。插入失败则整批回滚。
5. **幂等**。在同一事务写入 `schema_migrations` 的 `legacy-json-v1` 标记、来源摘要及统计。相同输入再次执行只报告已导入。已导入后源文件发生变化时停止自动导入，避免恢复已取消的订阅。已有业务数据但缺少迁移标记时先核对冲突，禁止直接覆盖。
6. **核对**。按用户、群和类型比对源记录与数据库结果，核对去重后的城市、规则和 RSS 链接数量。运行 `PRAGMA integrity_check` 与 `PRAGMA foreign_key_check`。前者应返回 `ok`，后者应为空。预检、正式导入和核对结果均不得显示完整个人信息或订阅密钥。
7. **切换**。验证通过后新代码只读写 SQLite 中的订阅和推送状态。原 JSON 作为只读备份保留。禁止双写、定时重导或启动时从旧文件覆盖新数据。迁移的天气订阅从下一次北京时间 08:00 开始。迁移的好价规则在首次成功抓取时建立基线，记录当时已有的文章标识，后续只推新增文章。基线单独保存，禁止写成已送达记录。若首次抓取失败，保留待建基线状态。
8. **回滚**。切换前失败时使用原 JSON 和旧版本恢复服务。切换后如果已经产生新订阅或推送记录，先暂停任务并备份当前库，再核对新增和取消记录。提供导出旧格式及差异核对方法，避免丢失切换后的变更。旧版缺少推送历史，恢复旧任务前需明确重复发送风险。

## 5. 命令、菜单及推送接入

### 5.1 用户操作

| 现有入口 | 修改要求 |
|---|---|
| `/subscribe`、`/mysubs`、`/unsubscribe` | 按当前用户新增、查询或取消全部天气订阅 |
| 天气菜单添加和删除 | 与命令共用数据库操作，按钮使用稳定订阅 ID |
| `/rss`、`/rss add`、`/rss del` | 只列出和操作当前用户的 RSS 订阅 |
| `/deal`、`/deal add`、`/deal del`、好价菜单 | 共用校验和去重逻辑，保持原有关键词和商城语义 |
| `/deal find`、`/weather` | 维持即时查询行为，不创建订阅或定时推送记录 |

- 菜单等待状态按聊天和用户隔离，确认操作时重新校验订阅所有者。旧按钮失效时提示刷新。命令按显示编号操作，编号解析和写入在同一事务内完成。
- 所有新增、暂停、取消和查询操作都需带上所有者条件。禁止仅凭订阅 ID 修改记录。写入提交成功后才回复成功。
- 推送历史通过数据库查询供运维核对。本期不要求新增用户端历史查询命令。

### 5.2 定时任务

1. **天气**。将 `pushDaily` 改为按北京时间日期和城市生成推送记录。启动补跑与定时检查共用同一逻辑。新订阅在 08:00 前创建可参加当天推送，08:00 后创建从次日开始。已存在的订阅当天失败可重试，次日不再发送前一天的天气。
2. **RSS**。按文章节点读取标题和链接。首次成功读取只建立基线。后续发现新文时，将已见记录和待发记录在同一事务写入。每个源每轮最多发送 5 篇，剩余文章排队，即使下一轮源内容变化仍可继续发送。合并发送多篇时，成功后同一事务更新本批实际发送的全部文章。
3. **好价**。移除全局 `dealSeen`，按接收方及文章标识去重。相同商品命中同一用户的多个规则只推一次，选择稳定的匹配规则作为记录归属。每条规则每轮最多推送 3 条。取消原规则时若仍有其他有效规则匹配，重新核对待发任务归属，避免误发或漏发。
4. **采集与发送**。同一城市、同一 RSS 源或同一好价列表可共享本轮抓取结果，按用户分别入队。单个用户失败不阻塞其他用户。保留网络超时、RSS 安全校验和限流。无活跃订阅时跳过对应抓取。
5. **查询与保留**。近期推送按接收方和时间分页查询，默认保留 90 天的已结束记录。清理时同步处理关联尝试记录，保留未完成任务和必要去重标识。RSS 已见记录按源定期清理，保留待发条目和当前源中仍可见的条目。

### 5.3 发送状态与重试

```text
pending → sending → sent
                  → retry → sending
                  → failed
                  → uncertain
pending / retry   → cancelled
```

- 发现事件时写入 `pending`，由唯一索引避免重复入队。发送前用短事务有条件地认领到期任务，确认订阅有效，增加尝试次数并写入 `delivery_attempts`。两个调度器同时认领时只有一个成功。
- 事务提交后调用 Telegram。成功时保存返回的消息 ID 和发送时间，同步更新本次尝试。明确失败时记录错误分类和下次重试时间。
- HTTP 429 优先遵循 Telegram 返回的等待时间。可重试错误采用退避，默认最多尝试 5 次。明确的永久错误结束重试。机器人被用户屏蔽时暂停对应接收方的任务，其他用户继续处理。
- 取消订阅后将尚未发送的任务标为 `cancelled`。已在途请求按实际结果写入，失败后不再重试。恢复任务时不得向已取消的订阅重新发送。
- Telegram 已接收消息但本地尚未写入成功记录时，进程可能崩溃。重启后将遗留的 `sending` 或无法判断是否送达的请求标为 `uncertain`，保留核对记录，禁止盲目重发。说明如何人工核对和安全重试。

## 6. 验收标准

使用临时数据目录、真实 SQLite、虚拟用户、模拟 Telegram API、模拟外部服务和可控时钟。分别验证以下场景。

| 场景 | 通过标准 |
|---|---|
| 初始化 | 空目录首次启动建表成功。再次启动保留原数据，版本记录不重复。 |
| 用户隔离 | 用户 101 和 102 订阅同一城市、RSS 源和商品。两人各自查看和取消，互不影响。 |
| 越权操作 | 用户 102 使用用户 101 的订阅 ID 或旧按钮，无法读取或修改该记录。跨用户推送写入被组合外键拒绝。 |
| 群共享 | 旧群记录保留负数聊天 ID 和空所有者。普通群成员无法改动，管理员可管理原群共享记录。 |
| 重复订阅 | 同一用户通过菜单和命令重复添加同一规则，只保留一条有效记录。取消再订阅可创建新记录，历史保留。 |
| 虚拟样例导入 | 第 4 节样例导入 2 名用户、4 条天气、1 条 RSS、2 条好价、2 条 RSS 已见记录和 0 条推送记录。 |
| 预检与幂等 | 预检前后文件一致。连续两次正式导入，第二次新增 0 条。取消一条订阅后再次执行，已取消规则不恢复。 |
| 迁移回滚 | 注入中途写入失败，用户、订阅、已见记录和导入标记均回滚。修复后可完整重试。 |
| 损坏输入 | 非法 JSON、冲突聊天 ID、超出安全整数范围的 ID 均明确报错，原文件保留。缺失可选文件时报告并继续。 |
| 天气防重 | 模拟 08:00 启动补跑和定时检查同时触发，同一用户同一城市当天只发送一次。次日可正常发送。 |
| RSS 基线 | 已导入的旧文章不重发。首次读取空历史源时只建基线。新增 7 篇分两轮发送 5 篇和 2 篇。 |
| 好价隔离 | 同一商品命中两人，分别生成两条推送记录。同一用户的两条规则同时命中，只发送一次。 |
| 失败重试 | 用户 101 首次发送失败，用户 102 成功。下一轮只重试 101，尝试记录分别为 2 条和 1 条。 |
| 重启恢复 | 重启后恢复待发和重试队列。成功记录不重发。遗留 `sending` 进入 `uncertain`，无自动重复发送。 |
| 取消与并发 | 取消后待发任务停止。并发触发同一事件只认领一次。同一用户连续点击添加按钮不会生成重复规则。 |
| Docker 持久化 | 使用临时挂载目录构建并重建容器，非 root 用户可写入，订阅和推送记录完整。镜像内无真实数据及配置密钥。 |
| 数据完整性 | `integrity_check` 返回 `ok`，`foreign_key_check` 无异常。模拟数据库不可写时不回复虚假成功。 |
| 多用户负载 | 使用至少 1000 个虚拟用户验证批量入队、查询及重试。记录耗时和实际请求次数，确认同一来源按轮共享抓取。 |
| 旧功能回归 | `/start`、`/help`、`/ping`、天气、RSS、好价、AI、待办及已有菜单正常。 |

## 7. 交付要求

1. 完成数据库模块、版本迁移、JSON 导入工具、命令和菜单改造及定时推送改造。补充自动化测试与启动检查。
2. 更新 `README.md`、`.env.example`、`package.json`、Dockerfile 和必要的忽略规则。说明数据库位置、版本要求、备份、迁移、核对、切换及回滚步骤。
3. 运行语法检查、自动化测试、模拟迁移和隔离 Docker 验证。报告实际执行命令、结果、失败原因和未验证项目。
4. 最终列出各文件修改、模拟迁移前后数量、用户隔离与防重测试结果、上线前需要人工确认的事项。生产迁移和发布由用户另行授权。
