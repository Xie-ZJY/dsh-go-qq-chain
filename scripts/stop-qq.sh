#!/usr/bin/env bash
# stop-qq.sh —— 由 local-qq-chain 插件调用：把整条 QQ 通道停干净
#
# 顺序：SnowLuma → QQ → 卸 qqroot 挂载 → x11vnc/websockify → Xvfb
# 用 killmatch.py 按 cmdline 精确匹配，跳过 shell -c 包装进程
# （pkill -f 会把调用者自己的 shell 一起杀掉，见记忆）
set -u
QQBOT=${QQBOT_DIR:-/root/qqbot}
LOG=$QQBOT/logs
mkdir -p "$LOG"
say() { echo "[stop $(date +%H:%M:%S)] $*" >>"$LOG/qq.log"; }

# python 解释器：本机 proot 里是 /opt/python/bin/python3，普通发行版是 python3。
# 都没有就只能退化成 pkill（会误杀 shell -c 包装进程），所以优先找真 python3。
PY=""
for c in /opt/python/bin/python3 python3 python; do
  if command -v "$c" >/dev/null 2>&1; then PY="$c"; break; fi
done
if [ -z "$PY" ]; then
  say "找不到 python3，killmatch 不可用，跳过精确杀进程"
  KM=""
else
  KM="$PY $QQBOT/killmatch.py"
fi

# 1) SnowLuma
n=$([ -n "$KM" ] && $KM "${SNOWLUMA_DIR:-/root/snowluma}/app/index.mjs" 2>/dev/null || echo 0)
say "snowluma stopped: ${n:-0}"
sleep 1

# 2) QQ（先温和后强杀）
if pidof qq >/dev/null 2>&1; then
  [ -n "$KM" ] && $KM "${QQ_HOME:-/opt/QQ}/qq" >/dev/null 2>&1
  for _ in 1 2 3 4 5; do
    sleep 1
    pidof qq >/dev/null 2>&1 || break
  done
  if pidof qq >/dev/null 2>&1; then
    [ -n "$KM" ] && $KM "${QQ_HOME:-/opt/QQ}/qq" --signal 9 >/dev/null 2>&1
    sleep 1
    say "QQ force killed"
  else
    say "QQ stopped"
  fi
fi

# 2.5) chroot 里跑的是真 root 进程，proot 内 uid 10368 杀不动，必须用 rsu 再清一遍
if timeout 15 rsu 'true' 2>/dev/null; then
  timeout 30 rsu 'ME=$$; for p in $(ls /proc 2>/dev/null | grep -E "^[0-9]+$"); do
    [ "$p" = "$ME" ] && continue
    exe=$(readlink /proc/$p/exe 2>/dev/null)
    case "$exe" in
      */opt/QQ/qq|*/node|*/snowluma*) ;;
      *) continue ;;
    esac
    cmd=$(tr "\0" " " < /proc/$p/cmdline 2>/dev/null)
    case "$cmd" in
      *"/opt/QQ/qq"*|*"snowluma/app/index.mjs"*) kill -9 "$p" 2>/dev/null ;;
    esac
  done' >/dev/null 2>&1
  say "chroot 内 root 进程已清"
fi

# 3) 卸掉 qqroot 的全部挂载（必须在 QQ 退出后做，否则挂载点被占用）
if timeout 15 rsu 'test -d /data/local/tmp/qqroot' 2>/dev/null; then
  timeout 30 rsu 'for m in $(grep " /data/local/tmp/qqroot" /proc/mounts 2>/dev/null | awk "{print \$2}" | sort -r); do umount -l "$m" 2>/dev/null; done' >/dev/null 2>&1
  n=$(timeout 10 rsu 'grep -c " /data/local/tmp/qqroot" /proc/mounts 2>/dev/null || echo 0' 2>/dev/null | tr -d '[:space:]')
  say "qqroot 挂载已卸，剩余 ${n:-0}"
  # App rootfs 必须零挂载，否则 App 会起不来（2026-11-21 事故）
  bad=$(timeout 10 rsu 'grep -c "runtime/rootfs" /proc/mounts 2>/dev/null || echo 0' 2>/dev/null | tr -d '[:space:]')
  [ "${bad:-0}" != "0" ] && say "警告：App rootfs 仍有 $bad 个挂载"
fi

# 4) 观察通道
n=$([ -n "$KM" ] && $KM "websockify" 2>/dev/null || echo 0)
[ "${n:-0}" != "0" ] && say "websockify stopped: $n"
n=$([ -n "$KM" ] && $KM "x11vnc" 2>/dev/null || echo 0)
[ "${n:-0}" != "0" ] && say "x11vnc stopped: $n"

# 5) 虚拟显示（QQ 没了才关）
if ! pidof qq >/dev/null 2>&1; then
  n=$([ -n "$KM" ] && $KM "Xvfb :99" 2>/dev/null || echo 0)
  [ "${n:-0}" != "0" ] && say "Xvfb stopped: $n"
fi

# 6) hook 运行时目录
rm -rf /tmp/snowluma-0 2>/dev/null

sleep 1
echo "qq=$(pidof qq 2>/dev/null | wc -w)"
