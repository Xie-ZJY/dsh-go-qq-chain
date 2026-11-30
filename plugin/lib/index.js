// local-qq-chain —— QQ 通道的手机原生面板
//
// ═══════════════════════════════════════════════════════════════════════
// 架构
// ═══════════════════════════════════════════════════════════════════════
// proot 内：Xvfb :99、x11vnc、websockify、本插件
// 真 root + chroot（/data/local/tmp/qqroot）内：QQ（有头）+ SnowLuma
//   └─ SnowLuma 注入 QQ → OneBot 3000/3001 → dsh-qq 插件收发消息
//
// QQ 为什么要跑 chroot：App 用 tawcroot 启动后，QQ 的 /proc/<pid>/exe 指向
// libtawcroot.so、maps 里路径带 rootfs 前缀，SnowLuma 定位不到模块；容器内
// uid 10368 也没有注入权限。真 root + chroot 后 maps 里就是 /opt/QQ/qq，
// Seccomp=0、CapEff 全满，hook 一次通。
//
// ═══════════════════════════════════════════════════════════════════════
// 协议限制（dsh-go-bridge/lib/native/limits.js，违反 5 次会关掉整个原生 UI）
// ═══════════════════════════════════════════════════════════════════════
//   handlerTimeoutMs  3000   动作处理器必须 3 秒内返回 → 长活儿一律走 pending
//   firstDataWaitMs   1000   data 首次 emit 必须 1 秒内
//   pendingMaxMs     60000   pending 超时上限
//   pendingLabelChars   16   pending 标签最多 16 字
//   viewBytes        32768   view JSON 字节上限
//   viewNodes          120   view 节点数上限
//   toast               40   toast 文字上限
//
// pending 的正确形状（effects.js §4.7）：`{ pending: {label?, timeoutMs?}, result }`
//   —— result 与 pending **同级**，不是 pending.result。
//
// ═══════════════════════════════════════════════════════════════════════
// 其它踩过的坑
// ═══════════════════════════════════════════════════════════════════════
// 1. QQ 跑在 chroot 里属于真 root，本插件在 proot 内是 uid 10368，读不到它们的
//    /proc/<pid>/cmdline —— 扫 /proc 数进程只会得 0。状态来源是 chroot 内写的
//    state.json 心跳，不是 /proc。
// 2. 探测一律用纯 Node（net.connect / readFileSync / http.request）：引擎进程的
//    PATH 与交互式 shell 不同，调 pidof/wc/python 会静默失败。
// 3. 窗口被 windowunmap 隐藏后，xdotool 点击会落到空处，必须先 map 再点。
// 4. Xvfb 没窗口管理器，windowminimize 是空操作，要用 unmap/map。
// 5. { refresh: true } 只重取视图不重取数据，真正刷新靠定时 emit + patch。
import { existsSync, readFileSync, readdirSync, unlinkSync } from 'node:fs'
import { connect } from 'node:net'
import { request } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

// ───────────────────────── 常量 ─────────────────────────

const START = '/root/qqbot/start-qq.sh'
const STOP = '/root/qqbot/stop-qq.sh'
const ENSURE_VNC = '/root/qqbot/ensure-vnc.sh'
const STATE = '/root/qqbot/logs/state.json'
const QQ_LOG = '/root/qqbot/logs/qq.log'
const SL_LOG = '/root/qqbot/logs/snowluma.log'
const SHOT = '/tmp/qq-panel-shot.png'

const WEBUI_URL = 'http://127.0.0.1:5099'
const NOVNC_URL = 'http://127.0.0.1:6081/vnc.html'
const WEBUI_PORT = 5099
const ONEBOT_HTTP = 3000
const ONEBOT_WS = 3001
const NOVNC_PORT = 6081

