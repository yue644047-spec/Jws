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
import { ProjectMilestoneService } from '../server/project-milestones.ts';
import { StudioService } from '../server/studio.ts';
import { resolveStudioConfig } from '../server/config.ts';
import { LiveWorkspaceMonitor } from '../server/watcher.ts';
import { createStudioApiHandler } from '../server/handler.ts';
import type { ProjectMilestoneView, ProjectWorkItemView } from '../shared/project-manager.ts';
import type { PipelineRunners } from '../server/runners.ts';
import type { StudioProject } from '../server/types.ts';

function workItem(id: string, projectId = 'one'): ProjectWorkItemView {
  return { id, projectId, revision: 1, requirementVersion: 1, generation: 1, title: id, description: '有实际交付的工作项',
    criteria: ['实际文件符合要求'], deliveryKind: 'implementation', status: 'accepted', dependsOn: [], milestone: '第一阶段', targetDate: null,
    priority: 'normal', estimatedMinutes: 30, actualMinutes: 20, source: null, requirements: [], executions: [], submission: null,
    submissions: [], acceptanceId: 'accept-' + id, reviews: [], feedback: '', history: [], createdAt: 1, updatedAt: 1,
    blockedBy: [], execution: null, deliveryIssue: null };
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'jws-milestones-'));
  t.after(async () => {
    assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + sep));
    assert.match(dir.split(/[\\/]/).at(-1)!, /^jws-milestones-/);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const projects: StudioProject[] = ['one', 'two'].map(id => ({ id, name: id, cwd: dir, description: '', pinned: false,
    previewUrl: null, demoEntry: null, createdAt: 1, updatedAt: 1 }));
  const workItems = [workItem('a'), workItem('b'), workItem('other', 'two')];
  let now = Date.parse('2026-12-03T12:00:00+08:00');
  const restart = () => new ProjectMilestoneService(dir, { projects: () => projects, workItems: projectId => workItems.filter(item => item.projectId === projectId), clock: () => now });
  const service = restart();
  const create = (name = '第一阶段', patch: Record<string, unknown> = {}) => service.create('one', {
    name, goal: '交付接口并核对阶段成果', criteria: ['成员交付已核对', '阶段目标已达成'], workItemIds: ['a'], dependsOn: [], startDate: null, targetDate: null, ...patch,
  });
  const accept = (id: string) => {
    const current = service.get(id);
    return service.accept(id, { revision: current.revision, acceptanceFingerprint: current.acceptanceFingerprint, checkedCriteria: current.criteria.map((_, i) => i), note: '已逐条人工核对阶段目标与成果' });
  };
  return { dir, projects, workItems, service, restart, create, accept, setTime: (value: string) => { now = Date.parse(value); } };
}

test('独立里程碑持久保存并幂等创建，同名分组不会自动成为成员，空阶段没有完成比例', t => {
  const f = fixture(t);
  assert.equal(f.service.summary('one').percent, null); assert.equal(f.service.hasHistory('one'), false);
  const item = f.create('独立阶段', { clientId: 'stable', workItemIds: [] });
  assert.equal(f.create('重试不应覆盖原名', { clientId: 'stable' }).id, item.id);
  assert.equal(f.service.list('one').items.length, 1); assert.equal(f.service.hasHistory('one'), true);
  const saved = f.restart().get(item.id);
  assert.equal(saved.name, '独立阶段'); assert.deepEqual(saved.workItemIds, []);
  assert.equal(saved.progress.total, 0); assert.equal(saved.progress.percent, null);
  assert.notEqual(saved.effectiveStatus, 'ready');
  assert.throws(() => f.accept(item.id));
});

