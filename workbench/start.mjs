/**
 * Start the personal workbench on Jws.
 *
 * The workbench runs its own kernel on its own data home, so it and the DSH
 * desktop app can run at the same time without sharing a session store.
 *
 *   1. --kernel <url with token>   explicit, wins over everything
 *   2. --reuse                     pick up a running desktop kernel (same data, no own kernel)
 *   3. otherwise                   boot one here: `dsh --profile workbench web`
 *
 * Jws serves the page itself and forwards data calls to whichever kernel won.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { createWorkbenchHost } from './host.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const DSH_ROOT = process.env.JWS_DSH_ROOT ?? 'D:\\app\\deepseek-harness'
/** The workbench keeps its own copy of the data; see separate-kernel.mjs. */
const WORKBENCH_HOME = 'D:\\app\\Jws\\data\\kernel-home'
/** Jws serves its own mirrored build when present; otherwise the DSH checkout's. */
const LOCAL_DIST = join(import.meta.dirname, 'dist')
const DEFAULT_DIST = existsSync(join(LOCAL_DIST, 'index.html'))
  ? LOCAL_DIST
  : join(DSH_ROOT, 'apps/workbench-web/dist')
const LOG_PATTERN = /dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+)/g
const URL_PATTERN = /dsh web: (http:\/\/127\.0\.0\.1:\d+\/?\?token=[A-Za-z0-9_-]+)/

function argument(name) {
  const index = process.argv.indexOf('--' + name)
  return index === -1 ? undefined : process.argv[index + 1]
}

function say(message) {
  process.stdout.write(message + '\n')
}

function log(message) {
  process.stderr.write('[workbench] ' + message + '\n')
}

/** Kernels the DSH desktop host recorded, newest first. */
function recordedKernels(home) {
  const directory = join(home, 'logs')
  if (!existsSync(directory)) return []
  const files = readdirSync(directory)
    .filter(name => name.startsWith('desktop-') && name.endsWith('.log'))
    .map(name => join(directory, name))
    .sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs)
  const found = []
  for (const file of files) {
    const matches = [...readFileSync(file, 'utf8').matchAll(LOG_PATTERN)].map(match => match[1])
    found.push(...matches.reverse())
    if (found.length >= 6) break
  }
  return [...new Set(found)]
}

async function kernelAccepts(url) {
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(4000) })
    return response.status === 303 || response.status === 200
  } catch {
    return false
  }
}

async function discoverKernel(home) {
  for (const url of recordedKernels(home)) {
    if (await kernelAccepts(url)) return url
  }
  return undefined
}

/** The installed app's CLI matches the version the desktop app runs; the checkout's is the fallback. */
function kernelBinary() {
  const explicit = argument('dsh-bin') ?? process.env.JWS_DSH_BIN
  if (explicit !== undefined) return explicit
  const candidates = [
    join(DSH_ROOT, 'apps/desktop/.desktop-build/development/project/node_modules/@deepseek-ai/dsh/lib/bin.js'),
    join(DSH_ROOT, 'apps/cli/lib/bin.js'),
  ]
  return candidates.find(candidate => existsSync(candidate))
}

/**
 * Boot a kernel this process owns. The DSH launcher refuses its own `desktop`
 * profile outside the desktop app, so the workbench boots a profile of its own
 * that shares that profile's configuration.
 */
function spawnKernel({ bin, home, profile }) {
  return new Promise((resolveKernel, reject) => {
    const environment = { ...process.env, DSH_HOME: home }
    delete environment.ELECTRON_RUN_AS_NODE
    const child = spawn(process.execPath, [bin, '--profile', profile, '--no-open', '--port', '0'], {
      cwd: DSH_ROOT, env: environment, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let settled = false, buffer = '', tail = ''
    const finish = (error, url) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error); else resolveKernel({ child, url })
    }
    const timer = setTimeout(() => {
      finish(new Error('等待 DSH 内核启动超时；内核日志末行：' + (tail.trim().split('\n').pop() ?? '（无输出）')))
    }, 120000)
    const watch = chunk => {
      buffer += chunk
      tail = (tail + chunk).slice(-4000)
      const matched = URL_PATTERN.exec(buffer)
      if (matched) finish(null, matched[1])
    }
    child.stdout.on('data', watch)
    child.stderr.on('data', chunk => {
      tail = (tail + chunk).slice(-4000)
      watch(chunk)
    })
    child.once('error', error => finish(error))
    child.once('close', code => finish(new Error('DSH 内核启动失败（退出码 ' + String(code) + '）：'
      + (tail.trim().split('\n').pop() ?? '（无输出）'))))
  })
}

