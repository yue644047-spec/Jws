import assert from 'node:assert/strict';
import test from 'node:test';
import { stagePresentationStatus, threadPresentation } from '../frontend/src/threadPresentation.ts';
import type { PipelineThread } from '../frontend/src/types.ts';

function thread(overrides: Partial<PipelineThread> = {}): PipelineThread {
  return {
    id: 'thread', title: '工作台优化', cwd: 'D:\\app\\Jws', projectName: 'Jws',
    mode: 'pipeline', status: 'idle', pinned: false, provider: 'deepseek', model: 'deepseek-flash',
    createdAt: 1, updatedAt: 2, lastError: null, reviewDecision: null, round: 1,
    stages: [{ id: 'deepseek_dev', actor: 'DeepSeek', title: '开发', status: 'running', startedAt: 1, finishedAt: null, summary: '', artifactName: null }],
    messages: [], artifacts: [], ...overrides,
  };
}

test('a stopped thread never presents a stale stage as running or assumes a server restart', () => {
  for (const status of ['cancelled', 'failed', 'waiting_human', 'needs_rework', 'completed'] as const) {
    const snapshot = thread({ status, lastError: status === 'cancelled' ? '任务已由用户取消' : null });
    const before = structuredClone(snapshot);
    assert.notEqual(stagePresentationStatus(snapshot.stages[0], snapshot.status), 'running');
    assert.doesNotMatch(threadPresentation(snapshot).description, /服务重启/u);
    assert.deepEqual(snapshot, before, 'presentation must not mutate persisted state');
  }
});

test('completion only claims review success when the stored decision passed', () => {
  assert.doesNotMatch(threadPresentation(thread({ status: 'completed' })).label, /验收通过/u);
  assert.match(threadPresentation(thread({ status: 'completed', reviewDecision: 'PASS' })).label, /验收通过/u);
  assert.notEqual(threadPresentation(thread({ status: 'running', reviewDecision: 'PASS' })).tone, 'completed');
});

test('pause and failure reasons remain available to guide recovery', () => {
  const paused = thread({ status: 'waiting_human', pauseReason: '预算已达上限，请人工确认' });
  assert.equal(threadPresentation(paused).description, paused.pauseReason);
  const failed = thread({ status: 'failed', lastError: '验收工具不可用' });
  assert.equal(threadPresentation(failed).description, failed.lastError);
  const cancelled = thread({ status: 'cancelled', lastError: '连接中断，已保留执行上下文' });
  assert.equal(threadPresentation(cancelled).description, cancelled.lastError);
});

test('active and completed stages keep their actual presentation status', () => {
  const active = thread({ status: 'running' });
  assert.equal(stagePresentationStatus(active.stages[0], active.status), 'running');
  const completed = { ...active.stages[0], status: 'completed' as const };
  assert.equal(stagePresentationStatus(completed, 'cancelled'), 'completed');
});
