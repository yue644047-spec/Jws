/**
 * 开发入口（对应 `pnpm dev`）。
 *
 * 为什么不直接用 `node --watch workbench/start.mjs --dev`：
 * `--watch` 会监听整条依赖图，保存 `workbench/server/handler.ts` 一行代码就会重启宿主进程，
 * 正在跑的 agent 任务被就地中断（线程停在 running + cancelled 的矛盾状态），SSE 也全部断开。
 * 现在 handler.ts 改由进程内热替换接管（workbench/hot-server.mjs），
 * 因此这里用 `--watch-path` 精确列出「仍然需要整进程重启」的文件，
 * 并把 handler.ts 排除在外。
 */
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const HOT_FILE = join(ROOT, 'workbench', 'server', 'handler.ts');

function collect(dir, accept, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      collect(full, accept, out);
    } else if (accept(full)) {
      out.push(full);
    }
  }
  return out;
}

const restartPaths = [
  ...collect(join(ROOT, 'workbench', 'server'), file => file.endsWith('.ts') && resolve(file) !== HOT_FILE),
  ...collect(join(ROOT, 'workbench', 'shared'), file => file.endsWith('.ts')),
  ...collect(join(ROOT, 'hub', 'src'), file => file.endsWith('.ts')),
  join(ROOT, 'workbench', 'start.mjs'),
  join(ROOT, 'workbench', 'host.mjs'),
  join(ROOT, 'workbench', 'hot-server.mjs'),
];

const child = spawn(
  process.execPath,
  [...restartPaths.map(path => '--watch-path=' + path), join(ROOT, 'workbench', 'start.mjs'), '--dev', ...process.argv.slice(2)],
  { cwd: ROOT, stdio: 'inherit', windowsHide: true },
);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (!child.killed) child.kill(signal);
  });
}
child.once('exit', code => process.exit(code ?? 0));
