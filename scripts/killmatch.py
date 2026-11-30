#!/usr/bin/env python3
"""killmatch.py <pattern> [--signal N]

按 /proc/*/cmdline 精确匹配命令行子串后发信号，但跳过：
  - 自己、自己的父链
  - 任何 bash/sh -c "..." 包装进程（否则会误杀调用者，之前踩过 SIGTERM 自杀的坑）
用法：killmatch.py "snowluma/app/index.mjs"
"""
import os
import signal
import sys


def is_shell_wrapper(argv):
    if not argv:
        return False
    base = os.path.basename(argv[0])
    if base not in ("bash", "sh", "dash", "ash"):
        return False
    return any(a == "-c" or (a.startswith("-") and "c" in a[1:] and not a.startswith("--")) for a in argv[1:3])


def ancestors(pid):
    out = set()
    cur = pid
    for _ in range(32):
        try:
            stat = open(f"/proc/{cur}/stat").read()
            ppid = int(stat.rsplit(")", 1)[1].split()[1])
        except Exception:
            break
        if ppid <= 1:
            break
        out.add(ppid)
        cur = ppid
    return out


def main():
    if len(sys.argv) < 2:
        print("usage: killmatch.py <pattern> [--signal N]", file=sys.stderr)
        return 2
    pattern = sys.argv[1]
    sig = signal.SIGTERM
    if "--signal" in sys.argv:
        sig = int(sys.argv[sys.argv.index("--signal") + 1])

    me = os.getpid()
    skip = ancestors(me) | {me}
    killed = []
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        pid = int(entry)
        if pid in skip:
            continue
        try:
            raw = open(f"/proc/{pid}/cmdline", "rb").read()
        except Exception:
            continue
        if not raw:
            continue
        argv = [x.decode("utf-8", "replace") for x in raw.split(b"\0") if x]
        line = " ".join(argv)
        if pattern not in line:
            continue
        if is_shell_wrapper(argv):
            continue
        try:
            os.kill(pid, sig)
            killed.append(pid)
        except Exception:
            pass
    print(len(killed))
    return 0


if __name__ == "__main__":
    sys.exit(main())
