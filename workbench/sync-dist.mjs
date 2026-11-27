/**
 * Mirror the workbench frontend build from the DSH checkout into Jws.
 *
 * The build is a plain static directory; once mirrored, Jws serves the page on
 * its own and only talks to the kernel for data and streams. Run this after a
 * DSH frontend rebuild.
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

const SOURCE = resolve(process.argv[2] ?? 'D:\\app\\deepseek-harness\\apps\\workbench-web\\dist')
const TARGET = resolve(process.argv[3] ?? join(import.meta.dirname, 'dist'))

if (!existsSync(join(SOURCE, 'index.html'))) {
  console.error('找不到前端构建产物：' + SOURCE)
  process.exit(1)
}

// Robocopy mirrors incrementally (only changed files) and skips source maps,
// which the page never asks for.
const result = spawnSync('robocopy.exe', [
  SOURCE, TARGET, '/MIR', '/XF', '*.map', '/NFL', '/NDL', '/NJH', '/NJS', '/R:1', '/W:1',
], { stdio: 'inherit' })

// Robocopy reports 1 for "copied", 2 for "extra files removed"; both are success.
if (result.status !== 0 && result.status !== 1 && result.status !== 2) {
  console.error('镜像失败，退出码 ' + String(result.status))
  process.exit(1)
}
console.log('已镜像到 ' + TARGET)
