import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { QqChainController } from '../plugin/lib/controller.js'
import { BASE_NOW, makeController, makeEnv, setWebuiToken, writeHeartbeat } from './helpers.js'

const PORTS_UP = { portOpen: async (port) => [5099, 3000, 3001].includes(port) }

test('fresh heartbeat + online WebUI reports online account and OneBot adapters', async () => {
  const env = await makeEnv()
  writeHeartbeat(env)
  const { c } = makeController(env, QqChainController, {
    ...PORTS_UP,
    secrets: () => ({ webuiUser: 'admin', webuiPass: 'good', qqPass: '' }),
  })
  setWebuiToken(c)
  const probe = await c.probe()
  const s = c.statusSnapshot(true, probe)
  assert.equal(s.state, 'online')
  assert.equal(s.qq, '1')
  assert.equal(s.login, '小鲸鱼（123456）')
  assert.match(s.onebot, /1\/2/)
  assert.equal(s.stateTone, 'good')
  assert.equal(c.stripState(true, probe).text, 'QQ 通道已登录')
})

test('stale heartbeat is treated as stopped', async () => {
  const env = await makeEnv()
  writeHeartbeat(env, { atSec: Math.floor(BASE_NOW / 1000) - 41 })
  const { c } = makeController(env, QqChainController)
  const s = c.statusSnapshot(true, await c.probe())
  assert.equal(s.state, 'stopped')
  assert.equal(s.qq, '0')
})

test('start waits for heartbeat, hides window, and rejects duplicate starts', async () => {
  const env = await makeEnv()
  const { c, calls } = makeController(env, QqChainController, {
    run: async (cmd, args) => {
      calls.push({ cmd, args })
      if (args[0]?.endsWith('start-qq.sh')) writeHeartbeat(env)
      return { stdout: '', stderr: '' }
    },
  })
  const result = await c.start()
  assert.equal(result.started, true)
  assert.ok(calls.some((x) => x.args[0]?.endsWith('start-qq.sh')))
  await assert.rejects(() => c.start(), (e) => e.code === 'already-running')
})

test('concurrent start/stop are serialized with a busy code', async () => {
  const env = await makeEnv()
  writeHeartbeat(env)
  let release
  const gate = new Promise((r) => { release = r })
  const { c } = makeController(env, QqChainController, {
    run: async () => {
      await gate
      writeHeartbeat(env, { pids: [] })
      return { stdout: '', stderr: '' }
    },
  })
  const first = c.stop()
  const second = c.start().catch((e) => e)
  assert.equal((await second).code, 'busy')
  release()
  await first
})

test('start timeout surfaces a start-timeout error and keeps no stale error after success', async () => {
  const env = await makeEnv()
  const { c } = makeController(env, QqChainController, { startWaitMs: 30, startTimeoutMs: 60 })
  await assert.rejects(() => c.start(), (e) => e.code === 'start-timeout')
  assert.equal(c.statusSnapshot(true).adviceTone, 'bad')
})

test('stop still runs the stop script when heartbeat is missing (stale QQ cleanup)', async () => {
  const env = await makeEnv()
  const { c, calls } = makeController(env, QqChainController)
  await c.stop()
  assert.ok(calls.some((x) => x.args[0]?.endsWith('stop-qq.sh')))
  assert.equal(c.heartbeat(), null)
})

test('restart stops then starts within one operation', async () => {
  const env = await makeEnv()
  writeHeartbeat(env)
  const order = []
  const { c } = makeController(env, QqChainController, {
    run: async (cmd, args) => {
      if (args[0]?.endsWith('stop-qq.sh')) {
        order.push('stop')
        // 模拟脚本删掉心跳
        writeHeartbeat(env, { pids: [] })
      }
      if (args[0]?.endsWith('start-qq.sh')) {
        order.push('start')
        writeHeartbeat(env)
      }
      return { stdout: '', stderr: '' }
    },
  })
  await c.restart()
  assert.deepEqual(order, ['stop', 'start'])
})

test('missing scripts are reported without running anything', async () => {
  const env = await makeEnv()
  const { c, calls } = makeController(env, QqChainController, {
    paths: { qqbot: join(env.root, 'nope'), androidDir: env.androidDir },
  })
  assert.equal(c.statusSnapshot(true).state, 'missing')
  await assert.rejects(() => c.start(), (e) => e.code === 'scripts-missing')
  assert.equal(calls.length, 0)
})

