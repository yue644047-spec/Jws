import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { WorkbenchService } from '../core/service.mjs';
import { createWorkbenchServer } from '../server.mjs';
import { WorkbenchState } from '../core/state.mjs';
import { runHarness, discoverHarnesses } from '../core/harnesses.mjs';
import { legacyLibrary } from '../core/library.mjs';

const ROOT = resolve(import.meta.dirname, '../..');
function fixture(t, options = {}) {
  const path = mkdtempSync(join(tmpdir(), 'jws-workbench-'));
  const service = new WorkbenchService({ root: ROOT, dataDir: path, legacyHome: join(path, 'previous'), ...options });
  t.after(async () => { await service.stop(); rmSync(path, { recursive: true, force: true }); });
  return { service, path };
}
async function settle(service) {
  await service.tick();
  await Promise.all([...service.running.values()].map(control => control.done));
}
function successfulFactory(observe = () => {}) {
  return async (settings, paths, task) => ({
    start: async () => observe({ settings, paths, task }),
    run: async (prompt, options) => {
      options.onNotification?.({ method: 'session.event', params: { sessionId: options.sessionId, event: { type: 'tool/call', data: { name: 'workbench_delegate', arguments: '{"harness":"codex"}', callId: 'a' } } } });
      return { finalResponse: '已核对启动入口。\n结果有依据。', events: [{ type: 'turn/end', data: { reason: { kind: 'completed' } } }] };
    }, close: async () => {}
  });
}

test('交办通过 DSH 返回结果，文件保存、轮次及委派事件可重读', async t => {
  let launched;
  const { service, path } = fixture(t, { kernelFactory: successfulFactory(value => { launched = value; }) });
  const { task } = service.createTask({ prompt: '检查启动流程', cwd: ROOT });
  await settle(service);
  const run = service.detail(task.id).runs[0];
  assert.equal(run.status, 'completed'); assert.match(run.output, /已核对/);
  assert.match(run.events[0].text, /codex/);
  assert.equal(launched.task.cwd, ROOT);
  assert.match(readFileSync(run.artifact, 'utf8'), /结果有依据/);
  assert.equal(new WorkbenchState(join(path, 'state.json')).value.runs[0].status, 'completed');
  assert.equal(service.status().tasks[0].latestRun.output, undefined);
});

test('周期错过多次只补一轮；执行中不重叠；暂停后不再投递', async t => {
  let now = Date.now();
  const { service } = fixture(t, { clock: () => now, kernelFactory: successfulFactory() });
  const { task } = service.createTask({ prompt: '整理资料', cwd: ROOT, schedule: { kind: 'interval', minutes: 5 } });
  assert.equal(service.detail(task.id).runs.length, 0);
  now += 31 * 60000; await settle(service);
  assert.equal(service.detail(task.id).runs.length, 1);
  assert.ok(task.nextRunAt > now);
  service.act(task.id, { action: 'pause' }); now += 60 * 60000; await settle(service);
  assert.equal(service.detail(task.id).runs.length, 1);
  service.act(task.id, { action: 'resume' });
  assert.ok(task.nextRunAt > now);
});

test('编辑周期计划保留暂停状态与已有轮次，不会因保存立即运行', async t => {
  let now = Date.now();
  const { service } = fixture(t, { clock: () => now, kernelFactory: successfulFactory() });
  const { task } = service.createTask({ prompt: '原交办', cwd: ROOT, schedule: { kind: 'interval', minutes: 5 } });
  service.act(task.id, { action: 'pause' });
  service.act(task.id, { action: 'update', prompt: '更新后的交办', cwd: ROOT, target: 'auto', allowedHarnesses: [], schedule: { kind: 'interval', minutes: 60 } });
  await settle(service);
  assert.equal(task.paused, true); assert.equal(task.schedule.minutes, 60); assert.equal(service.detail(task.id).runs.length, 0); assert.equal(task.prompt, '更新后的交办');
});

