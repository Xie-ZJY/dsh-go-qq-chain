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
find_rootfs() {
  [ -n "${DSH_ROOTFS:-}" ] && [ -d "${DSH_ROOTFS}" ] && { echo "$DSH_ROOTFS"; return 0; }
  hit=$(grep -oE '/[^ ]*/files/runtime/rootfs' /proc/mounts 2>/dev/null | sort -u | head -1)
  [ -n "$hit" ] && [ -d "$hit" ] && { echo "$hit"; return 0; }
  hit=$(ls -d /data/user/0/*/files/runtime/rootfs 2>/dev/null | head -1)
  [ -n "$hit" ] && [ -d "$hit" ] && { echo "$hit"; return 0; }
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
# 会把自己和父 shell 一起杀掉（SIGKILL）。改用 /proc/<pid>/exe 判定 + 跳过自身与父链。
# 先 grep 粗筛 cmdline，命中后才深查（900+ 进程时快很多）。
kill_stale() {
  ME=$$
  PP=$(awk '{print $4}' /proc/$$/stat 2>/dev/null)
  for p in $(grep -l -E 'snowluma|/opt/QQ/qq' /proc/*/cmdline 2>/dev/null | cut -d/ -f3); do
    case "$p" in ''|*[!0-9]*) continue ;; esac
    [ "$p" = "$ME" ] && continue
    [ "$p" = "$PP" ] && continue
    cmd=$(tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null)
    case "$cmd" in
      *"bash -c"*|*"sh -c"*|*"grep -l"*|*"qq-chroot.sh"*|*"rsu"*) continue ;;
    esac
    exe=$(readlink "/proc/$p/exe" 2>/dev/null)
    case "$exe" in
      *snowluma*|*node*|*/opt/QQ/qq) ;;
      *) continue ;;
    esac
    kill -9 "$p" 2>/dev/null
  done
}
kill_stale

# ---- 2) 卸掉上次残留的挂载，否则 rm -rf 会清到下层真实内容 ----
for m in $(grep " $Q" /proc/mounts 2>/dev/null | awk '{print $2}' | sort -r); do
  umount -l "$m" 2>/dev/null
done
rm -rf "$Q" 2>/dev/null

# ---- 3) 建骨架 ----
# Android 的 sh 是 toybox，不支持 {a,b,c} 花括号展开，必须逐个 mkdir。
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
cp "${QQ_ANDROID_DIR:-/sdcard/Download/DSH-Go}/qq-inner.sh" "$Q/qq-inner.sh" 2>/dev/null || {
  say "找不到 qq-inner.sh"
  exit 1
}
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
