import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import fs from 'node:fs';
import { rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createServer, request as httpRequest } from 'node:http';
import { once } from 'node:events';
import { ProjectTimeService } from '../server/project-time.ts';
import { formatProjectTimeInput, parseProjectTimeInput } from '../shared/project-time-date.ts';
import { StudioService } from '../server/studio.ts';
import { resolveStudioConfig } from '../server/config.ts';
import { LiveWorkspaceMonitor } from '../server/watcher.ts';
import { createStudioApiHandler } from '../server/handler.ts';
import type { ProjectWorkItemView } from '../shared/project-manager.ts';
import type { PipelineRunners } from '../server/runners.ts';
import type { StudioProject } from '../server/types.ts';

function workItem(id: string, projectId = 'one'): ProjectWorkItemView {
  return { id, projectId, revision: 1, requirementVersion: 1, generation: 1, title: id, description: '用于工时关联的工作项',
    criteria: ['交付已核对'], deliveryKind: 'implementation', status: 'planned', dependsOn: [], milestone: '第一阶段', targetDate: null,
    priority: 'normal', estimatedMinutes: 30, actualMinutes: 20, source: null, requirements: [], executions: [], submission: null,
    submissions: [], acceptanceId: null, reviews: [], feedback: '', history: [], createdAt: 1, updatedAt: 1,
    blockedBy: [], execution: null, deliveryIssue: null };
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'jws-project-time-')); const instances: ProjectTimeService[] = []; const cleanup: Array<() => void> = [];
  t.after(async () => {
    for (const dispose of cleanup) dispose();
    for (const service of instances) service.dispose();
    assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + sep)); assert.match(dir.split(/[\\/]/).at(-1)!, /^jws-project-time-/);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const projects: StudioProject[] = ['one', 'two'].map(id => ({ id, name: id, cwd: dir, description: '', pinned: false,
    previewUrl: null, demoEntry: null, createdAt: 1, updatedAt: 1 }));
  const workItems = [workItem('a'), workItem('b'), workItem('other', 'two')];
  const status: Record<string, string> = { one: 'active', two: 'active' };
  let now = Date.parse('2026-12-03T12:00:00+08:00');
  const restart = () => { const service = new ProjectTimeService(dir, { projects: () => projects, workItems: id => workItems.filter(item => item.projectId === id), projectStatus: id => status[id]!, clock: () => now, autoCheckpoint: false }); instances.push(service); return service; };
  const service = restart();
  const create = (patch: Record<string, unknown> = {}, projectId = 'one') => service.createEntry(projectId, { workItemId: projectId === 'one' ? 'a' : 'other', startAt: now - 60000, endAt: now, note: '补记已核对的实际投入', ...patch });
  const current = (id: string, projectId = 'one') => service.overview(projectId).entries.find(entry => entry.id === id)!;
  const confirm = (id: string, projectId = 'one') => service.actEntry(id, { action: 'confirm', revision: current(id, projectId).revision, note: '已核对本段投入起止与工作内容' });
  return { dir, projects, workItems, status, service, restart, create, current, confirm, onCleanup: (dispose: () => void) => cleanup.push(dispose), now: () => now, advance: (ms: number) => { now += ms; }, setTime: (value: string) => { now = Date.parse(value); } };
}

test('手工补记先保存草稿，确认后才计投入，幂等创建及项目隔离跨重启保留', t => {
  const f = fixture(t); assert.equal(f.service.hasHistory('one'), false);
  const entry = f.create({ clientId: 'stable' });
  assert.equal(entry.status, 'draft'); assert.equal(entry.source, 'manual'); assert.equal(f.service.hasHistory('one'), true);
  assert.equal(f.create({ clientId: 'stable', note: '重试不覆盖原说明' }).id, entry.id);
  assert.equal(f.service.overview('one').summary.confirmedSeconds, 0); assert.equal(f.service.overview('one').summary.draftSeconds, 60);
  assert.equal(f.service.overview('two').entries.length, 0);
  const accepted = f.confirm(entry.id); assert.equal(accepted.status, 'confirmed');
  const restored = f.restart().overview('one'); assert.equal(restored.entries.length, 1); assert.equal(restored.entries[0]!.note, accepted.note);
  assert.equal(restored.summary.confirmedSeconds, 60); assert.equal(restored.summary.draftSeconds, 0);
});

