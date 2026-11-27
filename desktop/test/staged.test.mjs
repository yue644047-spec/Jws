import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { WorkbenchService } from '../core/service.mjs';

const ROOT = resolve(import.meta.dirname, '../..');
const ID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/;

function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jws-staged-'));
  const project = join(root, 'project');
  const bridge = join(root, 'luyou');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(join(bridge, '.luyou', 'jobs'), { recursive: true });
  mkdirSync(join(bridge, '.luyou', 'reviews'), { recursive: true });
  const service = new WorkbenchService({
    root: ROOT,
    dataDir: join(root, 'data'),
    projectsBoundary: root,
    orchestratorRoot: bridge,
    kernelFactory: async () => ({ start: async () => {}, run: async () => ({ finalResponse: '', events: [] }), close: async () => {} }),
    orchestratorInspector: () => ({ available: true, bridge: 'running', codexAvailable: true, antigravity: { cliAvailable: true, cliPath: 'agy.exe', appPath: null } }),
    managerRunner: options.runner,
  });
  t.after(async () => { await service.stop(); rmSync(root, { recursive: true, force: true }); });
  return { service, project, bridge };
}

function readJob(bridge, id) {
  return JSON.parse(readFileSync(join(bridge, '.luyou', 'jobs', id + '.json'), 'utf8'));
}
function writeJob(bridge, id, job) {
  writeFileSync(join(bridge, '.luyou', 'jobs', id + '.json'), JSON.stringify(job, null, 2));
}

/** Antigravity 的 CLI 用 stream-json 交回结果，桩也要照这个格式。 */
function output(adapter, text) {
  return adapter === 'antigravity' ? JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: text, conversation_id: 'stub' } }) : text;
}

/** 模拟三方：派工进程、DeepSeek 交回、验收进程各干各的。 */
function runnerFor(bridge, options = {}) {
  return async (adapter, prompt) => {
    const id = prompt.match(ID)?.[1];
    if (!id) throw new Error('提示里没有任务 ID');
    if (prompt.includes('只负责拆解与派工')) {
      const reviewers = prompt.match(/--reviewers ([a-z,]+)/)?.[1]?.split(',') ?? [];
      writeJob(bridge, id, { version: 1, id, project: join(bridge, '..', 'project'), sessionId: 'session-' + id, state: 'awaiting_review', round: 1, lastRound: 1, lastResponse: '已实现并自测', reviews: [], ...(reviewers.length ? { reviewers } : {}) });
      return { exitCode: 0, stdout: output(adapter, '派工完成，任务 ID：' + id) };
    }
    if (prompt.includes('验收人（本轮第')) {
      const reviewer = prompt.match(/第 ([a-z]+) 道独立验收/)?.[1];
      const job = readJob(bridge, id);
      if (options.skipReport) return { exitCode: 0, stdout: output(adapter, '看完了') };
      const verdict = options.verdict ?? 'pass';
      const reportPath = join(bridge, '.luyou', 'reviews', id + '-' + randomUUID() + '.json');
      writeFileSync(reportPath, JSON.stringify({ reviewer, verdict, summary: verdict === 'pass' ? '检查通过' : '有问题', findings: verdict === 'pass' ? [] : [{ file: 'a.cs' }], checks: [{ name: '构建', result: verdict === 'pass' ? 'passed' : 'failed', evidence: '已运行' }] }));
      job.reviews = [...(job.reviews ?? []), { reviewer, verdict, path: reportPath, at: new Date().toISOString() }];
      job.review = job.reviews.at(-1);
      const required = job.reviewers ?? [reviewer];
      const passed = new Set(job.reviews.filter(row => row.verdict === 'pass').map(row => row.reviewer));
      job.state = verdict !== 'pass' ? 'changes_requested' : required.every(name => passed.has(name)) ? 'approved' : 'reviewing';
      writeJob(bridge, id, job);
      return { exitCode: 0, stdout: output(adapter, reviewer + ' 验收：' + verdict) };
    }
    return { exitCode: 0, stdout: output(adapter, '其他角色，不做动作') };
  };
}

async function settle(service) {
  await service.tick();
  await Promise.all([...service.running.values()].map(control => control.done));
}

test('复杂任务：Antigravity 派工、DeepSeek 交回、Codex 验收后才算完成', async t => {
  const { service, project, bridge } = fixture(t, { runner: runnerFor(null) });
  // runner 需要 bridge 路径，fixture 里拿不到，用闭包补上
  const runner = runnerFor(bridge);
  service.managerRunner = runner;
  const { task } = service.createTask({ prompt: '实现导出功能并补测试', cwd: project });
  assert.equal(task.level, 'complex');
  assert.equal(task.execution, 'staged');
  assert.deepEqual(task.chain.reviewers, ['codex']);
  await settle(service);
  const run = service.detail(task.id).runs[0];
  assert.equal(run.status, 'completed');
  const job = readJob(bridge, run.managedJobId);
  assert.equal(job.state, 'approved');
  assert.deepEqual(job.reviews.map(row => row.reviewer), ['codex']);
  assert.ok(run.events.some(event => event.text.includes('派工')));
  assert.ok(run.events.some(event => event.text.includes('Codex 开始独立验收')));
  assert.ok(run.events.some(event => event.text.includes('闸门通过')));
  assert.ok(existsSync(join(run.handoffDir, 'requirement.md')));
});

test('重大任务：Codex 与 Antigravity 两道验收都通过才完成', async t => {
  const { service, project, bridge } = fixture(t);
  service.managerRunner = runnerFor(bridge);
  const { task } = service.createTask({ prompt: '把支付接回去并上线，发布到生产环境', cwd: project });
  assert.equal(task.level, 'major');
  assert.deepEqual(task.chain.reviewers, ['codex', 'antigravity']);
  await settle(service);
  const run = service.detail(task.id).runs[0];
  assert.equal(run.status, 'completed');
  const job = readJob(bridge, run.managedJobId);
  assert.equal(job.state, 'approved');
  assert.deepEqual(job.reviews.map(row => row.reviewer), ['codex', 'antigravity']);
});

test('第一道验收要求返工时链路停下，不进入第二道', async t => {
  const { service, project, bridge } = fixture(t);
  service.managerRunner = runnerFor(bridge, { verdict: 'needs_changes' });
  const { task } = service.createTask({ prompt: '把支付接回去并上线，发布到生产环境', cwd: project });
  await settle(service);
  const run = service.detail(task.id).runs[0];
  assert.equal(run.status, 'needs_attention');
  assert.match(run.error, /验收未通过/);
  const job = readJob(bridge, run.managedJobId);
  assert.equal(job.state, 'changes_requested');
  assert.deepEqual(job.reviews.map(row => row.reviewer), ['codex']);
});

test('验收人没有提交报告时闸门不放行', async t => {
  const { service, project, bridge } = fixture(t);
  service.managerRunner = runnerFor(bridge, { skipReport: true });
  const { task } = service.createTask({ prompt: '实现导出功能并补测试', cwd: project });
  await settle(service);
  const run = service.detail(task.id).runs[0];
  assert.equal(run.status, 'needs_attention');
  assert.match(run.error, /没有提交验收报告/);
});
