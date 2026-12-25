# 我的 Telegram 机器人（grammY + Docker）

用 [grammY](https://github.com/grammyjs/grammY) 写的多功能 Telegram 机器人，
Docker 长轮询部署：不需要域名、不需要公网端口、不需要 HTTPS 证书。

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
| `/rss add <链接> [名称]` | 订阅任意 RSS 源，每 15 分钟检查、有更新自动推送 |
| `/todo` | 待办清单，按钮勾选完成（持久化） |

- **按钮菜单**：`/start` 出现交互菜单，天气城市可动态增删（无默认城市）
- **AI 联网模式**：菜单开启后，AI 回答前自动搜索资料引用
- **图片识别**：发照片自动 OCR（Tesseract 中文）+ AI 解读总结
- **防刷屏限流**：@grammyjs/ratelimiter，每用户每分钟 20 条

非命令的普通文字在 AI 模式下与 AI 对话，否则原样回显；
图片 / 语音 / 视频 / 文件 / 贴纸 / 位置消息也会自动确认回复。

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

## 项目结构

```
├── bot.mjs              # 机器人主程序（全部功能）
├── Dockerfile           # node:22-slim，非 root 用户运行
├── docker-compose.yml   # restart: unless-stopped，data 卷持久化
├── .env                 # 密钥与配置（已被 .dockerignore / .gitignore 排除）
└── data/                # 订阅数据 subs.json（容器重启不丢）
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
- 订阅和提醒数据：订阅存 `data/subs.json`（持久化）；`/remind` 存内存，容器重启会丢。
- 天气数据来自 [Open-Meteo](https://open-meteo.com/)，新闻来自知乎日报 RSS。
