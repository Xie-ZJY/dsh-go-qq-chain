import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const BASE_NOW = 1_800_000_000_000

export async function makeEnv() {
  const root = mkdtempSync(join(tmpdir(), 'qq-chain-test-'))
  const qqbot = join(root, 'qqbot')
  const androidDir = join(root, 'android')
  mkdirSync(join(qqbot, 'logs'), { recursive: true })
  mkdirSync(androidDir, { recursive: true })
  writeFileSync(join(qqbot, 'start-qq.sh'), '#!/bin/bash\nexit 0\n')
  writeFileSync(join(qqbot, 'stop-qq.sh'), '#!/bin/bash\nexit 0\n')
  return { root, qqbot, androidDir, logs: join(qqbot, 'logs'), stateFile: join(qqbot, 'logs', 'state.json') }
}

export function writeHeartbeat(env, { atSec, pids = ['1001'], uin = '123456', hooked = true, online = true } = {}) {
  writeFileSync(
    env.stateFile,
    JSON.stringify({ at: atSec ?? Math.floor(BASE_NOW / 1000), pids: pids.join(','), uin, hooked, online }),
  )
}

export function makeController(env, controller, overrides = {}) {
  // 注入的时钟跟着真实时间走（可以再叠加偏移），否则 waitFor 的 deadline 永远不会过期。
  const startedAt = Date.now()
  let offset = 0
  const calls = []
  const c = new controller({
    paths: { qqbot: env.qqbot, androidDir: env.androidDir },
    now: () => BASE_NOW + (Date.now() - startedAt) + offset,
    env: {},
    pollMs: 10,
    startWaitMs: 500,
    stopWaitMs: 500,
    startTimeoutMs: 2000,
    stopTimeoutMs: 2000,
    probeTtlMs: 0,
    portOpen: async () => false,
    http: async () => null,
    secrets: () => ({ webuiUser: 'admin', webuiPass: '', qqPass: '' }),
    run: async (cmd, args, timeout) => {
      calls.push({ cmd, args, timeout })
      return { stdout: '', stderr: '' }
    },
    downloadDir: join(env.root, 'download'),
    ...overrides,
  })
  return {
    c,
    calls,
    setNow: (v) => { offset = v - (BASE_NOW + (Date.now() - startedAt)) },
    advance: (ms) => { offset += ms },
  }
}

export function setWebuiToken(controller, token = 'tok-123') {
  controller._http = async (path, opts = {}) => {
    if (path === '/api/login') {
      return { status: 200, data: opts.body?.password === 'good' ? { success: true, token } : { success: false } }
    }
    if (path === '/api/processes') {
      return { status: 200, data: { list: [{ pid: 1001, injected: true, connected: true, loggedIn: true, uin: '123456', account: { nickname: '小鲸鱼' } }] } }
    }
    if (path === '/api/connections') {
      return { status: 200, data: { list: [{ uin: '123456', nickname: '小鲸鱼', adapters: [{ status: 'ok' }, { status: 'down' }] }] } }
    }
    if (path === '/api/qq-list') {
      return { status: 200, data: { list: [{ uin: '123456', nickname: '小鲸鱼' }] } }
    }
    return { status: 404, data: null }
  }
}
