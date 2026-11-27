import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { defaults } from '../src/config.ts';
import { Store } from '../src/store.ts';
import { AssistantService } from '../src/assistant/service.ts';
import { createHub } from '../src/server.ts';
import { WorkService } from '../src/runtime/service.ts';
import { WorkStore } from '../src/runtime/store.ts';
import type { WorkTask } from '../src/runtime/types.ts';

const initial = Date.parse('2026-11-21T10:00:00+08:00');
const options = { timeZone: 'Asia/Shanghai', quietHours: [23, 8], dailyReminderLimit: 5, defaultReminderHour: 18 };
const token = 'runtime-test-token-0123456789';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'jws-runtime-'));
  const cfg = { ...defaults(), host: '127.0.0.1', port: 0, dataDir: dir, token, enableAi: false, copyVerificationCodes: false };
  let now = initial;
  const clock = () => now;
  const sources = new Store(dir, clock);
  const assistant = new AssistantService(sources, options, clock);
  const work = new WorkService(sources, assistant, cfg, clock);
  let counter = 0;
  function receive(text: string, patch: Record<string, unknown> = {}) {
    const result = sources.receive({ kind: 'text', source: 'android', text, device: 'test-phone',
      clientId: 'event-' + (++counter), createdAt: now, ...patch });
    const item = sources.get(result.ack.id)!;
    assistant.ingest(item);
    return item;
  }
  return { dir, cfg, sources, assistant, work, clock, receive, clean: () => rmSync(dir, { recursive: true, force: true }) };
}

function taskRecord(overrides: Partial<WorkTask> = {}): WorkTask {
  return {
    id: 'a'.repeat(24), rootId: 'a'.repeat(24), parentId: null, role: 'orchestrator',
    title: '测试交办', goal: '测试', status: 'queued', deps: [], inputs: [{ kind: 'assignment', text: '测试' }],
    output: null, usage: { tools: 0, modelCalls: 0, tasks: 0, millis: 0 },
    budget: { maxTasks: 8, maxTools: 40, maxModelCalls: 8, maxMillis: 60_000 },
    attempts: 0, maxAttempts: 5, lease: null, checkpoint: null, failure: null,
    createdAt: initial, updatedAt: initial, startedAt: null, finishedAt: null, revision: 1,
    origin: { kind: 'assignment', ref: 'workbench', by: 'workbench' },
    ...overrides
  };
}

test('一条交办分派给四个角色，准备本地产物，待确认动作走确认流程后完成', async () => {
  const f = fixture();
  try {
    f.work.start();
    const root = f.work.submit({ text: '我答应王工今天18点前发北辰项目的报价资料，请你明天下午3点前把资料整理好' });
    await f.work.scheduler.waitForIdle();

    const first = f.work.view(root.id);
    assert.equal(first.tasks.length, 5, '根任务加四个子任务');
    const roles = first.tasks.map(task => task.role).sort();
    assert.deepEqual(roles, ['execute', 'memory', 'orchestrator', 'schedule', 'work']);
    const workTask = first.tasks.find(task => task.role === 'work')!;
    assert.equal(workTask.status, 'succeeded');
    assert.ok(workTask.output!.findings.length >= 1);
    assert.equal(workTask.output!.findings[0].person, '王工');

    const memoryTask = first.tasks.find(task => task.role === 'memory')!;
    assert.equal(memoryTask.status, 'succeeded');
    const scheduleTask = first.tasks.find(task => task.role === 'schedule')!;
    assert.equal(scheduleTask.status, 'succeeded');
    assert.ok(scheduleTask.output!.schedule);
    const executeTask = first.tasks.find(task => task.role === 'execute')!;
    assert.equal(executeTask.status, 'waiting_confirm');
    assert.equal(first.root.status, 'waiting_confirm');
    assert.equal(first.artifacts.length, 3);
    assert.equal(first.actions.length, 1);
    assert.equal(first.actions[0].status, 'pending');

    const artifact = f.work.artifact(first.artifacts[0].id);
    assert.match(artifact.content, /王工/);
    assert.doesNotMatch(artifact.content, /已发送|已发出|已经交付/);

    const decision = f.work.act(root.id, { action: 'confirm', actionId: first.actions[0].id });
    assert.deepEqual(decision, { ok: true, status: 'approved' });
    await f.work.scheduler.waitForIdle();

    const final = f.work.view(root.id);
    assert.equal(final.root.status, 'succeeded');
    assert.equal(final.actions[0].status, 'approved');
    assert.equal(final.artifacts.length, 3, '重跑不产生重复产物');
    assert.match(final.root.output!.summary, /已确认|手动/);
    assert.ok(final.root.output!.summary.includes('工作：'));
    assert.ok(final.root.output!.nextSteps.some(step => /手动|自己|发送/.test(step)));
    assert.ok(f.work.memory.query('北辰').length >= 1, '完成后写入共同记忆');
  } finally { f.clean(); }
});

