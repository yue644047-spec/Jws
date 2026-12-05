import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer, request as httpRequest } from 'node:http';
import { join, resolve, sep } from 'node:path';
import { ProjectManagerService, parseProjectAgentPlan } from '../server/project-manager.ts';
import type { DeepSeekRunRequest, DeepSeekRunOutput } from '../server/runners.ts';
import type { PipelineThread, StudioProject } from '../server/types.ts';
import { createStudioApiHandler } from '../server/handler.ts';
import { resolveStudioConfig } from '../server/config.ts';
import { LiveWorkspaceMonitor } from '../server/watcher.ts';
import type { StudioService } from '../server/studio.ts';

const task = (id: string, role: string, dependsOn: string[] = []) => ({ id, role, dependsOn, title: id, instruction: `处理 ${id}`, acceptance: '产物包含来源、边界和下一步' });
const plan = { summary: '收集资料后分析、撰写算法并拆解项目', tasks: [task('collect', 'collect'), task('analyze', 'analyze', ['collect']), task('algorithm', 'algorithm', ['analyze']), task('decompose', 'decompose', ['algorithm'])] };
const output = (text: string): DeepSeekRunOutput => ({ finalResponse: text, finishReason: 'stop' });

function fixture(t: TestContext) {
  const base = resolve(tmpdir(), 'jws-project-manager-tests');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'case-'));
  t.after(async () => { assert.ok(resolve(dir).startsWith(base + sep)); await rm(dir, { recursive: true, force: true }); });
  const projects: StudioProject[] = ['one', 'two', 'three'].map(id => {
    const cwd = join(dir, id); mkdirSync(cwd);
    writeFileSync(join(cwd, 'README.md'), `# ${id}\n项目资料 ${id}`);
    return { id, name: id, cwd, description: `目标 ${id}`, pinned: false, previewUrl: null, demoEntry: null, createdAt: 1, updatedAt: 2 };
  });
  const calls: DeepSeekRunRequest[] = [];
  const thread = { id: 'private-session', projectId: 'two', cwd: projects[1].cwd, title: 'private-other-project', status: 'running', updatedAt: 3, messages: [{ role: 'assistant', text: 'private-other-project' }] } as PipelineThread;
  const create = (model?: (request: DeepSeekRunRequest) => Promise<DeepSeekRunOutput>) => new ProjectManagerService(dir, {
    projects: () => projects, threads: () => [thread],
    model: async request => { calls.push(request); return model ? model(request) : output(request.systemPrompt?.includes('只输出 JSON') ? JSON.stringify(plan) : `# ${request.projectId} 的产物\n按验收标准生成内容，算法执行仍需验证。`); },
  });
  return { dir, projects, calls, create };
}

test('profiles persist independently and session counts do not complete a project', async t => {
  const f = fixture(t);
  const manager = f.create();
  const saved = manager.updateProfile('one', { goal: '做好项目管理', priority: 'high', blockers: '缺少明确的数据来源', nextStep: '先收集资料', targetDate: '2026-12-10' });
  assert.equal(saved.priority, 'high');
  assert.equal(f.create().overview().projects.find(project => project.id === 'one')?.profile.goal, saved.goal);
  const run = manager.start('one', '分析并拆解'); await manager.waitForIdle();
  assert.equal(manager.getRun(run.id).status, 'completed');
  assert.equal(manager.overview().projects.find(project => project.id === 'one')?.profile.status, 'active');
  assert.throws(() => manager.updateProfile('one', { targetDate: '2026-02-30' }), /日期无效/u);
  assert.throws(() => manager.updateProfile('one', { targetDate: '9999-99-99' }), /日期无效/u);
  assert.throws(() => manager.updateProfile('one', { priority: 'urgent' }), /优先级无效/u);
  assert.throws(() => manager.updateProfile('one', { priority: ['high'] }), /优先级无效/u);
  manager.updateProfile('one', { status: 'paused' });
  assert.throws(() => manager.start('one', '继续'), /进行中/u);
});

test('agents execute in dependency order with project-isolated context and persisted artifacts', async t => {
  const f = fixture(t);
  const manager = f.create();
  const run = manager.start('one', '收集分析资料，撰写算法，再拆解项目');
  assert.equal(run.status, 'planning');
  await manager.waitForIdle();
  const result = manager.getRun(run.id);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.tasks.map(task => task.status), ['completed', 'completed', 'completed', 'completed']);
  assert.equal(f.calls.length, 5);
  for (const call of f.calls) {
    assert.equal(call.projectId, 'one'); assert.equal(call.cwd, f.projects[0].cwd);
    assert.equal(call.disableTools, true); assert.equal(call.maxSteps, 1);
    assert.doesNotMatch(call.prompt, /private-other-project/u);
  }
  assert.match(f.calls[2].prompt, /one 的产物/u);
  assert.match(f.calls[3].systemPrompt ?? '', /算法撰写/u);
  assert.equal(result.sources[0].path, 'README.md');
  assert.ok(result.sources.every(source => !/two|three/u.test(source.excerpt)));
  assert.equal(f.create().getRun(run.id).tasks[3].output, result.tasks[3].output);
  assert.equal(manager.overview().runs[0].tasks[0].output, '', 'overview does not transmit all artifact bodies');
});