test('非法时间、未来区间、跨项目和取消工作项在写入前拒绝，不污染原台账', t => {
  const f = fixture(t); f.create(); const file = join(f.dir, 'project-time.json'); const before = readFileSync(file, 'utf8');
  for (const patch of [
    { startAt: f.now() }, { startAt: f.now() + 1, endAt: f.now() }, { startAt: f.now() - 1, endAt: f.now() + 1 },
    { startAt: f.now() - 86400001 }, { startAt: NaN }, { endAt: Infinity }, { startAt: f.now() - 0.5 },
    { workItemId: 'other' }, { workItemId: 'missing' }, { workItemId: ['a'] },
  ]) { assert.throws(() => f.create(patch)); assert.equal(readFileSync(file, 'utf8'), before); }
  f.workItems[0]!.status = 'cancelled'; assert.throws(() => f.create()); assert.equal(readFileSync(file, 'utf8'), before);
  assert.throws(() => f.service.overview('missing')); assert.throws(() => f.create({}, 'missing'));
});

test('修订冲突与空原因拒绝覆盖，已确认记录纠正后回到草稿并保留旧区间', t => {
  const f = fixture(t); const original = f.create(); const accepted = f.confirm(original.id);
  assert.throws(() => f.service.patchEntry(original.id, { revision: original.revision, startAt: f.now() - 120000, note: '旧修订', reason: '旧修订' }));
  assert.throws(() => f.service.patchEntry(original.id, { revision: accepted.revision, startAt: f.now() - 120000, note: '改起点', reason: '' }));
  for (const field of ['startAt', 'endAt']) assert.throws(() => f.service.patchEntry(original.id, { revision: accepted.revision, [field]: null, reason: '错误类型不能被视为缺省' }));
  const revised = f.service.patchEntry(original.id, { revision: accepted.revision, startAt: f.now() - 120000, note: '修正漏记的一分钟', reason: '核对日记后发现起点有误' });
  assert.equal(revised.status, 'draft'); assert.equal(f.service.overview('one').summary.confirmedSeconds, 0);
  assert.equal(f.service.overview('one').summary.draftSeconds, 120);
  assert.ok(revised.history.some(event => event.segments.some(segment => segment.startAt === original.segments[0]!.startAt && segment.endAt === original.segments[0]!.endAt)));
  const saved = f.restart().overview('one').entries[0]!; assert.equal(saved.revision, revised.revision); assert.equal(saved.history.length, revised.history.length);
  assert.equal(f.confirm(original.id).status, 'confirmed');
});

test('确认工时按单人全局去重，跨项目重叠不能重复算，相邻半开区间允许', t => {
  const f = fixture(t); const first = f.create(); f.confirm(first.id);
  const overlap = f.create({ startAt: f.now() - 30000, endAt: f.now() }, 'two');
  assert.throws(() => f.confirm(overlap.id, 'two'));
  assert.equal(f.service.overview('two').summary.confirmedSeconds, 0);
  const adjacent = f.create({ startAt: f.now() - 120000, endAt: f.now() - 60000 }, 'two');
  assert.equal(f.confirm(adjacent.id, 'two').status, 'confirmed');
  assert.equal(f.service.overview('one').summary.confirmedSeconds, 60); assert.equal(f.service.overview('two').summary.confirmedSeconds, 60);
});

test('作废与恢复保留历史及修订，恢复后需要重新确认且仍受重叠检查', t => {
  const f = fixture(t); const entry = f.create(); const accepted = f.confirm(entry.id);
  assert.throws(() => f.service.actEntry(entry.id, { action: 'void', revision: accepted.revision, note: '' }));
  const removed = f.service.actEntry(entry.id, { action: 'void', revision: accepted.revision, note: '原记录待核对，暂不计入' });
  assert.equal(removed.status, 'void'); assert.equal(f.service.overview('one').summary.confirmedSeconds, 0);
  const alternate = f.create(); f.confirm(alternate.id);
  const restored = f.service.actEntry(entry.id, { action: 'reopen', revision: removed.revision, note: '已找回原始投入记录' });
  assert.equal(restored.status, 'draft'); assert.ok(restored.history.length > removed.history.length); assert.throws(() => f.confirm(entry.id));
  assert.throws(() => f.service.actEntry(entry.id, { action: 'erase', revision: restored.revision, note: '不支持永久删除' }));
});