test('阶段成员及依赖限定同项目，循环和不存在的引用整次拒绝且保留原文件', t => {
  const f = fixture(t); const a = f.create(); const b = f.create('阶段二', { workItemIds: ['b'], dependsOn: [a.id] });
  const other = f.service.create('two', { name: '另一项目阶段', goal: '独立交付', criteria: ['已核对'], workItemIds: ['other'], dependsOn: [], startDate: null, targetDate: null });
  const file = join(f.dir, 'project-milestones.json'); const before = readFileSync(file, 'utf8');
  for (const patch of [{ workItemIds: ['other'] }, { workItemIds: ['missing'] }, { dependsOn: [a.id] }, { dependsOn: [b.id] }, { dependsOn: ['missing'] }, { dependsOn: [other.id] }]) {
    assert.throws(() => f.service.patch(a.id, { revision: a.revision, reason: '测试无效成员或依赖', ...patch }));
    assert.equal(readFileSync(file, 'utf8'), before);
  }
  assert.throws(() => f.service.list('missing')); assert.throws(() => f.service.get('missing'));
});

test('范围修改需要原因和当前修订，日期安排不会冒充需求版本变化或覆盖旧验收', t => {
  const f = fixture(t); const item = f.create(); const accepted = f.accept(item.id);
  assert.equal(accepted.effectiveStatus, 'accepted');
  const arranged = f.service.patch(item.id, { revision: accepted.revision, startDate: '2026-12-01', targetDate: '2026-12-10' });
  assert.equal(arranged.version, item.version); assert.equal(arranged.effectiveStatus, 'accepted');
  assert.throws(() => f.service.patch(item.id, { revision: accepted.revision, goal: '旧修订不能覆盖' }));
  assert.throws(() => f.service.patch(item.id, { revision: arranged.revision, goal: '新目标需说明' }));
  const revised = f.service.patch(item.id, { revision: arranged.revision, goal: '补充边界验收目标', reason: '增加阶段边界要求' });
  assert.equal(revised.version, item.version + 1); assert.equal(revised.status, 'planned');
  assert.equal(revised.reviews.length, 1); assert.equal(revised.reviews[0]!.plan.goal, item.goal);
  assert.equal(f.restart().get(item.id).goal, revised.goal);
  assert.equal(revised.versions.length, 2); assert.equal(revised.versions[0]!.plan.goal, item.goal);
  assert.equal(revised.versions[1]!.plan.goal, revised.goal);
  const draft = f.create('尚未验收的阶段');
  const draftRevision = f.service.patch(draft.id, { revision: draft.revision, goal: '未验收阶段的新目标', criteria: ['新版阶段条件'], reason: '尚未验收也需保留原范围' });
  assert.equal(draftRevision.reviews.length, 0); assert.equal(draftRevision.versions.length, 2);
  const restored = f.restart().get(draft.id);
  assert.equal(restored.versions[0]!.plan.goal, draft.goal); assert.deepEqual(restored.versions[0]!.plan.criteria, draft.criteria);
  assert.equal(restored.versions[1]!.plan.goal, draftRevision.goal); assert.deepEqual(restored.versions[1]!.plan.criteria, ['新版阶段条件']);
});

test('阶段人工验收要求全部成员当前有效、逐条勾选和非空说明，冻结成员与目标版本', t => {
  const f = fixture(t); f.workItems[1]!.status = 'review'; f.workItems[1]!.acceptanceId = null;
  const stage = f.create('接口交付', { workItemIds: ['a', 'b'] });
  assert.deepEqual(stage.progress, { total: 2, accepted: 1, percent: 50 });
  assert.throws(() => f.accept(stage.id));
  f.workItems[1]!.status = 'accepted'; f.workItems[1]!.acceptanceId = 'accept-b';
  const ready = f.service.get(stage.id); assert.equal(ready.effectiveStatus, 'ready');
  for (const body of [{ checkedCriteria: [0], note: '漏核对一项' }, { checkedCriteria: [0, 1], note: '' }, { checkedCriteria: [0, 2], note: '索引越界' }]) {
    assert.throws(() => f.service.accept(stage.id, { revision: ready.revision, acceptanceFingerprint: ready.acceptanceFingerprint, ...body }));
  }
  const accepted = f.accept(stage.id); const review = accepted.reviews.at(-1)!;
  assert.equal(accepted.effectiveStatus, 'accepted'); assert.deepEqual(review.checkedCriteria, [0, 1]);
  assert.deepEqual(review.items.map(item => ({ id: item.id, version: item.requirementVersion, acceptanceId: item.acceptanceId })), [
    { id: 'a', version: 1, acceptanceId: 'accept-a' }, { id: 'b', version: 1, acceptanceId: 'accept-b' },
  ]);
  assert.equal(review.plan.goal, stage.goal); assert.deepEqual(review.plan.workItemIds, stage.workItemIds);
  assert.equal(f.service.summary('one').percent, 100); assert.equal(f.service.completionIssue('one'), null);
});

