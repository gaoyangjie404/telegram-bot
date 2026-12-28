#!/usr/bin/env bash
# deploy.sh —— 正式部署脚本：生成部署 ID → 构建 → 重建 → 就绪检查 → 确认通知
# 用法： ./scripts/deploy.sh [--notes-file <说明文件>] [--label <版本标签>] [--skip-notice]
# 依赖：宿主机 docker compose；.env 中 DEPLOY_NOTICE_ENABLED 控制是否发送通知
set -euo pipefail
cd "$(dirname "$0")/.."

NOTES_FILE=""
LABEL=""
SKIP_NOTICE=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --notes-file) NOTES_FILE="$2"; shift 2 ;;
    --label) LABEL="$2"; shift 2 ;;
    --skip-notice) SKIP_NOTICE=1; shift ;;
    *) echo "未知参数：$1"; exit 1 ;;
  esac
done

if [[ "$SKIP_NOTICE" == 0 && -n "$NOTES_FILE" && ! -r "$NOTES_FILE" ]]; then
  echo "无法读取更新说明文件" >&2
  exit 1
fi
DEPLOYMENT_ID="$(cat /proc/sys/kernel/random/uuid)"
echo "[1/5] 部署 ID：$DEPLOYMENT_ID（同一次部署重试请复用该 ID）"

echo "[2/5] 构建镜像…"
DEPLOYMENT_ID="$DEPLOYMENT_ID" docker compose build

echo "[3/5] 重建服务（保留 ./data 与用户设置）…"
rm -f data/deploy-ready.json
DEPLOYMENT_ID="$DEPLOYMENT_ID" docker compose up -d --force-recreate bot

echo "[4/5] 等待就绪（最长 120 秒）…"
READY=0
for i in $(seq 1 60); do
  sleep 2
  if docker compose exec -T bot node -e "
    const fs = require('fs');
    try {
      const r = JSON.parse(fs.readFileSync((process.env.DATA_DIR || '/app/data') + '/deploy-ready.json', 'utf8'));
      if (!r.ok || r.deployment_id !== process.argv[1] || r.deployment_id !== process.env.DEPLOYMENT_ID || r.pid !== 1) process.exit(1);
      process.kill(r.pid, 0);
    } catch { process.exit(1); }
  " "$DEPLOYMENT_ID" 2>/dev/null; then
    READY=1; break
  fi
done
if [[ "$READY" != "1" ]]; then
  echo "[部署失败] 就绪检查超时或部署 ID 不匹配（旧就绪标记不复用）。不创建通知任务。"
  exit 1
fi
echo "就绪确认：当前容器、部署 ID、本次进程匹配。"

echo "[5/5] 确认部署…"
if [[ "$SKIP_NOTICE" == 1 ]]; then
  echo "[完成] 已跳过通知。"
  exit 0
fi
CONFIRM_ARGS=(--id "$DEPLOYMENT_ID")
if [[ -n "$NOTES_FILE" ]]; then
  CONFIRM_ARGS+=(--notes-file -)
else
  NOTES_FILE=/dev/null
  CONFIRM_ARGS+=(--notes "机器人已重新部署，服务运行正常。")
fi
[[ -n "$LABEL" ]] && CONFIRM_ARGS+=(--label "$LABEL")
docker compose exec -T bot node scripts/deploy-confirm.mjs "${CONFIRM_ARGS[@]}" < "$NOTES_FILE" || {
  status=$?
  if [[ "$status" == 2 ]]; then
    echo "[完成] 更新通知已关闭。"
    exit 0
  fi
  exit "$status"
}
echo "[完成] 部署 ID=$DEPLOYMENT_ID。通知由机器人后台队列按限速发送。"