test('上海午夜拆分实际区间，旧累计分钟单列展示，不与明细重复相加', t => {
  const f = fixture(t); f.setTime('2026-12-04T00:01:00+08:00');
  const entry = f.create({ startAt: Date.parse('2026-12-03T23:59:30+08:00'), endAt: Date.parse('2026-12-04T00:00:30+08:00') }); f.confirm(entry.id);
  const summary = f.service.overview('one').summary;
  assert.equal(summary.confirmedSeconds, 60); assert.equal(summary.legacyMinutes, 40);
  assert.deepEqual(summary.byDay.slice().sort((a, b) => a.date.localeCompare(b.date)), [{ date: '2026-12-03', seconds: 30 }, { date: '2026-12-04', seconds: 30 }]);
  assert.equal(summary.byWorkItem.find(item => item.workItemId === 'a')!.seconds, 60);
  assert.equal(f.workItems[0]!.actualMinutes, 20, '确认明细不能覆盖旧累计填报');
});

test('历史上海夏令时按真实当地午夜归日，不以固定 UTC+8 错分投入', t => {
  const f = fixture(t); f.setTime('1988-06-03T00:00:00Z');
  const entry = f.create({ startAt: Date.parse('1988-06-01T14:59:30Z'), endAt: Date.parse('1988-06-01T15:00:30Z') }); f.confirm(entry.id);
  const summary = f.service.overview('one').summary;
  assert.equal(summary.confirmedSeconds, 60);
  assert.deepEqual(summary.byDay.slice().sort((a, b) => a.date.localeCompare(b.date)), [{ date: '1988-06-01', seconds: 30 }, { date: '1988-06-02', seconds: 30 }]);
});

test('上海本地时间解析保留毫秒，拒绝无效日期以及夏令时缺失和重复时间', () => {
  const epoch = Date.parse('2026-12-03T10:20:30.123+08:00');
  assert.equal(formatProjectTimeInput(epoch), '2026-12-03T10:20:30.123');
  assert.equal(parseProjectTimeInput('2026-12-03T10:20:30.123'), epoch);
  assert.equal(parseProjectTimeInput('2026-12-03T10:20'), Date.parse('2026-12-03T10:20:00+08:00'));
  assert.equal(parseProjectTimeInput('1988-06-02T00:30'), Date.parse('1988-06-01T15:30:00Z'));
  for (const local of ['2026-02-30T10:00', '1988-04-17T02:30', '1988-09-11T01:30', '2026-12-03T24:00']) assert.equal(parseProjectTimeInput(local), null);
});

test('全局仅一个计时器，重复开始幂等且不能跨项目并行计时', t => {
  const f = fixture(t); const timer = f.service.startTimer('one', { workItemId: 'a', note: '阅读接口文档', clientId: 'clock-one' });
  assert.equal(timer.state, 'running'); assert.equal(f.service.startTimer('one', { workItemId: 'a', note: '重复点击', clientId: 'clock-one' }).id, timer.id);
  assert.throws(() => f.service.startTimer('one', { workItemId: 'b', note: '不能并行', clientId: 'clock-two' }));
  assert.throws(() => f.service.startTimer('two', { workItemId: 'other', note: '另一个项目也不能并行' }));
  assert.equal(f.service.overview('two').timer!.projectId, 'one'); assert.equal(f.service.overview('one').summary.confirmedSeconds, 0);
  assert.throws(() => f.service.actTimer(timer.id, { action: 'pause', revision: timer.revision - 1, note: '旧修订' }));
  assert.throws(() => f.service.actTimer(timer.id, { action: 'pause', revision: timer.revision, note: '' }));
});

