import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { Store } from '../src/store.ts';
import type { NewItem } from '../src/store.ts';
import { defaults } from '../src/config.ts';
import { createHub } from '../src/server.ts';
import { createDashboard } from '../src/dashboard.ts';
import { AssistantError, AssistantService } from '../src/assistant/service.ts';
import { ReminderScheduler } from '../src/assistant/reminders.ts';
import { localEpoch, parseDeadline, isQuiet, dayKey } from '../src/assistant/time.ts';

const initial = Date.parse('2026-11-21T10:00:00+08:00');
const options = { timeZone: 'Asia/Shanghai', quietHours: [23, 8], dailyReminderLimit: 5, defaultReminderHour: 18 };
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'jws-assistant-'));
  let now = initial;
  const clock = () => now;
  const sources = new Store(dir, clock);
  const assistant = new AssistantService(sources, options, clock);
  let counter = 0;
  function receive(text: string, patch: Partial<NewItem> = {}) {
    const result = sources.receive({ kind: 'text', source: 'workbench', text, device: 'test-user', clientId: 'event-' + (++counter), createdAt: now, ...patch });
    const item = sources.get(result.ack.id)!;
    assistant.ingest(item);
    return item;
  }
  return { dir, sources, assistant, receive, clock, setTime: (value: number) => { now = value; }, clean: () => rmSync(dir, { recursive: true, force: true }) };
}

test('中文时间按消息时间与上海时区解析，识别半点、星期和日期精度', () => {
  assert.equal(parseDeadline('明天下午三点半开会', initial, options.timeZone).dueAt, Date.parse('2026-11-22T15:30:00+08:00'));
  assert.equal(parseDeadline('下周一上午十点交稿', initial, options.timeZone).dueAt, Date.parse('2026-11-23T10:00:00+08:00'));
  assert.equal(parseDeadline('今天18:30前发资料', initial, options.timeZone).dueAt, Date.parse('2026-11-21T18:30:00+08:00'));
  assert.equal(parseDeadline('今天发资料', initial, options.timeZone).precision, 'day');
  assert.equal(parseDeadline('今天发资料', initial, options.timeZone).remindAt, Date.parse('2026-11-21T18:00:00+08:00'));
  assert.equal(parseDeadline('三点交稿', initial, options.timeZone).ambiguous, true);
  assert.equal(parseDeadline('三点交稿', initial, options.timeZone).dueAt, null);
  assert.equal(parseDeadline('稍后发给你', initial, options.timeZone).dueAt, null);
  assert.equal(parseDeadline('2026年2月30日18点交稿', initial, options.timeZone).ambiguous, true);
  assert.throws(() => localEpoch({ year: 2026, month: 2, day: 30, hour: 10, minute: 0 }, options.timeZone));
  assert.equal(dayKey(Date.parse('2026-11-21T16:30:00Z'), options.timeZone), '2026-11-22');
});

test('承诺自动成为带来源的任务，并关联旧记录、准备草稿，重启后继续跟踪', () => {
  const f = fixture();
  try {
    const material = f.receive('北辰项目报价资料：版本 B，含设备清单与报价说明。');
    const promise = f.receive('我答应王工今天18点前发北辰项目的报价资料。');
    const tasks = f.assistant.list();
    assert.equal(tasks.length, 1);
    const task = tasks[0];
    assert.equal(task.person, '王工'); assert.equal(task.project, '北辰');
    assert.equal(task.title, '发北辰项目的报价资料'); assert.equal(task.status, 'open');
    assert.equal(task.dueAt, Date.parse('2026-11-21T18:00:00+08:00'));
    assert.equal(task.evidence[0].itemId, promise.id);
    assert.equal(task.preparation?.materials[0].itemId, material.id);
    assert.ok(task.preparation!.materials.every(material => material.reason.length > '关联到：'.length));
    assert.match(task.preparation!.draft, /王工/);
    assert.doesNotMatch(task.preparation!.draft, /已发送|已发给|已经交付/);
    assert.equal(f.assistant.memories().people[0].name, '王工');
    f.assistant.ingest(promise);
    const restored = new AssistantService(new Store(f.dir, f.clock), options, f.clock);
    restored.reconcile();
    assert.equal(restored.list().length, 1);
    assert.equal(restored.get(task.id).preparation?.materials[0].itemId, material.id);
    assert.match(readFileSync(join(f.dir, 'assistant/tasks', task.id + '.md'), 'utf8'), /尚未发送/);
  } finally { f.clean(); }
});