// ───────────────────────── 凭据（不进仓库）─────────────────────────
// 本仓库源码里不含任何账号密码。凭据放 /root/qqbot/secrets.json：
//   { "webuiUser": "admin", "webuiPassword": "…", "qqPassword": "…" }
// 优先级：secrets.json → 环境变量 → 空。
// 读不到的后果是「相关功能降级」，面板本身照常显示 —— 不能抛异常，
// 否则动作处理器超 3 秒会被判违规（limits.handlerTimeoutMs）。
const SECRETS_FILE = process.env.QQ_CHAIN_SECRETS || '/root/qqbot/secrets.json'

function loadSecrets() {
  let d = {}
  try {
    d = JSON.parse(readFileSync(SECRETS_FILE, 'utf8')) || {}
  } catch {
    d = {}
  }
  return {
    webuiUser: d.webuiUser || process.env.SL_WEBUI_USER || 'admin',
    webuiPass: d.webuiPassword || process.env.SL_WEBUI_PASS || '',
    qqPass: d.qqPassword || process.env.QQ_PASSWORD || '',
  }
}

// 引擎可能给残缺 PATH，跑外部命令时显式补全
const PATH_ENV = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

// 心跳超过这个秒数没更新就当作已停
const HEARTBEAT_STALE_SEC = 40

// 登录按钮 / 密码框等在 QQ 窗口内的相对位置（按 960x640 主窗口量得）
const POS = {
  accountCard: { rx: 0.5, ry: 0.42 },
  agree: { rx: 368 / 960, ry: 566 / 640 },
  password: { rx: 500 / 960, ry: 421 / 640 },
  loginBtn: { rx: 477 / 960, ry: 452 / 640 },
}

export const name = 'local-qq-chain'

const isZh = (locale) => !String(locale ?? '').startsWith('en')

function run(cmd, args, timeout = 20000) {
  return promisify(execFile)(cmd, args, {
    timeout,
    cwd: '/',
    env: { ...process.env, PATH: PATH_ENV, DISPLAY: ':99' },
  })
}

// ───────────────────────── 状态读取 ─────────────────────────

/**
 * chroot 内写的心跳。
 * QQ 是真 root 进程，proot 侧读不到它的 cmdline，这是唯一可靠的状态源。
 * @returns {{at:number,pids:string,uin:string,hooked:number,online:number}|null}
 */
function heartbeat() {
  try {
    if (!existsSync(STATE)) return null
    const d = JSON.parse(readFileSync(STATE, 'utf8'))
    if (!d || typeof d.at !== 'number') return null
    if (Date.now() / 1000 - d.at > HEARTBEAT_STALE_SEC) return null
    return d
  } catch {
    return null
  }
}

/** QQ 主进程数。以心跳为准；心跳缺失时退回扫 /proc（兼容非 chroot 形态）。 */
function qqCount() {
  const hb = heartbeat()
  if (hb) return String(hb.pids || '').split(',').filter(Boolean).length
  let n = 0
  let entries = []
  try {
    entries = readdirSync('/proc')
  } catch {
    return 0
  }
  for (const pid of entries) {
    if (!/^[0-9]+$/.test(pid)) continue
    try {
      const argv0 = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0]
      if (/^(\.\/qq|.*\/QQ\/qq)$/.test(argv0)) n += 1
    } catch {}
  }
  return n
}

/**
 * 等心跳出现（启动脚本刚跑完时，chroot 内可能还没写第一份 state.json）。
 * 不轮询的话会误报「脚本跑完但没进程」，而服务其实已经起来了。
 */
async function waitHeartbeat(maxMs = 15000, stepMs = 500) {
  const deadline = Date.now() + maxMs
  while (Date.now() < deadline) {
    if (qqCount() > 0) return true
    await new Promise((r) => setTimeout(r, stepMs))
  }
  return qqCount() > 0
}

/** 探端口。用 net.connect 而不是 exec nc —— 引擎里未必有 nc，且更快。 */
function portOpen(port, host = '127.0.0.1', timeout = 1200) {
  return new Promise((resolve) => {
    const sock = connect({ port, host })
    const done = (ok) => {
      sock.destroy()
      resolve(ok)
    }
    sock.setTimeout(timeout)
    sock.once('connect', () => done(true))
    sock.once('timeout', () => done(false))
    sock.once('error', () => done(false))
  })
}