function stopProcess(pid) {
  if (process.platform !== 'win32') {
    try { process.kill(pid, 'SIGTERM') } catch { /* already gone */ }
    return
  }
  spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
}

async function main() {
  const home = resolve(argument('home') ?? process.env.JWS_WORKBENCH_HOME ?? WORKBENCH_HOME)
  const dist = resolve(argument('dist') ?? process.env.JWS_WORKBENCH_DIST ?? DEFAULT_DIST)
  const profile = argument('profile') ?? process.env.JWS_WORKBENCH_PROFILE ?? 'workbench'
  const reuse = process.argv.includes('--reuse') || process.env.JWS_WORKBENCH_REUSE === '1'

  if (!existsSync(join(dist, 'index.html'))) {
    throw new Error('找不到工作台前端构建产物：' + dist + '（运行 sync-dist.mjs 或传 --dist）')
  }

  let kernelUrl = argument('kernel') ?? process.env.JWS_WORKBENCH_KERNEL
  let owned = null
  if (kernelUrl === undefined && reuse) {
    kernelUrl = await discoverKernel(resolve(argument('reuse-home') ?? join(homedir(), '.dsh')))
    if (kernelUrl !== undefined) log('复用已运行的内核：' + new URL(kernelUrl).origin)
  }
  if (kernelUrl === undefined) {
    const bin = kernelBinary()
    if (bin === undefined) throw new Error('找不到 dsh 启动器：' + DSH_ROOT)
    if (!existsSync(join(home, 'profiles', profile))) {
      throw new Error('还没有工作台自己的内核配置 ' + join(home, 'profiles', profile)
        + '；先运行 node workbench/separate-kernel.mjs')
    }
    log('启动 Jws 自己的内核：profile=' + profile + '，数据目录=' + home)
    owned = await spawnKernel({ bin, home, profile })
    kernelUrl = owned.url
  }
  if (!(await kernelAccepts(kernelUrl))) {
    throw new Error('内核不响应：' + new URL(kernelUrl).origin)
  }

  const token = argument('token') ?? process.env.JWS_WORKBENCH_TOKEN
  const host = createWorkbenchHost({
    kernelUrl, distDir: dist, ...(token === undefined ? {} : { token }), log,
    verbose: process.env.JWS_WORKBENCH_LOG === '1',
  })
  const port = await host.listen(Number(argument('port') ?? 0))
  const origin = `http://127.0.0.1:${String(port)}`
  const launchUrl = host.launchUrl(origin)

  mkdirSync(join(import.meta.dirname), { recursive: true })
  writeFileSync(join(import.meta.dirname, 'runtime.json'), JSON.stringify({
    url: launchUrl,
    origin,
    kernel: new URL(kernelUrl).origin,
    kernelOwned: owned !== null,
    kernelPid: owned?.child.pid ?? null,
    pid: process.pid,
    startedAt: new Date().toISOString(),
  }, null, 2) + '\n')

  say('个人工作台（Jws 托管）：' + launchUrl)
  say('__JWS_WORKBENCH_URL__ ' + launchUrl)

  let stopping = false
  const stop = async () => {
    if (stopping) return
    stopping = true
    if (owned?.child.pid !== undefined) stopProcess(owned.child.pid)
    await host.close().catch(() => {})
    process.exit(0)
  }
  process.on('SIGINT', () => { void stop() })
  process.on('SIGTERM', () => { void stop() })
  // A parent that dies must not leave a kernel behind.
  process.on('disconnect', () => { void stop() })
  owned?.child.once('close', code => {
    if (stopping) return
    log('内核退出：' + String(code) + '；宿主关闭')
    void host.close().catch(() => {})
    process.exit(1)
  })
}

main().catch(error => {
  log('启动失败：' + error.message)
  process.exit(1)
})