test('结束及放弃保留幂等身份，迟到的开始请求不会再开一个计时器', t => {
  const f = fixture(t); const timer = f.service.startTimer('one', { workItemId: null, note: '项目级准备工作', clientId: 'finished-session' });
  f.advance(1000);
  const finished = f.service.actTimer(timer.id, { action: 'finish', revision: timer.revision, note: '本次投入结束，等待核对' });
  assert.ok('id' in finished);
  const retried = f.service.actTimer(timer.id, { action: 'finish', revision: timer.revision, note: '网络重试结束' });
  assert.ok('id' in retried); assert.equal(retried.id, finished.id); assert.equal(f.service.overview('one').entries.length, 1);
  assert.throws(() => f.service.startTimer('one', { workItemId: null, note: '迟到的开始请求', clientId: 'finished-session' }));
  const another = f.service.startTimer('one', { workItemId: 'a', note: '准备放弃的计时', clientId: 'discard-session' });
  f.advance(1000); f.service.actTimer(another.id, { action: 'discard', revision: another.revision, note: '误开计时，保留操作记录' });
  assert.equal(f.service.overview('one').timer, null); assert.equal(f.service.overview('one').entries.length, 1);
  assert.equal(f.service.hasHistory('one'), true); assert.throws(() => f.service.startTimer('one', { workItemId: 'a', note: '旧计时不能复活', clientId: 'discard-session' }));
  const saved = readFileSync(join(f.dir, 'project-time.json'), 'utf8'); assert.ok(saved.includes('误开计时，保留操作记录')); assert.ok(saved.includes(another.id));
});

test('运行中的计时区间也不能被手工确认重复占用，之前的补记仍可确认', t => {
  const f = fixture(t); const earlier = f.create(); const timer = f.service.startTimer('one', { workItemId: 'b', note: '当前工作' });
  f.advance(10000); const overlap = f.create({ workItemId: 'b', startAt: f.now() - 5000, endAt: f.now() });
  assert.throws(() => f.confirm(overlap.id)); assert.equal(f.confirm(earlier.id).status, 'confirmed');
  f.service.actTimer(timer.id, { action: 'finish', revision: timer.revision, note: '结束当前工作供核对' });
  const current = f.service.overview('one').entries.find(entry => entry.source === 'timer')!; f.confirm(current.id);
  assert.throws(() => f.confirm(overlap.id)); assert.equal(f.service.overview('one').summary.confirmedSeconds, 70);
});

test('暂停不计休息，恢复续记区间，结束仅生成待核对明细而非自动确认', t => {
  const f = fixture(t); const timer = f.service.startTimer('one', { workItemId: 'a', note: '实施接口' });
  f.advance(30000); f.service.checkpoint();
  const paused = f.service.actTimer(timer.id, { action: 'pause', revision: timer.revision, note: '先暂停休息' });
  assert.ok('state' in paused && paused.state === 'paused');
  f.advance(60000); const current = f.service.overview('one').timer!;
  const resumed = f.service.actTimer(timer.id, { action: 'resume', revision: current.revision, note: '恢复接口工作' });
  assert.ok('state' in resumed && resumed.state === 'running');
  f.advance(20000); const running = f.service.overview('one').timer!;
  const finished = f.service.actTimer(timer.id, { action: 'finish', revision: running.revision, note: '结束本次投入并准备核对' });
  assert.ok('source' in finished && finished.source === 'timer'); assert.ok('status' in finished && finished.status === 'draft');
  const overview = f.service.overview('one'); assert.equal(overview.timer, null); assert.equal(overview.summary.confirmedSeconds, 0); assert.equal(overview.summary.draftSeconds, 50);
  const entry = overview.entries[0]!; assert.equal(entry.segments.length, 2);
  assert.throws(() => f.service.patchEntry(entry.id, { revision: entry.revision, startAt: f.now() - 1000, note: '不能用单一区间覆盖暂停历史', reason: '测试限制' }));
  f.confirm(entry.id); assert.equal(f.service.overview('one').summary.confirmedSeconds, 50);
});

test('服务重启只恢复到已保存检查点，离线时段不静默计入并需人工结束核对', t => {
  const f = fixture(t); const timer = f.service.startTimer('one', { workItemId: 'a', note: '有效的在线工作' });
  f.advance(30000); f.service.checkpoint(); const checkpoint = f.service.overview('one').timer!.checkpointAt;
  f.advance(600000); const restarted = f.restart(); const recovered = restarted.overview('one').timer!;
  assert.equal(recovered.id, timer.id); assert.equal(recovered.state, 'recovery'); assert.equal(recovered.activeSince, null);
  assert.equal(recovered.segments.at(-1)!.endAt, checkpoint); assert.equal(recovered.segments.reduce((sum, part) => sum + part.endAt - part.startAt, 0), 30000);
  const finished = restarted.actTimer(timer.id, { action: 'finish', revision: recovered.revision, note: '已核对检查点前的在线投入' });
  assert.ok('status' in finished && finished.status === 'draft'); assert.equal(restarted.overview('one').summary.draftSeconds, 30);
  assert.equal(restarted.overview('one').summary.confirmedSeconds, 0);
  const nextRestart = f.restart().overview('one'); assert.equal(nextRestart.timer, null); assert.equal(nextRestart.entries.length, 1);
});