/** 向 SnowLuma WebUI 发 JSON 请求。失败一律 resolve(null)，调用方判空。 */
function webuiJson(path, { method = 'GET', body, token } = {}) {
  return new Promise((resolve) => {
    const payload = body ? JSON.stringify(body) : null
    const headers = { 'Content-Type': 'application/json' }
    if (token) headers.Authorization = `Bearer ${token}`
    if (payload) headers['Content-Length'] = Buffer.byteLength(payload)
    const req = request(
      { host: '127.0.0.1', port: WEBUI_PORT, path, method, headers, timeout: 5000 },
      (res) => {
        let raw = ''
        res.setEncoding('utf8')
        res.on('data', (c) => {
          raw += c
        })
        res.on('end', () => {
          try {
            resolve(JSON.parse(raw))
          } catch {
            resolve(null)
          }
        })
      },
    )
    req.on('error', () => resolve(null))
    req.on('timeout', () => {
      req.destroy()
      resolve(null)
    })
    if (payload) req.write(payload)
    req.end()
  })
}

/** 问 SnowLuma 要登录态。返回 {kind:'online'|'offline'|'none'|'unknown', uin?} */
async function accountState() {
  const s = loadSecrets()
  if (!s.webuiPass) return { kind: 'unknown', reason: 'no-secret' }
  const login = await webuiJson('/api/login', {
    method: 'POST',
    body: { username: s.webuiUser, password: s.webuiPass },
  })
  const token = login && login.token
  if (!token) return { kind: 'unknown' }
  const procs = await webuiJson('/api/processes', { token })
  const rows = (procs && procs.list) || []
  if (rows.length === 0) return { kind: 'none' }
  const p = rows[0]
  return p.loggedIn ? { kind: 'online', uin: String(p.uin) } : { kind: 'offline' }
}

function tail(path, lines = 12) {
  try {
    if (!existsSync(path)) return []
    const all = readFileSync(path, 'utf8').split('\n').filter((x) => x.trim() !== '')
    return all.slice(-lines)
  } catch {
    return []
  }
}

function envReady() {
  return existsSync(START) && existsSync(STOP)
}

/** 跑一个 shell 脚本。只跑一次 —— 之前误写成先按可执行文件跑、再用 bash 跑，
 *  等于启动两遍 QQ（第二遍会撞单实例锁）。统一用 bash 跑。 */
async function runScript(path, timeout) {
  try {
    await promisify(execFile)('/bin/bash', [path], {
      timeout,
      cwd: '/',
      env: { ...process.env, PATH: PATH_ENV, DISPLAY: ':99' },
    })
    return true
  } catch {
    return false
  }
}

// ───────────────────────── 窗口与鼠标 ─────────────────────────

/** 找 QQ 主窗口（面积最大的那个，跳过 1x1 探针窗口）。 */
async function qqWindowId() {
  try {
    const { stdout } = await run('/usr/bin/xdotool', ['search', '--name', '^QQ$'], 8000)
    let best = null
    let bestArea = 0
    for (const id of String(stdout).trim().split('\n').filter(Boolean)) {
      try {
        const g = await run('/usr/bin/xdotool', ['getwindowgeometry', id], 5000)
        const m = /Geometry: (\d+)x(\d+)/.exec(String(g.stdout))
        if (!m) continue
        const area = Number(m[1]) * Number(m[2])
        if (area > bestArea) {
          bestArea = area
          best = id
        }
      } catch {}
    }
    return bestArea > 10000 ? best : null
  } catch {
    return null
  }
}

