import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WorkbenchService } from '../core/service.mjs';

const ROOT = resolve(import.meta.dirname, '../..');

function fixture(t, inspector) {
  const path = mkdtempSync(join(tmpdir(), 'jws-arch-'));
  const project = join(path, 'project');
  mkdirSync(project, { recursive: true });
  const service = new WorkbenchService({
    root: ROOT,
    dataDir: join(path, 'data'),
    legacyHome: join(path, 'previous'),
    orchestratorRoot: join(path, 'luyou'),
    projectsBoundary: path,
    kernelFactory: async () => ({ start: async () => {}, run: async () => ({ finalResponse: '好', events: [] }), close: async () => {} }),
    ...(inspector ? { orchestratorInspector: inspector } : {}),
  });
  t.after(async () => { await service.stop(); rmSync(path, { recursive: true, force: true }); });
  return { service, path, project };
}

const offline = () => ({ available: false, bridge: 'offline', codexAvailable: false, antigravity: { cliAvailable: false, cliPath: null, appPath: null } });

test('日常事务自动走简单链路，任务上留下判断理由', async t => {
  const { service, project } = fixture(t, offline);
  const { task } = service.createTask({ prompt: '提醒我周五整理日程，记录一下', cwd: project });
  assert.equal(task.level, 'simple');
  assert.equal(task.workflow, 'dsh');
  assert.equal(task.chain.stages.length, 4);
  assert.ok(task.triage.some(reason => reason.text.includes('提醒')));
});

test('复杂任务由 Antigravity 派工、Codex 独立验收', async t => {
  const { service, project } = fixture(t, () => ({ available: true, bridge: 'running', codexAvailable: true, antigravity: { cliAvailable: true, cliPath: 'agy.exe', appPath: null } }));
  mkdirSync(join(project, '.git'), { recursive: true });
  const { task } = service.createTask({ prompt: '实现导出功能并补测试', cwd: project });
  assert.equal(task.level, 'complex');
  assert.equal(task.workflow, 'managed');
  assert.equal(task.manager, 'antigravity');
  assert.deepEqual(task.chain.reviewers, ['codex']);
  assert.ok(task.chain.stages.some(stage => stage.id === 'review:codex'));
  assert.equal(task.chain.stages.at(-1).id, 'push');
  assert.equal(task.push, false, '没要求推送时不能自己推');
});

test('重大任务要两道验收，推送才算终点', async t => {
  const { service, project } = fixture(t, () => ({ available: true, bridge: 'running', codexAvailable: true, antigravity: { cliAvailable: true, cliPath: 'agy.exe', appPath: null } }));
  mkdirSync(join(project, '.git'), { recursive: true });
  const { task } = service.createTask({ prompt: '把支付接回去并上线，发布到生产环境', cwd: project, push: true });
  assert.equal(task.level, 'major');
  assert.equal(task.manager, 'antigravity');
  assert.deepEqual(task.chain.reviewers, ['codex', 'antigravity']);
  assert.equal(task.push, true);
  assert.equal(task.chain.stages.filter(stage => stage.id.startsWith('review:')).length, 2);
});

test('总控不可用时复杂任务退回简单链路，并写明原因', async t => {
  const { service, project } = fixture(t, offline);
  const { task } = service.createTask({ prompt: '实现导出功能并补测试', cwd: project });
  assert.equal(task.level, 'simple');
  assert.equal(task.workflow, 'dsh');
  assert.ok(task.triage.some(reason => reason.text.includes('总控链路不可用')));
});

test('显式指定级别优先于自动判断', async t => {
  const { service, project } = fixture(t, offline);
  const { task } = service.createTask({ prompt: '实现导出功能并补测试', cwd: project, level: 'simple' });
  assert.equal(task.level, 'simple');
  assert.equal(task.workflow, 'dsh');
  assert.ok(task.triage.some(reason => reason.text.includes('你指定了')));
});

test('简单任务从未完成的运行里拿得到链路进度', async t => {
  const { service, project } = fixture(t, offline);
  const { task } = service.createTask({ prompt: '提醒我明天交报告', cwd: project });
  const detail = service.detail(task.id);
  const chain = detail.runs[0]?.chain ?? detail.task.chain;
  assert.equal(chain.level, 'simple');
  assert.ok(Array.isArray(chain.stages));
});

test('复杂任务的闸门在只有一名验收人时不放行', async t => {
  const { service, project } = fixture(t, () => ({ available: true, bridge: 'running', codexAvailable: true, antigravity: { cliAvailable: true, cliPath: 'agy.exe', appPath: null } }));
  mkdirSync(join(project, '.git'), { recursive: true });
  const { task } = service.createTask({ prompt: '把支付接回去并上线，发布到生产环境', cwd: project });
  const chain = service.detail(task.id).task.chain;
  assert.equal(chain.level, 'major');
  const run = service.state.runs.find(row => row.taskId === task.id);
  const derived = service.chainOf(run);
  assert.equal(derived.gate.pass, false);
  assert.deepEqual(derived.gate.waiting, ['codex', 'antigravity']);
});