test('已验收成员的需求、验收身份或证据改变会使阶段待复核，不能凭旧完成比例结项', t => {
  const f = fixture(t); const stage = f.create(); f.accept(stage.id);
  f.workItems[0]!.requirementVersion++;
  assert.equal(f.service.get(stage.id).effectiveStatus, 'needs_review'); assert.equal(f.service.summary('one').accepted, 0);
  assert.ok(f.service.completionIssue('one'));
  f.workItems[0]!.requirementVersion--; f.workItems[0]!.acceptanceId = 'new-accept-a';
  assert.equal(f.service.get(stage.id).effectiveStatus, 'needs_review');
  f.accept(stage.id); assert.equal(f.service.get(stage.id).reviews.length, 2);
  f.workItems[0]!.deliveryIssue = '交付证据副本缺失';
  assert.equal(f.service.get(stage.id).effectiveStatus, 'needs_review'); assert.throws(() => f.accept(stage.id));
  assert.equal(f.restart().get(stage.id).reviews.length, 2);
});

test('成员验收身份改变但阶段修订未变时，旧验收指纹不能确认用户尚未核对的新交付', t => {
  const f = fixture(t); const stage = f.create();
  const stale = { revision: stage.revision, acceptanceFingerprint: stage.acceptanceFingerprint, checkedCriteria: [0, 1], note: '针对旧交付勾选的验收意见' };
  f.workItems[0]!.acceptanceId = 'new-acceptance-after-user-checked';
  const changed = f.service.get(stage.id);
  assert.equal(changed.revision, stage.revision); assert.equal(changed.canAccept, true);
  assert.notEqual(changed.acceptanceFingerprint, stale.acceptanceFingerprint);
  assert.throws(() => f.service.accept(stage.id, stale), error => Boolean(error && typeof error === 'object' && 'status' in error && error.status === 409));
  assert.equal(f.service.get(stage.id).reviews.length, 0);
  assert.throws(() => f.service.accept(stage.id, { revision: changed.revision, checkedCriteria: [0, 1], note: '缺少指纹不能越过当前成果核对' }));
  const accepted = f.accept(stage.id);
  assert.equal(accepted.effectiveStatus, 'accepted'); assert.equal(accepted.reviews[0]!.items[0]!.acceptanceId, f.workItems[0]!.acceptanceId);
});

test('上游范围变更及重新验收不会自动恢复下游，后者仍需按新的上游验收身份确认', t => {
  const f = fixture(t); const upstream = f.create('基础阶段'); f.accept(upstream.id);
  const child = f.create('联调阶段', { workItemIds: ['b'], dependsOn: [upstream.id] });
  f.accept(child.id); assert.equal(f.service.summary('one').percent, 100);
  const childBeforeChange = f.service.get(child.id);
  const current = f.service.get(upstream.id);
  f.service.patch(upstream.id, { revision: current.revision, goal: '修改基础阶段范围', reason: '增加交付范围' });
  assert.equal(f.service.get(child.id).effectiveStatus, 'needs_review'); assert.equal(f.service.get(child.id).blockedBy[0]!.id, upstream.id);
  assert.throws(() => f.accept(child.id));
  f.accept(upstream.id);
  assert.equal(f.service.get(child.id).effectiveStatus, 'needs_review');
  assert.equal(f.service.get(child.id).revision, childBeforeChange.revision);
  assert.throws(() => f.service.accept(child.id, { revision: childBeforeChange.revision, acceptanceFingerprint: childBeforeChange.acceptanceFingerprint, checkedCriteria: [0, 1], note: '旧上游验收依据不能确认新的上游' }), error => Boolean(error && typeof error === 'object' && 'status' in error && error.status === 409));
  const confirmed = f.accept(child.id); assert.equal(confirmed.effectiveStatus, 'accepted');
  assert.equal(confirmed.reviews.length, 2); assert.notEqual(confirmed.reviews[0]!.upstream[0]!.reviewId, confirmed.reviews[1]!.upstream[0]!.reviewId);
});

