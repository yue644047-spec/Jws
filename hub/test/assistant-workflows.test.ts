import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { Store } from '../src/store.ts';
import { defaults } from '../src/config.ts';
import { createHub } from '../src/server.ts';
import { AssistantError, AssistantService } from '../src/assistant/service.ts';
import { ReminderScheduler } from '../src/assistant/reminders.ts';
import { nextOccurrence } from '../src/assistant/recurrence.ts';
import type { RecurrenceSeries, Task } from '../src/assistant/types.ts';

const at = (value: string) => Date.parse(value + '+08:00');
const initial = at('2026-01-30T10:00:00');
const options = { timeZone: 'Asia/Shanghai', quietHours: [23, 8], dailyReminderLimit: 5, defaultReminderHour: 18 };
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'jws-workflows-'));
  let now = initial;
  const clock = () => now;
  const sources = new Store(dir, clock);
  const assistant = new AssistantService(sources, options, clock);
  const act = (task: Task, action: string, extra: Record<string, unknown> = {}) => assistant.act(task.id, { action, revision: assistant.get(task.id).revision, ...extra });
  return { dir, sources, assistant, act, clock, setTime: (value: number) => { now = value; }, clean: () => rmSync(dir, { recursive: true, force: true }) };
}

test('等待安排独立于截止时间，到点提醒、重启去重，完成后停止跟进', async () => {
  const f = fixture();
  try {
    let task = f.assistant.create({ title: '核对报价', dueAt: at('2026-01-30T18:00:00') });
    const due = task.dueAt;
    const check = at('2026-01-31T11:00:00');
    task = f.act(task, 'wait', { waitingFor: '王工', waitingOn: '确认报价版本', nextCheckAt: check });
    assert.equal(task.dueAt, due);
    assert.deepEqual(task.followUp, { waitingFor: '王工', waitingOn: '确认报价版本', nextCheckAt: check });
    assert.equal(f.assistant.list({ q: '报价版本' })[0].id, task.id);
    const notices: string[] = [];
    const scheduler = new ReminderScheduler(f.assistant, async notice => { notices.push(notice.text); }, true);
    await scheduler.tick(due!); assert.equal(notices.length, 0);
    f.setTime(check); await scheduler.tick(check);
    assert.match(notices[0], /等待王工：确认报价版本/);
    task = f.assistant.get(task.id);
    assert.equal(task.followUp!.nextCheckAt, task.remindAt);
    assert.ok(task.remindAt! > check);
    const restored = new AssistantService(new Store(f.dir, f.clock), options, f.clock);
    const recovered = new ReminderScheduler(restored, async () => { notices.push('duplicate'); }, true);
    await recovered.tick(check); assert.equal(notices.length, 1);
    task = restored.act(task.id, { action: 'done', revision: restored.get(task.id).revision });
    assert.equal(task.followUp!.nextCheckAt, null);
    await recovered.tick(at('2026-02-02T11:00:00')); assert.equal(notices.length, 1);
    assert.match(readFileSync(join(f.dir, 'assistant/tasks', task.id + '.md'), 'utf8'), /等待对象：王工/);
    await scheduler.dispose(); await recovered.dispose();
  } finally { f.clean(); }
});

test('等待中的改期、延后、失败重试保持跟进时间一致，相关记录不自动结案', async () => {
  const f = fixture();
  try {
    let task = f.assistant.create({ title: '核对北辰项目报价', dueAt: at('2026-01-31T18:00:00') });
    task = f.act(task, 'wait', { waitingFor: '王工', waitingOn: '确认报价', nextCheckAt: initial + 60000 });
    task = f.act(task, 'save-draft', { draft: '王工，请确认新版报价。' });
    const message = f.sources.receive({ kind: 'text', source: 'workbench', device: 'test', clientId: 'reply', text: '王工反馈：北辰项目的报价版本为 B。' });
    f.assistant.ingest(f.sources.get(message.ack.id)!);
    task = f.assistant.get(task.id);
    assert.equal(task.status, 'waiting');
    assert.equal(task.preparation?.draft, '王工，请确认新版报价。');
    assert.ok(task.preparation!.materials.some(material => material.itemId === message.ack.id));
    task = f.act(task, 'reschedule', { localDue: '2026-02-02T18:00' });
    assert.equal(task.remindAt, initial + 60000);
    task = f.act(task, 'snooze', { remindAt: initial + 120000 });
    assert.equal(task.followUp!.nextCheckAt, task.remindAt);
    const failing = new ReminderScheduler(f.assistant, async () => { throw new Error('unavailable'); }, true);
    f.setTime(initial + 120000); await failing.tick(f.clock());
    task = f.assistant.get(task.id);
    assert.equal(task.status, 'waiting');
    assert.equal(task.followUp!.nextCheckAt, initial + 7 * 60000);
    assert.equal(task.followUp!.nextCheckAt, task.remindAt);
    const restored = new AssistantService(new Store(f.dir, f.clock), options, f.clock);
    assert.deepEqual(restored.get(task.id).followUp, task.followUp);
    task = f.act(task, 'confirm');
    assert.equal(task.status, 'open'); assert.equal(task.followUp!.nextCheckAt, null);
    await failing.dispose();
  } finally { f.clean(); }
});

