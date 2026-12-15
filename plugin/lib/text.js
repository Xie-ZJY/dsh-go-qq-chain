// 日志与文本处理：脱敏、过滤、读尾部。
// 面板里只展示“通道状态”相关的日志；令牌、口令、二维码 URL、聊天内容都要挡住。
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'

const SECRET_PATTERNS = [
  // 先处理 Bearer：否则会被下面的 key:value 规则吃掉 "Bearer" 而留下令牌本体
  [/\b(Bearer)\s+[A-Za-z0-9_\-.=]+/gi, '$1 •••'],
  // key=value / key: value 形式的令牌与口令（中英文都覆盖）
  [/((?:access[_-]?token|auth[_-]?token|refresh[_-]?token|token|password|passwd|secret|api[_-]?key|authorization|cookie|口令|密码|令牌)\s*[:=]\s*['"]?)([^\s,;'"&]{3,})/gi, '$1•••'],
  [/([?&](?:access_token|auth_token|token|key|sig|password)=)[^&\s]+/gi, '$1•••'],
  [/(x-snowluma-token\s*[:=]\s*)\S+/gi, '$1•••'],
]

const NOISE_PATTERNS = [
  // WebUI 初始凭据横幅（可能含初始口令，整段不展示）
  /初始登录凭据|Initial WebUI Credentials|请立即登录并修改密码|若跳过初始改密|Log in and change the password now/i,
  // 日志装饰线与空行
  /^\s*[─═=_-]{4,}\s*$/,
  // 聊天消息内容（SnowLuma 可能把消息打进日志）
  /\[收-[私群友]|收到正向\s*WebSocket|收到正向\s*Websocket|事件上报\s*message\./i,
  // 二维码/验证链接
  /二维码网址|二维码链接|accounts\.qq\.com\/safe|txz\.qq\.com|captcha\.luckylillia\.com/i,
  // 一长串 base64
  /^[A-Za-z0-9+/=]{120,}$/,
]

export function redactText(text) {
  let out = String(text ?? '')
  for (const [re, replacement] of SECRET_PATTERNS) out = out.replace(re, replacement)
  // 剩余的超长 base64 串
  out = out.replace(/[A-Za-z0-9+/]{80,}={0,2}/g, '[base64]')
  return out
}

export function isDisplayable(line) {
  const s = String(line ?? '').trim()
  if (!s) return false
  return !NOISE_PATTERNS.some((re) => re.test(s))
}

export function cleanLine(line, max = 110) {
  const s = redactText(line).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '').trim()
  if (!isDisplayable(s)) return ''
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

/** 读文件尾部若干行，返回原始行（未脱敏）。 */
export function tailLines(file, maxLines = 12, maxBytes = 64 * 1024) {
  try {
    if (!existsSync(file)) return []
    const st = statSync(file)
    if (!st.isFile() || st.size === 0) return []
    const start = Math.max(0, st.size - maxBytes)
    const len = st.size - start
    const buf = Buffer.alloc(len)
    const fd = openSync(file, 'r')
    try {
      readSync(fd, buf, 0, len, start)
    } finally {
      closeSync(fd)
    }
    const lines = buf.toString('utf8').split(/\r?\n/)
    if (start > 0) lines.shift()
    return lines.slice(-maxLines)
  } catch {
    return []
  }
}

export function clip(s, max = 40) {
  const t = String(s ?? '')
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}
