#!/usr/bin/env bash
# start-qq.sh —— 由 local-qq-chain 插件调用：拉起整条 QQ 通道。
#
# 只负责“把东西拉起来”并尽快返回（< 30 秒）：
#   Xvfb :99（proot 内，QQ 有头必需）→ 拦热更新 → rsu 起 qqroot chroot 里的 QQ + SnowLuma。
# 之后由插件轮询 logs/state.json 心跳与端口判断是否就绪。
# 失败时把原因写进 logs/qq.log 并返回非零退出码。
set -u
QQBOT=${QQBOT_DIR:-/root/qqbot}
ANDROID_DIR=${QQ_ANDROID_DIR:-/sdcard/Download/DSH-Go}
LOG=$QQBOT/logs
mkdir -p "$LOG"

PY=""
for c in /opt/python/bin/python3 python3 python; do
  command -v "$c" >/dev/null 2>&1 && { PY="$c"; break; }
done
say() { echo "[start $(date +%H:%M:%S)] $*" >>"$LOG/qq.log"; }
T0=$(date +%s)
# 整段脚本的硬上限：超过就不再等任何一步，避免 App 的 pending 超时后脚本还在跑。
DEADLINE=$((T0 + 25))
rem() { local r=$((DEADLINE - $(date +%s))); [ "$r" -lt 1 ] && r=1; echo "$r"; }

# 0) 已经在跑：心跳里还有进程且未过期 → 直接成功
if [ -f "$LOG/state.json" ] && [ -n "$PY" ]; then
  if "$PY" -c '
import json, sys, time
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    sys.exit(1)
pids = [p for p in str(d.get("pids", "")).split(",") if p]
fresh = time.time() - float(d.get("at", 0)) < 40
sys.exit(0 if (pids and fresh) else 1)
' "$LOG/state.json"; then
    say "已在运行，跳过启动"
    exit 0
  fi
fi

# 1) 虚拟显示（有头是 SnowLuma 注入稳定的前提）
# 不能用 pgrep -f "Xvfb :99"：会匹配到调用它的 bash -c 命令行本身。
xvfb_running() {
  for pid in $(pgrep -x Xvfb 2>/dev/null); do
    tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | grep -q ':99' && return 0
  done
  return 1
}
if ! xvfb_running; then
  # Xvfb 异常退出会留下 /tmp/.X99-lock；锁里的 PID 不存在就删掉。
  if [ -f /tmp/.X99-lock ]; then
    lockpid=$(tr -dc '0-9' </tmp/.X99-lock 2>/dev/null)
    if [ -z "$lockpid" ] || [ ! -d "/proc/$lockpid" ]; then
      rm -f /tmp/.X99-lock /tmp/.X11-unix/X99 2>/dev/null
      say "清掉僵尸锁 /tmp/.X99-lock（原 PID ${lockpid:-未知} 已不存在）"
    fi
  fi
  nohup Xvfb :99 -screen 0 800x600x16 -ac +extension GLX +render -noreset \
    >"$LOG/xvfb.log" 2>&1 &
  sleep 2
  if xvfb_running; then
    say "Xvfb :99 started"
  else
    say "Xvfb 启动失败，见 $LOG/xvfb.log"
    exit 1
  fi
else
  say "Xvfb :99 already running"
fi

# 2) 拦住 QQ 热更新（版本无关；幂等）
if timeout "$(rem)" rsu "test -f $ANDROID_DIR/qq-block-update.sh" 2>/dev/null; then
  timeout "$(rem)" rsu "sh $ANDROID_DIR/qq-block-update.sh" >/dev/null 2>&1 \
    && say "热更新已阻断" || say "热更新阻断失败（不影响启动）"
fi

# 3) 起 QQ + SnowLuma（rsu 进 Android 侧，内部再 chroot）
# 必须 setsid 脱离 rsu 的 shell，否则 rsu 退出后挂载和进程一起消失。
if ! timeout "$(rem)" rsu "test -f $ANDROID_DIR/qq-chroot.sh" 2>/dev/null; then
  say "找不到 $ANDROID_DIR/qq-chroot.sh，无法启动"
  exit 1
fi
timeout "$(rem)" rsu "setsid sh $ANDROID_DIR/qq-chroot.sh </dev/null >/dev/null 2>&1 & echo SPAWNED" \
  >"$LOG/chroot-launch.log" 2>&1
say "QQ+SnowLuma 已在 qqroot chroot 内启动"

# 等 chroot 把挂载建好（一次 rsu 内部轮询，最多 10 秒）
mounts=$(timeout "$(rem)" rsu '
  i=0
  while [ $i -lt 50 ]; do
    n=$(grep -c " /data/local/tmp/qqroot" /proc/mounts 2>/dev/null || echo 0)
    [ "$n" -ge 5 ] && { echo "$n"; exit 0; }
    sleep 0.2
    i=$((i+1))
  done
  grep -c " /data/local/tmp/qqroot" /proc/mounts 2>/dev/null || echo 0
' 2>/dev/null | tr -d '[:space:]')
say "qqroot 挂载数=${mounts:-0}"
if [ "${mounts:-0}" -lt 5 ]; then
  say "qqroot 挂载失败，见 $LOG/qq.log"
  exit 1
fi

# 4) 直接返回：插件会轮询 logs/state.json 心跳与端口判断是否就绪
say "start done，全程 $(($(date +%s)-T0)) 秒"
exit 0
