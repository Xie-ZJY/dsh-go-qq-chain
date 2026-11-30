#!/usr/bin/env bash
# start-qq.sh —— 由 local-qq-chain 插件调用：拉起整条 QQ 通道
#
# 架构（2026-11-21 重写）：
#   Xvfb :99（proot 内，QQ 有头必需）
#     └─ rsu → 独立 qqroot chroot（真 root）
#          ├─ QQ：tawcroot 下 maps 路径带 rootfs 前缀，SnowLuma 认不出；
#          │       chroot 后就是 /opt/QQ/qq，Seccomp=0，可注入
#          └─ SnowLuma：hook 注入 QQ → OneBot 3000/3001 → dsh-qq 插件
#
# 本脚本只负责 proot 侧的事（Xvfb/VNC）和发起 rsu；真正起 QQ 的在 qq-chroot.sh。
set -u
QQBOT=${QQBOT_DIR:-/root/qqbot}
# Android 侧脚本目录：qq-chroot.sh / qq-inner.sh / qq-block-update.sh
ANDROID_DIR=${QQ_ANDROID_DIR:-/sdcard/Download/DSH-Go}
LOG=$QQBOT/logs
mkdir -p "$LOG"

# python 解释器：本机 proot 是 /opt/python/bin/python3，普通发行版是 python3
PY=""
for c in /opt/python/bin/python3 python3 python; do
  command -v "$c" >/dev/null 2>&1 && { PY="$c"; break; }
done
say() { echo "[start $(date +%H:%M:%S)] $*" >>"$LOG/qq.log"; }
T0=$(date +%s)   # 全程计时起点

# 1) 虚拟显示（有头是 SnowLuma 注入稳定的前提）
# 注意：不能用 pgrep -f "Xvfb :99" —— 它会匹配到调用本脚本的 bash -c 命令行本身，
# 导致误判「已在运行」而根本不启动 Xvfb，QQ 随后 Missing X server 退出。
xvfb_running() {
  for pid in $(pgrep -x Xvfb 2>/dev/null); do
    tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | grep -q ':99' && return 0
  done
  return 1
}
if ! xvfb_running; then
  # Xvfb 异常退出时会留下 /tmp/.X99-lock 和 /tmp/.X11-unix/X99，
  # 新实例看到锁就直接 "Server is already active for display 99" 拒绝启动，
  # 于是 QQ 报 Missing X server 秒退。这是踩过的真实坑，所以启动前先清僵尸锁：
  # 锁文件里是 PID，那个 PID 已不存在就说明是残留，可以安全删掉。
  if [ -f /tmp/.X99-lock ]; then
    lockpid=$(tr -dc '0-9' </tmp/.X99-lock 2>/dev/null)
    if [ -z "$lockpid" ] || [ ! -d "/proc/$lockpid" ]; then
      rm -f /tmp/.X99-lock /tmp/.X11-unix/X99 2>/dev/null
      say "清掉僵尸锁 /tmp/.X99-lock（原 PID ${lockpid:-未知} 已不存在）"
    fi
  fi
  # 16 位色深：帧缓冲 2.93MB→1.95MB，渲染带宽省 33%。
  # 有头特性不变 —— QQ 依然是真实窗口，只是像素更省。
  # 800x600x16：帧缓冲 1.95MB→0.94MB，再把 6 倍像素交给驱动处理，
  # QQ 登录页实测 680x440，800x600 刚好放得下且留边。
  nohup Xvfb :99 -screen 0 800x600x16 -ac +extension GLX +render -noreset \
    >"$LOG/xvfb.log" 2>&1 &
  sleep 2
  if xvfb_running; then
    say "Xvfb :99 started"
  else
    say "Xvfb 启动失败，见 $LOG/xvfb.log"
  fi
else
  say "Xvfb :99 already running"
fi

# 1.5) 拦住 QQ 热更新（版本无关；onErrorVersions 只认单个版本号不够用）
# QQ 用自己 DNS 直连 CDN，hosts 拦不住；SnowLuma 依赖 3.2.32 的 hook 布局，
# 一旦升级就失配。脚本幂等，重复调用不会堆叠规则。
if timeout 15 rsu "test -f $ANDROID_DIR/qq-block-update.sh" 2>/dev/null; then
  timeout 20 rsu "sh $ANDROID_DIR/qq-block-update.sh" >/dev/null 2>&1 \
    && say "热更新已阻断" || say "热更新阻断失败（不影响启动）"
fi

# 2) 起 QQ + SnowLuma（rsu 进 Android 侧，内部再 chroot）
# 坑：单纯 nohup ... & 会随 rsu 的 shell 一起被带走，必须 setsid 彻底脱离会话，
# 否则 chroot 里的挂载和进程会在 rsu 退出后消失（表现为挂载数变回 0）。
if timeout 20 rsu "test -f $ANDROID_DIR/qq-chroot.sh" 2>/dev/null; then
  timeout 20 rsu "setsid sh $ANDROID_DIR/qq-chroot.sh </dev/null >/dev/null 2>&1 & echo SPAWNED" \
    >"$LOG/chroot-launch.log" 2>&1
  say "QQ+SnowLuma 已在 qqroot chroot 内启动"
  # 等 chroot 把挂载建好。坑：每轮都调 rsu 建一次连接很慢（18 次 ≈ 9 秒），
  # 所以合并成一次 rsu 内部循环 —— 在 Android 侧本地轮询，只付一次连接成本。
  mounts=$(timeout 25 rsu '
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
else
  say "找不到 $ANDROID_DIR/qq-chroot.sh，无法启动"
  exit 1
fi

# 3) 观察通道：按需启动，不在启动时拉起
# 为什么：x11vnc 会持续轮询帧缓冲来检测画面变化，是「渲染压力」的主要来源之一；
# 不用桌面时让它空转纯属浪费。要看的时候由插件点「显示窗口」再起，见 ensure-vnc.sh。
say "VNC 未启动（按需）：需要看桌面时由面板的「显示窗口」拉起"


# 4) 等 OneBot 端口（登录后才会开放，最多等 120 秒）
for i in $(seq 1 60); do
  if (exec 3<>/dev/null) 2>/dev/null; then :; fi
  if "$PY" -c "
import socket,sys
s=socket.socket(); s.settimeout(1)
sys.exit(0 if s.connect_ex(('127.0.0.1',3001))==0 else 1)
" 2>/dev/null; then
    say "OneBot 3001 已开放"
    break
  fi
  sleep 2
done

# 统计 QQ 进程数：QQ 是真 root 进程，proot 里读不到它们的 cmdline，
# 扫 /proc 只会得 0。改读 chroot 内写的心跳 state.json（插件用的是同一个源）。
qqn=0
if [ -f "$LOG/state.json" ]; then
  qqn=$("$PY" -c "
import json
try:
    import sys; d=json.load(open(sys.argv[1]))
    print(len([x for x in str(d.get('pids','')).split(',') if x]))
except Exception:
    print(0)
" "$LOG/state.json" 2>/dev/null || echo 0)
fi
say "start done: qq=$qqn procs，全程 $(($(date +%s)-T0)) 秒"