/** 窗口的屏幕位置与尺寸。窗口挪过位置也能算对，不依赖硬编码屏幕坐标。 */
async function windowBox(id) {
  try {
    const g = await run('/usr/bin/xdotool', ['getwindowgeometry', id], 6000)
    const out = String(g.stdout)
    const pos = /Position: (-?\d+),(-?\d+)/.exec(out)
    const geo = /Geometry: (\d+)x(\d+)/.exec(out)
    if (!pos || !geo) return null
    return { x: Number(pos[1]), y: Number(pos[2]), w: Number(geo[1]), h: Number(geo[2]) }
  } catch {
    return null
  }
}

async function isWindowVisible(id) {
  try {
    const { stdout } = await run('/usr/bin/xdotool', ['search', '--onlyvisible', '--name', '^QQ$'], 6000)
    return String(stdout).trim().split('\n').includes(String(id))
  } catch {
    return false
  }
}

async function setWindowHidden(hide) {
  const id = await qqWindowId()
  if (!id) return false
  try {
    await run('/usr/bin/xdotool', [hide ? 'windowunmap' : 'windowmap', id], 8000)
    return true
  } catch {
    return false
  }
}

/** 显示窗口 + 按需拉起 VNC（平时不跑，省渲染）。 */
async function showWindowWithVnc() {
  const ok = await setWindowHidden(false)
  if (existsSync(ENSURE_VNC)) {
    try {
      await promisify(execFile)('/bin/bash', [ENSURE_VNC], {
        timeout: 20000,
        cwd: '/',
        env: { ...process.env, PATH: PATH_ENV, DISPLAY: ':99' },
      })
    } catch {}
  }
  return ok
}

/** 在窗口内相对位置点击。 */
async function clickAt(box, pos) {
  const px = String(Math.round(box.x + box.w * pos.rx))
  const py = String(Math.round(box.y + box.h * pos.ry))
  await run('/usr/bin/xdotool', ['mousemove', px, py, 'click', '1'], 8000)
}

/**
 * 账号密码重新登录。
 *
 * 为什么不是「点一下登录按钮就行」：会话过期时 QQ 会把记住的密码一起清掉，
 * 此时停在账号卡片页、密码框是空的，只点登录没有任何反应。必须完整走一遍
 * 账号卡片 → 勾同意 → 填密码 → 点登录。
 *
 * 窗口被 unmap 后点击会落空，所以先 map、点完按原状恢复。
 */
async function clickLoginButton() {
  const s = loadSecrets()
  if (!s.qqPass) return { ok: false, reason: 'no-secret' }
  const id = await qqWindowId()
  if (!id) return { ok: false, reason: 'no-window' }
  const wasVisible = await isWindowVisible(id)
  try {
    if (!wasVisible) {
      await run('/usr/bin/xdotool', ['windowmap', id], 8000)
      await new Promise((r) => setTimeout(r, 600))
    }
    const box = await windowBox(id)
    if (!box) return { ok: false, reason: 'no-window' }

    await clickAt(box, POS.accountCard)
    await new Promise((r) => setTimeout(r, 900))
    await clickAt(box, POS.agree)
    await new Promise((r) => setTimeout(r, 300))
    await clickAt(box, POS.password)
    await new Promise((r) => setTimeout(r, 300))
    await run('/usr/bin/xdotool', ['type', '--delay', '70', s.qqPass], 12000)
    await new Promise((r) => setTimeout(r, 400))
    await clickAt(box, POS.loginBtn)
    return { ok: true }
  } catch {
    return { ok: false, reason: 'error' }
  } finally {
    if (!wasVisible) {
      try {
        await run('/usr/bin/xdotool', ['windowunmap', id], 8000)
      } catch {}
    }
  }
}

/**
 * 截 QQ 主窗口 → data URI。
 * width 默认 240：只用于「登录页还是主界面」这类粗判断，不需要清晰度。
 * 窗口必须 mapped 才能截图，截完恢复原状。
 */
