#!/usr/bin/env bash
# ensure-vnc.sh —— 按需拉起 VNC 观察通道
#
# 为什么按需：x11vnc 会持续轮询帧缓冲检测画面变化，常驻时是渲染压力的主要来源。
# 只有需要看 QQ 桌面时才起，看完由 stop-qq.sh 收掉。
#
# 有头特性不受影响：Xvfb 和 QQ 窗口始终存在，这里只是「看」的通道。
set -u
QQBOT=${QQBOT_DIR:-/root/qqbot}
LOG=$QQBOT/logs
mkdir -p "$LOG"
say() { echo "[vnc $(date +%H:%M:%S)] $*" >>"$LOG/qq.log"; }

started=0
if ! pgrep -f "x11vnc -display :99" >/dev/null 2>&1; then
  nohup x11vnc -display :99 -forever -shared -nopw -rfbport 5900 -localhost -quiet \
    >"$LOG/x11vnc.log" 2>&1 &
  sleep 2
  say "x11vnc started"
  started=1
fi
if ! pgrep -f "websockify.*6081" >/dev/null 2>&1; then
  nohup websockify --web /usr/share/novnc 6081 127.0.0.1:5900 \
    >"$LOG/websockify.log" 2>&1 &
  say "websockify started"
  started=1
fi

[ "$started" = "0" ] && say "VNC 已在运行"
echo "vnc=$(pgrep -c -f 'x11vnc|websockify' 2>/dev/null || echo 0)"
