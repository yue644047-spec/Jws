import { existsSync, statSync, readFileSync, accessSync, constants } from 'node:fs';
import { join, resolve, dirname, extname, delimiter, isAbsolute } from 'node:path';
import { spawn } from 'node:child_process';

export const CLI_DEFINITIONS = [
  { id: 'codex', name: 'Codex', description: '代码修改、检查与工程任务', args: ['exec', '--skip-git-repo-check', '--sandbox', 'workspace-write', '--color', 'never', '-'], packages: ['@openai/codex'] },
  { id: 'claude', name: 'Claude Code', description: '代码分析与长任务协作', args: ['--print', '--permission-mode', 'default'], packages: ['@anthropic-ai/claude-code'] },
  { id: 'gemini', name: 'Gemini CLI', description: '资料研究与代码分析', args: ['--output-format', 'text', '--approval-mode', 'default'], packages: ['@google/gemini-cli'] },
  { id: 'opencode', name: 'OpenCode', description: '多模型工程任务', args: ['run'], packages: ['opencode-ai', '@opencode/cli'] }
];

function file(path) { try { return statSync(path).isFile(); } catch { return false; } }

/** Resolve npm shims to their Node entry so prompts never pass through cmd.exe. */
function npmEntry(path, definition) {
  for (const pkg of definition.packages) {
    const root = join(dirname(path), 'node_modules', pkg);
    try {
      const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
      const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.[definition.id];
      if (typeof bin !== 'string') continue;
      const entry = resolve(root, bin);
      if (file(entry)) return { command: process.execPath, prefix: [entry], path };
    } catch { /* An unrelated or incomplete package is not an executable adapter. */ }
  }
  return null;
}

export function discoverHarnesses(environment = process.env) {
  const pathValue = Object.entries(environment).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? '';
  const paths = [...new Set(pathValue.split(delimiter).map(value => value.replace(/^"|"$/g, '')).filter(value => isAbsolute(value)))];
  return CLI_DEFINITIONS.map(definition => {
    let launch = null;
    for (const directory of paths) {
      for (const suffix of process.platform === 'win32' ? ['.exe', '.cmd', ''] : ['']) {
        const path = join(directory, definition.id + suffix);
        if (!file(path)) continue;
        if (suffix === '.cmd') launch = npmEntry(path, definition);
        else {
          try { accessSync(path, process.platform === 'win32' ? constants.F_OK : constants.X_OK); launch = { command: path, prefix: [], path }; }
          catch { continue; }
        }
        if (launch) break;
      }
      if (launch) break;
    }
    return { ...definition, available: Boolean(launch), path: launch?.path ?? null, launch };
  });
}

/** Stop the owned process tree; only a PID returned by our own spawn is accepted. */
export function terminateProcess(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    const killer = spawn(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.on('error', () => child.kill());
    killer.on('exit', code => { if (code) child.kill(); });
  } else {
    try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill(); }
  }
}

/** Execute one discovered CLI with a stdin prompt, fixed argv and bounded output. */
export async function runHarness(id, prompt, cwd, { signal, timeoutMs = 300_000, environment = process.env, adapters, onOutput, maxPromptLength = 30_000, inputData, outputLimit = 24_000 } = {}) {
  const adapter = (adapters ?? discoverHarnesses(environment)).find(row => row.id === id && row.available);
  if (!adapter?.launch) throw new Error('本机未发现可直接调用的 ' + id);
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > maxPromptLength) throw new Error('委派内容需为 1–' + maxPromptLength + ' 字');
  if (!isAbsolute(cwd) || !existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Error('委派工作目录不存在');
  if (signal?.aborted) throw signal.reason ?? new Error('委派已取消');
  return await new Promise((resolveRun, reject) => {
    const child = spawn(adapter.launch.command, [...adapter.launch.prefix, ...adapter.args], {
      cwd, env: environment, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe']
    });
    let stdout = '', stderr = '', timedOut = false, cancelled = false, settled = false;
    const timer = setTimeout(() => { timedOut = true; terminateProcess(child); }, timeoutMs);
    const abort = () => { cancelled = true; terminateProcess(child); };
    signal?.addEventListener('abort', abort, { once: true });
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-outputLimit); onOutput?.(chunk); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-12_000); });
    child.stdin.on('error', () => { /* Early process exit is reported by close/error. */ });
    child.once('error', error => { if (settled) return; settled = true; cleanup(); reject(error); });
    child.once('close', (code, exitSignal) => {
      if (settled) return; settled = true; cleanup();
      if (cancelled) { reject(new Error('委派已取消')); return; }
      if (timedOut) { reject(new Error('委派超过时限，已停止进程')); return; }
      resolveRun({ harness: id, exitCode: code, signal: exitSignal, stdout, stderr });
    });
    child.stdin.end(inputData ?? (prompt + '\n'));
  });
}