test('取消成员保留阶段分母，必须显式调整范围，缺失成员也不能被静默忽略', t => {
  const f = fixture(t); const stage = f.create('全部接口', { workItemIds: ['a', 'b'] });
  f.workItems[1]!.status = 'cancelled'; f.workItems[1]!.acceptanceId = null;
  const blocked = f.service.get(stage.id); assert.deepEqual(blocked.progress, { total: 2, accepted: 1, percent: 50 });
  assert.throws(() => f.accept(stage.id));
  const revised = f.service.patch(stage.id, { revision: blocked.revision, workItemIds: ['a'], reason: '本阶段取消接口 b 的范围' });
  assert.equal(revised.version, stage.version + 1); assert.equal(f.accept(stage.id).effectiveStatus, 'accepted');
  f.workItems.splice(0, 1);
  assert.equal(f.service.get(stage.id).effectiveStatus, 'needs_review'); assert.ok(f.service.get(stage.id).issues.length);
});

test('取消及重开需说明并保留验收历史，取消上游继续阻塞下游', t => {
  const f = fixture(t); const upstream = f.create(); f.accept(upstream.id);
  const child = f.create('下游阶段', { workItemIds: ['b'], dependsOn: [upstream.id] });
  const current = f.service.get(upstream.id);
  assert.throws(() => f.service.act(upstream.id, { action: 'cancel', revision: current.revision, note: '' }));
  const cancelled = f.service.act(upstream.id, { action: 'cancel', revision: current.revision, note: '调整阶段安排' });
  assert.equal(cancelled.effectiveStatus, 'cancelled'); assert.equal(cancelled.reviews.length, 1);
  assert.equal(f.service.get(child.id).blockedBy[0]!.id, upstream.id); assert.throws(() => f.accept(child.id));
  assert.equal(f.service.summary('one').cancelled, 1);
  assert.throws(() => f.service.act(upstream.id, { action: 'reopen', revision: cancelled.revision, note: '' }));
  const reopened = f.service.act(upstream.id, { action: 'reopen', revision: cancelled.revision, note: '恢复本阶段计划' });
  assert.equal(reopened.status, 'planned'); assert.equal(reopened.version, current.version);
  assert.equal(reopened.reviews.length, 1); assert.notEqual(reopened.effectiveStatus, 'accepted');
  assert.equal(f.restart().get(upstream.id).history.length, reopened.history.length);
});

test('上海日期边界、闰日与安排顺序正确，错误类型和日期不会污染记录', t => {
  const f = fixture(t); f.setTime('2026-12-03T15:59:59Z');
  const stage = f.create('当日截止', { startDate: '2026-12-01', targetDate: '2026-12-03' });
  assert.equal(stage.overdue, false); f.setTime('2026-12-03T16:00:00Z'); assert.equal(f.service.get(stage.id).overdue, true);
  const file = join(f.dir, 'project-milestones.json'); const before = readFileSync(file, 'utf8');
  for (const patch of [{ targetDate: '2026-02-29' }, { startDate: '2026-12-04' }, { targetDate: '2026-12-00' }, { targetDate: ['2026-12-05'] }, { criteria: [] }, { criteria: Array(13).fill('条件') }, { name: ['阶段'] }, { workItemIds: ['a', 'a'] }]) {
    assert.throws(() => f.service.patch(stage.id, { revision: stage.revision, reason: '检查无效输入', ...patch }));
    assert.equal(readFileSync(file, 'utf8'), before);
  }
  const leap = f.service.patch(stage.id, { revision: stage.revision, startDate: '2028-02-28', targetDate: '2028-02-29' });
  assert.equal(leap.targetDate, '2028-02-29'); assert.equal(leap.overdue, false);
});

