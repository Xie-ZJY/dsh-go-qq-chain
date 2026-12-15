# dsh-go-qq-chain

在 [dsh-go](https://github.com/ccch1mneyyy/dsh-Go) 手机 App 里起停 QQ 通道的原生插件。
点「启动」，QQ 在后台以有头窗口运行，SnowLuma 注入后开 OneBot，AI 就能收发 QQ 消息。

**下载**：[最新构建](https://github.com/Xie-ZJY/dsh-go-qq-chain/releases/latest)

那边的 `Source code (zip)` 是 GitHub 自动打的整包，直接用。仓库另外附一个 `plugin-only.zip`（约 10KB），只要你已经有脚本、只想要插件时用它。

## 需要什么

| 项 | 说明 |
|---|---|
| 手机 | Android + root（KernelSU / ReSukiSU） |
| App | dsh-go，**tawcroot 引擎**（安全模式的 proot 下注入不了） |
| proot 内 | `Xvfb` `x11vnc` `websockify` `novnc` `imagemagick` `xdotool` |
| QQ | 解包到 `/opt/QQ`，版本按 **3.2.32-52194** |
| SnowLuma | 装到 `/root/snowluma`，OneBot 3000/3001、WebUI 5099 |
| 签名 | SnowLuma **2.4.2**，Node `^24.22.1 \|\| >=26.12.1` |

QQ 和 SnowLuma **不随仓库分发**。三个路径都能用环境变量改：`QQ_HOME`、`SNOWLUMA_DIR`、`QQBOT_DIR`。

## 装

```sh
# 1. 脚本
mkdir -p /root/qqbot && cp scripts/* /root/qqbot/ && chmod +x /root/qqbot/*
mkdir -p /sdcard/Download/DSH-Go && cp android/*.sh /sdcard/Download/DSH-Go/

# 2. 密码（源码里没有，必须自填）
cp examples/secrets.example.json /root/qqbot/secrets.json
chmod 600 /root/qqbot/secrets.json && $EDITOR /root/qqbot/secrets.json

# 3. 插件
cp -r plugin ~/.dsh/dsh-go/plugins/local-qq-chain
dsh plugin --profile web add ~/.dsh/dsh-go/plugins/local-qq-chain
```

`secrets.json` 三个字段：`webuiUser`、`webuiPassword`（SnowLuma 后台口令）、`qqPassword`（只在「重新登录」按钮用）。缺了只是对应功能降级，不会崩。

首次要在 QQ 窗口里手动登录一次，并在 QQ 设置里打开**启动时自动登录**，之后免登录。

## 面板

- **QQ 通道** — 状态、QQ 进程数、登录账号、SnowLuma、OneBot、接入插件、QQ 桌面、一行建议；启动 / 停止 / 重启 / 刷新 / 重新登录 / 显示窗口 / 隐藏窗口 / 二维码 / 日志 / 复制地址
- **登录二维码** — 密码登不上时的兜底，可刷新、存到 Download、显示窗口
- **通道日志** — SnowLuma 与 QQ 日志尾部（口令、令牌、聊天内容已隐藏）；重启 / 刷新 / 复制诊断
- **状态条** — 输入框上方一行 `QQ 通道已登录` / `QQ 通道已停止` 等，点开主面板

## 排错

| 现象 | 处理 |
|---|---|
| 启动后 QQ 进程 0 | 看 `logs/qq.log` 的「qqroot 挂载数」，正常 ≥5 |
| 几秒后变「注入中」不动 | QQ 版本不对，或没跑在 chroot 里；看 `logs/snowluma.log` |
| `Missing X server` | 脚本已自动清 `/tmp/.X99-lock`，仍失败看 `logs/xvfb.log` |
| 卡登录页 | 会话过期密码被清，手动登或配好 `qqPassword` |
| QQ 升级后 hook 失效 | `qq-block-update.sh` 用 iptables 拦 CDN，腾讯换 IP 时改 `TARGET` |
| 显示「需配置口令」 | 写 `/root/qqbot/secrets.json` 的 `webuiPassword`；SnowLuma 首次启动的随机初始口令在日志里，且必须先改密 |

诊断顺序：`logs/qq.log` → `logs/snowluma.log` → `logs/qq-run.log`。面板「日志」页可以一键「复制诊断」。

## 已知限制

- 只管一套环境（路径、QQ 版本按上面来的）。
- 有头是前提，省电只能动帧缓冲（16 位色深、800x600、VNC 按需）。
- 热更新阻断靠单 IP，属治标。
- 别用 `pkill -f`，会连调用它的 shell 一起杀，用 `killmatch.py`。

设计取舍和踩过的坑见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 自动检查

每次推送跑 [verify.yml](.github/workflows/verify.yml)：清单一致性、凭据/手机号/私钥扫描、`secrets.json` 误提交、插件可加载、单元测试、shell 与 Python 语法。

本地跑：

```sh
node .github/verify.mjs --verbose
node --test test/*.test.js
```

## License

MIT