test('invalid roles, cycles and dangling dependencies fail before dispatching workers', async t => {
  const f = fixture(t);
  for (const invalid of [
    { summary: '', tasks: [task('x', 'shell')] },
    { summary: '', tasks: [task('x', 'collect', ['missing'])] },
    { summary: '', tasks: [task('x', 'collect', ['y']), task('y', 'analyze', ['x'])] },
    { summary: '', tasks: [task('x', 'collect'), task('x', 'analyze')] },
  ]) assert.throws(() => parseProjectAgentPlan(JSON.stringify(invalid)));
  const manager = f.create(async () => output(JSON.stringify({ summary: '', tasks: [task('x', 'shell')] })));
  const run = manager.start('one', '规划'); await manager.waitForIdle();
  assert.equal(manager.getRun(run.id).status, 'failed');
  assert.equal(f.calls.length, 1);
});

test('failed steps resume without repeating completed upstream work', async t => {
  const f = fixture(t);
  let fail = true;
  const manager = f.create(async request => {
    if (request.systemPrompt?.includes('只输出 JSON')) return output(JSON.stringify(plan));
    if (request.systemPrompt?.includes('信息分析') && fail) { fail = false; throw new Error('模型暂时不可用'); }
    return output('完成：' + request.systemPrompt?.slice(0, 24));
  });
  const run = manager.start('one', '开始'); await manager.waitForIdle();
  const stopped = manager.getRun(run.id);
  assert.equal(stopped.status, 'failed'); assert.equal(stopped.tasks[0].status, 'completed'); assert.equal(stopped.tasks[1].status, 'failed');
  const firstOutput = stopped.tasks[0].output;
  manager.resume(run.id); await manager.waitForIdle();
  assert.equal(manager.getRun(run.id).status, 'completed');
  assert.equal(manager.getRun(run.id).tasks[0].output, firstOutput);
  assert.equal(f.calls.filter(call => call.systemPrompt?.includes('资料收集 Agent')).length, 1);
});