test('休眠或长时间无检查点会暂停到恢复态，旧控制请求不能覆盖恢复记录', t => {
  const f = fixture(t); const timer = f.service.startTimer('one', { workItemId: 'a', note: '休眠之前的工作' });
  f.advance(20000); f.service.checkpoint(); f.advance(120001); f.service.checkpoint();
  const recovered = f.service.overview('one').timer!;
  assert.equal(recovered.state, 'recovery'); assert.equal(recovered.segments.at(-1)!.endAt, timer.activeSince! + 20000);
  assert.ok(recovered.revision > timer.revision);
  assert.throws(() => f.service.actTimer(timer.id, { action: 'pause', revision: timer.revision, note: '过期页面不能覆盖恢复态' }));
  const resumed = f.service.actTimer(timer.id, { action: 'resume', revision: recovered.revision, note: '人工确认后继续工作' });
  assert.ok('state' in resumed && resumed.state === 'running');
});

test('时钟倒退保留已保存检查点，但晚于当前时钟的历史不能直接确认', t => {
  const f = fixture(t); const timer = f.service.startTimer('one', { workItemId: 'a', note: '检查时钟变化' });
  f.advance(30000); f.service.checkpoint(); const checkpoint = f.now(); f.advance(-20000);
  const recovered = f.service.overview('one').timer!;
  assert.equal(recovered.state, 'recovery'); assert.equal(recovered.activeSince, null);
  assert.equal(recovered.segments.at(-1)!.endAt, checkpoint); assert.ok(recovered.segments.every(segment => segment.endAt > segment.startAt));
  assert.throws(() => f.service.actTimer(timer.id, { action: 'pause', revision: timer.revision, note: '旧页面请求不能覆盖恢复' }));
  f.service.actTimer(timer.id, { action: 'finish', revision: recovered.revision, note: '保留时钟回拨前已保存的投入' });
  const entry = f.service.overview('one').entries[0]!; assert.throws(() => f.confirm(entry.id));
  f.advance(20000); assert.equal(f.confirm(entry.id).status, 'confirmed');
});

test('累计计时达到十二小时边界后转恢复态，持续检查点不能无限延长会话', t => {
  const f = fixture(t); const timer = f.service.startTimer('one', { workItemId: 'a', note: '长会话上限验证' });
  for (let checkpoint = 0; checkpoint < 361; checkpoint++) { f.advance(120000); f.service.checkpoint(); }
  const recovered = f.service.overview('one').timer!;
  assert.equal(recovered.state, 'recovery'); assert.ok(recovered.segments.reduce((sum, segment) => sum + segment.endAt - segment.startAt, 0) <= 12 * 3600000);
  assert.throws(() => f.service.actTimer(timer.id, { action: 'resume', revision: recovered.revision, note: '达到上限需先收尾' }));
  f.service.actTimer(timer.id, { action: 'finish', revision: recovered.revision, note: '长会话结束并核对记录' });
  assert.equal(f.service.overview('one').timer, null);
});

test('暂停项目或取消工作项不能新开计时，已发生的历史仍可结束和补记确认', t => {
  const f = fixture(t); f.status.one = 'paused';
  assert.throws(() => f.service.startTimer('one', { workItemId: 'a', note: '暂停项目不新开计时' }));
  const historical = f.create(); assert.equal(f.confirm(historical.id).status, 'confirmed');
  f.status.one = 'active'; const timer = f.service.startTimer('one', { workItemId: 'b', note: '取消前已发生的投入' });
  f.advance(10000); f.service.actTimer(timer.id, { action: 'pause', revision: timer.revision, note: '项目准备暂停' });
  f.status.one = 'completed'; const paused = f.service.overview('one').timer!;
  assert.throws(() => f.service.actTimer(timer.id, { action: 'resume', revision: paused.revision, note: '已完成项目不能继续计时' }));
  f.workItems[1]!.status = 'cancelled';
  f.service.actTimer(timer.id, { action: 'finish', revision: paused.revision, note: '保留取消之前实际投入' });
  const draft = f.service.overview('one').entries.find(entry => entry.source === 'timer')!;
  assert.equal(f.confirm(draft.id).status, 'confirmed');
  f.status.one = 'active'; assert.throws(() => f.service.startTimer('one', { workItemId: 'b', note: '不能为取消工作项新开计时' }));
});