test('损坏文件与不完整验收状态保留原件，不能降级为空台账后继续写入', t => {
  const f = fixture(t); const stage = f.create(); f.accept(stage.id);
  const file = join(f.dir, 'project-milestones.json'); const valid = JSON.parse(readFileSync(file, 'utf8'));
  const malformed = structuredClone(valid); malformed.items[0].reviews = [null];
  const missingFields = ['workItemIds', 'dependsOn', 'startDate', 'targetDate', 'versions'].map(key => {
    const missing = structuredClone(valid); delete missing.items[0][key]; return JSON.stringify(missing);
  });
  const nullArrays = ['workItemIds', 'dependsOn'].map(key => { const missing = structuredClone(valid); missing.items[0][key] = null; return JSON.stringify(missing); });
  for (const broken of ['{broken', JSON.stringify({ version: 999, items: [] }), JSON.stringify(malformed), ...missingFields, ...nullArrays]) {
    writeFileSync(file, broken);
    assert.throws(() => f.restart().get(stage.id));
    assert.throws(() => f.restart().create('one', { name: '不能覆盖', goal: '保留原件', criteria: ['保留'], workItemIds: [], dependsOn: [] }));
    assert.equal(readFileSync(file, 'utf8'), broken);
  }
});

test('写盘失败不会丢失原阶段，恢复后仍能用原修订安全重试', t => {
  const f = fixture(t); const stage = f.create(); const file = join(f.dir, 'project-milestones.json');
  const before = readFileSync(file, 'utf8'); const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => { if (String(to) === file) throw new Error('simulated write failure'); return rename(from, to); });
  syncBuiltinESMExports();
  try { assert.throws(() => f.service.patch(stage.id, { revision: stage.revision, goal: '应写入失败的目标', reason: '模拟磁盘失败' })); }
  finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.equal(readFileSync(file, 'utf8'), before); assert.equal(f.restart().get(stage.id).revision, stage.revision);
  const updated = f.service.patch(stage.id, { revision: stage.revision, goal: '恢复后保存的目标', reason: '恢复写入' });
  assert.equal(f.restart().get(stage.id).goal, updated.goal);
});