async function captureShot(width = 240) {
  const id = await qqWindowId()
  if (!id) return null
  const wasVisible = await isWindowVisible(id)
  try {
    if (!wasVisible) {
      await run('/usr/bin/xdotool', ['windowmap', id], 8000)
      await new Promise((r) => setTimeout(r, 700))
    }
    await run('/usr/bin/import', ['-window', id, SHOT], 15000)
    if (!existsSync(SHOT)) return null
    const small = '/tmp/qq-shot-small.png'
    await run('/usr/bin/convert', [SHOT, '-resize', `${width}x`, '-colors', '64', '-strip', small], 15000)
    if (!existsSync(small)) return null
    const b64 = readFileSync(small).toString('base64')
    if (b64.length > 64000) return null
    return `data:image/png;base64,${b64}`
  } catch {
    return null
  } finally {
    if (existsSync(SHOT)) {
      try {
        unlinkSync(SHOT)
      } catch {}
    }
    if (!wasVisible) {
      try {
        await run('/usr/bin/xdotool', ['windowunmap', id], 8000)
      } catch {}
    }
  }
}

// ───────────────────────── 状态汇总 ─────────────────────────

/** 采集一次完整状态。data 与「刷新」共用，首次 emit 必须在 1 秒内。 */
async function collectStatus(zh) {
  const hb = heartbeat()
  const qq = qqCount()
  const [webui, onebot, ws, vnc] = await Promise.all([
    portOpen(WEBUI_PORT),
    portOpen(ONEBOT_HTTP),
    portOpen(ONEBOT_WS),
    portOpen(NOVNC_PORT),
  ])

  let login = '—'
  let advice = ''

  if (qq === 0) {
    login = zh ? '未运行' : 'not running'
    advice = zh
      ? '点「启动」拉起整条通道（chroot 模式约 15 秒，登录会自动完成）。'
      : 'Tap Start; chroot mode ~15s, login is automatic.'
  } else if (!hb) {
    login = zh ? '刚启动' : 'starting'
    advice = zh ? '进程在但心跳还没更新，等几秒再刷新。' : 'Processes exist but heartbeat is stale; wait a moment.'
  } else if (!hb.hooked) {
    login = zh ? '注入中' : 'hooking'
    advice = zh ? 'SnowLuma 正在注入 QQ，通常几秒内完成。' : 'Injecting into QQ; a few seconds.'
  } else if (!webui) {
    login = '?'
    advice = zh ? 'hook 就绪但 SnowLuma 面板没起，点「停止」再「启动」。' : 'Hooked but SnowLuma UI down; restart.'
  } else {
    const st = await accountState()
    if (st.kind === 'online' || hb.online) {
      login = st.uin || hb.uin || '—'
      advice = zh ? '一切正常，可以收 QQ 消息了。' : 'All good, QQ messages flow.'
    } else if (st.kind === 'offline') {
      login = zh ? '待登录' : 'waiting'
      advice = zh
        ? '停在登录页；脚本会自动点登录，也可点「看二维码」扫。'
        : 'On login page; auto-click runs, or use Show QR.'
    } else if (st.kind === 'none') {
      login = zh ? '未注入' : 'not hooked'
      advice = zh ? 'SnowLuma 还没挂上 QQ，点「停止」再「启动」。' : 'Not hooked yet; restart.'
    } else if (st.reason === 'no-secret') {
      login = '?'
      advice = zh
        ? '没读到 SnowLuma 口令：按 README 写 /root/qqbot/secrets.json 后点「刷新」。'
        : 'No SnowLuma password: create /root/qqbot/secrets.json per README, then Refresh.'
    } else {
      advice = zh ? '状态读取失败，点「刷新」重试。' : 'Cannot read state; try Refresh.'
    }
  }

  return {
    qq: String(qq),
    login,
    webui: webui ? (zh ? '就绪' : 'up') : (zh ? '未起' : 'down'),
    onebot: onebot && ws ? (zh ? '监听中' : 'listening') : (zh ? '未起' : 'down'),
    bridge: ws ? (zh ? '已就绪' : 'ready') : (zh ? '未就绪' : 'not ready'),
    vnc: vnc ? (zh ? '可访问' : 'open') : (zh ? '未起' : 'down'),
    advice,
  }
}

