# 我的 Telegram 机器人（grammY + Docker）

用 [grammY](https://github.com/grammyjs/grammY) 写的多功能 Telegram 机器人，
Docker 长轮询部署：不需要域名、不需要公网端口、不需要 HTTPS 证书。

## 个人工作台和智能助理（v7）

从私聊 `/dashboard` 进入工作台。用 `/assist 明天下午三点开会，提前半小时通知我` 预览提醒，`/find Docker` 搜索自己的记录，`/subs` 管理所有个人订阅，`/settings` 调整记忆和推送。管理员可用 `/backup` 检查备份状态。

**升级前先备份整个数据卷及自定义数据库。** v7 启动后，汇率、仓库、网页监控和随手存首次从旧 JSON 导入 SQLite，此后以数据库为准。自动备份、主动监控和长期记忆默认关闭。详见 [功能、配置与恢复说明](docs/v7.md)。

## 功能

| 命令 | 说明 |
|---|---|
| `/start` `/help` `/ping` | 基础命令 |
| `/time` | 当前北京时间 |
| `/weather <城市>` | 实时天气 + 今日温度范围 + 降水概率（Open-Meteo，免费无 key） |
| `/subscribe <城市>` | 订阅每日天气推送（每天 8:00 北京时间自动推送） |
| `/mysubs` / `/unsubscribe` | 查看 / 取消天气订阅 |
| `/news` | 知乎日报热榜（RSS 实时抓取） |
| `/remind <分钟> <内容>` | 定时提醒，如 `/remind 30 喝水` |
| `/ai` | 开/关 AI 聊天模式（开启后直接发文字即对话，带 20 条上下文） |
| `/ask <问题>` | 单次向 AI 提问 |
| `/search <关键词>` | 联网搜索（DuckDuckGo，免费无 key） |
| `/rss add <链接> [名称]` | 订阅任意 RSS 源，每 15 分钟检查、有更新自动推送（仅公网 http/https，内置 SSRF 防护） |
| `/todo` | 待办清单，按钮勾选完成（持久化，分页，按用户隔离） |
| `/deal add <关键词> [商城]` | 好价羊毛订阅，命中自动推送（按聊天去重，重启不重推） |
| `/cancel` | 取消当前菜单等待状态 |

- **按钮菜单**：`/start` 出现交互菜单，天气城市可动态增删（无默认城市）
- **AI 联网模式**：菜单开启后，AI 回答前自动搜索资料引用
- **图片识别**：发照片 → Gemini 看图转述 → 文字 AI 解读（Gemini 失败自动回退 OCR）
- **语音识别**：发语音 → Gemini 转写 → 文字 AI 回答（接入 20 条上下文）
- **访问限制**：`.env` 设 `ALLOWED_USER_IDS=用户ID` 启用自用白名单（可选）
- **防刷屏限流**：@grammyjs/ratelimiter，每用户每分钟 20 条

私聊先识别菜单输入、助理指令和提醒。其余文字在 AI 模式开启时进入对话，关闭时仍可收藏链接和转发保存。

## AI 聊天

使用任意 OpenAI 兼容接口（默认配置为中电信星辰大模型），
在 `.env` 里配置 `LLM_BASE_URL`、`LLM_API_KEY`、`LLM_MODEL` 即可更换。

## 部署

### 1. 创建机器人，拿到 token

在 Telegram 找 [@BotFather](https://t.me/BotFather)，发 `/newbot`，
按提示起名字、设用户名（以 `bot` 结尾），它会给你一个 token。
token 相当于机器人密码：不要发给任何人，不要提交到 GitHub。

### 2. 填配置

```bash
cp .env.example .env   # 或直接编辑 .env
```

`.env` 关键项：

```ini
BOT_TOKEN=你的token
# 直连不了 Telegram 时打开（如本机 Docker 连 Clash）：
# PROXY_URL=http://host.docker.internal:7897

# AI 聊天（OpenAI 兼容接口）
LLM_BASE_URL=https://api.example.com/v1
LLM_API_KEY=你的key
LLM_MODEL=模型名
```

### 3. 启动

```bash
docker compose up -d --build
docker compose logs -f    # 看到「机器人 @xxx 已启动」即成功
```

在 Windows 本机（Docker Desktop）上部署同理，在项目目录 PowerShell 执行上面命令。
注意：本机跑意味着电脑关机 / Docker 停了机器人就离线；恢复后长轮询会把积压消息拉回来。

## 新增功能（第二批）

| 功能 | 命令 | 说明 |
|---|---|---|
| 消息转待办 | 回复消息发 `/todo`；`/todo due 编号 日期` | 回复原文存为待办；语音转写后点「提取待办」，勾选确认写入（草稿 10 分钟过期） |
| 提醒管理 | `/remind 30 喝水`、`/remind 2027-01-15 09:00 开会`、私聊发「明天早上9点提醒我开会」「每周五下午5点写周报」 | 自然语言先预览确认；`/reminders` 管理（取消/延后/停止重复）；周期提醒重启合并补发 |
| 每日简报 | `/digest` 预览；`/digest on`（默认 08:00 只含待办）；`/digest time 08:30`；`/digest settings` | 天气/RSS/好价可选「即时/仅简报/两者/关闭」；默认关闭，开启后不影响原推送 |
| 稍后读 | 私聊发链接点「收藏」；`/save <链接> [#标签]`；`/readlater [all\|search 关键词\|tag 标签]`；`/readlater weekly on` | 去跟踪参数去重；每周日 09:00 未读提醒（默认关） |
| 网页摘要 | `/summary <链接>`；回复摘要发 `/ask 问题` | 安全抓取（SSRF 校验）；正文作为不可信资料；独立于普通 AI 历史 |
| 商品降价 | `/price` | 需配置 HTTPS 查价适配器，支持本地报价历史和降价提醒 |
| 服务器状态 | 管理员私聊 `/status` 或菜单按钮 | 需配置 `ADMIN_USER_IDS` + 宿主机采集脚本（见下） |

### 服务器状态启用步骤（Linux 宿主机）

```bash
# 1. 低权限运行采集脚本（每 30 秒更新 status.json，只读 /proc）
mkdir -p /var/lib/tgbot-host-status
nohup bash ./scripts/status-collector.sh /var/lib/tgbot-host-status >/dev/null 2>&1 &
chown -R 1000:1000 /var/lib/tgbot-host-status   # 让容器内 node 用户可读

# 2. 把 docker-compose.status.example.yml 的只读挂载合并进 docker-compose.yml
# 3. .env 配置 ADMIN_USER_IDS=你的Telegram数字ID，重启容器
```

注意：采集的是**运行机器人的 Linux 宿主机**（Docker Desktop 上是 Linux 虚拟机，不是 Windows 主机）；
机器人离线时无法查询。不挂载 Docker Socket，无监控端口，无远程执行。

## Gemini 多模态配置（可选）

在 https://aistudio.google.com 点「Get API key」，填入 `.env`：

```ini
GEMINI_API_KEY=你的key
GEMINI_MODEL=gemini-3.5-flash-lite
```

配置后：发图片 = Gemini 看图转述 + 文字 AI 回答；发语音/音频/圆形视频 = Gemini 转写 + 文字 AI 回答。
未配置 Gemini 时：图片回退 OCR（Tesseract 中文），语音提示未启用。

## 访问限制（自用模式）

机器人对公网开放时，任何知道用户名的人都能用它调用你的 AI key。在 `.env` 加：

```ini
ALLOWED_USER_IDS=123456789,987654321
```

（用户 ID 可通过给机器人发消息、查看日志或 @userinfobot 获得。）配置后仅名单内用户可使用全部功能；配置格式错误时机器人会拒绝启动并在日志说明。留空 = 所有人可用（兼容旧行为）。

## SQLite 订阅与推送记录

天气、RSS、好价订阅及推送记录保存在 `/app/data/bot.sqlite`（`BOT_DB_PATH` 可覆盖），原 JSON（subs.json/rss.json/deal.json）在迁移后作为只读备份保留。

- 首次切换：先运行 `npm run migrate:json -- --dry-run` 预检 → `--apply` 导入（自动备份原 JSON，单事务，幂等，不生成任何历史发送记录）→ `--verify` 核对（integrity_check / foreign_key_check / 数量比对）。存在未导入旧数据时机器人会拒绝启动并提示。
- 数据模型：`users`/`subscriptions`（软删除，取消保留历史）/`rss_seen`/`deal_baseline`/`deliveries`/`delivery_attempts`/`schema_migrations`。个人订阅以用户 ID 为所有者（第一版仅私聊创建）；旧群共享订阅所有者为空，需群管理员管理。
- SQLite v6 在首次启动时自动为 `deliveries` 增加 `digest_payload` 字段及索引。升级前建议备份数据库。RSS 和好价的即时推送与简报分开确认，简报发送成功才移除本批内容，旧版好价队列仍可继续发送。
- 推送：事件写入 deliveries（同一接收方同一事件唯一），30 秒扫描认领发送，失败指数退避最多 5 次，HTTP 429/被拉黑分类处理；重启后遗留 sending 标为 uncertain 不盲目重发。
- 命令：`npm run migrate:json -- --dry-run|--apply|--verify`；回滚 = 停止新实例，用备份 JSON + 旧版本运行（切换后已产生新订阅/推送时先备份当前库再核对差异）。
- 保留策略：已结束推送记录保留 90 天自动清理；RSS 已见记录每源保留最近 50 条。

## 多平台热榜（/hot）

主菜单「🔥 热榜」→ 平台选择页 → 平台实时榜单（每页 10 条，可翻页/刷新）。命令：`/hot` 打开热榜中心，`/hot 微博`（或 `/hot weibo`）直接查看；`/news` 保留知乎热榜。支持平台：微博 weibo、抖音 douyin、知乎 zhihu、小红书 rednote、百度 baidu、B站 bilibili、头条 toutiao。

- 数据来自自部署的 [DailyHotApi](https://github.com/imsyy/DailyHotApi)（docker-compose 中的 `hot-api` 服务），bot 通过 `HOT_API_BASE_URL=http://hot-api:6688` 访问，配置见 `.env.example`。
- 每平台缓存默认 5 分钟（`HOT_CACHE_TTL_SECONDS`），同平台并发请求合并；上游失败时展示 30 分钟内的旧缓存并标注「更新失败」，无缓存则明确报错并支持重试，不使用假数据。
- 同一用户同平台刷新间隔 ≥30 秒；标题为可点击链接（HTML 转义，关闭预览）；回调数据 ≤64 字节。
- 已实测（2026-12-25，本机聚合服务）：抖音 49 条 ✅、知乎 30 条 ✅、B站 100 条 ✅、头条 50 条 ✅；**微博 ❌（本服务器 IP 被上游 403）、百度 ❌（上游解析异常）、小红书 ❌（DailyHotApi 无此源）**——三者会显示「暂时无法获取」与重试按钮，待上游可用或更换数据源后自动恢复。

## 持久化文件与旧数据兼容

`data/` 目录（容器 `/app/data`）：

| 文件 | 内容 |
|---|---|
| `subs.json`、`rss.json`、`deal.json` | 旧订阅迁移输入，迁移后由 SQLite 管理 |
| `ai_state.json` | AI 开关与对话历史（私聊旧 `chatId` 键自动迁移；群聊新增 `chatId:userId` 按用户隔离，旧群级数据保留在原键下不被自动归属） |
| `todo.json` | 待办（旧数据无 ID 时自动补发；私聊同理迁移，群聊按用户隔离） |
| `reminders.json` | 提醒（重启恢复：未到期重排、已到期补发） |
| `digest.json` | 简报设置/当日发送进度/好价简报队列/稍后读周提醒开关 |
| `readlater.json` | 稍后读（按 聊天:用户 隔离） |
| `bot.sqlite` | 订阅、聊天归档、工具数据、偏好、用量和 30 分钟文章缓存（最多 50 篇） |
| `files.json` 和 `files/` | 云盘索引和实际文件，备份需启用 `BACKUP_FILES` |

保留的业务 JSON 写入均为「临时文件 + 原子替换」；文件损坏时保留原文件（另存 `.corrupt-*` 副本）并使用默认值。

## 测试

```bash
npm test   # 回归测试（临时目录、模拟 DNS/数据，不访问真实接口）
```

## 项目结构

```
├── bot.mjs              # 机器人入口、命令和任务调度
├── hub.mjs              # 工作台、智能助理、订阅管理和全局搜索
├── workspace.mjs        # 个人偏好、模型统计和业务状态
├── backup.mjs           # SQLite 快照、文件归档、校验和恢复
├── briefing.mjs         # 早晚报和热点摘要
├── documents.mjs        # 本地文件提取、问答和二维码
├── personal.mjs         # 个人工具与番茄钟
├── tracking.mjs         # 热点、物流和价格
├── monitor.mjs          # 状态变化检测
├── lib.mjs              # 纯逻辑工具（RSS 解析、SSRF 校验、原子存储等，可单测）
├── test/                # 回归测试
├── Dockerfile           # node:22-slim，非 root 用户运行
├── docker-compose.yml   # restart: unless-stopped，data 卷持久化
├── .env                 # 密钥与配置（已被 .dockerignore / .gitignore 排除）
└── data/                # 持久化数据（见上表）
```

## 常用命令

```bash
docker compose logs -f        # 看日志
docker compose restart        # 重启
docker compose down           # 停止并删除容器
docker compose up -d --build  # 改完代码后重新构建启动
```

## 注意

- **同一个 token 只能跑一个实例**，多处同时开会互相抢消息报错。
- 部署前确认所在机器能连上 `api.telegram.org`，连不上就给容器配代理
  （`.env` 里设 `PROXY_URL`）或换境外服务器。
- 订阅、提醒、待办、RSS、好价数据均持久化在 `data/` 目录，容器重启不丢。
- 天气数据来自 [Open-Meteo](https://open-meteo.com/)，新闻来自知乎日报 RSS。

## 📜 聊天记录（私聊归档，v2 迁移）

- 默认关闭。私聊「📜 聊天记录」或 `/history` 开启后，保存你与机器人的私聊文字、语音转写、图片解读及对应回复，保留 90 天，可随时暂停或清空。
- 仅本人可查（按 user_id 隔离）；群聊、菜单操作、搜索词、订阅推送、通知均不归档。清空会同时清空私聊 AI 上下文，保留保存开关。
- 「导入旧记录」把当前 AI 上下文（最多 20 条）一次性导入，旧记录无时间标记，显示「时间未知」，只能导入一次。

## 🚀 部署更新通知（v3 迁移）

- 正式部署成功后，向「开启通知的私聊用户」发送一条更新通知（同一部署每人一条，24 小时过期）。普通重启/崩溃恢复不发送。
- 用户开关：私聊「🔔 通知设置」或 `/updates on|off`；首次私聊默认开启。
- 总开关：`.env` 的 `DEPLOY_NOTICE_ENABLED=false`（默认关）。启用后用正式部署脚本：
  ```bash
  bash ./scripts/deploy.sh --notes-file update-notes.txt --label v1.1.0
  # 或仅预览收件人数与正文（不写入、不发送）：
  docker compose run --rm -T bot node scripts/deploy-confirm.mjs --id <部署ID> --notes-file - --dry-run < update-notes.txt
  ```
- 部署 ID 由脚本生成（UUID，重试复用）；就绪检查匹配当前容器/进程后才确认。发送限速 `DEPLOY_NOTICE_RATE`（默认 15/秒），失败退避最多 5 次，用户屏蔽标记不可达并跳过后续批次。
- 统计查询：`sqlite3 data/bot.sqlite "SELECT status, COUNT(*) FROM update_notice_deliveries WHERE deployment_id='...' GROUP BY status"`。

## 🧠 AI 长期记忆（v4 迁移）

- 默认关闭。私聊 `/memory on` 后在 AI 对话中提取你的长期偏好（常用城市、称呼、语气、兴趣），存 SQLite（每用户上限 20 条），跨会话生效。
- `/memory` 或主菜单「🧠 AI 记忆」查看，点条目删除或清空；记忆只在本人私聊注入。`/memory off` 停止提取和注入，原有记忆仍可查看或清空。

## 🩺 管理员自检

- `/checkup` 随时自检（仅管理员）：容器、宿主机采集器心跳（>5 分钟判异常）、CPU/内存/磁盘（磁盘>85%/内存>90% 报警）、数据库可写、推送队列积压、通知滞留。
- 每天 09:00 自动检查，**有异常才推管理员**，同类问题一天最多 1 条。

## 🔥 热榜 SQLite 快照

- 抓取成功自动落库（每平台保留 7 天）；接口失败时自动取最近 24 小时内的快照兜底，标注「已用最近保存的热榜快照」。

## 🛒 好价关键词过滤 & ⏰ 重复提醒

- `/deal add 耳机 [商城] [包含词…] [排除:二手 数据线]`：标题需命中包含词（任一）且不含排除词才推送；按钮订阅同样可用「包含 耳机｜排除 二手」格式。
- `/remind` 新增：`每周一、三、五 9点 喝水`、`每月1日 09:00 交房租`、`每天 10:00 14:00 18:30 喝水`（确认后一次创建多条）。每月 29 至 31 日的提醒遇到没有该日期的月份会跳过该月。

## 🧰 工具箱（v6 批次）

主菜单新增「🧰 工具箱」，发送 `/help` 查看命令。新命令一览：

- `/voice todo` 语音快捷指令：说「明天下午三点开会」直接建提醒（识别不出时间存待办）；`/voice chat` 切回 AI 对话
- `/fx add USD 7.30` 汇率订阅（低于/高于触发，每小时检查，触发后一天最多提醒 1 次）；币价 `/fx add BTC 100000 up`（对 USDT）
- `/gh add owner/repo` GitHub 新版本监听（每 30 分钟）
- `/watch add https://... 关键词` 网页变化监控（每 30 分钟，推送差异片段）
- `/pomo 25` 番茄钟，`/pomo stop` 结束；每 4 轮自动长休息
- 私聊发文件（≤20MB）即存云盘，`/files` 列表、`/files get <编号>` 取回、`/files del <编号>` 删除，个人配额 500MB
- 转发消息给机器人即存随手存，`/saved [关键词]` 搜索、`/saved del <编号>` 删除
- 回复消息发 `/tr` 翻译（默认英语，`/tr 日语` 换语言）
- 晨报新增「今日提醒」段落，按聊天筛选当天未完成的提醒。
