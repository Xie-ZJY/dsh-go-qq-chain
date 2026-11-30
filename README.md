# dsh-go-qq-chain

把 QQ 接到 [dsh-go](https://github.com/ccch1mneyyy/dsh-Go) 手机 App 里的一条通道：手机面板上点「启动」，QQ 在后台以**有头窗口**跑起来，SnowLuma 注入后开 OneBot，AI 就能收发 QQ 消息；点「停止」全部收干净。

面板、状态、日志、二维码都在 App 原生界面里，不用开浏览器。

```
        proot (Ubuntu, uid 10368)               真 root (KernelSU / ReSukiSU)
┌──────────────────────────────────┐      ┌────────────────────────────────────┐
│ Xvfb :99   800x600x16            │      │ chroot /data/local/tmp/qqroot      │
│   ├─ x11vnc / websockify  (按需) │◄─────┤   ├─ QQ（真实窗口，登录后 unmap）  │
│   └─ local-qq-chain 插件（面板） │ rsu  │   └─ SnowLuma → hook → OneBot      │
└──────────────────────────────────┘      └────────────────────────────────────┘
                                                        │ 3000 HTTP / 3001 WS
                                                        ▼
                                              dsh-qq 插件收发消息
```

## 为什么 QQ 非得单独 chroot

dsh-go 用 tawcroot 启动时，App 内的进程 `/proc/<pid>/exe` 指向 `libtawcroot.so`、`maps` 里路径带 `rootfs` 前缀，SnowLuma 靠 exe/maps 找模块，直接失配；容器内 uid 也没有注入权限。

真 root + 一次性 chroot 之后，`maps` 里就是干净的 `/opt/QQ/qq`，`Seccomp=0`、`CapEff` 全满，hook 一次通。

**代价**：chroot 里的进程在 proot 侧读不到 `/proc/<pid>/cmdline`（uid 不同），所以状态判断不能扫进程，只能靠 chroot 内写的心跳文件 `logs/state.json`。这是整套设计里最反直觉的一点，改动时别绕开它。

## 需要什么

| 项 | 说明 |
|---|---|
| 手机 | Android + root（KernelSU / ReSukiSU 均可），要能跑 `iptables` |
| App | dsh-go，**tawcroot 引擎**（安全模式会退回 proot，那套下 QQ 注入不了） |
| proot 内 | `Xvfb` `x11vnc` `websockify` `novnc` `imagemagick`（要 `import`/`convert`）`xdotool` |
| QQ | 解包到 `/opt/QQ`，版本必须是 SnowLuma 实测支持的（本文按 **3.2.32-52194** 写） |
| SnowLuma | 装到 `/root/snowluma`，配好 OneBot HTTP 3000 / WS 3001、WebUI 5099 |
| dsh-qq | 收发消息用的那个插件，本仓库不含 |

> QQ 本体和 SnowLuma **不随本仓库分发**（体积 + 版权）。仓库只包含胶水代码。

三个路径是约定，都可以用环境变量改：`QQ_HOME`（默认 `/opt/QQ`）、`SNOWLUMA_DIR`（默认 `/root/snowluma`）、`QQBOT_DIR`（默认 `/root/qqbot`）。

## 装

### 1. 放脚本

```sh
# proot 侧
mkdir -p /root/qqbot
cp scripts/*.sh scripts/killmatch.py /root/qqbot/
chmod +x /root/qqbot/*.sh /root/qqbot/killmatch.py

# Android 侧（root 能读到 /sdcard 即可）
mkdir -p /sdcard/Download/DSH-Go
cp android/*.sh /sdcard/Download/DSH-Go/
```

### 2. 填密码

```sh
cp examples/secrets.example.json /root/qqbot/secrets.json
chmod 600 /root/qqbot/secrets.json
$EDITOR /root/qqbot/secrets.json
```

```json
{
  "webuiUser": "admin",
  "webuiPassword": "SnowLuma 后台的登录口令",
  "qqPassword": "QQ 密码，只有「重新登录」按钮会用到"
}
```

**仓库里没有任何账号密码**，`secrets.json` 已被 `.gitignore` 排除。也可以改用环境变量 `SL_WEBUI_PASS` / `QQ_PASSWORD`。

没填的后果是功能降级，不是崩溃：`webuiPassword` 缺 → 面板读不到登录账号；`qqPassword` 缺 → 「重新登录」按钮提示未配置，其余照常。

### 3. 装插件

```sh
mkdir -p ~/.dsh/dsh-go/plugins
cp -r plugin ~/.dsh/dsh-go/plugins/local-qq-chain
dsh plugin --profile web add ~/.dsh/dsh-go/plugins/local-qq-chain
```

装上即生效。App 里会出现「QQ」胶囊，以及三个面板：**QQ 通道** / **登录二维码** / **通道日志**。

### 4. 跑

点「启动」，等 15 秒左右。第一次需要在 QQ 窗口里手动登录一次（点「显示窗口」，用面板复制的桌面地址在本机浏览器里打开），并在 QQ 设置 → 登录设置里打开**启动时自动登录** —— 之后每次启动都免登录。

## 面板里有什么

**QQ 通道**：QQ 进程数、登录账号、SnowLuma、OneBot、接入插件、桌面通道六项状态，配一行建议文案。按钮：启动 / 停止 / 刷新 / 重新登录 / 显示窗口 / 复制后台地址 / 复制桌面地址。

**登录二维码**：兜底用。密码登不上时点一下截图，扫。

**通道日志**：SnowLuma 与 QQ 日志尾部各 8 行，配「重启」。

## 排错

| 现象 | 原因 | 处理 |
|---|---|---|
| 点启动，QQ 进程一直 0 | chroot 没建起来 | 看 `logs/qq.log` 里的「qqroot 挂载数」，正常应 ≥5 |
| 状态全是「刚启动」，几秒后变「未注入」 | SnowLuma 没挂上 | QQ 版本不对，或没跑在 chroot 里 |
| `Missing X server` 秒退 | Xvfb 僵尸锁 | 脚本已自动清 `/tmp/.X99-lock`，仍失败看 `logs/xvfb.log` |
| 卡在登录页不动 | 会话过期，密码被清 | 点「显示窗口」手动登，或配好 `qqPassword` 后点「重新登录」 |
| 显示「没读到 SnowLuma 口令」 | `secrets.json` 缺或权限不对 | 确认 `/root/qqbot/secrets.json` 存在且 600 |
| QQ 自己升级后 hook 失效 | 热更新把版本换了 | `qq-block-update.sh` 已用 iptables 拦 CDN；腾讯换 IP 时改脚本里的 `TARGET` |
| 停止后 App 起不来 | 挂载泄漏到 App rootfs | `stop-qq.sh` 会打印「App rootfs 仍有 N 个挂载」，手动 `umount -l` 后重试 |

诊断顺序永远是：`logs/qq.log`（脚本自己说的话）→ `logs/snowluma.log`（hook 走到哪）→ `logs/qq-run.log`（QQ 本体）。

## 已知限制

- **只管一台设备**：路径、QQ 版本、SnowLuma 版本都按上面那套来的，换环境要自己调。
- **有头是前提**：不能为了省电去掉 X server 或 unmap 掉窗口背后的渲染，SnowLuma 注入会不稳。省电只能动帧缓冲（16 位色深、800x600、VNC 按需起）。
- **热更新阻断靠单 IP**：腾讯换 CDN 就失效，属于治标。
- **不要 `pkill -f`**：会把调用它的 shell 一起杀掉。用 `killmatch.py`，它跳过 shell `-c` 包装进程。

更细的踩坑记录在 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## License

MIT

## 自动检查

仓库自带一条 GitHub Actions 工作流（`.github/workflows/verify.yml`），在任何推送和 PR 上跑，不需要你出钱出力：

| 检查 | 内容 |
|---|---|
| 清单一致 | `package.json` / `cordis.patch.yml` / `index.js` 三处 name 对得上，版本是 semver，面板声明完整 |
| 凭据扫描 | 扫 12 个文本文件里的 GitHub token、JWT、硬编码密码、11 位手机号、私钥 |
| 误提交 | `secrets.json` / `.env` 一旦被 `git add` 进来就红 |
| 插件可加载 | `import()` 一下，确认导出 `apply(ctx)` |
| Shell 语法 | Android 侧 `dash -n`（POSIX 校验），proot 侧 `bash -n` |
| Python 语法 | `py_compile scripts/killmatch.py` |

本地也能跑，不需要 push：

```sh
node .github/verify.mjs --verbose
```

全绿输出 `✅ 全部通过`，有问题是清单式的 `❌ N 个问题` 并给文件行号。

> 那条工作流基本不消耗额度：只跑一次 checkout + 一次 npm 都没装的纯 node 脚本，全程 20 秒内，公开仓库的 Actions 本身免费。
