#!/bin/sh
# qq-inner.sh —— 在 chroot 内起 QQ + SnowLuma，等登录，然后隐藏窗口
#
# 关键设计（踩过坑）：
#   1) QQ 与 SnowLuma **并行**拉起 —— SnowLuma 自己轮询 /proc 发现新 QQ 进程，
#      不需要「等 QQ 装载完模块再起 SL」这个串行前置，并行能省 2~3 秒。
#   2) 登录靠 QQ 自带的「启动时自动登录」（设置 → 登录设置 → 打开），
#      **不用 xdotool 模拟点击** —— 并行启动时 SL 先就绪、QQ 后起来自动登录，
#      登录事件不会错过。好处：全程不用 map 窗口、脚本里没有明文密码。
#   3) 登录成功后 unmap 隐藏窗口：可见时 Xvfb 占约 1% CPU，隐藏后实测 0 ticks/10s。
#      有头特性不受影响 —— 窗口还在，只是不映射到屏幕。
#   4) 心跳 state.json 由本脚本定期写，因为 QQ 是真 root 进程，proot 侧读不到
#      它的 cmdline，插件只能靠这个文件判断状态。

LOG_DIR=${QQBOT_DIR:-/root/qqbot}/logs
QQ_HOME=${QQ_HOME:-/opt/QQ}
SNOWLUMA_DIR=${SNOWLUMA_DIR:-/root/snowluma}
mkdir -p "$LOG_DIR" /tmp/snowluma-0
QQ_LOG=$LOG_DIR/qq-run.log
SL_LOG=$LOG_DIR/snowluma.log
STATE=$LOG_DIR/state.json
SAY=$LOG_DIR/qq.log

say() { echo "[$(date +%H:%M:%S)] $*" >>"$SAY"; }

# 心跳：pids/uin/hooked/online 四个信号供插件判断状态
write_state() {
  uin=$(grep -o "UIN=[0-9]*" "$SL_LOG" 2>/dev/null | tail -1 | cut -d= -f2)
  hooked=0
  grep -q "pipe connected" "$SL_LOG" 2>/dev/null && hooked=1
  online=0
  grep -q "login detected\|OneBot.*listening" "$SL_LOG" 2>/dev/null && online=1
  pids=$(pidof qq 2>/dev/null | tr ' ' ',')
  printf '{"at":%s,"pids":"%s","uin":"%s","hooked":%s,"online":%s}\n' \
    "$(date +%s)" "$pids" "$uin" "$hooked" "$online" >"$STATE"
}

rm -f "$STATE"
: >"$QQ_LOG"
: >"$SL_LOG"

# ---- 1) QQ 与 SnowLuma 并行拉起 ----
say "启动 QQ"
"$QQ_HOME/qq" --no-sandbox --disable-dev-shm-usage --disable-gpu \
  --disable-software-rasterizer --in-process-gpu \
  >"$QQ_LOG" 2>&1 &

say "同时启动 SnowLuma"
cd "$SNOWLUMA_DIR/app" || exit 1
SNOWLUMA_ACCEPT_EULA=1 \
SNOWLUMA_ACCEPT_PRIVACY=1 \
SNOWLUMA_HOOK_AUTOLOAD=1 \
  /usr/local/bin/node index.mjs >"$SL_LOG" 2>&1 &

# 等 QQ 主进程出现（最多 40 秒）
i=0
while [ $i -lt 40 ]; do
  pidof qq >/dev/null 2>&1 && break
  sleep 1
  i=$((i+1))
done
if ! pidof qq >/dev/null 2>&1; then
  say "QQ 启动失败，见 $QQ_LOG"
  exit 1
fi
QPD=$(pidof qq | awk '{print $1}')
say "QQ 已起 pid=$QPD"

# 立刻写一次心跳：写心跳的循环每 10 秒才跑一次，不先写的话
# start-qq.sh 收尾统计会看到空的 state.json，日志显示 qq=0（其实已在跑）。
write_state 2>/dev/null || true

# ---- 2) 等 hook 连通 ----
i=0
while [ $i -lt 45 ]; do
  grep -q "pipe connected" "$SL_LOG" 2>/dev/null && break
  sleep 1
  i=$((i+1))
done
if grep -q "pipe connected" "$SL_LOG" 2>/dev/null; then
  say "hook 已连通，等 QQ 自动登录"
else
  say "hook 未连通，见 $SL_LOG"
fi

# ---- 3) 等登录完成，然后隐藏窗口 ----
i=0
while [ $i -lt 45 ]; do
  if grep -q "login detected\|OneBot.*listening" "$SL_LOG" 2>/dev/null; then
    sleep 2
    for wid in $(/usr/bin/xdotool search --onlyvisible --name '^QQ$' 2>/dev/null); do
      /usr/bin/xdotool windowunmap "$wid" 2>/dev/null
    done
    say "已登录，窗口已隐藏"
    break
  fi
  sleep 2
  i=$((i+1))
done
[ $i -ge 45 ] && say "90 秒未检测到登录，可能停在登录页（见 $SL_LOG）"

# ---- 4) 心跳循环，直到 QQ 退出 ----
while pidof qq >/dev/null 2>&1; do
  write_state
  sleep 10
done
rm -f "$STATE"
say "QQ 已退出，chroot 结束"
