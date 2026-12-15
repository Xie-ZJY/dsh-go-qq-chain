#!/usr/bin/env bash
# stop-qq.sh —— 由 local-qq-chain 插件调用：把整条 QQ 通道停干净。
#
# 顺序：chroot 内 SnowLuma + QQ → 卸 qqroot 挂载 → VNC/websockify → Xvfb → 清心跳。
# 用 killmatch.py 精确匹配，跳过 shell -c 包装进程（pkill -f 会连调用者一起杀）。
# 即使心跳文件已经过期/丢失也会照常清理，避免“插件以为停了但 QQ 还在”。
set -u
QQBOT=${QQBOT_DIR:-/root/qqbot}
LOG=$QQBOT/logs
mkdir -p "$LOG"
say() { echo "[stop $(date +%H:%M:%S)] $*" >>"$LOG/qq.log"; }
T0=$(date +%s)
# 整段脚本的硬上限：重启时 App 只给 stop 很短的时间。
DEADLINE=$((T0 + 20))
rem() { local r=$((DEADLINE - $(date +%s))); [ "$r" -lt 1 ] && r=1; echo "$r"; }

PY=""
for c in /opt/python/bin/python3 python3 python; do
  if command -v "$c" >/dev/null 2>&1; then PY="$c"; break; fi
done
KM=""
if [ -n "$PY" ] && [ -f "$QQBOT/killmatch.py" ]; then
  KM="$PY $QQBOT/killmatch.py"
else
  say "killmatch 不可用，将只依赖 rsu 清理"
fi

# 1) 真 root 的 chroot 内进程：先温和再强杀（proot 内 uid 杀不动它们）
#    匹配用 exe 软链 + cmdline，并跳过 shell 包装进程（避免把 rsu 自己的 sh 杀掉）。
if timeout "$(rem)" rsu 'true' 2>/dev/null; then
  timeout "$(rem)" rsu '
    for sig in 15 9; do
      for p in $(ls /proc 2>/dev/null | grep -E "^[0-9]+$"); do
        [ "$p" = "$$" ] && continue
        pp=$(awk "{print \$4}" /proc/$$/stat 2>/dev/null)
        [ "$p" = "$pp" ] && continue
        cmd=$(tr "\0" " " < /proc/$p/cmdline 2>/dev/null)
        case "$cmd" in
          *"sh -c"*|*"bash -c"*|*"rsu"*) continue ;;
        esac
        exe=$(readlink /proc/$p/exe 2>/dev/null)
        case "$exe" in
          *snowluma*|*node*|*/opt/QQ/qq) ;;
          *) continue ;;
        esac
        case "$cmd" in
          *"snowluma"*"index.mjs"*|*"/opt/QQ/qq"*) kill -$sig "$p" 2>/dev/null ;;
        esac
      done
      sleep 1
    done
  ' >/dev/null 2>&1
  say "chroot 内 SnowLuma / QQ 已清理"
else
  say "rsu 不可用，只能清理 proot 侧进程"
  if [ -n "$KM" ]; then
    n=$($KM "${SNOWLUMA_DIR:-/root/snowluma}/app/index.mjs" 2>/dev/null || echo 0)
    say "proot 侧 snowluma: ${n:-0}"
  fi
  if pidof qq >/dev/null 2>&1; then
    if [ -n "$KM" ]; then
      $KM "${QQ_HOME:-/opt/QQ}/qq" >/dev/null 2>&1
      sleep 1
      pidof qq >/dev/null 2>&1 && $KM "${QQ_HOME:-/opt/QQ}/qq" --signal 9 >/dev/null 2>&1
    fi
    sleep 1
  fi
fi

# 2) proot 侧的 SnowLuma（如果误起在 proot 里）
if [ -n "$KM" ]; then
  n=$($KM "${SNOWLUMA_DIR:-/root/snowluma}/app/index.mjs" 2>/dev/null || echo 0)
  say "proot 侧 snowluma: ${n:-0}"
fi

# 3) 卸掉 qqroot 的全部挂载（必须在 QQ 退出后做，否则挂载点被占用）
if timeout "$(rem)" rsu 'test -d /data/local/tmp/qqroot' 2>/dev/null; then
  timeout "$(rem)" rsu 'for m in $(grep " /data/local/tmp/qqroot" /proc/mounts 2>/dev/null | awk "{print \$2}" | sort -r); do umount -l "$m" 2>/dev/null; done' >/dev/null 2>&1
  n=$(timeout "$(rem)" rsu 'grep -c " /data/local/tmp/qqroot" /proc/mounts 2>/dev/null || echo 0' 2>/dev/null | tr -d '[:space:]')
  say "qqroot 挂载已卸，剩余 ${n:-0}"
  # App rootfs 必须零挂载，否则 App 会起不来
  bad=$(timeout "$(rem)" rsu 'grep -c "runtime/rootfs" /proc/mounts 2>/dev/null || echo 0' 2>/dev/null | tr -d '[:space:]')
  [ "${bad:-0}" != "0" ] && say "警告：App rootfs 仍有 $bad 个挂载"
fi

# 4) 观察通道
if [ -n "$KM" ]; then
  n=$($KM "websockify" 2>/dev/null || echo 0)
  [ "${n:-0}" != "0" ] && say "websockify stopped: $n"
  n=$($KM "x11vnc" 2>/dev/null || echo 0)
  [ "${n:-0}" != "0" ] && say "x11vnc stopped: $n"
fi

# 5) 虚拟显示（QQ 没了才关）
if ! pidof qq >/dev/null 2>&1; then
  if [ -n "$KM" ]; then
    n=$($KM "Xvfb :99" 2>/dev/null || echo 0)
    [ "${n:-0}" != "0" ] && say "Xvfb stopped: $n"
  fi
fi

# 6) hook 运行时目录与心跳文件
rm -rf /tmp/snowluma-0 2>/dev/null
rm -f "$LOG/state.json" 2>/dev/null

# 7) 检查 chroot 里是否还有 QQ/SnowLuma 残留
left=0
if timeout "$(rem)" rsu 'true' 2>/dev/null; then
  left=$(timeout "$(rem)" rsu '
    n=0
    for p in $(ls /proc 2>/dev/null | grep -E "^[0-9]+$"); do
      cmd=$(tr "\0" " " < /proc/$p/cmdline 2>/dev/null)
      case "$cmd" in
        *"snowluma"*"index.mjs"*|*"/opt/QQ/qq"*) n=$((n+1)) ;;
      esac
    done
    echo "$n"
  ' 2>/dev/null | tr -d '[:space:]')
elif pidof qq >/dev/null 2>&1; then
  left=1
elif [ -n "$KM" ]; then
  n=$($KM "${SNOWLUMA_DIR:-/root/snowluma}/app/index.mjs" 2>/dev/null || echo 0)
  [ "${n:-0}" != "0" ] && left=1
fi
say "stop done: chroot 残留 ${left:-0}"
[ "${left:-0}" -eq 0 ]