test('拒绝对外动作后执行继续完成，草稿保留但不再等待发送', async () => {
  const f = fixture();
  try {
    f.work.start();
    const root = f.work.submit({ text: '我答应王工明天下午三点前发北辰项目的报价资料' });
    await f.work.scheduler.waitForIdle();
    const waiting = f.work.view(root.id);
    const action = waiting.actions.find(value => value.status === 'pending')!;
    assert.ok(action, '有一个待确认动作');
    f.work.act(root.id, { action: 'reject', actionId: action.id });
    await f.work.scheduler.waitForIdle();
    const final = f.work.view(root.id);
    assert.equal(final.root.status, 'succeeded');
    assert.equal(final.actions[0].status, 'rejected');
    assert.match(final.root.output!.summary, /取消/);
    assert.equal(final.artifacts.length, 3);
  } finally { f.clean(); }
});

test('从已采集来源交办时保留原文引用和覆盖范围', async () => {
  const f = fixture();
  try {
    const material = f.receive('北辰项目报价资料：版本 B，含设备清单与报价说明。');
    const notice = f.receive('请你明天下午3点前把北辰项目的报价资料发我。', {
      kind: 'notification', title: '王工', app: '微信'
    });
    f.work.start();
    const root = f.work.submit({ itemId: notice.id });
    await f.work.scheduler.waitForIdle();
    const view = f.work.view(root.id);
    const workTask = view.tasks.find(task => task.role === 'work')!;
    assert.equal(workTask.output!.evidence[0].itemId, notice.id);
    assert.equal(workTask.output!.evidence[0].coverage, 'fragment');
    assert.match(workTask.output!.evidence[0].quote, /报价资料/);
    const memoryTask = view.tasks.find(task => task.role === 'memory')!;
    const refs = memoryTask.output!.materials.map(material => material.ref.id);
    assert.ok(refs.includes(material.id), '记忆环节关联到同项目旧记录');
    const action = view.actions.find(value => value.status === 'pending');
    if (action) {
      f.work.act(root.id, { action: 'confirm', actionId: action.id });
      await f.work.scheduler.waitForIdle();
    }
    assert.equal(f.work.view(root.id).root.status, 'succeeded');
  } finally { f.clean(); }
});

