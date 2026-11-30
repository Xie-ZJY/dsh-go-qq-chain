#!/usr/bin/env node
// 仓库自检 —— CI 和本地都跑这一个脚本
//
// 查四类问题：
//   1. 清单三处 name 不一致（package.json / cordis.patch.yml / index.js）
//   2. 提交了不该提交的凭据（token、硬编码密码、真手机号）
//   3. secrets.json 被误加进版本库
//   4. 插件模块加载不起来、或导出的 name 对不上
//
// 用法：node .github/verify.mjs [--verbose]

import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { join, dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const verbose = process.argv.includes('--verbose')

const problems = []
const passed = []
const fail = (msg) => problems.push(msg)
const ok = (msg) => {
  passed.push(msg)
  if (verbose) console.log(`  ✓ ${msg}`)
}

const read = (p) => readFileSync(join(ROOT, p), 'utf8')
const readJson = (p) => JSON.parse(read(p))

// ───────────────── 1. JSON 与清单一致性 ─────────────────

const JSON_FILES = ['plugin/package.json', 'examples/secrets.example.json']
for (const f of JSON_FILES) {
  try {
    readJson(f)
    ok(`${f} 是合法 JSON`)
  } catch (e) {
    fail(`${f} 不是合法 JSON：${e.message}`)
  }
}

let pkg = null
try {
  pkg = readJson('plugin/package.json')
} catch {
  /* 上面已经报过 */
}

if (pkg) {
  if (!/^\d+\.\d+\.\d+$/.test(String(pkg.version || ''))) {
    fail(`plugin/package.json 的 version 不是 semver：${pkg.version}`)
  } else {
    ok(`版本号 ${pkg.version}`)
  }

  const patch = read('plugin/cordis.patch.yml')
  if (!patch.includes(`name: ${pkg.name}`)) {
    fail(`cordis.patch.yml 里的 name 与 package.json（${pkg.name}）不一致`)
  } else {
    ok('cordis.patch.yml 的 name 一致')
  }

  const mainPath = pkg.main || 'lib/index.js'
  const mainFile = `plugin/${mainPath}`
  if (!existsSync(join(ROOT, mainFile))) {
    fail(`package.json 指向的入口不存在：${mainFile}`)
  } else {
    const src = read(mainFile)
    const m = /export\s+const\s+name\s*=\s*['"]([^'"]+)['"]/.exec(src)
    if (!m) {
      fail(`${mainFile} 里没有 export const name`)
    } else if (m[1] !== pkg.name) {
      fail(`${mainFile} 导出的 name（${m[1]}）与 package.json（${pkg.name}）不一致`)
    } else {
      ok('index.js 导出的 name 一致')
    }
  }

  // dsh-go 清单里声明的面板都要有对应文件？本插件视图全在 index.js 内联，无外链文件。
  const go = pkg.dshGo || {}
  const panels = (go.contributes && go.contributes.panels) || []
  if (panels.length === 0) fail('dshGo.contributes.panels 为空，装上也看不到东西')
  else ok(`声明了 ${panels.length} 个面板`)

  for (const p of panels) {
    if (!p.id || !p.title) fail(`面板缺 id 或 title：${JSON.stringify(p)}`)
  }
}

// ───────────────── 2. 凭据与隐私扫描 ─────────────────

// 只扫文本类文件，跳过 .git 和二进制
const TEXT_EXT = new Set([
  '.js', '.mjs', '.json', '.yml', '.yaml', '.md', '.sh', '.py', '.txt',
])
const SCAN_SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__'])

function trackedFiles() {
  try {
    const out = execFileSync('git', ['ls-files'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'], // 解压包里 git 会报 fatal，别吓人
    })
    return out.split('\n').filter(Boolean)
  } catch {
    return [] // 不在 git 仓库里（比如解压后的 tarball）
  }
}

// 解压包没有 .git，退回递归遍历。不这么做的话凭据扫描会被整段跳过，
// 等于「下下来的包自检永远是绿的」—— 那次实测就是这么漏掉的。
function walkFiles(dir = ROOT, prefix = '', acc = []) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return acc
  }
  for (const e of entries) {
    if (SCAN_SKIP_DIRS.has(e.name)) continue
    const rel = prefix ? `${prefix}/${e.name}` : e.name
    if (e.isDirectory()) walkFiles(join(dir, e.name), rel, acc)
    else if (e.isFile()) acc.push(rel)
  }
  return acc
}

