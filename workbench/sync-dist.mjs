/**
 * Build the Jws-owned workbench frontend and synchronize its static output.
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const FRONTEND = join(import.meta.dirname, 'frontend')
const SOURCE = join(FRONTEND, 'dist')
const TARGET = join(import.meta.dirname, 'dist')
const PNPM = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'

const build = spawnSync(PNPM, ['--dir', FRONTEND, 'build'], {
  cwd: import.meta.dirname,
  stdio: 'inherit',
  windowsHide: true,
  shell: process.platform === 'win32',
})
if (build.error) throw build.error
if (build.status !== 0) {
  console.error('Jws 前端构建失败，退出码 ' + String(build.status))
  process.exit(1)
}
if (!existsSync(join(SOURCE, 'index.html'))) {
  console.error('Jws 前端构建缺少入口：' + SOURCE)
  process.exit(1)
}

const result = spawnSync('robocopy.exe', [
  SOURCE, TARGET, '/MIR', '/XF', '*.map', '/NFL', '/NDL', '/NJH', '/NJS', '/R:1', '/W:1',
], { stdio: 'inherit' })

// Robocopy reports 0-7 for success, including copied files and removed stale assets.
if (result.status === null || result.status >= 8) {
  console.error('同步失败，退出码 ' + String(result.status))
  process.exit(1)
}
console.log('已构建并同步到 ' + TARGET)
