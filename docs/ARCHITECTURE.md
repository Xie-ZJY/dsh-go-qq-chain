# 架构与踩坑记录

这份文档记录设计上的取舍和实际踩过的坑。代码注释里也散着这些内容，这里按主题收拢。

## 1. 进程拓扑

| 层 | 身份 | 跑什么 |
|---|---|---|
| proot Ubuntu（dsh-go 的 rootfs） | uid 10368 | Xvfb :99、x11vnc、websockify、`local-qq-chain` 插件 |
| Android 真 root（经 `rsu`） | uid 0 | 只负责建 chroot 与转发 |
| chroot `/data/local/tmp/qqroot` | uid 0 | QQ + SnowLuma |

插件在 proot 里跑，通过 `/bin/bash` 调 `start-qq.sh`；`start-qq.sh` 又通过 `rsu` 把控制权交给 Android 侧，`qq-chroot.sh` 建好挂载树后 `exec chroot` 进 `qq-inner.sh`。

## 2. 状态为什么读心跳而不是扫进程

chroot 里是 uid 0 的进程，proot 里是 uid 10368。跨 uid 读 `/proc/<pid>/cmdline` 得到空字符串，所以「扫 /proc 数 qq 进程」永远是 0。

唯一可靠的状态源是 `qq-inner.sh` 每 10 秒写一次的 `logs/state.json`：

```json
{"at": 1700000000, "pids": "1234,1235", "uin": "10001", "hooked": 1, "online": 1}
```

插件里 `heartbeat()` 判断 `at` 是否超过 `STATE_STALE_MS`（40 秒），超了当已停。

**推论**：任何想加状态项的人都得让 `qq-inner.sh` 顺手写进去，插件侧是读不到别的东西的。

## 3. 为什么不能 `pkill -f`

`pkill -f "/opt/QQ/qq"` 会匹配到调用它的 `bash -c '... /opt/QQ/qq ...'` 包装进程 —— 也就是自己。实测把自己和父 shell 一起 SIGKILL。

`killmatch.py` 做了两件事：

1. 跳过自身和整条父链（`ancestors()`）；
2. 跳过任何 `bash/sh -c "..."` 形态的进程（`is_shell_wrapper()`）。

同样的道理，`qq-chroot.sh` 里的 `kill_stale()` 先 `grep -l -E 'snowluma|/opt/QQ/qq' /proc/*/cmdline` 粗筛（942 个进程实测 39ms），命中后再逐个 `readlink` 细查。

## 4. Xvfb 僵尸锁

Xvfb 异常退出会留下 `/tmp/.X99-lock` 和 `/tmp/.X11-unix/X99`。新实例看到锁直接拒绝启动，QQ 随后报 `Missing X server` 秒退。

`start-qq.sh` 的做法：读锁文件里的 PID，`/proc/$pid` 不存在就删锁。**不能**用 `pgrep -f "Xvfb :99"` 判断是否在跑 —— 它同样会匹配到 `bash -c` 里那段命令行本身。

## 5. 为什么 16 位色深 + 800x600

有头（真实窗口）是 SnowLuma 注入稳定的前提，不能拿掉。能省的只有帧缓冲：

- 32 位 → 16 位：2.93MB → 1.95MB，渲染带宽省 33%
- 1024x768 → 800x600：再降到 0.94MB，驱动处理的像素少 6 倍

QQ 登录页实测 680x440，800x600 刚好放得下。

## 6. 登录后 unmap 窗口

窗口可见时 Xvfb 约占 1% CPU；`windowunmap` 之后实测 0 ticks/10s。窗口还在（有头特性不变），只是不映射到屏幕。

**副作用**：unmap 之后 `xdotool` 点击会落到空处。所以 `clickLoginButton()` 和 `captureShot()` 都是「先 map → 操作 → 恢复原状」，`finally` 里兜底。

Xvfb 没有窗口管理器，`windowminimize` 是空操作，只能用 unmap/map 这一对。

## 7. x11vnc 按需起

x11vnc 会持续轮询帧缓冲检测画面变化，是渲染压力的主要来源之一。常驻纯属浪费，所以 `start-qq.sh` 不拉起它，由面板的「显示窗口」调 `ensure-vnc.sh` 再起。

## 8. QQ 与 SnowLuma 并行拉起

SnowLuma 自己轮询 `/proc` 发现新 QQ 进程，不需要「等 QQ 装完模块再起 SL」这个串行前置。并行省 2~3 秒，且顺序反了也不影响。