const SECRET_RULES = [
  { re: /gh[pousr]_[A-Za-z0-9]{20,}/g, what: 'GitHub token' },
  { re: /github_pat_[A-Za-z0-9_]{30,}/g, what: 'GitHub fine-grained token' },
  {
    re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
    what: '疑似 JWT',
  },
  {
    // 硬编码密码常量：PASSWORD/PASS 后面直接跟字符串字面量，且不是空串
    re: /(?:QQ_PASSWORD|WEBUI_PASS|WEBUI_PASSWORD|accessToken|access_token)\s*[:=]\s*['"][^'"\s]{5,}['"]/g,
    what: '硬编码密码/令牌常量',
  },
  { re: /\b1[3-9]\d{9}\b/g, what: '疑似手机号（11 位）' },
  { re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g, what: '私钥' },
]

const tracked = trackedFiles()
const inGit = tracked.length > 0
// 在 git 里就用追踪列表；解压包没有 .git，退回遍历磁盘
const files = inGit ? tracked : walkFiles()

function shouldScan(rel) {
  if (SCAN_SKIP_DIRS.has(rel.split('/')[0])) return false
  if (!rel.includes('.')) return false
  const ext = rel.slice(rel.lastIndexOf('.'))
  return TEXT_EXT.has(ext)
}

// 命中白名单：文档里说明性的示例（如 secrets.example.json 的中文占位）
const ALLOW = [/secrets\.example\.json$/]

let scanned = 0
const hits = []
for (const rel of files) {
  if (!shouldScan(rel)) continue
  if (ALLOW.some((re) => re.test(rel))) continue
  let text
  try {
    text = read(rel)
  } catch {
    continue
  }
  scanned += 1
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    for (const rule of SECRET_RULES) {
      rule.re.lastIndex = 0
      if (rule.re.test(lines[i])) {
        hits.push({ file: rel, line: i + 1, what: rule.what })
      }
    }
  }
}

if (hits.length === 0) {
  ok(`凭据扫描：${scanned} 个文本文件无命中`)
} else {
  for (const h of hits) fail(`${h.file}:${h.line} 命中「${h.what}」`)
}

// ───────────────── 3. secrets.json 不能进版本库 ─────────────────

{
  const leaked = files.filter((f) => /(^|\/)secrets\.json$/.test(f) || /(^|\/)\.env$/.test(f))
  if (leaked.length > 0) fail(`这些文件被追踪进版本库了：${leaked.join(', ')}`)
  else ok('secrets.json / .env 未被追踪')
}

// ───────────────── 4. 插件模块能否加载 ─────────────────

if (pkg) {
  try {
    const mod = await import(join(ROOT, 'plugin', pkg.main || 'lib/index.js'))
    if (typeof mod.apply !== 'function') fail('插件没有导出 apply(ctx)')
    else ok('插件模块可加载，apply 存在')
  } catch (e) {
    fail(`插件模块加载失败：${e.message}`)
  }
}

// ───────────────── 5. Android 侧必须是 POSIX sh ─────────────────

// 这两份在 Android 侧由 toybox sh 执行，必须是 /system/bin/sh
for (const f of ['android/qq-chroot.sh', 'android/qq-block-update.sh']) {
  if (!existsSync(join(ROOT, f))) {
    fail(`缺少 ${f}`)
    continue
  }
  const first = read(f).split('\n')[0]
  if (!first.includes('/system/bin/sh')) {
    fail(`${f} 的 shebang 不是 /system/bin/sh（Android 上会跑不起来）`)
  }
}

// qq-inner.sh 相反：它由 qq-chroot.sh 的 `exec chroot ... /bin/sh /qq-inner.sh`
// 在 chroot 内执行，shebang 只能是 chroot 内的 /bin/sh，写成 /system/bin/sh 反而跑不起来。
if (existsSync(join(ROOT, 'android/qq-inner.sh'))) {
  const first = read('android/qq-inner.sh').split('\n')[0]
  if (first.includes('/system/bin/sh')) {
    fail('android/qq-inner.sh 在 chroot 内执行，shebang 不能是 /system/bin/sh')
  } else {
    ok('qq-inner.sh 的 shebang 符合 chroot 内执行')
  }
} else {
  fail('缺少 android/qq-inner.sh')
}

// ───────────────── 结果 ─────────────────

console.log('')
if (problems.length === 0) {
  console.log(`✅ 全部通过（${passed.length} 项）`)
  process.exit(0)
}

console.log(`❌ ${problems.length} 个问题：`)
for (const p of problems) console.log(`  - ${p}`)
process.exit(1)
