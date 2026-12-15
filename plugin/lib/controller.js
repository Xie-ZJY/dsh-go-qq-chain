// QQ + SnowLuma 通道控制器。
//
// 进程拓扑：
//   proot（dsh-go 引擎）：Xvfb :99、x11vnc、websockify、本插件
//   真 root + chroot（/data/local/tmp/qqroot）：QQ（有头）+ SnowLuma
//
// 状态来源（按可靠性排序）：
//   1. chroot 内 qq-inner.sh 每 10 秒写的心跳 logs/state.json（QQ 是 root 进程，proot 读不到 cmdline）
//   2. 端口探测：SnowLuma WebUI 5099、OneBot HTTP 3000、OneBot WS 3001、noVNC 6081
//   3. SnowLuma WebUI API（登录后的 /api/processes、/api/connections）
//
// 所有外部调用都有超时；任何异常只影响一个状态字段，绝不抛到动作处理器外。
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { request } from 'node:http'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { cleanLine, clip, tailLines } from './text.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const PATHS = {
  qqbot: () => process.env.QQBOT_DIR || '/root/qqbot',
  androidDir: () => process.env.QQ_ANDROID_DIR || '/sdcard/Download/DSH-Go',
  snowluma: () => process.env.SNOWLUMA_DIR || '/root/snowluma',
  qqHome: () => process.env.QQ_HOME || '/opt/QQ',
}

const STATE_STALE_MS = 40_000
const PORT_TIMEOUT_MS = 700
const DEFAULT_WEBUI_PORT = 5099
const DEFAULT_ONEBOT_HTTP = 3000
const DEFAULT_ONEBOT_WS = 3001
const DEFAULT_NOVNC_PORT = 6081

const C = Object.freeze({
  zh: {
    alreadyRunning: '已经在跑了',
    notRunning: '本来就没开',
    scriptsMissing: '脚本缺失，见 README',
    busy: '操作进行中，请稍候',
    startFailed: '启动失败，看日志',
    startTimeout: '启动超时，看日志',
    stopFailed: '停止失败，看日志',
    stopTimeout: '停止超时，看日志',
    stopIncomplete: '还有进程没退出',
    notHooked: '还没挂上 QQ，等几秒',
    needPassword: '未配置 QQ 密码',
    noWindow: '找不到 QQ 窗口',
    captureFailed: '截不到 QQ 窗口',
    qrUpdated: '已重新截图',
    loginTapped: '已点登录，等几秒',
    windowShown: '窗口已显示',
    windowHidden: '窗口已隐藏',
    webuiCopied: 'SnowLuma 后台地址已复制',
    novncCopied: 'QQ 桌面地址已复制',
    refreshed: '已刷新',
    diagCopied: '诊断信息已复制',
    savedQr: '二维码已存到 Download/DSH-Go',
    noQr: '现在没有可保存的二维码',
    failed: '操作失败，看日志',
  },
  en: {
    alreadyRunning: 'Already running',
    notRunning: 'Already stopped',
    scriptsMissing: 'Scripts missing; see README',
    busy: 'Busy; try again shortly',
    startFailed: 'Start failed; see logs',
    startTimeout: 'Start timed out; see logs',
    stopFailed: 'Stop failed; see logs',
    stopTimeout: 'Stop timed out; see logs',
    stopIncomplete: 'Some processes remain',
    notHooked: 'QQ not hooked yet; wait a moment',
    needPassword: 'No QQ password configured',
    noWindow: 'QQ window not found',
    captureFailed: 'Cannot capture QQ window',
    qrUpdated: 'Screenshot refreshed',
    loginTapped: 'Login tapped; wait a moment',
    windowShown: 'Window shown',
    windowHidden: 'Window hidden',
    webuiCopied: 'WebUI URL copied',
    novncCopied: 'Desktop URL copied',
    refreshed: 'Refreshed',
    diagCopied: 'Diagnostics copied',
    savedQr: 'QR saved to Download/DSH-Go',
    noQr: 'No QR to save right now',
    failed: 'Operation failed; see logs',
  },
})

export function opError(code, detail = '') {
  const error = new Error(detail || code)
  error.code = code
  if (detail) error.detail = String(detail)
  return error
}