test('旧版等待状态可加载；损坏的新增周期状态不会覆盖原文件', () => {
  const f = fixture();
  try {
    const task = f.assistant.create({ title: '兼容事项', dueAt: initial + 60000 });
    const path = join(f.dir, 'assistant/state.json');
    const legacy = JSON.parse(readFileSync(path, 'utf8'));
    delete legacy.series; delete legacy.commandBindings;
    legacy.tasks[0].status = 'waiting';
    writeFileSync(path, JSON.stringify(legacy));
    const restored = new AssistantService(new Store(f.dir, f.clock), options, f.clock);
    assert.equal(restored.get(task.id).status, 'waiting');
    assert.deepEqual(restored.state.read().series, []);
    for (const broken of [null, [{ id: 'bad', frequency: 'daily', interval: 0 }]]) {
      const original = JSON.stringify({ ...legacy, series: broken });
      writeFileSync(path, original);
      assert.throws(() => new AssistantService(f.sources, options, f.clock));
      assert.equal(readFileSync(path, 'utf8'), original);
    }
  } finally { f.clean(); }
});

test('每月 31 日按月末收缩后回到 31 日；跨年、双周和闰年按原始日期接续', () => {
  const f = fixture();
  try {
    let task = f.assistant.create({ title: '月底核账', dueAt: at('2026-01-31T18:00:00'), recurrence: { frequency: 'monthly' } });
    f.setTime(task.dueAt!); f.act(task, 'done');
    task = f.assistant.list({ status: 'open' })[0];
    assert.equal(task.dueAt, at('2026-02-28T18:00:00'));
    f.setTime(task.dueAt!); f.act(task, 'done');
    task = f.assistant.list({ status: 'open' })[0];
    assert.equal(task.dueAt, at('2026-03-31T18:00:00'));
    assert.equal(task.recurrence!.index, 2);
    const series = task.recurrenceSeries!;
    assert.equal(nextOccurrence({ ...series, anchorAt: at('2027-12-31T18:00:00') }, 0, at('2028-01-31T19:00:00')).dueAt, at('2028-02-29T18:00:00'));
    assert.equal(nextOccurrence({ ...series, frequency: 'weekly', interval: 2, anchorAt: at('2026-12-25T18:00:00') }, 0, at('2026-12-25T18:00:00')).dueAt, at('2027-01-08T18:00:00'));
  } finally { f.clean(); }
});

test('夏令时按当地钟点重复；不存在的时刻跳过，重复时刻只生成一期', () => {
  const series: RecurrenceSeries = { id: 'a'.repeat(24), frequency: 'daily', interval: 1,
    anchorAt: Date.parse('2026-03-07T09:00:00-05:00'), timeZone: 'America/New_York', duePrecision: 'minute', reminderOffsetMs: 0, createdAt: initial, stoppedAt: null };
  assert.equal(nextOccurrence(series, 0, series.anchorAt).dueAt, Date.parse('2026-03-08T09:00:00-04:00'));
  const missing = { ...series, anchorAt: Date.parse('2026-03-07T02:30:00-05:00') };
  assert.deepEqual(nextOccurrence(missing, 0, missing.anchorAt), { index: 2, dueAt: Date.parse('2026-03-09T02:30:00-04:00'), skipped: 1 });
  const repeated = { ...series, anchorAt: Date.parse('2026-10-31T01:30:00-04:00') };
  const first = nextOccurrence(repeated, 0, repeated.anchorAt);
  const second = nextOccurrence(repeated, first.index, first.dueAt);
  assert.equal(first.index, 1); assert.equal(second.index, 2);
  assert.equal(second.dueAt, Date.parse('2026-11-02T01:30:00-05:00'));
});

