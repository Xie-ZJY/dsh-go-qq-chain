// local-qq-chain —— QQ + SnowLuma 的 dsh-go 手机原生面板。
//
// 逻辑都在 lib/controller.js：心跳 / 端口 / WebUI 探测、启动停止、窗口操作、二维码与日志。
// 这里只负责把状态和动作接到 App 的胶囊 / 状态条 / 面板上。
import { QqChainController } from './controller.js'
import { clip } from './text.js'

export const name = 'local-qq-chain'

const isZh = (locale) => !String(locale ?? '').startsWith('en')

const MSG = {
  zh: {
    scriptsMissing: '脚本缺失，见 README',
    alreadyRunning: '已经在跑了',
    busy: '操作进行中，请稍候',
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
    startFailed: '启动失败，看日志',
    startTimeout: '启动超时，看日志',
    stopFailed: '停止失败，看日志',
    stopIncomplete: '还有进程没退出',
    failed: '操作失败，看日志',
  },
  en: {
    scriptsMissing: 'Scripts missing; see README',
    alreadyRunning: 'Already running',
    busy: 'Busy; try again shortly',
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
    startFailed: 'Start failed; see logs',
    startTimeout: 'Start timed out; see logs',
    stopFailed: 'Stop failed; see logs',
    stopIncomplete: 'Some processes remain',
    failed: 'Operation failed; see logs',
  },
}

function errorToast(error, zh) {
  const t = zh ? MSG.zh : MSG.en
  const detail = error?.detail ? `: ${error.detail}` : ''
  switch (error?.code) {
    case 'scripts-missing': return t.scriptsMissing
    case 'already-running': return t.alreadyRunning
    case 'busy': return t.busy
    case 'start-failed': return clip(`${t.startFailed}${detail}`, 40)
    case 'start-timeout': return clip(`${t.startTimeout}${detail}`, 40)
    case 'stop-failed': return clip(`${t.stopFailed}${detail}`, 40)
    case 'stop-incomplete': return t.stopIncomplete
    case 'no-qr': return t.noQr
    default: return t.failed
  }
}