test('损坏记录保留原文件，不能降级为空工时台账后继续覆盖', t => {
  const f = fixture(t); f.create(); const file = join(f.dir, 'project-time.json'); const valid = JSON.parse(readFileSync(file, 'utf8'));
  const badSegments = structuredClone(valid); badSegments.entries[0].segments = [null];
  const missingSegments = structuredClone(valid); delete missingSegments.entries[0].segments;
  const badNote = structuredClone(valid); badNote.entries[0].history[0].entryNote = '不应匹配当前说明';
  const badStatus = structuredClone(valid); badStatus.entries[0].history[0].status = 'confirmed';
  const badRevision = structuredClone(valid); badRevision.entries[0].revision++;
  for (const broken of ['{broken', JSON.stringify({ version: 999, entries: [], timer: null }), JSON.stringify(badSegments), JSON.stringify(missingSegments), JSON.stringify(badNote), JSON.stringify(badStatus), JSON.stringify(badRevision)]) {
    writeFileSync(file, broken);
    assert.throws(() => f.restart().overview('one'));
    assert.throws(() => f.restart().createEntry('one', { workItemId: 'a', startAt: f.now() - 60000, endAt: f.now(), note: '不能覆盖原文件' }));
    assert.equal(readFileSync(file, 'utf8'), broken);
  }
});

test('保存失败不改变旧区间和修订，恢复后仍能安全重试', t => {
  const f = fixture(t); const entry = f.create(); const file = join(f.dir, 'project-time.json'); const before = readFileSync(file, 'utf8'); const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => { if (String(to) === file) throw new Error('simulated disk failure'); return rename(from, to); });
  syncBuiltinESMExports();
  try { assert.throws(() => f.service.patchEntry(entry.id, { revision: entry.revision, startAt: f.now() - 120000, note: '模拟补正', reason: '测试写盘失败' })); }
  finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.equal(readFileSync(file, 'utf8'), before); assert.equal(f.restart().overview('one').entries[0]!.revision, entry.revision);
  const revised = f.service.patchEntry(entry.id, { revision: entry.revision, startAt: f.now() - 120000, note: '磁盘恢复后补正', reason: '已恢复写入' });
  assert.equal(f.restart().overview('one').entries[0]!.revision, revised.revision); assert.equal(f.service.overview('one').summary.draftSeconds, 120);
});

