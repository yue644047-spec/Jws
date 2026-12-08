import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveStudioConfig } from '../server/config.ts';
import type { PipelineRunners } from '../server/runners.ts';
import { StudioService } from '../server/studio.ts';
import { LiveWorkspaceMonitor } from '../server/watcher.ts';

function initTempGitRepo(root: string): string {
  const repo = join(root, 'demo-project');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@jws.local'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'JwsTest'], { cwd: repo, stdio: 'ignore' });
  writeFileSync(join(repo, 'app.ts'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
  return repo;
}

async function waitForThreadSettled(studio: StudioService, id: string, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const t = studio.getThread(id);
    if (t.status !== 'running') return t;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('Thread did not settle in time');
}

test('直接发消息开新一轮会清掉服务重启留下的中断标记', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-interrupt-reset-'));
  const monitor = new LiveWorkspaceMonitor();
  try {
    const repo = initTempGitRepo(root);
    const config = resolveStudioConfig({
      jwsRoot: repo,
      projectsRoot: root,
      studioDataDir: join(root, '.studio'),
    });
    const runners: PipelineRunners = {
      async runCodex() {
        return '## 1. 读取\n已读取\n## 2. 计划\n实现\n## 3. 验收\n通过';
      },
      async runDeepSeek() {
        return { finalResponse: '已完成修改', finishReason: 'stop', truncated: false, stepsUsed: 3 };
      },
      async runAntigravity() {
        return '核对全部改动无误\nDECISION: PASS';
      },
      async dispose() {},
    };

    const studio = new StudioService(config, runners, monitor);
    const thread = studio.createThread({ cwd: repo, mode: 'pipeline' });

    // 复现 --watch 重启后的磁盘状态：宿主被杀，线程落成 cancelled 且带 interruptKind=cancelled，
    // 用户没有点“继续”，而是直接发了一条新消息。
    const raw = studio.getThread(thread.id);
    raw.status = 'cancelled';
    raw.interruptKind = 'cancelled';

    const started = studio.sendMessage(thread.id, { text: '卡住了' });
    assert.equal(started.interruptKind, null, '新一轮不得带着上一轮的中断标记进入提示词');

    const settled = await waitForThreadSettled(studio, thread.id);
    assert.equal(settled.status, 'completed');
    assert.equal(settled.interruptKind, null);
    assert.equal(settled.reviewDecision, 'PASS');
  } finally {
    monitor.dispose();
    await new Promise(r => setTimeout(r, 60));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