// ───────────────────────── 插件主体 ─────────────────────────

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    // ═══════════ 主面板：状态 + 起停 + 登录 + 链接 ═══════════
    ctx.dshGo.panel('qq-status', {
      view: (scope, caps) => {
        const zh = isZh(caps.locale)
        return {
          type: 'stack',
          children: [
            {
              type: 'keyValue',
              items: [
                [zh ? 'QQ 进程' : 'QQ procs', { $: 'data.qq' }],
                [zh ? '登录账号' : 'Account', { $: 'data.login' }],
                ['SnowLuma', { $: 'data.webui' }],
                ['OneBot', { $: 'data.onebot' }],
                [zh ? '接入插件' : 'Bridge', { $: 'data.bridge' }],
                [zh ? 'QQ 桌面' : 'Desktop', { $: 'data.vnc' }],
              ],
            },
            { type: 'text', text: { $: 'data.advice' }, tone: 'muted' },
            {
              type: 'actions',
              items: [
                { label: zh ? '启动' : 'Start', action: 'start', style: 'primary' },
                { label: zh ? '停止' : 'Stop', action: 'stop' },
                { label: zh ? '刷新' : 'Refresh', action: 'refresh' },
              ],
            },
            {
              type: 'actions',
              items: [
                { label: zh ? '重新登录' : 'Re-login', action: 'relogin', icon: 'account' },
                { label: zh ? '显示窗口' : 'Show window', action: 'show' },
              ],
            },
            {
              type: 'actions',
              items: [
                { label: zh ? '复制后台' : 'Copy URL', action: 'copy-webui', icon: 'copy' },
                { label: zh ? '复制桌面' : 'Copy VNC', action: 'copy-novnc', icon: 'copy' },
              ],
            },
          ],
        }
      },
      data: async (scope, emit, caps) => {
        const zh = isZh(caps.locale)
        emit(await collectStatus(zh))
        // 面板开着每 5 秒自刷；只读文件+探端口，不截图，开销很小
        const timer = setInterval(() => {
          void collectStatus(zh).then(emit).catch(() => {})
        }, 5000)
        return () => clearInterval(timer)
      },
      actions: {
        // 启动要 15 秒，远超 handler 的 3 秒上限 → 必须 pending 否则判违规
        start: (scope, event) => {
          const zh = isZh(event.locale)
          if (!envReady()) return { toast: zh ? '启动脚本缺失' : 'Scripts missing' }
          if (qqCount() > 0) return { toast: zh ? '已经在跑了' : 'Already running', refresh: true }
          return {
            pending: { label: zh ? '正在启动' : 'Starting', timeoutMs: 50000 },
            result: async () => {
              const ok = await runScript(START, 200000)
              // 脚本返回时心跳可能还没落盘，等一会儿再数，否则会误报「没进程」
              await waitHeartbeat(15000)
              const n = qqCount()
              if (n > 0) await setWindowHidden(true)
              // 进程数与端口都要看：心跳可能延迟，但端口是硬证据
              const up = (await portOpen(ONEBOT_WS)) || (await portOpen(WEBUI_PORT))
              return {
                toast: n > 0
                  ? (zh ? `已启动 · ${n} 进程` : `Started · ${n}`)
                  : up
                    ? (zh ? '已启动（心跳延迟）' : 'Started (heartbeat lagging)')
                    : ok
                      ? (zh ? '脚本跑了但服务没起，看日志' : 'Script done, service down')
                      : (zh ? '启动失败，看日志' : 'Start failed'),
                refresh: true,
              }
            },
          }
        },
        stop: (scope, event) => {
          const zh = isZh(event.locale)
          if (!envReady()) return { toast: zh ? '启动脚本缺失' : 'Scripts missing' }
          if (qqCount() === 0) return { toast: zh ? '本来就没开' : 'Already stopped', refresh: true }
          return {
            pending: { label: zh ? '正在停止' : 'Stopping', timeoutMs: 50000 },
            result: async () => {
              await runScript(STOP, 120000)
              const n = qqCount()
              return {
                toast: n === 0 ? (zh ? '已停干净' : 'Stopped') : zh ? `还剩 ${n} 个` : `${n} remain`,
                refresh: true,
              }
            },
          }
        },
        refresh: (scope, event) => {
          const zh = isZh(event.locale)
          return {
            pending: { label: zh ? '正在刷新' : 'Refreshing', timeoutMs: 10000 },
            result: async () => ({ toast: zh ? '已刷新' : 'Refreshed', patch: await collectStatus(zh) }),
          }
        },
        // 填密码要多步交互带 sleep，超 3 秒 → pending
        relogin: (scope, event) => {
          const zh = isZh(event.locale)
          if (qqCount() === 0) return { toast: zh ? 'QQ 没在跑，先启动' : 'QQ not running; start first' }
          const hb = heartbeat()
          if (!hb || !hb.hooked) return { toast: zh ? '还没挂上 QQ，等几秒' : 'Not hooked yet; wait' }
          if (hb.online) return { toast: zh ? '已经是登录状态' : 'Already logged in', refresh: true }
          if (!loadSecrets().qqPass) {
            return {
              toast: zh ? '未配置密码，见 README 的 secrets.json' : 'No password configured; see README',
            }
          }
          return {
            pending: { label: zh ? '正在登录' : 'Logging in', timeoutMs: 50000 },
            result: async () => {
              const r = await clickLoginButton()
              if (r.ok) {
                return { toast: zh ? '已点登录，等几秒' : 'Login tapped; wait a moment', refresh: true }
              }
              const why = r.reason === 'no-secret'
                ? zh
                  ? '未配置密码，见 README 的 secrets.json'
                  : 'No password configured; see README secrets.json'
                : zh
                  ? '点登录失败，去桌面手动点'
                  : 'Tap failed; use desktop'
              return { toast: why, refresh: true }
            },
          }
        },
        show: (scope, event) => {
          const zh = isZh(event.locale)
          return {
            pending: { label: zh ? '正在显示' : 'Showing', timeoutMs: 20000 },
            result: async () => {
              const ok = await showWindowWithVnc()
              return {
                toast: ok
                  ? zh
                    ? '窗口已显示，桌面已拉起'
                    : 'Window shown; desktop up'
                  : zh
                    ? '找不到 QQ 窗口'
                    : 'Window not found',
                refresh: true,
              }
            },
          }
        },
        'copy-webui': (scope, event) => ({
          copy: WEBUI_URL,
          toast: isZh(event.locale) ? 'SnowLuma 后台地址已复制' : 'WebUI URL copied',
        }),
        'copy-novnc': (scope, event) => ({
          copy: NOVNC_URL,
          toast: isZh(event.locale) ? 'QQ 桌面地址已复制' : 'Desktop URL copied',
        }),
      },
    })

    // ═══════════ 二维码兜底面板 ═══════════
    // 正常登录走账号密码；这个面板只在密码失效或换号时用。
    // 平时不截图，只在打开面板时截一次（480px，能扫）。
    ctx.dshGo.panel('qq-qr', {
      view: (scope, caps) => {
        const zh = isZh(caps.locale)
        return {
          type: 'stack',
          children: [
            {
              type: 'text',
              text: zh
                ? '兜底用：密码登不上时扫这个码。平时用上一页「重新登录」就够。'
                : 'Fallback: scan this if the password fails.',
              tone: 'muted',
            },
            { type: 'image', src: { $: 'data.src' }, aspect: 1.5 },
            { type: 'text', text: { $: 'data.at' }, tone: 'muted' },
            {
              type: 'actions',
              items: [
                { label: zh ? '刷新二维码' : 'Refresh QR', action: 'shot', style: 'primary', icon: 'refresh' },
                { label: zh ? '显示窗口' : 'Show window', action: 'show' },
              ],
            },
          ],
        }
      },
      // 首次 emit 必须在 1 秒内，但截图要 1~2 秒 → 先发占位，后台截完再补
      data: async (scope, emit, caps) => {
        const zh = isZh(caps.locale)
        let alive = true
        emit({
          src: '',
          at: qqCount() > 0 ? (zh ? '正在截图…' : 'Capturing…') : zh ? 'QQ 没在运行' : 'QQ not running',
        })
        if (qqCount() > 0) {
          void (async () => {
            const uri = await captureShot(480)
            if (!alive || !uri) return
            emit({
              src: uri,
              at: zh ? `更新于 ${new Date().toLocaleTimeString()}` : `Updated ${new Date().toLocaleTimeString()}`,
            })
          })()
        }
        return () => {
          alive = false
        }
      },
      actions: {
        shot: (scope, event) => {
          const zh = isZh(event.locale)
          return {
            pending: { label: zh ? '正在截图' : 'Capturing', timeoutMs: 20000 },
            result: async () => {
              const uri = await captureShot(480)
              if (!uri) return { toast: zh ? '截不到，先确认 QQ 在跑' : 'Capture failed' }
              return { toast: zh ? '二维码已更新' : 'QR updated', refresh: true }
            },
          }
        },
        show: (scope, event) => {
          const zh = isZh(event.locale)
          return {
            pending: { label: zh ? '正在显示' : 'Showing', timeoutMs: 20000 },
            result: async () => {
              const ok = await showWindowWithVnc()
              return {
                toast: ok ? (zh ? '窗口已显示' : 'Window shown') : zh ? '找不到窗口' : 'Not found',
                refresh: true,
              }
            },
          }
        },
      },
    })

    // ═══════════ 日志面板 ═══════════
    ctx.dshGo.panel('qq-log', {
      view: (scope, caps) => {
        const zh = isZh(caps.locale)
        return {
          type: 'stack',
          children: [
            { type: 'text', text: zh ? '通道日志（最近）' : 'Chain log (recent)', tone: 'muted' },
            { type: 'list', items: { $: 'data.lines' } },
            {
              type: 'actions',
              items: [
                { label: zh ? '重启' : 'Restart', action: 'restart', style: 'primary' },
                { label: zh ? '刷新' : 'Refresh', action: 'refresh', icon: 'refresh' },
              ],
            },
          ],
        }
      },
      data: async (scope, emit) => {
        emit({ lines: logLines() })
        return () => {}
      },
      actions: {
        // stop+start 合计 30 秒以上 → pending
        restart: (scope, event) => {
          const zh = isZh(event.locale)
          if (!envReady()) return { toast: zh ? '启动脚本缺失' : 'Scripts missing' }
          return {
            pending: { label: zh ? '正在重启' : 'Restarting', timeoutMs: 60000 },
            result: async () => {
              await runScript(STOP, 120000)
              await runScript(START, 200000)
              await waitHeartbeat(15000)
              const n = qqCount()
              if (n > 0) await setWindowHidden(true)
              return {
                toast: n > 0 ? (zh ? `重启完成 · ${n} 进程` : `Restarted · ${n}`) : zh ? '重启失败' : 'Restart failed',
                refresh: true,
              }
            },
          }
        },
        refresh: (scope, event) => ({
          toast: isZh(event.locale) ? '已刷新' : 'Refreshed',
          refresh: true,
          patch: { lines: logLines() },
        }),
      },
    })
  })
}

/** 取两处日志尾部拼成列表项（单行截断到 60 字，避免超 viewBytes）。 */
function logLines() {
  const rows = [...tail(SL_LOG, 8), ...tail(QQ_LOG, 8)]
  return rows.slice(-14).map((line) => ({
    title: line.length > 60 ? `${line.slice(0, 60)}…` : line,
  }))
}