test('长期离线只保留当前一期，完成后原子生成一个未来实例，跨过期数可追踪', async () => {
  const f = fixture();
  try {
    const task = f.assistant.create({ title: '每日复盘', dueAt: at('2026-01-31T18:00:00'), recurrence: { frequency: 'daily', interval: 1 } });
    f.setTime(at('2026-02-04T19:00:00'));
    const restored = new AssistantService(new Store(f.dir, f.clock), options, f.clock);
    let calls = 0;
    const scheduler = new ReminderScheduler(restored, async () => { calls++; }, true);
    await scheduler.tick(f.clock()); await scheduler.tick(f.clock());
    assert.equal(calls, 1); assert.equal(restored.list().length, 1);
    const done = restored.act(task.id, { action: 'done', revision: restored.get(task.id).revision });
    const next = restored.list({ status: 'open' })[0];
    assert.equal(restored.list().length, 2);
    assert.equal(next.dueAt, at('2026-02-05T18:00:00'));
    assert.equal(next.recurrence!.index, 5);
    assert.match(next.history[0].text, /跨过 4 个/);
    assert.equal(restored.list({ status: 'done' }).length, 1);
    const path = join(f.dir, 'assistant/state.json');
    const beforeRetry = readFileSync(path, 'utf8');
    assert.throws(() => restored.act(task.id, { action: 'done', revision: done.revision }), (error: unknown) => error instanceof AssistantError && error.status === 409);
    assert.equal(readFileSync(path, 'utf8'), beforeRetry);
    assert.throws(() => restored.act(task.id, { action: 'reopen', revision: done.revision }), /后续周期已生成/);
    const restarted = new AssistantService(new Store(f.dir, f.clock), options, f.clock);
    assert.equal(restarted.list({ status: 'open' })[0].id, next.id);
    assert.match(readFileSync(join(f.dir, 'assistant/tasks', next.id + '.md'), 'utf8'), /周期：每 1 天/);
    await scheduler.dispose();
  } finally { f.clean(); }
});

test('跳过本次保留后续；从历史期停止以后重复也使当前版本失效，本次仍保留', () => {
  const f = fixture();
  try {
    let first = f.assistant.create({ title: '每周整理', dueAt: initial + 60000, recurrence: { frequency: 'weekly' } });
    first = f.act(first, 'skip');
    const next = f.assistant.list({ status: 'open' })[0];
    assert.equal(first.status, 'cancelled'); assert.ok(next.recurrence!.index > first.recurrence!.index);
    f.act(first, 'stop-series');
    assert.equal(f.assistant.get(next.id).status, 'open');
    assert.equal(f.assistant.get(next.id).recurrenceSeries!.stoppedAt, initial);
    assert.throws(() => f.assistant.act(next.id, { action: 'done', revision: next.revision }), /任务已发生变化/);
    f.act(next, 'done');
    assert.equal(f.assistant.list().length, 2);
    assert.equal(f.assistant.list({ status: 'open' }).length, 0);
    assert.equal(new AssistantService(new Store(f.dir, f.clock), options, f.clock).list().length, 2);
  } finally { f.clean(); }
});

test('仅本次改期和手改草稿不会改变周期锚点、默认提醒或下一期草稿', () => {
  const f = fixture();
  try {
    let task = f.assistant.create({ title: '月度核对', dueAt: at('2026-01-31T23:59:00'), duePrecision: 'day', remindAt: at('2026-01-31T18:00:00'), recurrence: { frequency: 'monthly' } });
    task = f.act(task, 'reschedule', { localDue: '2026-02-15T14:00' });
    task = f.act(task, 'save-draft', { draft: '只用于本次的内容' });
    f.setTime(at('2026-02-16T10:00:00')); f.act(task, 'done');
    const next = f.assistant.list({ status: 'open' })[0];
    assert.equal(next.dueAt, at('2026-02-28T23:59:00'));
    assert.equal(next.remindAt, at('2026-02-28T18:00:00'));
    assert.equal(next.duePrecision, 'day');
    assert.notEqual(next.preparation?.draft, '只用于本次的内容');
    assert.equal(next.preparation?.editedAt, undefined);
    assert.deepEqual(next.evidence, task.evidence);
  } finally { f.clean(); }
});