登录靠 QQ 自带的「启动时自动登录」，不用 xdotool 模拟点击 —— 并行启动时 SL 先就绪、QQ 后起来自动登录，登录事件不会错过，脚本里也就没有明文密码。

## 9. `SNOWLUMA_HOOK_RUNTIME_DIR` 必须固定

hook 的 socket 和 SnowLuma 按 uid 找的目录必须对上。不固定成 `/tmp/snowluma-0` 会一直 `waiting_channel` 超时 60 秒。

## 10. `setsid` 不能省

`nohup ... &` 起的进程会随 `rsu` 的 shell 一起被带走，表现是 chroot 里的挂载和进程在 `rsu` 退出后消失（挂载数变回 0）。必须 `setsid` 彻底脱离会话。

## 11. 热更新阻断

QQ 的 hotUpdate 从 `qqpatch.gtimg.cn` 拉新版本包。三种拦法只有一种彻底：

| 手段 | 效果 |
|---|---|
| 设置里关「自动安装」 | 只管装，不管下 |
| `onErrorVersions` | 只认死一个版本号，出新版照样下 |
| hosts 屏蔽 | 无效，QQ 用自己的 DNS 直连 IP |
| **iptables 拦出口 IP** | 有效，但腾讯换 CDN 就失效 |

## 12. 挂载铁律

所有挂载点必须在 `/data/local/tmp/qqroot` 这棵**一次性目录**下。曾经指向 App 的 `runtime/rootfs`，泄漏 147 个挂载，导致 App 直接打不开。

`stop-qq.sh` 收尾会检查 `grep -c "runtime/rootfs" /proc/mounts`，非 0 就打警告。`qq-chroot.sh` 开工前先 `umount -l` 卸掉上次残留，否则 `rm -rf "$Q"` 会清到下层真实内容。

## 13. dsh-go 原生插件协议限制

来自 `dsh-go-bridge/lib/native/limits.js`，违反 5 次降级关掉整个原生 UI（表现是「点了毫无反应但服务其实在跑」）：

| 项 | 上限 | 应对 |
|---|---|---|
| `handlerTimeoutMs` | 3000 | 长活儿走 `{ pending: {label, timeoutMs}, result }` —— result 与 pending **同级** |
| `firstDataWaitMs` | 1000 | 慢操作先 emit 占位，后台完成再 emit 第二次 |
| `pendingMaxMs` | 60000 | 启动/重启这类操作别设超过它 |
| `viewBytes` | 32768 | 日志行截断到 110 字 |
| `viewNodes` | 120 | 面板结构保持扁平 |

`{ refresh: true }` 只重取视图不重取数据，真正刷新靠定时 emit（面板开着每 4 秒）+ patch。

## 14. 凭据

源码里不含任何账号密码。凭据读 `/root/qqbot/secrets.json`（可用 `QQ_CHAIN_SECRETS` 改路径），优先级：文件 → 环境变量 → 空。

读不到一律**降级不抛异常** —— 抛了会让动作处理器超时判违规。

SnowLuma 2.4.2 的 WebUI 登录只需要 `{password}`（不是用户名+密码）；登录后带 `Authorization: Bearer <token>` 或 `x-snowluma-token` 调 API。首次启动会生成随机初始口令并要求先改密（`mustChangePassword` 时其它 API 返回 403）。

## 15. 启动/停止为什么改成“尽快返回 + 轮询”

旧版 `start-qq.sh` 在脚本里等 OneBot 端口最多 120 秒，但插件 `pending` 上限是 60 秒，超时后 App 判违规而脚本还在跑；`stop-qq.sh` 里先按 cmdline 杀再 `rsu` 杀，`rsu` 不可用时会假装成功。

现在：

- `start-qq.sh` 只拉起 Xvfb / chroot，**不等待**登录与端口，几秒内返回；就绪与否由插件轮询心跳和端口判断。
- 插件 `start()` 等心跳出现（最多 20 秒），`stop()` 在心跳缺失时也会执行 `stop-qq.sh` 清残留。
- `stop-qq.sh` 先在 chroot 内按 `rsu` 清理 SnowLuma/QQ（先 SIGTERM 再 SIGKILL），再卸挂载、关 VNC/Xvfb、删心跳；最后检查 chroot 残留数并以退出码反馈。
- 控制器把 `pending` 的整体时限控制在 55 秒内，重启拆成「停 18 秒 + 起 32 秒」，不再出现“脚本还在跑但 App 已超时”。
