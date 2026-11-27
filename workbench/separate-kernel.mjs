/**
 * Give the workbench a kernel home of its own.
 *
 * The desktop app and the workbench must be able to run at the same time, so
 * they cannot share a DSH home: two kernels on one home fight over the session
 * store, the memory database and the todo board. This script copies the current
 * home and the profile behind the desktop app into a separate workbench home,
 * then rewrites the absolute paths inside the copy so nothing points back.
 *
 * Run it once. Re-running is safe but additive: newer files from the DSH home
 * are copied over, and files that already exist only in the workbench home are
 * left alone.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'

function argument(name) {
  const index = process.argv.indexOf('--' + name)
  return index === -1 ? undefined : process.argv[index + 1]
}

const FROM = resolve(argument('from') ?? join(homedir(), '.dsh'))
const HOME = resolve(argument('home') ?? 'D:\\app\\Jws\\data\\kernel-home')
const PROFILE = argument('profile') ?? 'workbench'
const SOURCE_PROFILE = join(FROM, 'profiles', 'desktop')
const TARGET_PROFILE = join(HOME, 'profiles', PROFILE)

/** Regenerated on demand; copying them only wastes disk and time. */
const HOME_EXCLUDES = ['profiles', 'cache', 'lsp', 'chrome-companion', '_retired-profiles', 'dsh-runtimes', 'liveshare', 'logs']
/** Personal scratch, models and reports that live inside the profile but are not configuration. */
const PROFILE_EXCLUDES = ['node_modules', 'voice-wake', 'rail-anim', '_report', '_tmp', 'docx-work', 'docx-work2', '_scratch', '_arch', 'store', 'out', '.pnpm']

function robocopy(from, to, excludes) {
  const args = [from, to, '/E', '/MT:16', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/XD', ...excludes]
  const result = spawnSync('robocopy.exe', args, { stdio: 'inherit' })
  // Robocopy reports 0-7 for success of various kinds; 8 and up are failures.
  if (result.status !== null && result.status >= 8) throw new Error('robocopy 失败，退出码 ' + String(result.status))
}

const TEXT_EXTENSIONS = new Set(['.yml', '.yaml', '.json', '.mjs', '.js', '.md', '.txt', '.csv', '.ts'])

function rewrite(dir, pairs) {
  let changed = 0
  const walk = current => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) { walk(full); continue }
      const dot = entry.name.lastIndexOf('.')
      if (dot < 0 || !TEXT_EXTENSIONS.has(entry.name.slice(dot).toLowerCase())) continue
      if (statSync(full).size > 4 * 1024 * 1024) continue
      const before = readFileSync(full, 'utf8')
      let after = before
      for (const [from, to] of pairs) after = after.split(from).join(to)
      if (after !== before) { writeFileSync(full, after); changed += 1 }
    }
  }
  walk(dir)
  return changed
}

function junction(target, source) {
  if (existsSync(target)) return false
  const result = spawnSync('cmd.exe', ['/c', 'mklink', '/J', target, source], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error('创建 node_modules 联接失败：' + (result.stderr || result.stdout || ''))
  return true
}

if (process.platform !== 'win32') {
  console.error('这一步依赖 Windows 目录联接')
  process.exit(1)
}
if (!existsSync(join(FROM, 'sessions')) || !existsSync(join(SOURCE_PROFILE, 'cordis.patch.yml'))) {
  console.error('没找到 DSH 的数据目录或 desktop 配置：' + FROM)
  process.exit(1)
}
if (resolve(HOME) === resolve(FROM)) {
  console.error('工作台的数据目录不能和 DSH 的相同')
  process.exit(1)
}

console.log('数据目录：' + HOME)
console.log('配置拷贝：' + SOURCE_PROFILE + ' -> ' + TARGET_PROFILE)
robocopy(FROM, HOME, HOME_EXCLUDES)
robocopy(SOURCE_PROFILE, TARGET_PROFILE, PROFILE_EXCLUDES)

const pairs = [
  [SOURCE_PROFILE.replaceAll('\\', '/'), TARGET_PROFILE.replaceAll('\\', '/')],
  [SOURCE_PROFILE, TARGET_PROFILE],
  [FROM.replaceAll('\\', '/'), HOME.replaceAll('\\', '/')],
  [FROM, HOME],
]
const rewrote = rewrite(TARGET_PROFILE, pairs)
const linked = junction(join(TARGET_PROFILE, 'node_modules'), join(SOURCE_PROFILE, 'node_modules'))

console.log('改写绝对路径的文件：' + String(rewrote))
console.log(linked ? '已为 node_modules 建联接（插件用的还是 DSH 安装里的包）' : 'node_modules 联接已存在')
console.log('完成。工作台会用自己的数据目录和 workbench 配置启动，不再读写 DSH 那份。')