test('取消会关闭实际内核，保留记录；重复投递被拒绝', async t => {
  let releaseRun, entered = false, closed = 0;
  const wait = new Promise(resolveWait => { releaseRun = resolveWait; });
  const { service } = fixture(t, { kernelFactory: async () => ({ start: async () => {}, run: async () => { entered = true; await wait; throw new Error('transport closed'); }, close: async () => { closed++; releaseRun(); } }) });
  const { task } = service.createTask({ prompt: '长任务', cwd: ROOT });
  for (let i = 0; i < 20 && !entered; i++) await new Promise(resolveWait => setImmediate(resolveWait));
  assert.ok(entered); assert.throws(() => service.act(task.id, { action: 'run' }), /排队或执行/);
  service.act(task.id, { action: 'cancel' }); await settle(service);
  assert.equal(service.detail(task.id).runs[0].status, 'cancelled'); assert.ok(closed);
});

test('重启把运行中的轮次标为中断，防止不明副作用自动重放', async t => {
  const { service, path } = fixture(t);
  service.state.runs.push({ id: 'run', taskId: 'task', status: 'running', createdAt: Date.now(), events: [] }); service.persist();
  const reloaded = new WorkbenchState(join(path, 'state.json'));
  assert.equal(reloaded.value.runs[0].status, 'interrupted');
});

test('模型错误和输出上限不会被显示为任务完成', async t => {
  const { service } = fixture(t, { kernelFactory: async () => ({ start: async () => {}, run: async () => ({ finalResponse: '部分结果', events: [{ type: 'turn/end', data: { reason: { kind: 'max-tokens' } } }] }), close: async () => {} }) });
  const { task } = service.createTask({ prompt: '检查', cwd: ROOT }); await settle(service);
  assert.equal(service.detail(task.id).runs[0].status, 'needs_attention');
});

test('无法确认内核退出时停止调度，避免在未知进程旁重复启动', async t => {
  let launches = 0;
  const { service } = fixture(t, { kernelFactory: async () => { launches++; return { start: async () => {}, run: async () => ({ finalResponse: '结果', events: [] }), close: async () => { throw new Error('exit not confirmed'); } }; } });
  service.createTask({ prompt: '第一项', cwd: ROOT }); await settle(service);
  assert.ok(service.status().runtimeBlocked);
  service.createTask({ prompt: '第二项', cwd: ROOT }); await settle(service);
  assert.equal(launches, 1); assert.equal(service.status().stats.queued, 1);
});

test('CLI 的引号、换行与 shell 字符通过 stdin 原样传递', async t => {
  const { path } = fixture(t);
  const file = join(path, 'fake-harness.mjs'); writeFileSync(file, "let s='';for await(const c of process.stdin)s+=c;process.stdout.write(JSON.stringify({input:s,cwd:process.cwd()}));");
  const prompt = '分析 "中文"\n$() & | ` test';
  const adapters = [{ id: 'fixture', available: true, launch: { command: process.execPath, prefix: [file] }, args: [] }];
  const result = await runHarness('fixture', prompt, path, { adapters });
  const data = JSON.parse(result.stdout); assert.equal(data.input, prompt + '\n'); assert.equal(data.cwd, path); assert.equal(result.exitCode, 0);
});

test('CLI 超时会停止拥有的子进程', async t => {
  const { path } = fixture(t);
  const file = join(path, 'hanging-harness.mjs'); writeFileSync(file, 'process.stdin.resume();setInterval(()=>{},1000);');
  const adapters = [{ id: 'fixture', available: true, launch: { command: process.execPath, prefix: [file] }, args: [] }];
  await assert.rejects(runHarness('fixture', 'hello', path, { adapters, timeoutMs: 150 }), /超过时限/);
});

test('资料保存后从 Markdown 与状态重新读取，原有资料入口为只读', async t => {
  const { service, path } = fixture(t);
  const note = service.saveNote({ title: '核对记录', content: '有出处的正文' });
  assert.match(readFileSync(note.path, 'utf8'), /有出处的正文/);
  assert.equal(new WorkbenchState(join(path, 'state.json')).value.notes[0].title, '核对记录');
  const legacyHome = join(path, 'old'); mkdirSync(join(legacyHome, 'storages'), { recursive: true });
  const { DatabaseSync } = await import('node:sqlite'); const dbPath = join(legacyHome, 'storages/brain.sqlite');
  const db = new DatabaseSync(dbPath); db.exec('CREATE TABLE u_brain_projects (key TEXT PRIMARY KEY,value TEXT); CREATE TABLE u_brain_notes (key TEXT PRIMARY KEY,value TEXT)');
  db.prepare('INSERT INTO u_brain_projects VALUES (?,?)').run('p', JSON.stringify({ record: { name: '已有项目', workspacePath: ROOT } }));
  db.prepare('INSERT INTO u_brain_notes VALUES (?,?)').run('n', JSON.stringify({ title: '已有资料', content: '历史正文' })); db.close();
  const bytes = readFileSync(dbPath); const library = await legacyLibrary(legacyHome);
  assert.equal(library.notes[0].readonly, true); assert.equal(library.projects[0].name, '已有项目'); assert.deepEqual(readFileSync(dbPath), bytes);
});