test('模糊责任人和时间先确认，普通消息、已办完陈述和验证码不生成待办', () => {
  const f = fixture();
  try {
    f.receive('我答应王工明天发资料', { kind: 'notification', app: 'chat', title: '李经理' });
    assert.equal(f.assistant.list()[0].status, 'review');
    f.receive('提醒我三点处理报价。');
    assert.equal(f.assistant.list().filter(task => task.status === 'review').length, 2);
    const before = f.assistant.list().length;
    f.receive('订单号1234567890，天气不错。');
    f.receive('我已经发出资料，不用提醒我。');
    f.receive('验证码123456，请在今天18点前处理。', { kind: 'notification', app: 'sms' });
    assert.equal(f.assistant.list().length, before);
    assert.throws(() => f.assistant.act(f.assistant.list()[0].id, { action: 'snooze', revision: 1, remindAt: initial + 60000 }), /先确认/);
  } finally { f.clean(); }
});

test('取件短信形成一个任务；模型行动建议需确认，不能直接执行', () => {
  const f = fixture();
  try {
    f.receive('您的包裹已到。请于明天19点前取件。取件码3-2-5678。', { kind: 'notification', app: 'sms' });
    assert.equal(f.assistant.list().length, 1);
    assert.equal(f.assistant.list()[0].kind, 'pickup');
    const item = f.receive('合同修改意见已更新到记录里。');
    const enriched = f.sources.update(item.id, { ai: { category: '待办', title: '合同修改', summary: '修改意见已更新', tags: [], actions: ['联系李经理确认合同修改'] } })!;
    f.assistant.ingest(enriched, 'model');
    const suggestion = f.assistant.list().find(task => task.title.includes('联系李经理'))!;
    assert.equal(suggestion.status, 'review');
  } finally { f.clean(); }
});

test('完成、重开、延后和改期可追踪，旧版本操作被拒绝，修改草稿重启后保留', () => {
  const f = fixture();
  try {
    f.receive('我答应王工今天18点前发北辰项目的报价资料');
    let task = f.assistant.list()[0];
    const originalDue = task.dueAt;
    task = f.assistant.act(task.id, { action: 'save-draft', revision: task.revision, draft: '王工，我先核对清单，稍后更新进度。' });
    const revision = task.revision;
    task = f.assistant.act(task.id, { action: 'snooze', revision, remindAt: initial + 3600000 });
    assert.equal(task.dueAt, originalDue);
    assert.throws(() => f.assistant.act(task.id, { action: 'done', revision }), (error: unknown) => error instanceof AssistantError && error.status === 409);
    f.receive('北辰项目新增资料：更新了设备清单和交付范围。');
    task = f.assistant.get(task.id);
    assert.equal(task.preparation?.draft, '王工，我先核对清单，稍后更新进度。');
    assert.ok(task.preparation!.materials.length > 0);
    task = f.assistant.act(task.id, { action: 'done', revision: task.revision });
    assert.equal(task.status, 'done'); assert.equal(task.remindAt, null);
    const restored = new AssistantService(new Store(f.dir, f.clock), options, f.clock);
    task = restored.get(task.id);
    assert.equal(task.status, 'done');
    assert.equal(task.preparation?.draft, '王工，我先核对清单，稍后更新进度。');
    task = restored.act(task.id, { action: 'reopen', revision: task.revision });
    task = restored.act(task.id, { action: 'reschedule', revision: task.revision, localDue: '2026-11-22T15:00' });
    assert.equal(task.dueAt, Date.parse('2026-11-22T15:00:00+08:00'));
    assert.equal(task.preparation?.draft, '王工，我先核对清单，稍后更新进度。');
    assert.match(task.preparation!.notice!, /截止时间已修改/);
    assert.ok(task.history.some(event => event.type === 'done'));
    restored.exportBrief();
    assert.ok(existsSync(join(f.dir, 'assistant/today.md')));
  } finally { f.clean(); }
});

test('提醒尊重静默时段、每日上限与已完成状态，重启不会重复消费当天额度', async () => {
  const f = fixture();
  try {
    for (let i = 0; i < 7; i++) f.receive(`提醒我今天18点处理第${i}份材料`);
    const notices: string[] = [];
    const scheduler = new ReminderScheduler(f.assistant, async notice => { notices.push(notice.title); }, true);
    const night = Date.parse('2026-11-21T23:30:00+08:00');
    assert.equal(isQuiet(night, options.timeZone, options.quietHours), true);
    await scheduler.tick(night); assert.equal(notices.length, 0);
    const morning = Date.parse('2026-11-22T08:05:00+08:00');
    await scheduler.tick(morning); assert.equal(notices.length, 5);
    const restored = new AssistantService(new Store(f.dir, f.clock), options, f.clock);
    const nextScheduler = new ReminderScheduler(restored, async () => { notices.push('extra'); }, true);
    await nextScheduler.tick(morning + 60000); assert.equal(notices.length, 5);
    let task = restored.list().find(value => value.remindAt! <= morning)!;
    task = restored.act(task.id, { action: 'done', revision: task.revision });
    await nextScheduler.tick(morning + 86400000);
    assert.equal(restored.get(task.id).status, 'done');
    assert.equal(restored.get(task.id).remindAt, null);
    scheduler.stop(); nextScheduler.stop();
  } finally { f.clean(); }
});