export function apply(ctx) {
  const controller = new QqChainController()
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => controller.dispose())
  } else if (typeof ctx.on === 'function') {
    ctx.on('dispose', () => controller.dispose())
  }

  ctx.inject(['dshGo'], (ctx) => {
    const patchFor = (id, zh) => {
      if (id === 'qq-log') return { type: 'patch', id, data: { lines: controller.logLines(zh) } }
      return { type: 'patch', id, data: controller.statusSnapshot(zh) }
    }

    // 用定时器持续推状态：view 不重新求值，data 里 emit 才会更新绑定。
    const watchStatus = (zh, emit) => {
      let alive = true
      const push = async () => {
        if (!alive) return
        try {
          const probe = await controller.probe()
          if (alive) emit(controller.statusSnapshot(zh, probe))
        } catch {
          /* 探测失败保留上一次状态 */
        }
      }
      emit(controller.statusSnapshot(zh, controller._probeCache))
      void push()
      const timer = setInterval(() => void push(), 4000)
      return () => {
        alive = false
        clearInterval(timer)
      }
    }

    // ═══════════ 主面板 ═══════════
    ctx.dshGo.panel('qq-status', {
      view: (scope, caps) => {
        const zh = isZh(caps.locale)
        return {
          type: 'stack',
          children: [
            {
              type: 'metric',
              label: zh ? '状态' : 'State',
              value: { $: 'data.stateText' },
              tone: { $: 'data.stateTone' },
              caption: { $: 'data.stateCaption' },
            },
            {
              type: 'keyValue',
              items: [
                [zh ? 'QQ 进程' : 'QQ procs', { $: 'data.qq' }],
                [zh ? '登录账号' : 'Account', { $: 'data.login' }],
                ['SnowLuma', { $: 'data.webui' }],
                ['OneBot', { $: 'data.onebot' }],
                [zh ? '接入插件' : 'Bridge', { $: 'data.bridge' }],
                [zh ? 'QQ 桌面' : 'Desktop', { $: 'data.desktop' }],
              ],
            },
            { type: 'callout', text: { $: 'data.advice' }, tone: { $: 'data.adviceTone' } },
            {
              type: 'actions',
              items: [
                { label: zh ? '启动' : 'Start', action: 'start', icon: 'play', style: 'primary' },
                { label: zh ? '停止' : 'Stop', action: 'stop', icon: 'stop' },
                { label: zh ? '重启' : 'Restart', action: 'restart', icon: 'restart' },
                { label: zh ? '刷新' : 'Refresh', action: 'refresh', icon: 'refresh' },
              ],
            },
            {
              type: 'actions',
              items: [
                { label: zh ? '重新登录' : 'Re-login', action: 'relogin', icon: 'account' },
                { label: zh ? '显示窗口' : 'Show window', action: 'show', icon: 'computer' },
                { label: zh ? '隐藏窗口' : 'Hide window', action: 'hide', icon: 'collapse' },
              ],
            },
            {
              type: 'actions',
              items: [
                { label: zh ? '二维码' : 'QR', action: 'open-qr', icon: 'qr' },
                { label: zh ? '日志' : 'Logs', action: 'open-log', icon: 'document' },
                { label: zh ? '复制后台' : 'Copy WebUI', action: 'copy-webui', icon: 'copy' },
                { label: zh ? '复制桌面' : 'Copy VNC', action: 'copy-novnc', icon: 'copy' },
              ],
            },
            { type: 'text', text: { $: 'data.updatedText' }, tone: 'muted' },
          ],
        }
      },
      data: (scope, emit, caps) => watchStatus(isZh(caps.locale), emit),
      actions: {
        start: (scope, event) => {
          const zh = isZh(event.locale)
          if (controller.busy) return { toast: (zh ? MSG.zh : MSG.en).busy }
          const blocker = controller._precheckStart()
          if (blocker === 'scripts-missing') return { toast: (zh ? MSG.zh : MSG.en).scriptsMissing }
          if (blocker === 'already-running') return { toast: (zh ? MSG.zh : MSG.en).alreadyRunning }
          return {
            pending: { label: zh ? '正在启动' : 'Starting', timeoutMs: 55_000 },
            result: async () => {
              let toast
              try {
                await controller.start()
                toast = zh ? '已启动' : 'Started'
              } catch (error) {
                toast = errorToast(error, zh)
              }
              return [
                { toast },
                { type: 'patch', id: 'qq-status', data: controller.statusSnapshot(zh) },
              ]
            },
          }
        },
        stop: (scope, event) => {
          const zh = isZh(event.locale)
          if (controller.busy) return { toast: (zh ? MSG.zh : MSG.en).busy }
          if (!controller._scriptsReady()) return { toast: (zh ? MSG.zh : MSG.en).scriptsMissing }
          return {
            pending: { label: zh ? '正在停止' : 'Stopping', timeoutMs: 55_000 },
            result: async () => {
              let toast
              try {
                await controller.stop()
                toast = zh ? '已停干净' : 'Stopped'
              } catch (error) {
                toast = errorToast(error, zh)
              }
              return [
                { toast },
                { type: 'patch', id: 'qq-status', data: controller.statusSnapshot(zh) },
              ]
            },
          }
        },
        restart: (scope, event) => {
          const zh = isZh(event.locale)
          if (controller.busy) return { toast: (zh ? MSG.zh : MSG.en).busy }
          if (!controller._scriptsReady()) return { toast: (zh ? MSG.zh : MSG.en).scriptsMissing }
          return {
            pending: { label: zh ? '正在重启' : 'Restarting', timeoutMs: 55_000 },
            result: async () => {
              let toast
              try {
                await controller.restart()
                toast = zh ? '重启完成' : 'Restarted'
              } catch (error) {
                toast = errorToast(error, zh)
              }
              return [
                { toast },
                { type: 'patch', id: 'qq-status', data: controller.statusSnapshot(zh) },
                { type: 'patch', id: 'qq-log', data: { lines: controller.logLines(zh) } },
              ]
            },
          }
        },
        refresh: (scope, event) => {
          const zh = isZh(event.locale)
          void controller.probe().catch(() => {})
          return [{ toast: (zh ? MSG.zh : MSG.en).refreshed }, patchFor('qq-status', zh)]
        },
        relogin: (scope, event) => {
          const zh = isZh(event.locale)
          if (controller.busy) return { toast: (zh ? MSG.zh : MSG.en).busy }
          const hb = controller.heartbeat()
          if (!hb || hb.pids.length === 0) return { toast: zh ? 'QQ 没在跑，先启动' : 'QQ not running; start first' }
          if (!hb.hooked) return { toast: (zh ? MSG.zh : MSG.en).notHooked }
          if (hb.online) return { toast: zh ? '已经是登录状态' : 'Already logged in' }
          if (!controller._secrets().qqPass) return { toast: (zh ? MSG.zh : MSG.en).needPassword }
          return {
            pending: { label: zh ? '正在登录' : 'Logging in', timeoutMs: 50_000 },
            result: async () => {
              const r = await controller.clickLogin()
              const toast = r.ok
                ? (zh ? MSG.zh.loginTapped : MSG.en.loginTapped)
                : r.reason === 'no-secret'
                  ? (zh ? MSG.zh.needPassword : MSG.en.needPassword)
                  : (zh ? MSG.zh.noWindow : MSG.en.noWindow)
              return [{ toast }, { type: 'patch', id: 'qq-status', data: controller.statusSnapshot(zh) }]
            },
          }
        },
        show: (scope, event) => {
          const zh = isZh(event.locale)
          return {
            pending: { label: zh ? '正在显示' : 'Showing', timeoutMs: 20_000 },
            result: async () => {
              const r = await controller.showWindow()
              return [
                { toast: r.ok ? (zh ? MSG.zh.windowShown : MSG.en.windowShown) : (zh ? MSG.zh.noWindow : MSG.en.noWindow) },
                { type: 'patch', id: 'qq-status', data: controller.statusSnapshot(zh) },
              ]
            },
          }
        },
        hide: (scope, event) => {
          const zh = isZh(event.locale)
          return {
            pending: { label: zh ? '正在隐藏' : 'Hiding', timeoutMs: 15_000 },
            result: async () => {
              const r = await controller.hideWindow()
              return [
                { toast: r.ok ? (zh ? MSG.zh.windowHidden : MSG.en.windowHidden) : (zh ? MSG.zh.noWindow : MSG.en.noWindow) },
                { type: 'patch', id: 'qq-status', data: controller.statusSnapshot(zh) },
              ]
            },
          }
        },
        'open-qr': (scope, event) => {
          const zh = isZh(event.locale)
          const hb = controller.heartbeat()
          if (!hb || hb.pids.length === 0) return { toast: zh ? 'QQ 没在跑，先启动' : 'QQ not running; start first' }
          return { open: 'panel:qq-qr' }
        },
        'open-log': () => ({ open: 'panel:qq-log' }),
        'copy-webui': (scope, event) => {
          const zh = isZh(event.locale)
          return { copy: `http://127.0.0.1:${controller._webuiPort}`, toast: zh ? MSG.zh.webuiCopied : MSG.en.webuiCopied }
        },
        'copy-novnc': (scope, event) => {
          const zh = isZh(event.locale)
          return { copy: `http://127.0.0.1:${controller._novncPort}/vnc.html`, toast: zh ? MSG.zh.novncCopied : MSG.en.novncCopied }
        },
      },
    })

    // ═══════════ 二维码兜底面板 ═══════════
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
            { type: 'callout', text: { $: 'data.note' }, tone: { $: 'data.tone' } },
            { type: 'text', text: { $: 'data.at' }, tone: 'muted' },
            {
              type: 'actions',
              items: [
                { label: zh ? '刷新二维码' : 'Refresh QR', action: 'shot', icon: 'refresh', style: 'primary' },
                { label: zh ? '存到 Download' : 'Save', action: 'save', icon: 'download' },
                { label: zh ? '显示窗口' : 'Show window', action: 'show', icon: 'computer' },
              ],
            },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const zh = isZh(caps.locale)
        let alive = true
        const at = () => (zh
          ? `更新于 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`
          : `Updated ${new Date().toLocaleTimeString('en-US', { hour12: false })}`)
        emit({ src: '', note: zh ? '正在截图…' : 'Capturing…', tone: 'info', at: at() })
        const tick = async () => {
          if (!alive) return
          const hb = controller.heartbeat()
          if (!hb || hb.pids.length === 0) {
            emit(controller.qrSnapshot(zh, null, at()))
            return
          }
          const uri = await controller.captureShot(480)
          if (!alive) return
          emit(controller.qrSnapshot(zh, uri, at()))
        }
        void tick()
        const timer = setInterval(() => void tick(), 10_000)
        return () => {
          alive = false
          clearInterval(timer)
        }
      },
      actions: {
        shot: (scope, event) => {
          const zh = isZh(event.locale)
          return {
            pending: { label: zh ? '正在截图' : 'Capturing', timeoutMs: 25_000 },
            result: async () => {
              const uri = await controller.captureShot(480)
              const snap = controller.qrSnapshot(zh, uri, zh ? '刚更新' : 'just now')
              return [
                { toast: uri ? (zh ? MSG.zh.qrUpdated : MSG.en.qrUpdated) : (zh ? MSG.zh.captureFailed : MSG.en.captureFailed) },
                { type: 'patch', id: 'qq-qr', data: snap },
              ]
            },
          }
        },
        save: (scope, event) => {
          const zh = isZh(event.locale)
          return {
            pending: { label: zh ? '正在截图' : 'Capturing', timeoutMs: 25_000 },
            result: async () => {
              const uri = await controller.captureShot(480)
              if (!uri) return { toast: zh ? MSG.zh.captureFailed : MSG.en.captureFailed }
              try {
                controller.saveQr(uri)
                return { toast: zh ? MSG.zh.savedQr : MSG.en.savedQr }
              } catch (error) {
                return { toast: errorToast(error, zh) }
              }
            },
          }
        },
        show: (scope, event) => {
          const zh = isZh(event.locale)
          return {
            pending: { label: zh ? '正在显示' : 'Showing', timeoutMs: 20_000 },
            result: async () => {
              const r = await controller.showWindow()
              return { toast: r.ok ? (zh ? MSG.zh.windowShown : MSG.en.windowShown) : (zh ? MSG.zh.noWindow : MSG.en.noWindow) }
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
            {
              type: 'text',
              text: zh ? '通道日志 · 口令、令牌与聊天内容已隐藏' : 'Channel log · passwords, tokens and chat hidden',
              tone: 'muted',
            },
            { type: 'list', items: { $: 'data.lines' } },
            {
              type: 'actions',
              items: [
                { label: zh ? '重启' : 'Restart', action: 'restart', icon: 'restart' },
                { label: zh ? '刷新' : 'Refresh', action: 'refresh', icon: 'refresh' },
                { label: zh ? '复制诊断' : 'Copy diagnostics', action: 'copy-diag', icon: 'copy' },
              ],
            },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const zh = isZh(caps.locale)
        let alive = true
        const push = () => {
          if (!alive) return
          try {
            emit({ lines: controller.logLines(zh) })
          } catch {
            /* 面板已关闭 */
          }
        }
        push()
        const timer = setInterval(push, 5000)
        return () => {
          alive = false
          clearInterval(timer)
        }
      },
      actions: {
        restart: (scope, event) => {
          const zh = isZh(event.locale)
          if (controller.busy) return { toast: (zh ? MSG.zh : MSG.en).busy }
          if (!controller._scriptsReady()) return { toast: (zh ? MSG.zh : MSG.en).scriptsMissing }
          return {
            pending: { label: zh ? '正在重启' : 'Restarting', timeoutMs: 55_000 },
            result: async () => {
              let toast
              try {
                await controller.restart()
                toast = zh ? '重启完成' : 'Restarted'
              } catch (error) {
                toast = errorToast(error, zh)
              }
              return [
                { toast },
                { type: 'patch', id: 'qq-log', data: { lines: controller.logLines(zh) } },
                { type: 'patch', id: 'qq-status', data: controller.statusSnapshot(zh) },
              ]
            },
          }
        },
        refresh: (scope, event) => {
          const zh = isZh(event.locale)
          return [{ toast: (zh ? MSG.zh : MSG.en).refreshed }, patchFor('qq-log', zh)]
        },
        'copy-diag': (scope, event) => {
          const zh = isZh(event.locale)
          return { copy: controller.diagnosticsText(zh), toast: zh ? MSG.zh.diagCopied : MSG.en.diagCopied }
        },
      },
    })

    // ═══════════ 输入框上方状态条 ═══════════
    ctx.dshGo.strip('qq-strip', (scope, emit, caps) => {
      const zh = isZh(caps.locale)
      let alive = true
      const push = async () => {
        if (!alive) return
        try {
          const probe = await controller.probe()
          if (alive) emit(controller.stripState(zh, probe))
        } catch {
          /* 状态条保留上一次文字 */
        }
      }
      emit(controller.stripState(zh, controller._probeCache))
      void push()
      const timer = setInterval(() => void push(), 5000)
      return () => {
        alive = false
        clearInterval(timer)
      }
    })
  })
}