test('cancellation preserves completed artifacts and prevents queued downstream execution', async t => {
  const f = fixture(t);
  let notifyStarted!: () => void;
  const started = new Promise<void>(resolve => { notifyStarted = resolve; });
  const manager = f.create(async request => {
    if (request.systemPrompt?.includes('只输出 JSON')) return output(JSON.stringify(plan));
    if (request.systemPrompt?.includes('信息分析')) {
      notifyStarted();
      await new Promise<void>((_, reject) => request.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    }
    return output('已收集来源');
  });
  const run = manager.start('one', '开始'); await started;
  assert.equal(manager.hasActiveRun('one'), true);
  assert.throws(() => manager.start('one', '重复调度'), /正在运行/u);
  assert.throws(() => manager.updateProfile('one', { status: 'completed' }), /先停止/u);
  manager.cancel(run.id); await manager.waitForIdle();
  const result = manager.getRun(run.id);
  assert.equal(manager.hasActiveRun('one'), false);
  assert.equal(result.status, 'cancelled'); assert.equal(result.tasks[0].output, '已收集来源');
  assert.equal(result.tasks[2].status, 'pending'); assert.equal(f.calls.length, 3);
});

test('different projects can collaborate concurrently within the two-project limit', async t => {
  const f = fixture(t);
  const manager = f.create(async request => {
    await new Promise<void>((_, reject) => request.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    return output('');
  });
  const first = manager.start('one', '项目一资料收集');
  const second = manager.start('two', '项目二算法分析');
  assert.throws(() => manager.start('three', '项目三拆解'), /两个项目/u);
  assert.equal(manager.overview().runs.filter(run => run.status === 'planning').length, 2);
  manager.cancel(first.id); manager.cancel(second.id);
  await manager.waitForIdle();
  assert.equal(manager.hasActiveRun('one'), false);
  assert.equal(manager.hasActiveRun('two'), false);
  assert.equal(f.calls.length, 0, 'cancelling before dispatch does not invoke the model');
});

test('failed disk writes retain the saved profile and leave unfinished runs resumable', async t => {
  const f = fixture(t);
  let failAnalysis = true;
  const manager = f.create(async request => {
    if (request.systemPrompt?.includes('只输出 JSON')) return output(JSON.stringify(plan));
    if (request.systemPrompt?.includes('信息分析') && failAnalysis) { failAnalysis = false; throw new Error('暂时不可用'); }
    return output('可恢复产物');
  });
  const run = manager.start('one', '检查保存失败后的恢复'); await manager.waitForIdle();
  const ledger = join(f.dir, 'project-manager.json');
  const backup = ledger + '.backup';
  const saved = readFileSync(ledger, 'utf8');
  renameSync(ledger, backup); mkdirSync(ledger);
  try {
    assert.throws(() => manager.updateProfile('one', { goal: '不应写入的修改' }), /保存失败/u);
    assert.equal(manager.overview().projects.find(project => project.id === 'one')?.profile.goal, '目标 one');
    assert.throws(() => manager.resume(run.id), /保存失败/u);
    assert.equal(manager.getRun(run.id).status, 'failed');
    assert.equal(manager.getRun(run.id).tasks[0].output, '可恢复产物');
    assert.equal(readFileSync(backup, 'utf8'), saved);
  } finally { rmdirSync(ledger); renameSync(backup, ledger); }
  manager.resume(run.id); await manager.waitForIdle();
  assert.equal(manager.getRun(run.id).status, 'completed');
});

test('restart makes interrupted runs explicit and corrupt storage is not overwritten', async t => {
  const f = fixture(t);
  const manager = f.create(); const run = manager.start('one', '开始'); await manager.waitForIdle();
  const path = join(f.dir, 'project-manager.json');
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  raw.runs[0].status = 'running'; raw.runs[0].tasks[3].status = 'running'; raw.runs[0].tasks[3].output = '';
  writeFileSync(path, JSON.stringify(raw));
  const restored = f.create();
  assert.equal(restored.getRun(run.id).status, 'interrupted');
  restored.resume(run.id); await restored.waitForIdle();
  assert.equal(restored.getRun(run.id).status, 'completed');
  writeFileSync(path, '{broken');
  assert.throws(() => f.create().overview(), /保留原文件/u);
  assert.equal(readFileSync(path, 'utf8'), '{broken');
  const malformed = JSON.stringify({ version: 1, profiles: {}, runs: [{ id: 'x', projectId: 'one', tasks: [{}], sources: [] }] });
  writeFileSync(path, malformed);
  assert.throws(() => f.create().overview(), /保留原文件/u);
  assert.equal(readFileSync(path, 'utf8'), malformed);
});

test('truncated model responses are retained as failures rather than completed deliverables', async t => {
  const f = fixture(t);
  const manager = f.create(async () => ({ finalResponse: JSON.stringify(plan), finishReason: 'length', truncated: true }));
  const run = manager.start('one', '开始'); await manager.waitForIdle();
  assert.equal(manager.getRun(run.id).status, 'failed');
  assert.match(manager.getRun(run.id).error ?? '', /截断/u);
  assert.equal(manager.getRun(run.id).tasks.length, 0);
});

test('HTTP routes persist project profiles, start agents, read outputs, and expose validation errors', async t => {
  const f = fixture(t);
  const manager = f.create();
  const monitor = new LiveWorkspaceMonitor();
  const config = resolveStudioConfig({ jwsRoot: f.dir, projectsRoot: f.dir, studioDataDir: f.dir, hubDataDir: f.dir });
  const handler = createStudioApiHandler({ config, studio: { projectManager: manager } as unknown as StudioService, monitor, devMode: false });
  const server = createServer((req, res) => { void handler(req, res); });
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  t.after(async () => { monitor.dispose(); await new Promise<void>(resolveClose => server.close(() => resolveClose())); });
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}/api/studio/project-manager`;
  const request = (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => new Promise<{ status: number; data: Record<string, unknown> }>((resolveRequest, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest(origin + path, { method, agent: false, headers: { 'content-type': 'application/json', ...(payload ? { 'content-length': Buffer.byteLength(payload) } : {}) } }, response => {
      let content = '';
      response.setEncoding('utf8'); response.on('data', chunk => { content += chunk; });
      response.on('end', () => { try { resolveRequest({ status: response.statusCode ?? 0, data: JSON.parse(content) as Record<string, unknown> }); } catch (error) { reject(error); } });
    });
    req.on('error', reject); req.end(payload);
  });
  const write = (path: string, body: unknown, method = 'POST') => request(path, body, method);
  const bad = await write('/projects/one', { priority: ['high'] }, 'PATCH');
  assert.equal(bad.status, 400);
  const missing = await write('/projects/not-found/runs', { request: '开始' }); assert.equal(missing.status, 404);
  const patched = await write('/projects/one', { goal: '接口持久化验证', nextStep: '核对产物' }, 'PATCH'); assert.equal(patched.status, 200);
  const saved = (await request('')).data as unknown as { projects: Array<{ id: string; profile: { goal: string } }> };
  assert.equal(saved.projects.find(project => project.id === 'one')?.profile.goal, '接口持久化验证');
  const started = await write('/projects/one/runs', { request: '收集、分析并拆解' }); assert.equal(started.status, 202);
  const body = started.data as { id: string }; await manager.waitForIdle();
  const result = (await request('/runs/' + body.id)).data as unknown as { status: string; tasks: Array<{ output: string }> };
  assert.equal(result.status, 'completed'); assert.ok(result.tasks.every(task => task.output.length > 0));
  assert.equal((await write('/runs/' + body.id + '/cancel', {})).status, 409);
  assert.equal((await write('/runs/' + body.id + '/resume', {})).status, 409);
});