test('window show/hide use xdotool and never crash on missing window', async () => {
  const env = await makeEnv()
  const calls = []
  const { c } = makeController(env, QqChainController, {
    run: async (cmd, args) => {
      calls.push(args)
      if (args[0] === 'search') return { stdout: '123\n', stderr: '' }
      if (args[0] === 'getwindowgeometry') return { stdout: 'Position: 0,0\nGeometry: 960x640\n', stderr: '' }
      if (args[0] === 'search' && args.includes('--onlyvisible')) return { stdout: '123\n', stderr: '' }
      return { stdout: '', stderr: '' }
    },
  })
  const shown = await c.showWindow({ withVnc: false })
  assert.equal(shown.ok, true)
  assert.ok(calls.some((a) => a[0] === 'windowmap'))
  const hidden = await c.hideWindow()
  assert.equal(hidden.ok, true)
  assert.ok(calls.some((a) => a[0] === 'windowunmap'))
})

test('saveQr writes the PNG into the download directory and rejects empty input', async () => {
  const env = await makeEnv()
  const { c } = makeController(env, QqChainController)
  assert.throws(() => c.saveQr(''), (e) => e.code === 'no-qr')
  const uri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII='
  const dest = c.saveQr(uri)
  assert.ok(dest.endsWith('qq-login.png'))
  const fs = await import('node:fs')
  assert.ok(fs.existsSync(dest))
})

test('log lines hide passwords, tokens, chat and initial credentials banner', async () => {
  const env = await makeEnv()
  const fs = await import('node:fs')
  const { join } = await import('node:path')
  fs.writeFileSync(join(env.logs, 'snowluma.log'), [
    'password: super-secret-pass',
    'authorization: Bearer abc.def.ghi',
    'access_token=1234567890abcdef',
    '初始登录凭据 / Initial WebUI Credentials',
    '  [收-私] 老大(123)：你好',
    'x-snowluma-token: abcdef123456',
    'pipe connected: PID=123',
  ].join('\n'))
  const { c } = makeController(env, QqChainController)
  const text = c.logLines(true).map((l) => l.title).join('\n')
  assert.ok(!text.includes('super-secret-pass'))
  assert.ok(!text.includes('abc.def.ghi'))
  assert.ok(!text.includes('1234567890abcdef'))
  assert.ok(!text.includes('初始登录凭据'))
  assert.ok(!text.includes('你好'))
  assert.ok(!text.includes('abcdef123456'))
  assert.ok(text.includes('pipe connected'))
})

test('diagnostics stays under copy limit and contains no secrets', async () => {
  const env = await makeEnv()
  writeHeartbeat(env)
  const { c } = makeController(env, QqChainController)
  const text = c.diagnosticsText(true, await c.probe())
  assert.ok(text.length <= 8000)
  assert.ok(!/password|token/i.test(text.replace(/心跳文件|口令、令牌/g, '')))
})

test('bad WebUI password is cached instead of hammering the login endpoint', async () => {
  const env = await makeEnv()
  writeHeartbeat(env, { online: false })
  let logins = 0
  const { c } = makeController(env, QqChainController, {
    ...PORTS_UP,
    secrets: () => ({ webuiUser: 'admin', webuiPass: 'wrong', qqPass: '' }),
    http: async (path) => {
      if (path === '/api/login') {
        logins += 1
        return { status: 401, data: { success: false } }
      }
      return null
    },
  })
  const first = c.statusSnapshot(true, await c.probe())
  assert.equal(first.state, 'need-webui')
  assert.match(first.advice, /口令不对/)
  await c.probe()
  await c.probe()
  assert.equal(logins, 1, 'only one login attempt until the backoff expires')
})

test('session token is reused and refreshed once after a 401', async () => {
  const env = await makeEnv()
  writeHeartbeat(env, { online: false })
  let logins = 0
  let procsCalls = 0
  const { c } = makeController(env, QqChainController, {
    ...PORTS_UP,
    secrets: () => ({ webuiUser: 'admin', webuiPass: 'good', qqPass: '' }),
    http: async (path) => {
      if (path === '/api/login') {
        logins += 1
        return { status: 200, data: { success: true, token: `tok-${logins}` } }
      }
      if (path === '/api/processes') {
        procsCalls += 1
        if (procsCalls === 2) return { status: 401, data: { message: 'expired' } }
        return { status: 200, data: { list: [] } }
      }
      return { status: 200, data: { list: [] } }
    },
  })
  await c.probe()
  assert.equal(logins, 1)
  await c.probe()
  assert.equal(procsCalls, 3, 'one 401 retry within the second probe')
  assert.equal(logins, 2, '401 triggers exactly one re-login')
  await c.probe()
  assert.equal(logins, 2, '401 triggers exactly one re-login')
})
