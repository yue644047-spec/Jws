import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { defaults } from '../src/config.ts';
import { createHub } from '../src/server.ts';

const token = 'integration-test-token-0123456789';
function config(dataDir: string) {
  return { ...defaults(), dataDir, host: '127.0.0.1', port: 0, dashboardPort: 0, token,
    enableAi: false, copyVerificationCodes: false, desktopReminders: false };
}
async function listen(hub: ReturnType<typeof createHub>): Promise<string> {
  hub.server.listen(0, '127.0.0.1');
  await once(hub.server, 'listening');
  const address = hub.server.address();
  assert.ok(address && typeof address !== 'string');
  return 'http://127.0.0.1:' + address.port;
}

test('宿主接收与手机接口共用校验、归档和整理', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'jws-integration-receive-'));
  const cfg = config(directory);
  const hub = createHub(cfg, { startScheduler: false });
  t.after(async () => { await hub.dispose(); rmSync(directory, { recursive: true, force: true }); });
  const url = await listen(hub);
  assert.throws(() => hub.receive({ text: '' }), /内容|至少/);
  const input = { kind: 'text', source: 'workbench', text: '需要核对项目资料', device: 'fixture', clientId: 'capture-1' };
  const ack = hub.receive(input);
  const response = await fetch(url + '/api/items/' + ack.id, { headers: { authorization: 'Bearer ' + token } });
  assert.equal(response.status, 200);
  const item = await response.json();
  assert.equal(item.status, 'done');
  assert.ok(item.ai.title);
  assert.equal(hub.receive(input).id, ack.id);
});

test('POST /api/tasks 创建持久且幂等的提醒，并在到期后只通知一次', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'jws-integration-reminder-'));
  let now = Date.parse('2026-11-28T04:00:00Z');
  let notices = 0;
  const cfg = { ...config(directory), desktopReminders: true };
  const hub = createHub(cfg, { startScheduler: false, clock: () => now, notify: async () => { notices++; } });
  let reopened: ReturnType<typeof createHub> | undefined;
  t.after(async () => { await reopened?.dispose(); await hub.dispose(); rmSync(directory, { recursive: true, force: true }); });
  const url = await listen(hub);
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  const dueAt = now + 3_600_000;
  const input = { title: '提交项目材料', dueAt, person: '同事', project: '测试项目' };
  const created = await fetch(url + '/api/tasks', { method: 'POST', headers, body: JSON.stringify(input) });
  assert.equal(created.status, 201);
  const task = await created.json();
  assert.equal(task.remindAt, dueAt);
  assert.equal(task.evidence.length, 1);
  assert.equal(hub.store.stats().pending, 0);
  const duplicate = await fetch(url + '/api/tasks', { method: 'POST', headers, body: JSON.stringify(input) });
  assert.equal(duplicate.status, 201);
  assert.equal((await duplicate.json()).id, task.id);
  assert.equal(hub.assistant.list().length, 1);
  assert.equal((await fetch(url + '/api/tasks', { method: 'POST', headers, body: JSON.stringify({ title: '过期', dueAt: now - 1 }) })).status, 400);
  await hub.reminders.tick(now);
  assert.equal(notices, 0);
  now = dueAt;
  await hub.reminders.tick(now);
  assert.equal(notices, 1);
  const current = hub.assistant.get(task.id);
  hub.assistant.act(task.id, { action: 'done', revision: current.revision });
  now += 86_400_000;
  await hub.reminders.tick(now);
  assert.equal(notices, 1);
  await hub.dispose();
  reopened = createHub(cfg, { startScheduler: false, clock: () => now });
  assert.equal(reopened.assistant.create(input).id, task.id);
  assert.equal(reopened.assistant.get(task.id).status, 'done');
  assert.equal(reopened.store.stats().total, 1);
});

test('停止等待已进入的行情调用，迟到结果不写回状态', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'jws-integration-dispose-'));
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<unknown>();
  const hub = createHub(config(directory), {
    startScheduler: false, fetchJson: async () => { entered.resolve(); return released.promise; },
  });
  t.after(async () => { released.resolve({}); await hub.dispose(); rmSync(directory, { recursive: true, force: true }); });
  const flight = hub.external.tick();
  await entered.promise;
  let settled = false;
  const disposal = hub.dispose();
  const stopping = disposal.then(() => { settled = true; });
  assert.equal(hub.stop(), disposal);
  await Promise.resolve();
  assert.equal(settled, false);
  released.resolve({ code: '0', data: [{ last: '100', open24h: '90', ts: Date.now() }] });
  await stopping;
  await flight;
  assert.equal(hub.external.status().ticks, 0);
  assert.equal(hub.store.stats().total, 0);
  assert.equal(await hub.dispose(), undefined);
});

test('停止销毁进行中响应但仍等待请求回调结束', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'jws-integration-request-'));
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const hub = createHub(config(directory), { startScheduler: false });
  t.after(async () => { released.resolve(); await hub.dispose(); rmSync(directory, { recursive: true, force: true }); });
  const url = await listen(hub);
  hub.reminders.tick = async () => { entered.resolve(); await released.promise; };
  const request = fetch(url + '/api/assistant/check', { method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: '{}' })
    .then(response => ({ response }), error => ({ error }));
  await entered.promise;
  let settled = false;
  const stopping = hub.dispose().then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false);
  released.resolve();
  await stopping;
  const outcome = await request;
  assert.ok('error' in outcome);
  assert.throws(() => hub.start(), /不能重新启动/);
});

test('后台检查异常写入并持久化 run 失败状态', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'jws-integration-failure-'));
  const hub = createHub(config(directory), { startScheduler: false,
    crypto: { fetchText: async () => { throw new Error('来源离线'); } } });
  t.after(async () => { await hub.dispose(); rmSync(directory, { recursive: true, force: true }); });
  await hub.cryptoAgent.check();
  assert.ok(hub.cryptoAgent.status().run);
  const rejected = Promise.reject(new Error('后台投递失败'));
  hub.cryptoAgent.check = () => rejected;
  hub.cryptoAgent.requestCheck();
  await Promise.allSettled([rejected]);
  const run = hub.cryptoAgent.status().run;
  assert.equal(run.status, 'failed');
  assert.match(run.error, /后台检查未完成：后台投递失败/);
  assert.ok(run.finishedAt !== null);
  const persisted = JSON.parse(readFileSync(join(directory, 'crypto', 'state.json'), 'utf8'));
  assert.equal(persisted.run.status, 'failed');
  assert.match(persisted.run.error, /后台投递失败/);
});

test('显式 androidApkPath 不改变 Jws 默认配置即可提供安卓包', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'jws-integration-apk-'));
  const apk = join(directory, 'fixture.apk');
  const bytes = Buffer.alloc(1024, 7);
  writeFileSync(apk, bytes);
  const hub = createHub(config(directory), { startScheduler: false, androidApkPath: apk });
  t.after(async () => { await hub.dispose(); rmSync(directory, { recursive: true, force: true }); });
  const url = await listen(hub);
  const response = await fetch(url + '/api/mobile/android.apk');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/vnd.android.package-archive');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
});