test('敏感来源不进入协作；服务重启后运行中的任务重新排队并留下恢复记录', async () => {
  const f = fixture();
  try {
    const sensitive = f.receive('您的验证码是 482913，5 分钟内有效。');
    f.work.start();
    const root = f.work.submit({ itemId: sensitive.id });
    await f.work.scheduler.waitForIdle();
    const view = f.work.view(root.id);
    assert.equal(view.tasks.find(task => task.role === 'work')!.status, 'succeeded');
    assert.match(view.root.output!.summary, /验证码|敏感/);

    const dir = mkdtempSync(join(tmpdir(), 'jws-runtime-recover-'));
    try {
      mkdirSync(join(dir, 'runtime'), { recursive: true });
      const first = new WorkStore(dir, () => initial);
      const task = taskRecord();
      first.createTask(task);
      first.update(task.id, value => { value.status = 'running'; });
      first.record('start', '开始执行', { taskId: task.id, rootId: task.id });

      const reopened = new WorkStore(dir, () => initial + 1000);
      const recovered = reopened.get(task.id)!;
      assert.equal(recovered.status, 'queued');
      assert.equal(recovered.lease, null);
      assert.ok(reopened.events(10).some(event => event.type === 'recovered'));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  } finally { f.clean(); }
});

test('取消会停止未执行的步骤并保留已发生的操作记录', async () => {
  const f = fixture();
  try {
    f.work.start();
    const root = f.work.submit({ text: '整理北辰项目的报价资料' });
    f.work.scheduler.cancel(root.id, '测试取消');
    await f.work.scheduler.waitForIdle();
    const view = f.work.view(root.id);
    assert.equal(view.root.status, 'cancelled');
    assert.ok(view.events.some(event => event.type === 'cancelled'));
    assert.equal(view.actions.length, 0);
  } finally { f.clean(); }
});

test('工作台接口能交办、轮询进度、查看产物和确认动作', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jws-runtime-http-'));
  const cfg = { ...defaults(), host: '127.0.0.1', port: 0, dataDir: dir, token, enableAi: false, copyVerificationCodes: false };
  const hub = createHub(cfg, { startScheduler: false });
  try {
    hub.server.listen(0, '127.0.0.1');
    await once(hub.server, 'listening');
    const address = hub.server.address();
    assert.ok(address && typeof address !== 'string');
    const url = 'http://127.0.0.1:' + address.port;
    const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };

    const accepted = await fetch(url + '/api/work', {
      method: 'POST', headers, body: JSON.stringify({ text: '我答应王工明天下午三点前发北辰项目的报价资料' })
    });
    assert.equal(accepted.status, 202);
    const created = await accepted.json();
    hub.work.start();
    await hub.work.scheduler.waitForIdle();

    const overview = await (await fetch(url + '/api/work', { headers })).json();
    assert.ok(overview.roots.some((root: { id: string }) => root.id === created.id));
    assert.ok(overview.stats.active >= 1 || overview.stats.waitingConfirm >= 1);

    const detail = await (await fetch(url + '/api/work/' + created.id, { headers })).json();
    assert.equal(detail.tasks.length, 5);
    assert.equal(detail.artifacts.length, 3);
    const artifact = await (await fetch(url + '/api/work/' + created.id + '/artifacts/' + detail.artifacts[0].id, { headers })).json();
    assert.ok(artifact.content.length > 20);

    const action = detail.actions.find((value: { status: string }) => value.status === 'pending');
    if (action) {
      const confirmed = await fetch(url + '/api/work/' + created.id + '/act', {
        method: 'POST', headers, body: JSON.stringify({ action: 'confirm', actionId: action.id })
      });
      assert.equal(confirmed.status, 200);
      await hub.work.scheduler.waitForIdle();
      const final = await (await fetch(url + '/api/work/' + created.id, { headers })).json();
      assert.equal(final.root.status, 'succeeded');
    }

    const missing = await fetch(url + '/api/work/' + 'a'.repeat(24), { headers });
    assert.equal(missing.status, 404);
  } finally {
    await new Promise<void>((resolve, reject) => hub.server.close(error => error ? reject(error) : resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('子任务失败会阻断依赖，根任务保留可读的失败原因', async () => {
  const f = fixture();
  try {
    f.work.start();
    const rootId = 'a'.repeat(24);
    const workId = 'b'.repeat(24);
    const memoryId = 'c'.repeat(24);
    f.work.store.createTask(taskRecord({
      id: rootId, rootId, role: 'orchestrator', title: '失败演练', goal: '失败演练',
      inputs: [{ kind: 'assignment', text: '测试失败可见' }]
    }));
    f.work.store.createTask(taskRecord({
      id: workId, rootId, parentId: rootId, role: 'work',
      title: '识别工作事项', goal: '识别', maxAttempts: 0
    }));
    f.work.store.createTask(taskRecord({
      id: memoryId, rootId, parentId: rootId, role: 'memory',
      title: '检索相关背景', goal: '检索', deps: [workId]
    }));
    f.work.scheduler.wake();
    await f.work.scheduler.waitForIdle();
    const view = f.work.view(rootId);
    const workTask = view.tasks.find(task => task.id === workId)!;
    assert.equal(workTask.status, 'failed');
    assert.equal(workTask.failure?.code, 'attempts');
    const memoryTask = view.tasks.find(task => task.id === memoryId)!;
    assert.equal(memoryTask.status, 'failed');
    assert.match(memoryTask.failure!.message, /依赖/);
    assert.equal(view.root.status, 'failed');
    assert.match(view.root.failure!.message, /部分步骤未完成/);
    assert.ok(view.events.some(event => event.type === 'failed'));
    assert.equal(view.artifacts.length, 0);
  } finally { f.clean(); }
});