test('HTTP 阶段完整流程：工作项已全验收仍需阶段确认，新增或变更阶段使已完成项目重开', async t => {
  const f = fixture(t);
  class MilestoneMonitor extends LiveWorkspaceMonitor { override watchWorkspace(_cwd: string): void {} }
  const monitor = new MilestoneMonitor(); t.after(() => monitor.dispose());
  const runners: PipelineRunners = {
    async runCodex() { throw new Error('里程碑管理不能调用模型'); },
    async runDeepSeek() { throw new Error('里程碑管理不能调用模型'); },
    async runAntigravity() { throw new Error('里程碑管理不能调用模型'); },
    async dispose() {},
  };
  const config = resolveStudioConfig({ jwsRoot: f.dir, projectsRoot: f.dir, hubDataDir: join(f.dir, 'hub'), studioDataDir: join(f.dir, 'studio') });
  const studio = new StudioService(config, runners, monitor, undefined, null);
  const project = studio.createStudioProject({ name: '阶段门禁演示', cwd: f.dir });
  const member = workItem('delivered', project.id);
  // Keep the work-item subsystem at 100% so this integration tests the independent milestone gate.
  const summary = { total: 1, accepted: 1, cancelled: 0, blocked: 0, percent: 100, estimatedMinutes: 30, actualMinutes: 20, milestones: [] };
  t.mock.method(studio.workItems, 'list', () => ({ items: [member], summary }));
  t.mock.method(studio.workItems, 'summary', () => summary);
  assert.equal(studio.projectManager.updateProfile(project.id, { status: 'completed' }).status, 'completed');
  const handler = createStudioApiHandler({ config, studio, monitor, devMode: false });
  const server = createServer((req, res) => { void handler(req, res); }); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); });
  const address = server.address(); assert.ok(address && typeof address !== 'string'); const base = `http://127.0.0.1:${address.port}/api/studio/project-manager`;
  const request = (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => new Promise<{ status: number; body: any }>((done, reject) => {
    const req = httpRequest(base + path, { method, agent: false, headers: { 'content-type': 'application/json' } }, res => {
      const chunks: Buffer[] = []; res.on('data', chunk => chunks.push(Buffer.from(chunk))); res.on('error', reject);
      res.on('end', () => { try { done({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); } catch (error) { reject(error); } });
    }); req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const body = { name: '交付阶段', goal: '核对本次版本交付', criteria: ['阶段交付目标已核对'], workItemIds: [member.id], dependsOn: [], startDate: null, targetDate: '2026-12-10', clientId: 'http-stable' };
  const created = await request(`/projects/${project.id}/milestones`, body); assert.equal(created.status, 201);
  let current = created.body as ProjectMilestoneView; assert.equal(current.effectiveStatus, 'ready');
  assert.equal(studio.projectManager.profileFor(project.id).status, 'active');
  const id = current.id; assert.equal((await request(`/projects/${project.id}/milestones`, body)).body.id, id);
  const blocked = await request(`/projects/${project.id}`, { status: 'completed' }, 'PATCH');
  assert.equal(blocked.status, 409); assert.match(blocked.body.error, /里程碑/);
  assert.equal((await request(`/milestones/${id}`, { revision: current.revision - 1, targetDate: null }, 'PATCH')).status, 409);
  assert.equal((await request(`/milestones/${id}/accept`, { revision: current.revision, acceptanceFingerprint: current.acceptanceFingerprint, checkedCriteria: [], note: '遗漏标准' })).status, 400);
  const staleFingerprint = current.acceptanceFingerprint; member.acceptanceId = 'new-http-member-acceptance';
  const moved = (await request(`/milestones/${id}`)).body as ProjectMilestoneView;
  assert.equal(moved.revision, current.revision); assert.notEqual(moved.acceptanceFingerprint, staleFingerprint);
  assert.equal((await request(`/milestones/${id}/accept`, { revision: current.revision, acceptanceFingerprint: staleFingerprint, checkedCriteria: [0], note: '旧指纹不能接受新交付' })).status, 409);
  current = moved;
  const accepted = await request(`/milestones/${id}/accept`, { revision: current.revision, acceptanceFingerprint: current.acceptanceFingerprint, checkedCriteria: [0], note: '已核对本次阶段目标' });
  assert.equal(accepted.status, 200); current = accepted.body;
  assert.equal((await request(`/projects/${project.id}`, { status: 'completed' }, 'PATCH')).status, 200);
  const revised = await request(`/milestones/${id}`, { revision: current.revision, goal: '补充阶段边界', reason: '补充交付范围' }, 'PATCH');
  assert.equal(revised.status, 200); current = revised.body; assert.equal(current.version, 2);
  assert.equal(studio.projectManager.profileFor(project.id).status, 'active');
  assert.equal((await request(`/projects/${project.id}`, { status: 'completed' }, 'PATCH')).status, 409);
  const listed = await request(`/projects/${project.id}/milestones`); assert.equal(listed.status, 200);
  assert.equal(listed.body.items[0].reviews.length, 1); assert.equal(listed.body.workItems.length, 1);
  assert.throws(() => studio.deleteStudioProject(project.id), /记录/);
  assert.equal((await request('/milestones/missing')).status, 404);
});
