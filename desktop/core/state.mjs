import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

export function id() { return randomBytes(12).toString('hex'); }
export function atomicWrite(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = path + '.' + process.pid + '.' + id() + '.tmp';
  try {
    writeFileSync(temporary, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flush: true });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

export class WorkbenchState {
  constructor(path) {
    this.path = path;
    this.value = { version: 1, tasks: [], runs: [], notes: [] };
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      if (parsed.version !== 1 || !['tasks', 'runs', 'notes'].every(key => Array.isArray(parsed[key]))) throw new Error('工作台状态文件不可识别，已保留原文件');
      this.value = parsed;
    }
    let recovered = false;
    for (const run of this.value.runs) if (['running', 'cancelling'].includes(run.status)) {
      run.status = 'interrupted'; run.finishedAt = Date.now(); run.error = '上次运行被中断；请核对工作区后再执行'; recovered = true;
    }
    if (recovered) this.save();
  }
  save() {
    const active = this.value.runs.filter(run => ['queued', 'running', 'cancelling'].includes(run.status));
    const ended = this.value.runs.filter(run => !active.includes(run)).slice(-150);
    this.value.runs = [...ended, ...active].sort((a, b) => a.createdAt - b.createdAt);
    atomicWrite(this.path, this.value);
  }
}
