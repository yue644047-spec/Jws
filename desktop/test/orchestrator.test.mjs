import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { WorkbenchService } from '../core/service.mjs';
import { localProjects } from '../core/library.mjs';
import { runManager } from '../core/orchestrator.mjs';

function setup(t, managerRunner, inspector = () => ({ available: true, codexAvailable: true, bridge: 'running' })) {
  const root = mkdtempSync(join(tmpdir(), 'jws-orchestrator-'));
  const project = join(root, 'project'), bridge = join(root, 'luyou');
  mkdirSync(project); mkdirSync(join(bridge, '.luyou', 'jobs'), { recursive: true });
  const service = new WorkbenchService({ root: resolve(import.meta.dirname, '../..'), dataDir: join(root, 'data'), projectsBoundary: root, orchestratorRoot: bridge, managerRunner, orchestratorInspector: inspector });
  t.after(async () => {
    await service.stop();
    const actual = realpathSync(root);
    assert.equal(dirname(actual).toLowerCase(), realpathSync(tmpdir()).toLowerCase());
    assert.ok(basename(actual).startsWith('jws-orchestrator-'));
    rmSync(actual, { recursive: true, force: true });
  });
  return { root, project, bridge, service };
}
function jobId(prompt) { return prompt.match(/本轮固定的桥接任务 ID：([a-f0-9-]{36})/)?.[1]; }
function writeJob(bridge, id, project, state, extra = {}) {
  writeFileSync(join(bridge, '.luyou', 'jobs', id + '.json'), JSON.stringify({ id, project, sessionId: 'session-' + id, state, ...extra }));
}
async function settle(service) {
  await service.tick();
  await Promise.all([...service.running.values()].map(control => control.done));
}

test('DeepSeek 返回不等于验收通过；补充指令沿用原会话', async t => {
  let fixture, calls = 0, originalId;
  const runner = async (_id, prompt) => {
    const id = jobId(prompt); assert.ok(id); calls++;
    if (calls === 1) {
      originalId = id;
      writeJob(fixture.bridge, id, fixture.project, 'awaiting_review', { lastResponse: '代码已修改' });
    } else {
      assert.equal(id, originalId); assert.match(prompt, /不要再运行 submit/);
      writeJob(fixture.bridge, id, fixture.project, 'approved', { review: { reviewer: 'codex', verdict: 'pass' } });
    }
    return { exitCode: 0, stdout: '总控的实际报告' };
  };
  fixture = setup(t, runner);
  const { task } = fixture.service.createTask({ cwd: fixture.project, prompt: '实现功能', workflow: 'managed', push: false });
  await settle(fixture.service);
  let run = fixture.service.detail(task.id).runs[0];
  assert.equal(run.status, 'needs_attention'); assert.equal(run.managed.lastResponse, '代码已修改');
  assert.throws(() => fixture.service.act(task.id, { action: 'run' }), /原工作台任务尚未完成/);
  fixture.service.act(task.id, { action: 'followup', prompt: '继续审查' }); await settle(fixture.service);
  run = fixture.service.detail(task.id).runs[0];
  assert.equal(run.status, 'completed'); assert.equal(run.managedJobId, originalId); assert.equal(calls, 2);
});

test('要求推送时仅验收通过不能显示完成', async t => {
  let fixture;
  fixture = setup(t, async (_id, prompt) => {
    const id = jobId(prompt); writeJob(fixture.bridge, id, fixture.project, 'approved');
    return { exitCode: 0, stdout: '验收通过，推送受阻' };
  });
  const { task } = fixture.service.createTask({ cwd: fixture.project, prompt: '实现并推送', workflow: 'managed', push: true });
  await settle(fixture.service);
  const run = fixture.service.detail(task.id).runs[0];
  assert.equal(run.status, 'needs_attention'); assert.match(run.error, /尚未完成推送/);
});

test('没有授权推送的任务若意外显示已推送，必须提醒核对', async t => {
  let fixture;
  fixture = setup(t, async (_id, prompt) => {
    const id = jobId(prompt); writeJob(fixture.bridge, id, fixture.project, 'pushed');
    return { exitCode: 0, stdout: '工作台显示已推送' };
  });
  const { task } = fixture.service.createTask({ cwd: fixture.project, prompt: '实现功能', workflow: 'managed', push: false });
  await settle(fixture.service);
  const run = fixture.service.detail(task.id).runs[0];
  assert.equal(run.status, 'needs_attention'); assert.match(run.error, /没有授权推送/);
});

test('停止总控后，仍在运行的 DeepSeek 会话会阻止下一轮调度', async t => {
  let fixture, entered; const started = new Promise(resolveStart => { entered = resolveStart; });
  fixture = setup(t, async (_id, prompt, _cwd, options) => {
    const id = jobId(prompt); writeJob(fixture.bridge, id, fixture.project, 'running'); entered(id);
    return await new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true }));
  });
  const { task } = fixture.service.createTask({ cwd: fixture.project, prompt: '实现功能', workflow: 'managed' });
  const id = await started; fixture.service.act(task.id, { action: 'cancel' }); await settle(fixture.service);
  assert.equal(fixture.service.detail(task.id).runs[0].status, 'needs_attention');
  assert.ok(fixture.service.status().runtimeBlocked);
  assert.throws(() => fixture.service.recoverScheduler(), /仍在排队或运行/);
  writeJob(fixture.bridge, id, fixture.project, 'failed');
  await fixture.service.tick(); assert.equal(fixture.service.detail(task.id).runs[0].managed.state, 'failed');
  fixture.service.recoverScheduler(); assert.equal(fixture.service.status().runtimeBlocked, null);
});

