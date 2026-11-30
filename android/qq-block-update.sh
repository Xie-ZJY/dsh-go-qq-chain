#!/system/bin/sh
# qq-block-update.sh —— 拦住 QQ 的热更新下载，版本无关
#
# 为什么需要：
#   QQ 的 hotUpdate 会从 qqpatch.gtimg.cn 下载新版本包（实测 3.2.35 是 567MB）。
#   SnowLuma 2.4.2 的 hook 是按 QQ 3.2.32-52194 的布局调的，一升级就失配。
#
# 为什么三层里只有这层彻底：
#   ① 设置「通用→软件更新→有新版本时自动安装QQ」只管「装」不管「下」；
#   ② onErrorVersions 加版本号有效，但只认死那一个版本，出新版照样下；
#   ③ hosts 屏蔽无效 —— QQ 用自己的 DNS（日志 dnsDefaultOrder:verbatim）直连 IP。
#
# 所以用 iptables 在出口拦 CDN。只影响这一个目标，QQ 其它功能不受影响。
# 幂等：重复执行不会堆叠规则。
#
# 隐患：腾讯换 CDN IP 时规则失效。到时重新解析 qqpatch.gtimg.cn 更新 TARGET。

# 腾讯 CDN 会换 IP，规则失效时重新解析后改这里：
#   nslookup qqpatch.gtimg.cn        （或 dig +short）
# 也可以不改脚本，启动前 export QQ_UPDATE_CDN=<新 IP>。
TARGET=${QQ_UPDATE_CDN:-171.108.215.22}

if iptables -C OUTPUT -d "$TARGET/32" -j REJECT 2>/dev/null; then
  echo "[qq-block-update] 规则已存在，跳过"
  exit 0
fi

iptables -I OUTPUT 1 -d "$TARGET/32" -j REJECT 2>/dev/null

if iptables -C OUTPUT -d "$TARGET/32" -j REJECT 2>/dev/null; then
  echo "[qq-block-update] 已阻断 $TARGET"
else
  echo "[qq-block-update] 添加失败（内核可能不支持 iptables）"
fi
