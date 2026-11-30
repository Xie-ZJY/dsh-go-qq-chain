#!/system/bin/sh
# qq-chroot.sh —— 在真 root 下建独立 chroot 树，把 QQ 拉起来
#
# 为什么要 chroot：App 用 tawcroot 启动后，QQ 的 /proc/<pid>/exe 指向
# libtawcroot.so、maps 里路径带 rootfs 前缀，SnowLuma 定位不到模块；
# proot 内 uid 10368 也没有注入权限。真 root + chroot 后 maps 里就是
# /opt/QQ/qq，Seccomp=0、CapEff 全满，hook 一次通。
#
# 铁律：所有挂载点必须在 /data/local/tmp/qqroot 这棵一次性目录下，
#       绝不指向 App 的 runtime/rootfs —— 曾因泄漏 147 个挂载导致 App 打不开。

set -u

# 找到 dsh-go 的 proot rootfs。换手机 / 换 userId / 改包名后这里不能写死。
# 顺序：① 环境变量 DSH_ROOTFS ② /proc/mounts 里带 /rootfs 的挂载点
#       ③ /data/user/0/*/files/runtime/rootfs 通配 ④ pm 反推包名
#       ⑤ 都不行就报错退出（绝不猜）。
find_rootfs() {
  # ① 显式指定
  [ -n "${DSH_ROOTFS:-}" ] && [ -d "${DSH_ROOTFS}" ] && { echo "$DSH_ROOTFS"; return 0; }
  # ② 已挂载的 rootfs（proot 运行时会出现）
  hit=$(grep -oE '/[^ ]*/files/runtime/rootfs' /proc/mounts 2>/dev/null | sort -u | head -1)
  [ -n "$hit" ] && [ -d "$hit" ] && { echo "$hit"; return 0; }
  # ③ 直接按 Android 的包数据目录 glob —— 不需要知道包名，最稳
  hit=$(ls -d /data/user/0/*/files/runtime/rootfs 2>/dev/null | head -1)
  [ -n "$hit" ] && [ -d "$hit" ] && { echo "$hit"; return 0; }
  # ④ 用 pm 反推包名再拼（pm path 给的是 /data/app/.../base.apk，
  #    包名在 `pm list packages -f` 的 `=` 号右边）
  pkg=$(pm list packages -f 2>/dev/null | grep '=io\.github\..*dsh_app$' | head -1 | sed 's/.*=//')
  [ -z "$pkg" ] && pkg=io.github.ccch1mneyyy.dsh_app
  cand=/data/user/0/$pkg/files/runtime/rootfs
  [ -d "$cand" ] && { echo "$cand"; return 0; }
  return 1
}

R=$(find_rootfs) || {
  echo "[qq-chroot] 找不到 dsh-go 的 proot rootfs。请 export DSH_ROOTFS=/path/to/rootfs 后重试" >&2
  exit 1
}
Q=${QQROOT:-/data/local/tmp/qqroot}
QQBOT_DIR=${QQBOT_DIR:-/root/qqbot}
LOG=$R$QQBOT_DIR/logs/qq.log
mkdir -p "$R$QQBOT_DIR/logs"

say() { echo "[$(date +%H:%M:%S)] $*" >>"$LOG"; }

# ---- 1) 停旧进程（只杀进程，不动文件）----
# 坑：不能按 cmdline 匹配 —— 调用者的 shell 命令行里也含同样字符串，
# 会把自己和父 shell 一起杀掉（SIGKILL）。改用 exe 软链判定 + 跳过自身与父链。
#
# 性能：这台机器有 900+ 进程，逐个 readlink+tr 要 3 秒以上。
# 先用 grep 粗筛 cmdline（一次 grep 比分叉两次快得多），命中才深查。
kill_stale() {
  ME=$$
  PP=$(awk '{print $4}' /proc/$$/stat 2>/dev/null)
  for p in $(grep -l -E 'snowluma|/opt/QQ/qq' /proc/*/cmdline 2>/dev/null | cut -d/ -f3); do
    case "$p" in ''|*[!0-9]*) continue ;; esac
    [ "$p" = "$ME" ] && continue
    [ "$p" = "$PP" ] && continue
    cmd=$(tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null)
    case "$cmd" in
      *"bash -c"*|*"grep -l"*) continue ;;
    esac
    kill -9 "$p" 2>/dev/null
  done
}
kill_stale

# ---- 2) 卸掉上次残留的挂载，否则 rm -rf 会清到下层真实内容 ----
for m in $(grep " $Q" /proc/mounts 2>/dev/null | awk '{print $2}' | sort -r); do
  umount -l "$m" 2>/dev/null
done
rm -rf "$Q"

# ---- 3) 建骨架 ----
# 注意：Android 的 sh 是 toybox，不支持 {a,b,c} 花括号展开，
# 否则只会建出一个名叫 "{proc,sys,...}" 的怪目录，/proc 挂不上，
# SnowLuma 会报 cannot enumerate /proc。必须逐个 mkdir。
for d in proc sys dev dev/shm tmp root opt usr lib lib64 bin sbin etc var run home; do
  mkdir -p "$Q/$d"
done

# ---- 4) bind 目录 ----
for d in usr lib lib64 bin sbin etc var run home opt root; do
  [ -d "$R/$d" ] && mount --bind "$R/$d" "$Q/$d" 2>/dev/null
done
mount --bind /proc "$Q/proc" 2>/dev/null
mount --bind /sys  "$Q/sys"  2>/dev/null
mount --bind /dev  "$Q/dev"  2>/dev/null
mount -t tmpfs tmpfs "$Q/dev/shm" 2>/dev/null

say "qqroot 挂载数=$(grep -c " $Q" /proc/mounts 2>/dev/null || echo 0)"

# ---- 5) 把内部脚本拷进 chroot（挂载建好之后才能拷）----
cp "${QQ_ANDROID_DIR:-/sdcard/Download/DSH-Go}/qq-inner.sh" "$Q/qq-inner.sh"
chmod 755 "$Q/qq-inner.sh"

# ---- 6) chroot 进去执行 ----
# DISPLAY=:99 走 X 的 abstract socket，chroot 内可直接用。
# SNOWLUMA_HOOK_RUNTIME_DIR 必须固定 /tmp/snowluma-0，否则 hook socket
# 与 SnowLuma 按 uid 找的目录对不上，会一直 waiting_channel 超时 60s。
exec chroot "$Q" /usr/bin/env -i \
  PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  HOME=/root LANG=C.UTF-8 TMPDIR=/tmp \
  DISPLAY=:99 \
  SNOWLUMA_HOOK_RUNTIME_DIR=/tmp/snowluma-0 \
  /bin/sh /qq-inner.sh