test('桥接离线、越界目录和周期任务不能启动总控', t => {
  const fixture = setup(t, async () => {}, () => ({ available: true, codexAvailable: true, bridge: 'offline' }));
  assert.throws(() => fixture.service.createTask({ cwd: fixture.project, prompt: '任务', workflow: 'managed' }), /桥接尚未启动/);
  assert.throws(() => fixture.service.createTask({ cwd: tmpdir(), prompt: '任务', workflow: 'managed' }), /项目必须位于/);
  assert.throws(() => fixture.service.createTask({ cwd: fixture.project, prompt: '任务', workflow: 'managed', schedule: { kind: 'interval', minutes: 5 } }), /只支持即时/);
});

test('本机项目列表包含普通项目并保留 Jws 入口', t => {
  const fixture = setup(t, async () => {});
  mkdirSync(join(fixture.root, '_hidden'));
  const rows = localProjects(fixture.root, fixture.project);
  assert.ok(rows.some(row => row.name === 'luyou'));
  assert.ok(rows.some(row => row.name === '个人工作台 · Jws'));
  assert.ok(!rows.some(row => row.name === '_hidden'));
});

test('需求文档和 DeepSeek 每轮回复落盘，返工保留原始需求', async t => {
  let fixture, firstId, round;
  const runner = async (_id, prompt) => {
    const id = jobId(prompt); const folder = join(fixture.root, 'data', 'handoffs', id);
    assert.match(readFileSync(join(folder, 'requirement.md'), 'utf8'), /文档中的验收条件/);
    assert.doesNotMatch(prompt, /文档中的验收条件/);
    if (!firstId) firstId = id;
    else { assert.equal(id, firstId); assert.match(prompt, /followup-/); }
    round = randomUUID(); writeJob(fixture.bridge, id, fixture.project, 'awaiting_review', { lastRound: round, lastResponse: 'DeepSeek 本轮结果' });
    return { exitCode: 0, stdout: '等待验收' };
  };
  fixture = setup(t, runner);
  const { task } = fixture.service.createTask({ cwd: fixture.project, prompt: '', inputDocument: { name: '需求.md', content: '文档中的验收条件' }, workflow: 'managed' });
  await settle(fixture.service);
  let run = fixture.service.detail(task.id).runs[0];
  assert.match(readFileSync(run.managed.workerDocument, 'utf8'), /DeepSeek 本轮结果/);
  assert.equal(fixture.service.status().tasks[0].inputDocument.content, undefined);
  const firstDocument = run.managed.workerDocument;
  fixture.service.act(task.id, { action: 'followup', prompt: '继续处理' }); await settle(fixture.service);
  run = fixture.service.detail(task.id).runs[0];
  assert.notEqual(run.managed.workerDocument, firstDocument);
  assert.match(readFileSync(run.inputDocument, 'utf8'), /继续处理/);
  assert.match(readFileSync(join(run.handoffDir, 'requirement.md'), 'utf8'), /文档中的验收条件/);
});

test('Antigravity 使用官方流式输入输出，缺少成功结果不会被当作完成', async t => {
  const fixture = setup(t, async () => {});
  const task = { cwd: fixture.project, manager: 'antigravity', push: false };
  const run = { managedJobId: randomUUID(), handoffDir: fixture.root, inputDocument: join(fixture.root, 'requirement.md') };
  let captured;
  const runner = async (id, prompt, _cwd, options) => {
    captured = { id, prompt, options };
    return { exitCode: 0, stdout: JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '完成验收', conversation_id: 'example' } }) + '\n' };
  };
  const result = await runManager(task, run, fixture.bridge, { runner });
  assert.equal(result.stdout, '完成验收'); assert.equal(captured.id, 'antigravity');
  assert.deepEqual(JSON.parse(captured.options.inputData).message.content, captured.prompt);
  assert.ok(captured.options.adapters[0].args.includes('--input-format'));
  assert.ok(!captured.options.adapters[0].args.includes('--dangerously-skip-permissions'));
  await assert.rejects(runManager(task, run, fixture.bridge, { runner: async () => ({ exitCode: 0, stdout: '' }) }), /缺少有效的结果事件/);
});

test('只有桌面版没有 agy CLI 时，Antigravity 总控显示明确限制', t => {
  const fixture = setup(t, async () => {}, () => ({ available: true, codexAvailable: true, bridge: 'running', antigravity: { appPath: 'installed', cliAvailable: false } }));
  assert.throws(() => fixture.service.createTask({ cwd: fixture.project, prompt: '任务', workflow: 'managed', manager: 'antigravity' }), /先安装并登录官方 agy/);
});