test('本机 HTTP 会话鉴权、同源写入、路径封锁和任务往返', async t => {
  const { service } = fixture(t, { kernelFactory: successfulFactory() });
  const runtime = createWorkbenchServer({ root: ROOT, service, bridge: { summary: async () => ({ available: false }) }, token: 'test-token-with-adequate-length' });
  runtime.server.listen(0, '127.0.0.1'); await once(runtime.server, 'listening');
  t.after(async () => { runtime.server.closeAllConnections(); runtime.server.close(); });
  const origin = 'http://127.0.0.1:' + runtime.server.address().port;
  assert.equal((await fetch(origin + '/api/workbench')).status, 401);
  const login = await fetch(origin + '/launch?token=' + runtime.token, { redirect: 'manual' }); assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const headers = { cookie, origin, 'content-type': 'application/json' };
  assert.equal((await fetch(origin + '/api/workbench/tasks', { method: 'POST', headers: { ...headers, origin: 'https://example.com' }, body: '{}' })).status, 403);
  assert.equal((await fetch(origin + '/api/workbench/tasks', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await fetch(origin + '/api/not-allowed', { headers: { cookie } })).status, 404);
  assert.equal((await fetch(origin + '/ui/../../hub/config.json', { headers: { cookie } })).status, 404);
  const response = await fetch(origin + '/api/workbench/tasks', { method: 'POST', headers, body: JSON.stringify({ prompt: '核对入口', cwd: ROOT }) });
  assert.equal(response.status, 201); const created = await response.json(); await settle(service);
  const detail = await (await fetch(origin + '/api/workbench/tasks/' + created.task.id, { headers: { cookie } })).json(); assert.equal(detail.runs[0].status, 'completed');
  const html = await fetch(origin + '/', { headers: { cookie } }); assert.equal(html.status, 200); assert.match(await html.text(), /个人工作台/);
});

test('本机 HTTP 上传需求文档后，DSH 收到文字并保留文件名称', async t => {
  let receivedPrompt;
  const { service } = fixture(t, { kernelFactory: async () => ({ start: async () => {}, run: async prompt => { receivedPrompt = prompt; return { finalResponse: '已读取', events: [] }; }, close: async () => {} }) });
  const runtime = createWorkbenchServer({ root: ROOT, service, bridge: { summary: async () => ({ available: false }) }, token: 'document-test-token' });
  runtime.server.listen(0, '127.0.0.1'); await once(runtime.server, 'listening');
  t.after(async () => { runtime.server.closeAllConnections(); runtime.server.close(); });
  const origin = 'http://127.0.0.1:' + runtime.server.address().port;
  const login = await fetch(origin + '/launch?token=' + runtime.token, { redirect: 'manual' });
  const headers = { cookie: login.headers.get('set-cookie').split(';')[0], origin, 'content-type': 'application/json' };
  const response = await fetch(origin + '/api/workbench/tasks', { method: 'POST', headers, body: JSON.stringify({ prompt: '', cwd: ROOT, document: { name: '需求.md', base64: Buffer.from('这是需求文档正文').toString('base64') } }) });
  assert.equal(response.status, 201); const created = await response.json(); await settle(service);
  assert.equal(created.task.inputDocument.name, '需求.md'); assert.match(receivedPrompt, /这是需求文档正文/);
  const bad = await fetch(origin + '/api/workbench/tasks', { method: 'POST', headers, body: JSON.stringify({ prompt: '', cwd: ROOT, document: { name: '需求.txt', base64: '%%%' } }) });
  assert.equal(bad.status, 400);
});

test('自动发现仅接受已知工具，可选工具不会变成任意命令入口', () => {
  assert.deepEqual(discoverHarnesses({ PATH: '' }).map(row => row.id), ['codex', 'claude', 'gemini', 'opencode']);
  assert.ok(discoverHarnesses({ PATH: '' }).every(row => !row.available));
});