test('重叠定时检查不会重复提醒，失败留下记录并保留任务', async () => {
  const f = fixture();
  try {
    f.receive('提醒我今天18点处理北辰项目资料');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    const scheduler = new ReminderScheduler(f.assistant, async () => { calls++; await gate; }, true);
    const at = Date.parse('2026-11-21T17:40:00+08:00');
    const first = scheduler.tick(at); await scheduler.tick(at); release(); await first;
    assert.equal(calls, 1);
    let task = f.assistant.list()[0];
    task = f.assistant.act(task.id, { action: 'snooze', revision: task.revision, remindAt: initial + 60000 });
    const failing = new ReminderScheduler(f.assistant, async () => { throw new Error('OS unavailable'); }, true);
    await failing.tick(at + 60000);
    assert.equal(f.assistant.get(task.id).status, 'open');
    assert.equal(f.assistant.state.read().reminders.at(-1)?.status, 'failed');
    scheduler.stop(); failing.stop();
  } finally { f.clean(); }
});

test('损坏状态文件保留原样，不静默清空任务', () => {
  const f = fixture();
  try {
    f.receive('提醒我今天18点完成资料');
    const path = join(f.dir, 'assistant/state.json');
    writeFileSync(path, '{broken');
    assert.throws(() => new AssistantService(f.sources, options, f.clock));
    assert.equal(readFileSync(path, 'utf8'), '{broken');
  } finally { f.clean(); }
});

test('HTTP 完整流程：消息自动提取、准备、完成并跨重启保持，工作台不向浏览器泄露接收密钥', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jws-workbench-'));
  const cfg = { ...defaults(), dataDir: dir, host: '127.0.0.1', port: 0, dashboardPort: 0,
    token: 'test-only-workbench-secret-012345', enableAi: false, copyVerificationCodes: false, desktopReminders: false };
  let hub = createHub(cfg, { clock: () => initial, startScheduler: false });
  let gateway: ReturnType<typeof createDashboard> | null = null;
  async function start() { hub.server.listen(0, '127.0.0.1'); await once(hub.server, 'listening'); const a = hub.server.address(); assert.ok(a && typeof a !== 'string'); return a.port; }
  const closeHub = () => new Promise<void>((resolve, reject) => hub.server.close(error => error ? reject(error) : resolve()));
  try {
    const port = await start();
    gateway = createDashboard(cfg, port); gateway.listen(0, '127.0.0.1'); await once(gateway, 'listening');
    const address = gateway.address(); assert.ok(address && typeof address !== 'string');
    const ui = 'http://127.0.0.1:' + address.port;
    const html = await (await fetch(ui)).text();
    assert.match(html, /私人工作台/); assert.equal(html.includes(cfg.token), false);
    assert.equal((await fetch('http://127.0.0.1:' + port + '/api/tasks')).status, 401);
    assert.equal((await fetch(ui + '/api/tasks', { headers: { origin: 'https://outside.invalid' } })).status, 403);
    assert.equal((await fetch(ui + '/api/items', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403);
    const message = { text: '我答应王工今天18点前发北辰项目的报价资料', source: 'android', kind: 'text', device: 'phone', clientId: 'promise-1', createdAt: initial };
    const submit = () => fetch(ui + '/api/items', { method: 'POST', headers: { origin: ui, 'content-type': 'application/json' }, body: JSON.stringify(message) });
    assert.equal((await submit()).status, 201);
    const list = await (await fetch(ui + '/api/tasks')).json();
    assert.equal(list.tasks.length, 1);
    let task = list.tasks[0];
    assert.match(task.preparation.draft, /王工/);
    assert.equal((await submit()).status, 200);
    const done = await fetch(ui + '/api/tasks/' + task.id, { method: 'PATCH', headers: { origin: ui, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'done', revision: task.revision }) });
    assert.equal(done.status, 200); task = await done.json(); assert.equal(task.status, 'done');
    await new Promise<void>(resolve => gateway!.close(() => resolve())); gateway = null;
    await closeHub();
    hub = createHub(cfg, { clock: () => initial, startScheduler: false }); await start();
    assert.equal(hub.assistant.get(task.id).status, 'done');
    assert.equal(hub.assistant.list().length, 1);
  } finally { if (gateway) await new Promise<void>(resolve => gateway!.close(() => resolve())); await closeHub(); rmSync(dir, { recursive: true, force: true }); }
});
