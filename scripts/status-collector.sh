#!/usr/bin/env bash
# 宿主机状态采集脚本（低权限，只读 /proc，输出仅数值）
# 用法：
#   1) 常驻模式：nohup ./status-collector.sh /var/lib/tgbot-host-status &  （每 30 秒更新一次）
#   2) 或 crontab：* * * * * /path/to/status-collector.sh /var/lib/tgbot-host-status --once
# OUT_DIR 建议只读挂载到容器 /app/host-status（见 docker-compose.status.example.yml）。

OUT_DIR="${1:-/var/lib/tgbot-host-status}"
ONCE="${2:-}"
mkdir -p "$OUT_DIR" 2>/dev/null || { echo "无法创建 $OUT_DIR（需要权限）" >&2; exit 1; }

write_snapshot() {
  local TS C1 C2 U1 N1 S1 I1 IOW1 IRQ1 SIRQ1 STL1
  local U2 N2 S2 I2 IOW2 IRQ2 SIRQ2 STL2 DT DI CPU
  local MEM_TOTAL MEM_AVAIL LOAD1 UPTIME ROOT_TOTAL ROOT_AVAIL TMP
  TS=$(date +%s%3N)
  C1=$(grep '^cpu ' /proc/stat)
  sleep 1
  C2=$(grep '^cpu ' /proc/stat)
  set -- $C1; shift; U1=$1 N1=$2 S1=$3 I1=$4 IOW1=$5 IRQ1=$6 SIRQ1=$7 STL1=$8
  set -- $C2; shift; U2=$1 N2=$2 S2=$3 I2=$4 IOW2=$5 IRQ2=$6 SIRQ2=$7 STL2=$8
  DT=$(( (U2+N2+S2+I2+IOW2+IRQ2+SIRQ2+STL2) - (U1+N1+S1+I1+IOW1+IRQ1+SIRQ1+STL1) ))
  DI=$(( (I2+IOW2) - (I1+IOW1) ))
  if [ "$DT" -gt 0 ]; then CPU=$(( (DT-DI)*100 / DT )); else CPU=0; fi
  MEM_TOTAL=$(awk '/^MemTotal:/{print $2*1024}' /proc/meminfo)
  MEM_AVAIL=$(awk '/^MemAvailable:/{print $2*1024}' /proc/meminfo)
  LOAD1=$(awk '{print $1}' /proc/loadavg)
  UPTIME=$(awk '{print int($1)}' /proc/uptime)
  set -- $(df -B1 / | awk 'NR==2{print $2, $4}')
  ROOT_TOTAL=$1; ROOT_AVAIL=$2
  # Docker 容器（只读名称与状态）
  local DOCK_JSON="" DN DST
  if command -v docker >/dev/null 2>&1; then
    while IFS='|' read -r DN DST; do
      [ -z "$DN" ] && continue
      # 容器名只允许安全字符，避免破坏 JSON
      case "$DN" in *[!a-zA-Z0-9_.-]*) continue;; esac
      DST=$(printf '%s' "$DST" | tr -d '"' | cut -c1-40)
      DOCK_JSON="$DOCK_JSON${DOCK_JSON:+,}{\"name\":\"$DN\",\"status\":\"$DST\"}"
    done < <(docker ps -a --format '{{.Names}}|{{.Status}}' 2>/dev/null | head -30)
  fi
  TMP="$OUT_DIR/.status.tmp.$$"
  printf '{\n  "ts": %s,\n  "cpuPercent": %s,\n  "load1": %s,\n  "memTotal": %s,\n  "memAvail": %s,\n  "rootTotal": %s,\n  "rootAvail": %s,\n  "uptimeSec": %s,\n  "containers": [%s]\n}\n' \
    "$TS" "$CPU" "$LOAD1" "$MEM_TOTAL" "$MEM_AVAIL" "$ROOT_TOTAL" "$ROOT_AVAIL" "$UPTIME" "$DOCK_JSON" > "$TMP"
  mv "$TMP" "$OUT_DIR/status.json" 2>/dev/null || { rm -f "$TMP"; echo "写入失败" >&2; return 1; }
}

if [ "$ONCE" = "--once" ]; then
  write_snapshot
else
  # 常驻模式：每 30 秒采集一次
  while true; do
    write_snapshot
    sleep 30
  done
fi