test('HTTP 完整工时流程：补记核对、更正、计时暂停续接、幂等结束及项目状态门禁', async t => {
  const f = fixture(t);
  class TimeMonitor extends LiveWorkspaceMonitor { override watchWorkspace(_cwd: string): void {} }
  const monitor = new TimeMonitor(); let modelCalls = 0;
  const runners: PipelineRunners = {
    async runCodex() { modelCalls++; throw new Error('工时操作不能调用模型'); },
    async runAntigravity() { modelCalls++; throw new Error('工时操作不能调用模型'); },
    async runDeepSeek() { modelCalls++; throw new Error('工时操作不能调用模型'); }, async dispose() {},
  };
  const config = resolveStudioConfig({ jwsRoot: f.dir, projectsRoot: f.dir, hubDataDir: join(f.dir, 'hub'), studioDataDir: join(f.dir, 'studio') });
  const studio = new StudioService(config, runners, monitor, undefined, null); f.onCleanup(() => { studio.projectTime.dispose(); monitor.dispose(); });
  const project = studio.createStudioProject({ name: '工时记录工程', cwd: f.dir });
  const another = studio.createStudioProject({ name: '另一工程', cwd: f.dir });
  const foreignWork = studio.createProjectWorkItem(another.id, { title: '另一项目的工作', description: '不能误关联', criteria: ['来源正确'] });
  const handler = createStudioApiHandler({ config, studio, monitor, devMode: false });
  const server = createServer((req, res) => { void handler(req, res); }); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address(); assert.ok(address && typeof address !== 'string'); const base = `http://127.0.0.1:${address.port}/api/studio/project-manager`;
  const request = (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = httpRequest(base + path, { method, agent: false, headers: { 'content-type': 'application/json' } }, res => {
      const chunks: Buffer[] = []; res.on('data', chunk => chunks.push(Buffer.from(chunk))); res.on('error', reject);
      res.on('end', () => { try { resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); } catch (error) { reject(error); } });
    }); req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const now = Date.now(); const body = { workItemId: null, startAt: now - 120000, endAt: now - 60000, note: '补记项目级资料准备', clientId: 'http-entry' };
  const created = await request(`/projects/${project.id}/time/entries`, body); assert.equal(created.status, 201); let entry = created.body;
  assert.equal((await request(`/projects/${project.id}/time/entries`, body)).body.id, entry.id);
  assert.equal((await request(`/projects/${project.id}/time/entries`, { ...body, clientId: 'foreign', workItemId: foreignWork.id })).status, 409);
  assert.equal((await request(`/time/entries/${entry.id}/confirm`, { revision: entry.revision, note: '已核对来源' })).status, 200);
  let overview = (await request(`/projects/${project.id}/time`)).body; assert.equal(overview.summary.confirmedSeconds, 60); entry = overview.entries[0];
  assert.equal((await request(`/time/entries/${entry.id}`, { revision: entry.revision - 1, startAt: now - 180000, note: '旧版本', reason: '旧版本' }, 'PATCH')).status, 409);
  const corrected = await request(`/time/entries/${entry.id}`, { revision: entry.revision, startAt: now - 180000, note: '补足漏记的一分钟', reason: '核对资料记录后更正' }, 'PATCH');
  assert.equal(corrected.status, 200); entry = corrected.body; assert.equal(entry.status, 'draft');
  assert.equal((await request(`/time/entries/${entry.id}/confirm`, { revision: entry.revision, note: '重新核对区间' })).status, 200);
  const started = await request(`/projects/${project.id}/time/timer/start`, { workItemId: null, note: '当前项目工作', clientId: 'http-timer' }); assert.equal(started.status, 201); let timer = started.body;
  assert.equal((await request(`/projects/${project.id}`, { status: 'paused' }, 'PATCH')).status, 409);
  assert.equal((await request(`/projects/${another.id}/time/timer/start`, { workItemId: null, note: '不能同时计时' })).status, 409);
  const paused = await request(`/time/timer/${timer.id}/pause`, { revision: timer.revision, note: '暂停本次计时' }); assert.equal(paused.status, 200); timer = paused.body;
  assert.equal((await request(`/projects/${project.id}`, { status: 'paused' }, 'PATCH')).status, 200);
  assert.equal((await request(`/time/timer/${timer.id}/resume`, { revision: timer.revision, note: '暂停项目先恢复项目状态' })).status, 409);
  assert.equal((await request(`/projects/${project.id}`, { status: 'active' }, 'PATCH')).status, 200);
  const resumed = await request(`/time/timer/${timer.id}/resume`, { revision: timer.revision, note: '恢复当前工作' }); assert.equal(resumed.status, 200); timer = resumed.body;
  assert.equal((await request(`/projects/${project.id}`, { status: 'completed' }, 'PATCH')).status, 409);
  const finished = await request(`/time/timer/${timer.id}/finish`, { revision: timer.revision, note: '结束并保留核对草稿' }); assert.equal(finished.status, 200); assert.equal(finished.body.status, 'draft');
  assert.equal((await request(`/time/timer/${timer.id}/finish`, { revision: timer.revision, note: '重试不重复生成记录' })).body.id, finished.body.id);
  assert.equal((await request(`/projects/${project.id}`, { status: 'completed' }, 'PATCH')).status, 200);
  overview = (await request(`/projects/${project.id}/time`)).body; assert.equal(overview.timer, null); assert.equal(overview.entries.length, 2); assert.equal(overview.summary.confirmedSeconds, 120);
  assert.throws(() => studio.deleteStudioProject(project.id), /记录/); assert.equal(modelCalls, 0);
});