test('周期创建幂等，单次与不同规则互不吞并，稳定指令跨天仍命中原事项', () => {
  const f = fixture();
  try {
    const input = { title: '整理账目', dueAt: at('2026-01-31T18:00:00'), recurrence: { frequency: 'daily' } };
    const first = f.assistant.create({ ...input, clientId: 'stable' });
    assert.equal(f.assistant.create(input).id, first.id);
    assert.notEqual(f.assistant.create({ title: input.title, dueAt: input.dueAt }).id, first.id);
    assert.notEqual(f.assistant.create({ ...input, recurrence: { frequency: 'monthly' } }).id, first.id);
    assert.equal(f.assistant.list().length, 3);
    f.act(first, 'done');
    f.setTime(at('2026-02-04T10:00:00'));
    const restored = new AssistantService(new Store(f.dir, f.clock), options, f.clock);
    const retry = restored.create({ ...input, dueAt: f.clock() + 60000, clientId: 'stable' });
    assert.equal(retry.id, first.id); assert.equal(retry.status, 'done');
    assert.ok(retry.recurrenceSeries); assert.equal(restored.state.read().series!.length, 2);
  } finally { f.clean(); }
});

test('无效周期、跟进时间和未确认事项不会写入新任务或改变已有任务', () => {
  const f = fixture();
  try {
    for (const recurrence of [{ frequency: 'yearly' }, { frequency: 'daily', interval: 0 }, { frequency: 'weekly', interval: 1.5 }]) {
      assert.throws(() => f.assistant.create({ title: '无效周期', dueAt: initial + 60000, recurrence }), AssistantError);
    }
    assert.equal(f.assistant.list().length, 0); assert.equal(f.sources.list().total, 0);
    const task = f.assistant.create({ title: '待安排', dueAt: initial + 60000 });
    for (const extra of [{ nextCheckAt: initial }, { waitingFor: '' }, { waitingOn: 'x'.repeat(201) }]) assert.throws(() => f.act(task, 'wait', extra), AssistantError);
    assert.equal(f.assistant.get(task.id).revision, task.revision);
    f.assistant.state.change(state => { state.tasks[0].status = 'review'; });
    assert.throws(() => f.act(task, 'wait'), /请先确认/);
    assert.equal(f.assistant.get(task.id).status, 'review');
  } finally { f.clean(); }
});

test('HTTP 创建周期、保存等待、完成本次的返回值与持久状态一致，旧版本请求返回 409', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jws-workflow-http-'));
  const cfg = { ...defaults(), dataDir: dir, host: '127.0.0.1', port: 0, dashboardPort: 0,
    token: 'test-workflow-only-0123456789', enableAi: false, copyVerificationCodes: false, desktopReminders: false };
  const hub = createHub(cfg, { clock: () => initial, startScheduler: false });
  try {
    hub.server.listen(0, '127.0.0.1'); await once(hub.server, 'listening');
    const address = hub.server.address(); assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}/api/tasks`;
    const headers = { authorization: 'Bearer ' + cfg.token, 'content-type': 'application/json' };
    const response = await fetch(base, { method: 'POST', headers, body: JSON.stringify({ title: '周例会材料', dueAt: initial + 3600000, recurrence: { frequency: 'weekly', interval: 1 } }) });
    assert.equal(response.status, 201);
    const first = await response.json();
    assert.equal(first.recurrenceSeries.frequency, 'weekly');
    const patch = (body: unknown) => fetch(base + '/' + first.id, { method: 'PATCH', headers, body: JSON.stringify(body) });
    const waitingResponse = await patch({ action: 'wait', revision: first.revision, waitingFor: '李工', waitingOn: '补齐材料', nextCheckAt: initial + 60000 });
    assert.equal(waitingResponse.status, 200);
    const waiting = await waitingResponse.json(); assert.equal(waiting.followUp.waitingFor, '李工');
    assert.equal((await patch({ action: 'done', revision: first.revision })).status, 409);
    assert.equal((await patch({ action: 'done', revision: waiting.revision })).status, 200);
    const list = await (await fetch(base, { headers })).json();
    assert.equal(list.tasks.length, 2);
    assert.equal(list.tasks.filter((task: Task) => task.status === 'open').length, 1);
    const restored = new AssistantService(new Store(dir, () => initial), options, () => initial);
    assert.equal(restored.get(first.id).followUp!.nextCheckAt, null);
    assert.equal(restored.list({ status: 'open' })[0].recurrenceSeries!.frequency, 'weekly');
  } finally { await new Promise<void>((resolve, reject) => hub.server.close(error => error ? reject(error) : resolve())); rmSync(dir, { recursive: true, force: true }); }
});