function portOpen(port, host = '127.0.0.1', timeout = PORT_TIMEOUT_MS) {
  return new Promise((resolvePromise) => {
    let settled = false
    const sock = connect({ port, host })
    const done = (ok) => {
      if (settled) return
      settled = true
      sock.destroy()
      resolvePromise(ok)
    }
    sock.setTimeout(timeout)
    sock.once('connect', () => done(true))
    sock.once('timeout', () => done(false))
    sock.once('error', () => done(false))
  })
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

export function loadSecrets() {
  const file = process.env.QQ_CHAIN_SECRETS || join(PATHS.qqbot(), 'secrets.json')
  const data = readJson(file) || {}
  return {
    webuiUser: data.webuiUser || process.env.SL_WEBUI_USER || 'admin',
    webuiPass: data.webuiPassword || process.env.SL_WEBUI_PASS || '',
    qqPass: data.qqPassword || process.env.QQ_PASSWORD || '',
  }
}

export class QqChainController {
  constructor(opts = {}) {
    this._opts = opts
    this._clock = opts.now ?? (() => Date.now())
    this._env = opts.env ?? process.env
    this._path = (name, fallback) => opts.paths?.[name] ?? fallback()
    this._qqbot = () => this._path('qqbot', PATHS.qqbot)
    this._androidDir = () => this._path('androidDir', PATHS.androidDir)
    this._snowluma = () => this._path('snowluma', PATHS.snowluma)
    this._qqHome = () => this._path('qqHome', PATHS.qqHome)
    this._run = opts.run ?? this._defaultRun.bind(this)
    this._http = opts.http ?? this._defaultHttp.bind(this)
    this._portOpen = opts.portOpen ?? portOpen
    this._secrets = opts.secrets ?? loadSecrets
    this._downloadDir = opts.downloadDir ?? '/sdcard/Download/DSH-Go'
    this._pollMs = opts.pollMs ?? 250
    this._startWaitMs = opts.startWaitMs ?? 20_000
    this._stopWaitMs = opts.stopWaitMs ?? 60_000
    this._heartbeatWaitMs = opts.heartbeatWaitMs ?? 15_000
    this._startTimeoutMs = opts.startTimeoutMs ?? 50_000
    this._stopTimeoutMs = opts.stopTimeoutMs ?? 45_000
    this._stateStaleMs = opts.stateStaleMs ?? STATE_STALE_MS
    this._webuiPort = opts.webuiPort ?? DEFAULT_WEBUI_PORT
    this._onebotHttpPort = opts.onebotHttpPort ?? DEFAULT_ONEBOT_HTTP
    this._onebotWsPort = opts.onebotWsPort ?? DEFAULT_ONEBOT_WS
    this._novncPort = opts.novncPort ?? DEFAULT_NOVNC_PORT
    this._busy = false
    this._phase = null
    this._error = null
    this._probeCache = null
    this._probeAt = 0
    this._probeTtlMs = opts.probeTtlMs ?? 800
    this._probing = null
    // SnowLuma WebUI 有登录失败锁定（5 次 / 15 分钟），不能在每次探测时重试登录。
    this._auth = { token: null, at: 0, failKind: null, failUntil: 0 }
    this._lastHeartbeat = null
    this._lastState = null
  }

  // ───────────────────────────── 基础命令 ─────────────────────────────

  _defaultRun(cmd, args, timeout = 20_000) {
    return new Promise((resolve, reject) => {
      execFile(cmd, args, {
        timeout,
        cwd: '/',
        maxBuffer: 256 * 1024,
        env: { ...this._env, PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', DISPLAY: ':99' },
      }, (error, stdout, stderr) => {
        if (error) {
          error.stdout = stdout
          error.stderr = stderr
          reject(error)
          return
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      })
    })
  }

  _defaultHttp(path, { method = 'GET', body, token } = {}) {
    return new Promise((resolve) => {
      const payload = body === undefined ? null : JSON.stringify(body)
      const headers = { Accept: 'application/json' }
      if (payload !== null) headers['Content-Type'] = 'application/json'
      if (token) headers.Authorization = `Bearer ${token}`
      if (payload !== null) headers['Content-Length'] = Buffer.byteLength(payload)
      let settled = false
      const done = (value) => {
        if (settled) return
        settled = true
        resolve(value)
      }
      const req = request(
        { host: '127.0.0.1', port: this._webuiPort, path, method, headers, timeout: 4000 },
        (res) => {
          let raw = ''
          res.setEncoding('utf8')
          res.on('data', (chunk) => {
            if (raw.length < 256 * 1024) raw += chunk
          })
          res.on('end', () => {
            let data = null
            try {
              data = raw ? JSON.parse(raw) : null
            } catch {
              data = null
            }
            done({ status: res.statusCode ?? 0, data })
          })
        },
      )
      req.on('error', () => done(null))
      req.on('timeout', () => {
        req.destroy()
        done(null)
      })
      if (payload !== null) req.write(payload)
      req.end()
    })
  }

  _scriptsReady() {
    const qqbot = this._qqbot()
    return existsSync(join(qqbot, 'start-qq.sh')) && existsSync(join(qqbot, 'stop-qq.sh'))
  }

  _paths() {
    const qqbot = this._qqbot()
    return {
      qqbot,
      start: join(qqbot, 'start-qq.sh'),
      stop: join(qqbot, 'stop-qq.sh'),
      ensureVnc: join(qqbot, 'ensure-vnc.sh'),
      logs: join(qqbot, 'logs'),
      state: join(qqbot, 'logs', 'state.json'),
      qqLog: join(qqbot, 'logs', 'qq.log'),
      slLog: join(qqbot, 'logs', 'snowluma.log'),
      runLog: join(qqbot, 'logs', 'qq-run.log'),
      shot: '/tmp/qq-panel-shot.png',
    }
  }

  // ───────────────────────────── 状态读取 ─────────────────────────────

  /** 心跳：chroot 内 qq-inner.sh 写入；超过 40 秒未更新视为不存在。 */
  heartbeat() {
    const p = this._paths()
    const data = readJson(p.state)
    if (!data || typeof data.at !== 'number') return null
    const age = this._clock() - data.at * 1000
    if (age > this._stateStaleMs) return null
    return {
      at: data.at,
      pids: String(data.pids || '').split(',').filter(Boolean),
      uin: data.uin ? String(data.uin) : '',
      hooked: Boolean(data.hooked),
      online: Boolean(data.online),
    }
  }

  async _webuiAuth() {
    const s = this._secrets()
    if (!s.webuiPass) return { kind: 'no-secret' }
    const now = this._clock()
    if (this._auth.token) return { kind: 'ok', token: this._auth.token }
    if (this._auth.failUntil > now) return { kind: this._auth.failKind }
    const login = await this._http('/api/login', {
      method: 'POST',
      body: { username: s.webuiUser, password: s.webuiPass },
    })
    if (!login) return { kind: 'unreachable' }
    const fail = (kind, ttlMs) => {
      this._auth.failKind = kind
      this._auth.failUntil = now + ttlMs
      return { kind }
    }
    if (login.status === 429) return fail('rate-limited', 15 * 60_000)
    if (login.data?.needsTotp) return fail('needs-totp', 10 * 60_000)
    if (!login.data?.success || !login.data?.token) {
      return fail(login.status === 401 ? 'bad-password' : 'login-failed', 60_000)
    }
    if (login.data.mustChangePassword) return fail('must-change-password', 60_000)
    this._auth.token = login.data.token
    this._auth.at = now
    this._auth.failKind = null
    this._auth.failUntil = 0
    return { kind: 'ok', token: login.data.token }
  }

  _invalidateToken() {
    this._auth.token = null
    this._auth.at = 0
  }

  /** 登录后的 GET；401 时清掉缓存 token 再重试一次。 */
  async _authedGet(path) {
    const auth = await this._webuiAuth()
    if (auth.kind !== 'ok') return { auth, res: null }
    let res = await this._http(path, { token: auth.token })
    if (res?.status === 401) {
      this._invalidateToken()
      const retry = await this._webuiAuth()
      if (retry.kind !== 'ok') return { auth: retry, res: null }
      res = await this._http(path, { token: retry.token })
    }
    return { auth: { kind: 'ok', token: auth.token }, res }
  }

  async _snowlumaState(webuiUp) {
    if (!webuiUp) return { kind: 'down' }
    const procsProbe = await this._authedGet('/api/processes')
    if (procsProbe.auth.kind !== 'ok') return procsProbe.auth
    const procs = procsProbe.res
    if (!procs || !Array.isArray(procs.data?.list)) return { kind: 'api-error' }
    const rows = procs.data.list
    const conns = (await this._authedGet('/api/connections')).res
    const connections = Array.isArray(conns?.data?.list) ? conns.data.list : []
    const qqList = (await this._authedGet('/api/qq-list')).res
    const accounts = Array.isArray(qqList?.data?.list) ? qqList.data.list : []
    if (rows.length === 0) return { kind: 'none', connections, accounts }
    const logged = rows.find((row) => row.loggedIn && row.uin) || rows.find((row) => row.loggedIn) || null
    const injected = rows.some((row) => row.injected || row.connected)
    if (logged) {
      return {
        kind: 'online',
        uin: logged.uin ? String(logged.uin) : (accounts[0]?.uin ? String(accounts[0].uin) : ''),
        nickname: logged.account?.nickname || accounts[0]?.nickname || '',
        connections,
        accounts,
        procs: rows,
      }
    }
    if (injected) return { kind: 'offline', connections, accounts, procs: rows }
    return { kind: 'not-injected', connections, accounts, procs: rows }
  }

  // ───────────────────────────── 探测 ─────────────────────────────

  async probe() {
    if (this._probeCache && this._clock() - this._probeAt < this._probeTtlMs) return this._probeCache
    if (this._probing) return this._probing
    this._probing = this._probeOnce().finally(() => {
      this._probing = null
    })
    return this._probing
  }

  async _probeOnce() {
    const hb = this.heartbeat()
    const ports = await Promise.all([
      this._portOpen(this._webuiPort),
      this._portOpen(this._onebotHttpPort),
      this._portOpen(this._onebotWsPort),
      this._portOpen(this._novncPort),
    ])
    const webui = ports[0]
    const onebotHttp = ports[1]
    const onebotWs = ports[2]
    const novnc = ports[3]
    const snowluma = await this._snowlumaState(webui)
    const result = {
      hb,
      ports: { webui, onebotHttp, onebotWs, novnc },
      snowluma,
      qqCount: hb ? hb.pids.length : 0,
    }
    this._probeCache = result
    this._probeAt = this._clock()
    this._lastHeartbeat = hb
    return result
  }

  // ───────────────────────────── 启动 / 停止 ─────────────────────────────

  get busy() {
    return this._busy
  }

  _precheckStart() {
    if (!this._scriptsReady()) return 'scripts-missing'
    const hb = this.heartbeat()
    if (hb && hb.pids.length > 0) return 'already-running'
    return null
  }

  start() {
    return this._runOp('starting', () => this._startInternal())
  }

  stop() {
    return this._runOp('stopping', () => this._stopInternal())
  }

  restart() {
    return this._runOp('restarting', async () => {
      // 重启的整体时限要落在 App 的 pending 上限（60 秒）内。
      await this._stopInternal(22_000)
      return this._startInternal(30_000)
    })
  }

  async _runOp(phase, fn) {
    if (this._busy) throw opError('busy')
    this._busy = true
    this._phase = phase
    try {
      return await fn()
    } finally {
      this._busy = false
      this._phase = null
      this._probeCache = null
      this._probeAt = 0
    }
  }

  async _waitFor(fn, timeoutMs, label) {
    const deadline = this._clock() + timeoutMs
    while (this._clock() < deadline) {
      try {
        if (await fn()) return true
      } catch {
        /* 继续等 */
      }
      await sleep(this._pollMs)
    }
    return false
  }

  async _startInternal(maxMs = this._startTimeoutMs) {
    const blocker = this._precheckStart()
    if (blocker === 'scripts-missing') throw opError('scripts-missing')
    if (blocker === 'already-running') throw opError('already-running')
    this._error = null
    const p = this._paths()
    const deadline = this._clock() + Math.min(maxMs, 60_000)
    const timeout = Math.max(1000, deadline - this._clock())
    try {
      await this._run('/bin/bash', [p.start], timeout)
    } catch (error) {
      if (error?.killed || error?.signal) {
        this._error = { code: 'start-timeout' }
        throw opError('start-timeout')
      }
      const detail = cleanLine(error?.stderr || error?.message || '', 80)
      this._error = { code: 'start-failed', detail }
      throw opError('start-failed', detail)
    }
    const remaining = Math.max(0, deadline - this._clock())
    const hb = await this._waitFor(() => {
      const h = this.heartbeat()
      return Boolean(h && h.pids.length > 0)
    }, Math.min(this._startWaitMs, remaining), 'heartbeat')
    if (!hb) {
      const detail = cleanLine(tailLines(p.qqLog, 1)[0] || '', 80)
      this._error = { code: 'start-timeout', detail }
      throw opError('start-timeout', detail)
    }
    await this._hideWindowQuietly()
    return { started: true, heartbeat: this.heartbeat() }
  }

  async _stopInternal(maxMs = this._stopTimeoutMs) {
    if (!this._scriptsReady()) throw opError('scripts-missing')
    this._error = null
    const p = this._paths()
    // 即使心跳已经过期也照常执行停止脚本：脚本会清理残留进程与挂载，
    // 这是「心跳丢了但 QQ 还在」时唯一能把通道停干净的办法。
    const deadline = this._clock() + Math.min(maxMs, 60_000)
    const timeout = Math.max(1000, deadline - this._clock())
    try {
      await this._run('/bin/bash', [p.stop], timeout)
    } catch (error) {
      if (error?.killed || error?.signal) {
        this._error = { code: 'stop-incomplete' }
        throw opError('stop-incomplete')
      }
      const detail = cleanLine(error?.stderr || error?.message || '', 80)
      this._error = { code: 'stop-failed', detail }
      throw opError('stop-failed', detail)
    }
    const remaining = Math.max(0, deadline - this._clock())
    const gone = await this._waitFor(() => {
      const h = this.heartbeat()
      return !h || h.pids.length === 0
    }, Math.min(this._stopWaitMs, remaining), 'stopped')
    if (!gone) {
      this._error = { code: 'stop-incomplete' }
      throw opError('stop-incomplete')
    }
    return { stopped: true }
  }

  saveQr(uri) {
    if (!uri || !uri.startsWith('data:image/png;base64,')) throw opError('no-qr')
    try {
      mkdirSync(this._downloadDir, { recursive: true })
      const dest = join(this._downloadDir, 'qq-login.png')
      writeFileSync(dest, Buffer.from(uri.slice('data:image/png;base64,'.length), 'base64'))
      return dest
    } catch (error) {
      throw opError('save-failed', error?.message ?? String(error))
    }
  }

  // ───────────────────────────── 窗口 / 登录 ─────────────────────────────

  async _hideWindowQuietly() {
    try {
      const ids = await this._qqWindowIds()
      for (const id of ids) await this._run('/usr/bin/xdotool', ['windowunmap', id], 8000)
    } catch {
      /* 隐藏失败不影响启动结果 */
    }
  }

  async _qqWindowIds() {
    try {
      const { stdout } = await this._run('/usr/bin/xdotool', ['search', '--name', '^QQ$'], 8000)
      return String(stdout).trim().split('\n').filter(Boolean)
    } catch {
      return []
    }
  }

  async _qqWindow() {
    const ids = await this._qqWindowIds()
    let best = null
    let bestArea = 0
    for (const id of ids) {
      try {
        const { stdout } = await this._run('/usr/bin/xdotool', ['getwindowgeometry', id], 5000)
        const geo = /Geometry: (\d+)x(\d+)/.exec(stdout)
        if (!geo) continue
        const area = Number(geo[1]) * Number(geo[2])
        if (area > bestArea) {
          bestArea = area
          best = id
        }
      } catch {
        /* skip */
      }
    }
    return bestArea > 10_000 ? best : null
  }

  async _windowBox(id) {
    try {
      const { stdout } = await this._run('/usr/bin/xdotool', ['getwindowgeometry', id], 6000)
      const pos = /Position: (-?\d+),(-?\d+)/.exec(stdout)
      const geo = /Geometry: (\d+)x(\d+)/.exec(stdout)
      if (!pos || !geo) return null
      return { x: Number(pos[1]), y: Number(pos[2]), w: Number(geo[1]), h: Number(geo[2]) }
    } catch {
      return null
    }
  }

  async _isWindowVisible(id) {
    try {
      const { stdout } = await this._run('/usr/bin/xdotool', ['search', '--onlyvisible', '--name', '^QQ$'], 6000)
      return String(stdout).trim().split('\n').includes(String(id))
    } catch {
      return false
    }
  }

  async showWindow({ withVnc = true } = {}) {
    const id = await this._qqWindow()
    if (!id) return { ok: false, reason: 'no-window' }
    try {
      await this._run('/usr/bin/xdotool', ['windowmap', id], 8000)
    } catch {
      return { ok: false, reason: 'no-window' }
    }
    if (withVnc) {
      const p = this._paths()
      if (existsSync(p.ensureVnc)) {
        try {
          await this._run('/bin/bash', [p.ensureVnc], 20_000)
        } catch {
          /* VNC 起不来不影响显示窗口 */
        }
      }
    }
    return { ok: true }
  }

  async hideWindow() {
    const id = await this._qqWindow()
    if (!id) return { ok: false, reason: 'no-window' }
    try {
      await this._run('/usr/bin/xdotool', ['windowunmap', id], 8000)
      return { ok: true }
    } catch {
      return { ok: false, reason: 'no-window' }
    }
  }

  async captureShot(width = 480) {
    const id = await this._qqWindow()
    if (!id) return null
    const p = this._paths()
    const wasVisible = await this._isWindowVisible(id)
    try {
      if (!wasVisible) {
        await this._run('/usr/bin/xdotool', ['windowmap', id], 8000)
        await sleep(700)
      }
      await this._run('/usr/bin/import', ['-window', id, p.shot], 15_000)
      if (!existsSync(p.shot)) return null
      const small = '/tmp/qq-shot-small.png'
      await this._run('/usr/bin/convert', [p.shot, '-resize', `${width}x`, '-colors', '64', '-strip', small], 15_000)
      if (!existsSync(small)) return null
      // data URI 总长上限 64 KiB；base64 膨胀 4/3，原图要留余量。
      if (statSync(small).size > 46 * 1024) return null
      const b64 = readFileSync(small).toString('base64')
      if (b64.length > 65_500) return null
      return `data:image/png;base64,${b64}`
    } catch {
      return null
    } finally {
      try {
        if (existsSync(p.shot)) {
          unlinkSync(p.shot)
        }
      } catch {
        /* ignore */
      }
      if (!wasVisible) {
        try {
          await this._run('/usr/bin/xdotool', ['windowunmap', id], 8000)
        } catch {
          /* ignore */
        }
      }
    }
  }

  async clickLogin() {
    const s = this._secrets()
    if (!s.qqPass) return { ok: false, reason: 'no-secret' }
    const id = await this._qqWindow()
    if (!id) return { ok: false, reason: 'no-window' }
    const wasVisible = await this._isWindowVisible(id)
    const clickAt = async (box, rx, ry) => {
      const px = String(Math.round(box.x + box.w * rx))
      const py = String(Math.round(box.y + box.h * ry))
      await this._run('/usr/bin/xdotool', ['mousemove', px, py, 'click', '1'], 8000)
    }
    try {
      if (!wasVisible) {
        await this._run('/usr/bin/xdotool', ['windowmap', id], 8000)
        await sleep(600)
      }
      const box = await this._windowBox(id)
      if (!box) return { ok: false, reason: 'no-window' }
      await clickAt(box, 0.5, 0.42)
      await sleep(900)
      await clickAt(box, 368 / 960, 566 / 640)
      await sleep(300)
      await clickAt(box, 500 / 960, 421 / 640)
      await sleep(300)
      await this._run('/usr/bin/xdotool', ['type', '--delay', '70', s.qqPass], 12_000)
      await sleep(400)
      await clickAt(box, 477 / 960, 452 / 640)
      return { ok: true }
    } catch {
      return { ok: false, reason: 'error' }
    } finally {
      if (!wasVisible) {
        try {
          await this._run('/usr/bin/xdotool', ['windowunmap', id], 8000)
        } catch {
          /* ignore */
        }
      }
    }
  }

  // ───────────────────────────── 展示数据 ─────────────────────────────

  statusSnapshot(zh, probe) {
    const p = probe ?? this._probeCache
    const hb = p?.hb ?? null
    const ports = p?.ports ?? { webui: false, onebotHttp: false, onebotWs: false, novnc: false }
    const sl = p?.snowluma ?? { kind: 'down' }
    const qq = hb ? hb.pids.length : 0

    let state
    let stateText
    let tone
    if (!this._scriptsReady()) {
      state = 'missing'
      stateText = zh ? '缺少脚本' : 'Scripts missing'
      tone = 'bad'
    } else if (this._phase === 'starting') {
      state = 'starting'
      stateText = zh ? '启动中' : 'Starting'
      tone = 'warn'
    } else if (this._phase === 'stopping') {
      state = 'stopping'
      stateText = zh ? '停止中' : 'Stopping'
      tone = 'warn'
    } else if (!hb) {
      state = 'stopped'
      stateText = zh ? '已停止' : 'Stopped'
      tone = 'info'
    } else if (!hb.hooked) {
      state = 'hooking'
      stateText = zh ? '注入中' : 'Hooking'
      tone = 'warn'
    } else if (!ports.webui) {
      state = 'no-webui'
      stateText = zh ? 'WebUI 未起' : 'WebUI down'
      tone = 'warn'
    } else if (hb.online || sl.kind === 'online') {
      state = 'online'
      stateText = zh ? '运行中' : 'Running'
      tone = 'good'
    } else if (sl.kind === 'no-secret' || sl.kind === 'bad-password' || sl.kind === 'must-change-password') {
      state = 'need-webui'
      stateText = zh ? '需要 WebUI 口令' : 'WebUI password needed'
      tone = 'warn'
    } else {
      state = 'waiting'
      stateText = zh ? '等待登录' : 'Waiting for login'
      tone = 'warn'
    }

    const account = sl.kind === 'online'
      ? (sl.nickname ? `${sl.nickname}${sl.uin ? `（${sl.uin}）` : ''}` : sl.uin || '—')
      : hb?.uin || '—'
    const loginText = !hb
      ? (zh ? '未运行' : 'not running')
      : sl.kind === 'online' || hb.online
        ? account
        : sl.kind === 'offline'
          ? (zh ? '待登录' : 'waiting')
          : sl.kind === 'not-injected'
            ? (zh ? '未注入' : 'not hooked')
            : zh ? '登录中' : 'logging in'

    const onebotUp = ports.onebotHttp || ports.onebotWs
    const connections = Array.isArray(sl.connections) ? sl.connections : []
    let activeConns = 0
    let totalConns = 0
    for (const account of connections) {
      for (const adapter of account?.adapters ?? []) {
        totalConns += 1
        if (adapter?.status === 'ok') activeConns += 1
      }
    }
    const onebotText = !hb
      ? (zh ? '未起' : 'down')
      : onebotUp
        ? `${zh ? '监听中' : 'listening'} · ${activeConns}/${totalConns}`
        : zh ? '未起' : 'down'

    let advice
    let adviceTone
    if (this._error) {
      advice = this._errorText(this._error, zh)
      adviceTone = 'bad'
    } else if (state === 'missing') {
      advice = zh ? '缺少 /root/qqbot 脚本，按 README 安装。' : 'Scripts missing; install per README.'
      adviceTone = 'bad'
    } else if (state === 'starting') {
      advice = zh ? '正在启动整条通道，约 15 秒。' : 'Starting the channel; about 15s.'
      adviceTone = 'info'
    } else if (state === 'stopping') {
      advice = zh ? '正在停止 QQ、SnowLuma 与桌面。' : 'Stopping QQ, SnowLuma and desktop.'
      adviceTone = 'info'
    } else if (state === 'stopped') {
      advice = zh
        ? '点「启动」拉起 QQ + SnowLuma（约 15 秒，登录会自动完成）。'
        : 'Tap Start to launch QQ + SnowLuma (~15s, login is automatic).'
      adviceTone = 'info'
    } else if (state === 'hooking') {
      advice = zh ? 'SnowLuma 正在注入 QQ，通常几秒内完成。' : 'Injecting into QQ; a few seconds.'
      adviceTone = 'warn'
    } else if (state === 'no-webui') {
      advice = zh ? 'hook 就绪但 SnowLuma 面板没起，点「重启」。' : 'Hooked but SnowLuma UI down; restart.'
      adviceTone = 'warn'
    } else if (state === 'need-webui') {
      advice = sl.kind === 'no-secret'
        ? zh ? '没读到 SnowLuma 口令：写 /root/qqbot/secrets.json 后刷新。' : 'No SnowLuma password: create /root/qqbot/secrets.json.'
        : sl.kind === 'bad-password'
          ? zh ? 'SnowLuma 口令不对，改 secrets.json。' : 'Wrong SnowLuma password; fix secrets.json.'
          : zh ? 'SnowLuma 首次启动需在后台改密码。' : 'Change the SnowLuma password in its WebUI.'
      adviceTone = 'warn'
    } else if (state === 'online') {
      advice = zh ? '一切正常，可以收发 QQ 消息了。' : 'All good; QQ messages flow.'
      adviceTone = 'good'
    } else if (state === 'waiting') {
      advice = zh ? '停在登录页；可在「显示窗口」里扫码或点「重新登录」。' : 'On login page; scan via Show window or Re-login.'
      adviceTone = 'warn'
    } else {
      advice = zh ? '状态读取失败，点「刷新」重试。' : 'Cannot read state; try Refresh.'
      adviceTone = 'warn'
    }

    const time = new Date(this._clock()).toLocaleTimeString(zh ? 'zh-CN' : 'en-US', { hour12: false })
    return {
      state,
      stateText,
      stateTone: tone,
      stateCaption: hb ? (zh ? `心跳 ${Math.max(0, Math.round((this._clock() / 1000) - hb.at))} 秒前` : `heartbeat ${Math.max(0, Math.round((this._clock() / 1000) - hb.at))}s ago`) : (zh ? '没有心跳' : 'no heartbeat'),
      qq: String(qq),
      login: loginText,
      webui: ports.webui ? (zh ? '就绪' : 'up') : (zh ? '未起' : 'down'),
      onebot: onebotText,
      bridge: ports.onebotWs ? (zh ? '已就绪' : 'ready') : (zh ? '未就绪' : 'not ready'),
      desktop: ports.novnc ? (zh ? '可访问' : 'open') : (zh ? '未起' : 'down'),
      advice,
      adviceTone,
      updatedText: zh ? `更新于 ${time}` : `Updated ${time}`,
      webuiUrl: `http://127.0.0.1:${this._webuiPort}`,
      novncUrl: `http://127.0.0.1:${this._novncPort}/vnc.html`,
    }
  }

  _errorText(error, zh) {
    const table = zh ? C.zh : C.en
    const detail = error.detail ? `：${error.detail}` : ''
    switch (error.code) {
      case 'scripts-missing': return table.scriptsMissing
      case 'start-failed': return `${table.startFailed}${detail}`
      case 'start-timeout': return `${table.startTimeout}${detail}`
      case 'stop-failed': return `${table.stopFailed}${detail}`
      case 'stop-incomplete': return table.stopIncomplete
      default: return table.failed
    }
  }

  stripState(zh, probe) {
    const s = this.statusSnapshot(zh, probe)
    let text
    if (s.state === 'missing') text = zh ? 'QQ 脚本缺失' : 'QQ scripts missing'
    else if (s.state === 'stopped') text = zh ? 'QQ 通道已停止' : 'QQ channel stopped'
    else if (s.state === 'starting') text = zh ? 'QQ 通道启动中' : 'QQ channel starting'
    else if (s.state === 'stopping') text = zh ? 'QQ 通道停止中' : 'QQ channel stopping'
    else if (s.state === 'online') text = zh ? 'QQ 通道已登录' : 'QQ channel online'
    else if (s.state === 'waiting') text = zh ? 'QQ 待登录' : 'QQ waiting login'
    else if (s.state === 'hooking') text = zh ? 'QQ 注入中' : 'QQ hooking'
    else if (s.state === 'need-webui') text = zh ? 'QQ 需配置口令' : 'QQ needs password'
    else text = zh ? 'QQ 通道异常' : 'QQ channel issue'
    return { text: clip(text, 24), tone: s.stateTone, icon: 'qq' }
  }

  qrSnapshot(zh, uri, at) {
    const hb = this.heartbeat()
    if (!hb || hb.pids.length === 0) {
      return { src: '', note: zh ? 'QQ 没有在运行。' : 'QQ is not running.', tone: 'info', at }
    }
    if (!uri) {
      return { src: '', note: zh ? '截不到 QQ 窗口，稍后重试。' : 'Cannot capture QQ window; try again.', tone: 'warn', at }
    }
    return {
      src: uri,
      note: zh
        ? '密码登不上时扫这个码；平时用主面板「重新登录」就够。'
        : 'Scan this if the password fails; normally use Re-login.',
      tone: 'info',
      at,
    }
  }

  logLines(zh, max = 14) {
    const p = this._paths()
    const rows = []
    for (const file of [p.slLog, p.qqLog, p.runLog]) {
      for (const raw of tailLines(file, 8)) {
        const line = cleanLine(raw, 110)
        if (line) rows.push(line)
      }
    }
    const lines = rows.slice(-max).map((line) => ({ title: line, tone: 'muted' }))
    if (!lines.length) return [{ title: zh ? '（暂无日志）' : '(no logs yet)', tone: 'muted' }]
    return lines
  }

  diagnosticsText(zh, probe) {
    const s = this.statusSnapshot(zh, probe)
    const p = this._paths()
    const header = [
      zh ? 'QQ 通道诊断' : 'QQ channel diagnostics',
      `${zh ? '状态' : 'State'}: ${s.stateText}`,
      `${zh ? 'QQ 进程' : 'QQ procs'}: ${s.qq}`,
      `${zh ? '登录' : 'Login'}: ${s.login}`,
      `SnowLuma: ${s.webui}`,
      `OneBot: ${s.onebot}`,
      `${zh ? '桌面' : 'Desktop'}: ${s.desktop}`,
      `${zh ? '建议' : 'Advice'}: ${s.advice}`,
      `${zh ? '心跳文件' : 'State file'}: ${p.state}${existsSync(p.state) ? '' : ` (${zh ? '不存在' : 'missing'})`}`,
      `${zh ? '脚本' : 'Scripts'}: ${this._scriptsReady() ? (zh ? '就绪' : 'ready') : (zh ? '缺失' : 'missing')}`,
    ].join('\n')
    const logs = this.logLines(zh, 30).map((l) => l.title).join('\n')
    return clip(`${header}\n---\n${logs}`, 8000)
  }

  dispose() {
    // 没有常驻定时器；不杀通道：插件重载后靠心跳和端口重新对账。
  }
}
