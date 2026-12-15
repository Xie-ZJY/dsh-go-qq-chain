#!/usr/bin/env bash
# ensure-vnc.sh —— 按需拉起 VNC 观察通道
#
# 为什么按需：x11vnc 会持续轮询帧缓冲检测画面变化，常驻时是渲染压力的主要来源。
# 只有需要看 QQ 桌面时才起，看完由 stop-qq.sh 收掉。
# 有头特性不受影响：Xvfb 和 QQ 窗口始终存在，这里只是「看」的通道。
set -u
QQBOT=${QQBOT_DIR:-/root/qqbot}
LOG=$QQBOT/logs
mkdir -p "$LOG"
say() { echo "[vnc $(date +%H:%M:%S)] $*" >>"$LOG/qq.log"; }

# 不能用 pgrep -f：会匹配到调用它的 bash -c 自身，导致误判「已在运行」。
vnc_running() {
  for pid in $(pgrep -x x11vnc 2>/dev/null); do
    tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | grep -q '5900' && return 0
  done
  return 1
}
web_running() {
  for pid in $(pgrep -x websockify 2>/dev/null) $(pgrep -x python3 2>/dev/null) $(pgrep -x python 2>/dev/null); do
    tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | grep -q 'websockify' \
      && tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | grep -q '6081' && return 0
  done
  return 1
}

started=0
if ! vnc_running; then
  nohup x11vnc -display :99 -forever -shared -nopw -rfbport 5900 -localhost -quiet \
    >"$LOG/x11vnc.log" 2>&1 &
  sleep 2
  say "x11vnc started"
  started=1
fi
if ! web_running; then
  nohup websockify --web /usr/share/novnc 6081 127.0.0.1:5900 \
    >"$LOG/websockify.log" 2>&1 &
  say "websockify started"
  started=1
fi

[ "$started" = "0" ] && say "VNC 已在运行"
echo "vnc=$started"
