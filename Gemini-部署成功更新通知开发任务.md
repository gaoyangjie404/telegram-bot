# Telegram 机器人开发任务｜重新部署成功后发送更新通知

请在当前项目实现部署更新通知。每次正式重新部署成功后，向符合条件的私聊用户各发送一条通知。同一版本重新部署也要通知。普通重启、自动恢复、构建失败和部署检查失败均不创建新通知。

先阅读 `bot.mjs`、`docker-compose.yml`、`Dockerfile`、`package.json`、`.env.example`、`README.md` 和 `Gemini-SQLite用户订阅与推送记录开发任务.md`。以当前代码为准，保留已完成的修改。项目使用 Node.js 22、grammY 长轮询、Docker 单实例和 `./data:/app/data` 持久化挂载。

## 1. 用户体验及通知范围

**通知示例**

> 🚀 机器人已更新，服务运行正常。  
> 本次新增多平台热榜，发送 /hot 即可查看。  
> 更新时间 2027-01-15 08:30（北京时间）  
> [关闭更新通知]

- 更新内容由部署人员填写。未填写时使用“机器人已重新部署，服务运行正常。”。只有明确提供版本号或功能说明时才显示相应内容。
- 用户首次主动私聊机器人时登记，包括 `/start`、普通消息及有效的私聊按钮操作。只向已登记且允许接收的私聊用户发送。仅在群聊使用过机器人的成员、群聊、频道和机器人账号均排除。 [Telegram 机器人会话规则](https://core.telegram.org/bots#how-do-bots-work)
- 本期建议首次私聊默认开启，在欢迎消息中说明“部署成功后会收到更新通知，可在通知设置中关闭”。已关闭的用户再次发送 `/start` 或普通消息时保持关闭。
- 已有 SQLite 用户中，只有能确认曾与机器人私聊的用户才可纳入。旧订阅导入的用户若缺少可靠私聊凭据，等下一次主动私聊再登记。禁止根据群成员列表或昵称推断收件人。
- 部署成功确认时固定本次收件人名单。新用户和重新开启通知的用户从下一次部署开始接收。发送前再次核对开关，关闭后跳过本次尚未发送的通知。

## 2. 通知开关

| 入口 | 行为 |
|---|---|
| 主菜单「🔔 通知设置」 | 私聊显示当前更新通知状态和「开启」「关闭」「返回主菜单」按钮 |
| `/updates` | 查看当前状态和设置按钮 |
| `/updates on` | 开启更新通知，回复“已开启，下次部署成功后将收到通知” |
| `/updates off` | 关闭更新通知，回复“已关闭更新通知” |
| 更新消息中的「关闭更新通知」 | 一键关闭，更新按钮或提示当前已关闭 |

- 命令、设置菜单和通知按钮共用同一套读写逻辑。使用明确的开启和关闭操作，重复点击保持相同结果。建议回调值为 `updates:menu`、`updates:on`、`updates:off`。
- 操作前验证 `ctx.chat.type === 'private'`、`ctx.from.id` 与私聊 ID 一致，并遵守原有访问控制。禁止通过回调参数指定其他用户。群聊中仅提示进入私聊设置。
- 关闭时在同一个数据库事务更新设置，并把该用户的 `pending`、`retry` 通知标记为 `skipped`。已经提交给 Telegram 的请求可能仍会送达，记录真实结果，失败后停止重试。
- 更新通知开关仅控制部署通知。天气、RSS、好价、提醒和简报沿用各自设置。更新 `/help`、`/start` 和所有主菜单重建入口。

## 3. 如何确认一次部署成功

当前 `bot.start({ onStart })` 只记录启动日志。Docker 的 `restart: unless-stopped` 会在异常恢复时再次启动进程。部署通知必须由正式部署流程确认，避免每次启动都群发。

### 3.1 配置与部署入口

在 `.env.example` 写入以下示例。部署 ID 由部署脚本动态传入，禁止将固定 ID 写入镜像或提交到 Git。

```ini
# 总开关。正式环境验证完成后由管理员启用
DEPLOY_NOTICE_ENABLED=false
# 每秒发送上限，默认 15
DEPLOY_NOTICE_RATE=15
# 过期时间，单位为小时
DEPLOY_NOTICE_TTL_HOURS=24
```

- 增加正式部署脚本或接入已有发布流程。提供可执行示例，支持传入版本标签、更新说明文件和本次部署 ID。同步更新 Compose 环境变量传递和 Dockerfile 文件复制清单。
- 每次新的正式部署生成唯一 `DEPLOYMENT_ID`，建议使用 UUID。重试同一次部署时复用原 ID。镜像版本、Git 提交号和部署 ID 分开保存。
- 仅提供服务器本地的发布确认入口，例如 `npm run deploy:confirm -- --id <部署ID> --notes-file <说明文件>`。该命令只确认部署并登记待发送任务。禁止通过 Telegram 命令或公网接口触发群发。
- 总开关默认关闭。未启用时保持现有启动流程，禁止发送。关闭总开关时停止待发和重试任务，重新启用后仅处理新确认的部署。

### 3.2 正式部署流程

1. 本次发布生成并保存部署 ID，构建镜像，使用该 ID 重建服务。保留现有 SQL 数据目录和用户设置。
2. 机器人启动时完成 SQLite 初始化和版本检查。记录当前部署 ID、进程启动标识和就绪状态。每次进程启动生成新的启动标识。
3. 由部署脚本检查新容器运行状态、数据库可用性、Telegram 初始化和长轮询就绪情况。可使用容器内就绪文件或本地检查命令。检查结果必须对应当前容器、部署 ID 和本次进程，禁止复用旧就绪标记。单独出现启动日志不足以确认部署成功。 [grammY 启动选项](https://grammy.dev/ref/core/pollingoptions#onstart)
4. 检查通过后，部署脚本执行确认命令。在同一事务插入部署记录并按当前通知设置生成收件人快照。确认前再次校验部署 ID 和总开关。任一检查失败时退出并报告原因，禁止创建通知任务。
5. 机器人后台队列读取已确认的待发任务，分批发送。确认命令重复执行时返回已有批次的统计，禁止追加用户或重置已发送记录。相同 ID 对应不同更新内容时拒绝覆盖。
6. 普通 `docker compose restart`、宿主机重启、进程崩溃恢复只继续处理原批次的未完成任务。直接启动开发环境、未通过发布确认的构建和回滚默认不发送更新通知。
7. 同一版本再次正式部署时使用新 ID，重新生成通知名单。若前一批仍有待发任务，按确认顺序处理。超过有效期的通知跳过，避免用户收到过期消息。

**部署成功和通知送达分别统计。** 某个用户发送失败时，继续处理其他收件人，部署脚本不得通过重新部署来重试通知。

## 4. SQLite 数据结构

复用已有 SQLite 数据库、`users` 和版本化迁移机制。若 SQLite 任务尚未落地，先实现用户登记和数据库初始化所需的最小基础。沿用 `/app/data/bot.sqlite` 或现有 `BOT_DB_PATH`，时间使用 UTC 毫秒时间戳。

更新通知按部署和用户关联。原有 `deliveries` 表依赖天气、RSS 或好价订阅，部署通知使用独立记录，避免为用户创建虚拟订阅。

```sql
PRAGMA foreign_keys = ON;

CREATE TABLE update_notice_settings (
  user_id          INTEGER PRIMARY KEY REFERENCES users(user_id),
  private_chat_id  INTEGER NOT NULL UNIQUE CHECK (private_chat_id = user_id),
  enabled          INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  reachable        INTEGER NOT NULL DEFAULT 1 CHECK (reachable IN (0, 1)),
  registered_at    INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
) STRICT;

CREATE TABLE deployments (
  deployment_id  TEXT PRIMARY KEY CHECK (length(trim(deployment_id)) > 0),
  release_label  TEXT,
  notice_text    TEXT NOT NULL CHECK (length(trim(notice_text)) > 0),
  confirmed_at   INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL CHECK (expires_at > confirmed_at)
) STRICT;

CREATE TABLE update_notice_deliveries (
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

CREATE INDEX ix_update_notice_due
  ON update_notice_deliveries(next_attempt_at, deployment_id, user_id)
  WHERE status IN ('pending', 'retry');

CREATE INDEX ix_update_notice_user
  ON update_notice_deliveries(user_id, deployment_id);
```

- `update_notice_settings` 仅在确认私聊后创建。用户信息更新只刷新昵称、最近使用时间和可达状态，保留用户选择的开关。
- `deployments` 保存确认后的通知正文快照。所有收件人使用同一份内容，重启后继续使用原文。禁止保存密钥、环境变量原文、构建日志、服务器内部地址或用户资料。
- `update_notice_deliveries` 的联合主键保证同一次部署每个用户只有一条任务。状态、尝试次数、消息 ID 和错误分类单独记录。使用参数绑定和短事务，禁止在写事务中等待 Telegram 请求。
- 首次确认时按 `enabled = 1 AND reachable = 1` 建立名单，并应用现有访问控制。仅当本次事务确实插入新部署记录时才创建收件人任务，即使首次名单为空也要保留部署记录。
- 兼容已有数据库。迁移只增加所需表和索引，保留原订阅与推送记录。禁止每次启动重新初始化用户开关。数据库损坏或不可写时停止通知并报告错误，避免失去去重保护。

## 5. 去重、限速与失败重试

### 5.1 发送流程

```text
pending → sending → sent
                  → retry → sending
                  → failed
                  → uncertain
pending / retry   → skipped
```

1. 后台任务按到期时间分批读取 `pending`、`retry`。发送前检查总开关、个人开关、可达状态、访问权限和有效期。关闭通知或任务过期时标记 `skipped` 并记录原因。
2. 通过带状态条件的更新在短事务中认领任务，设置 `sending` 并增加尝试次数。并发执行时只有一个任务能认领同一条记录。
3. 事务提交后调用 `bot.api.sendMessage`。使用纯文本，限制长度并禁用链接预览。通知附「关闭更新通知」按钮。发送成功后保存 `telegram_msg_id`、`sent_at`，标记 `sent`。
4. 默认每秒最多发送 15 条更新通知，按实际 Telegram 限流调整。与天气、RSS、好价等推送共享发送预算，优先保证普通命令可响应。禁止一次性对全部用户并发发送。 [Telegram 群发限制](https://core.telegram.org/bots/faq#broadcasting-to-users)
5. 遇到 HTTP 429，按 Telegram 返回的 `retry_after` 秒数暂停相应发送队列并安排重试。明确可重试的临时失败按退避策略处理，默认最多 5 次尝试。达到次数或有效期后结束任务。 [Telegram 错误响应参数](https://core.telegram.org/bots/api#responseparameters)
6. 对明确的用户屏蔽、账号停用或私聊不可达错误，标记该用户 `reachable = 0`，停止后续尝试。用户再次主动私聊时可恢复可达状态，保留原开关选择。其他用户的任务继续执行。

### 5.2 重启与发送结果不明

- 重启后恢复到期的 `pending`、`retry`。已成功的 `sent` 和已跳过的 `skipped` 禁止再次发送。
- 如果 Telegram 已收下消息，但进程在写入成功记录前崩溃，本地无法确定是否送达。遗留的 `sending` 或结果不明的网络超时标记为 `uncertain`，默认不自动重发。提供本地核对和人工处理方式。
- 对外说明去重范围为“同一次部署每人一条任务”。明确 Telegram 与本地数据库之间存在上述故障窗口，避免承诺任何情况下都能精确送达一次。
- 每次部署输出汇总数量，包括目标用户、待发、已发、重试、跳过、失败和结果不明。日志仅记录部署 ID、计数和脱敏错误分类。

## 6. 验收标准

使用临时 SQLite、模拟 Telegram API、虚拟用户、可控时钟和模拟部署检查。禁止向真实用户发送通知。

| 场景 | 通过标准 |
|---|---|
| 首次登记 | 私聊用户 101、102 各登记一次。重复发送 `/start` 不新增重复用户。仅群聊用户 103 不进入名单。 |
| 个人开关 | 102 关闭后重启机器人，再发 `/start` 仍显示关闭。101 的设置不受影响。 |
| 部署成功 | 部署 A 检查通过，101 收到一条，102 和 103 收到零条。正文与本次说明一致，关闭按钮有效。 |
| 同版本重新部署 | 102 重新开启，使用同一版本和新部署 ID B。101、102 各收到一条，A 的记录保持原样。 |
| 普通重启 | 重启容器、模拟崩溃恢复和宿主机重启，不新增部署记录或已发送通知。 |
| 部署失败 | 模拟镜像构建失败、数据库不可写、Telegram 初始化失败、就绪超时和旧就绪标记，均不创建通知。 |
| 重复确认 | 两个进程同时确认相同部署 ID，每个用户只生成一条任务。再次确认时不得加入后来登记的用户。 |
| 空名单 | 确认时没有收件人，之后有新用户私聊。再次确认原 ID 仍是零收件人。 |
| 发送中关闭 | 用户在排队或等待重试期间关闭通知，未发送任务标记为跳过。重新开启后只接收下一次部署通知。 |
| 总开关 | 默认关闭时正式部署不发送。发送期间关闭后停止后续任务，再次启用不补发已跳过的通知。 |
| 分批与限流 | 模拟 1000 个用户，发送速率满足配置。模拟 429 和 `retry_after=10`，等待至少 10 秒后再试。期间 `/ping` 可响应。 |
| 单人失败 | 某个用户屏蔽机器人或达到重试上限，其他用户正常收到。屏蔽用户后续批次不再尝试，重新私聊后恢复可达。 |
| 重启恢复 | 已发送 30 条后重启，继续处理剩余任务。模拟发送成功后写库前崩溃，该条进入 `uncertain`，不自动重复发送。 |
| 过期与内容安全 | 过期任务跳过。超长更新说明、空说明、中文与 emoji 均按规则处理。日志无密钥、完整用户信息或敏感配置。 |
| 原功能回归 | 关闭更新通知后，天气、RSS、好价和提醒仍按原设置运行。旧菜单、AI 和待办功能正常。 |
| Docker 验证 | 用隔离目录测试正式部署、同版本重建、普通重启和失败回滚。重建后开关和发送历史仍保留。 |

## 7. 交付要求

1. 完成机器人代码、SQLite 迁移、通知设置、后台发送队列、部署确认命令及正式部署脚本。同步更新 Dockerfile、Compose 配置、`.env.example`、`package.json` 和 README。
2. 提供自动化测试和仅预览收件人数及通知正文的模式。预览禁止写入正式部署记录、创建待发任务或发送消息。
3. 在 README 给出实际可执行的正式部署命令、更新说明填写方式、总开关启停流程、普通重启命令和本地统计查询方式。明确只有通过正式发布确认的部署会触发新通知。
4. 最后报告修改文件、测试结果、模拟发送统计、未验证场景及需要手动配置的事项。真实部署、生产数据迁移和对外群发须另行获得用户授权。
