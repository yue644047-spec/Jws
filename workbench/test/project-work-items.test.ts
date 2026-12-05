import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { ProjectWorkItemService } from '../server/project-work-items.ts';
import { StudioService } from '../server/studio.ts';
import { resolveStudioConfig } from '../server/config.ts';
import { LiveWorkspaceMonitor } from '../server/watcher.ts';
import { createStudioApiHandler } from '../server/handler.ts';
import type { PipelineRunners } from '../server/runners.ts';
import type { PipelineThread, StageRecord, StudioProject } from '../server/types.ts';
import type { ProjectWorkItemView } from '../shared/project-manager.ts';

const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const initial = Date.parse('2026-12-03T10:00:00+08:00');
function directory(t: TestContext, beforeCleanup: () => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'jws-work-items-'));
  t.after(async () => { beforeCleanup(); assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + sep)); assert.match(dir.split(/[\\/]/).at(-1)!, /^jws-work-items-/); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  return dir;
}
function fixture(t: TestContext) {
  const dir = directory(t); let now = initial;
  const projects: StudioProject[] = ['one', 'two'].map(id => {
    const cwd = join(dir, id); mkdirSync(cwd); return { id, name: id, cwd, description: id, pinned: false, previewUrl: null, demoEntry: null, createdAt: now, updatedAt: now };
  });
  const threads: PipelineThread[] = [];
  const artifacts = join(dir, 'stage-files'); mkdirSync(artifacts);
  const createService = () => new ProjectWorkItemService(dir, { projects: () => projects, threads: () => threads,
    readArtifact: (id, name) => ({ content: readFileSync(join(artifacts, id, name), 'utf8') }), sourceOutput: () => '原始规划', clock: () => now });
  const service = createService();
  const create = (title = '实现接口', patch: Record<string, unknown> = {}) => service.create('one', { title, description: '实现需求并验证边界', criteria: ['功能符合需求', '检查边界用例'], ...patch });
  const bind = (item: ProjectWorkItemView) => {
    const thread: PipelineThread = { id: randomUUID(), projectId: item.projectId, parentId: null, title: item.title, cwd: projects.find(project => project.id === item.projectId)!.cwd,
      projectName: item.projectId, mode: 'pipeline', status: 'idle', pinned: false, provider: 'test', model: 'test', createdAt: now, updatedAt: now,
      lastError: null, reviewDecision: null, round: 1, stages: [], messages: [], artifacts: [], workItem: { id: item.id, requirementVersion: item.requirementVersion, generation: item.generation } };
    threads.push(thread); service.bind(item.id, item.revision, thread); service.markStarted(item.id); return thread;
  };
  const complete = (item: ProjectWorkItemView, withFile = true, body = 'export const value = 1;\n') => {
    const thread = bind(service.get(item.id)); const folder = join(artifacts, thread.id); mkdirSync(folder);
    const stage = (id: StageRecord['id'], name: string, content: string): StageRecord => {
      writeFileSync(join(folder, name), content); thread.artifacts.push({ name, title: name, stageId: id, size: Buffer.byteLength(content), createdAt: now });
      return { id, actor: id === 'deepseek_dev' ? 'DeepSeek' : 'Antigravity', title: name, status: 'completed', startedAt: now, finishedAt: now, summary: content, artifactName: name, ...(id === 'antigravity_review' ? { decision: 'PASS' as const } : {}) };
    };
    thread.stages = [stage('deepseek_dev', 'dev-r1.md', '实现与验证记录：需求已处理。'), stage('antigravity_review', 'review-r1.md', '独立检查已核对功能与边界。\nDECISION: PASS')];
    thread.reviewedPaths = withFile ? ['result.ts'] : []; thread.reviewedHashes = {};
    if (withFile) { writeFileSync(join(thread.cwd, 'result.ts'), body); thread.reviewedHashes['result.ts'] = hash(body); }
    thread.status = 'completed'; thread.reviewDecision = 'PASS'; service.observeThread(thread); return thread;
  };
  const accept = (item: ProjectWorkItemView, withFile = true) => {
    complete(item, withFile); const current = service.get(item.id);
    const submitted = service.submit(item.id, { revision: current.revision, note: '提交真实文件与报告' });
    return service.accept(item.id, { revision: submitted.revision, checkedCriteria: submitted.criteria.map((_, i) => i), note: '已逐条人工核对通过' });
  };
  return { dir, projects, threads, artifacts, service, createService, create, bind, complete, accept, setTime: (value: number) => { now = value; } };
}

test('工作项和需求版本持久保存，创建幂等、安排更新不变更需求，旧修订被拒绝', t => {
  const f = fixture(t);
  assert.equal(f.service.summary('one').percent, null);
  const item = f.create('实现接口', { clientId: 'stable', milestone: '第一阶段', estimatedMinutes: 60 });
  assert.equal(f.create('另一个标题', { clientId: 'stable' }).id, item.id);
  f.setTime(initial + 10000);
  const metadata = f.service.patch(item.id, { revision: item.revision, actualMinutes: 25, priority: 'high', targetDate: '2026-12-10' });
  assert.equal(metadata.requirementVersion, 1); assert.equal(metadata.requirements.length, 1);
  assert.throws(() => f.service.patch(item.id, { revision: item.revision, actualMinutes: 26 }), /已变化/);
  assert.throws(() => f.service.patch(item.id, { revision: metadata.revision, description: '新的需求' }), /变更原因/);
  const revised = f.service.patch(item.id, { revision: metadata.revision, description: '新的需求', reason: '补充接口边界' });
  assert.equal(revised.requirementVersion, 2); assert.equal(revised.requirements[0].description, item.description);
  assert.equal(f.createService().get(item.id).description, '新的需求');
  assert.equal(f.service.summary('one').actualMinutes, 25);
  assert.equal(f.service.summary('one').milestones[0].name, '第一阶段');
});

test('循环、跨项目和不存在的依赖、无效标准和枚举均不会污染台账', t => {
  const f = fixture(t); const a = f.create('上游'); const b = f.create('下游', { dependsOn: [a.id] });
  const other = f.service.create('two', { title: '另一项目', description: '独立工作', criteria: ['独立验收'] });
  const file = join(f.dir, 'project-work-items.json'); const before = readFileSync(file, 'utf8');
  for (const dependsOn of [[a.id], [b.id], [other.id], ['missing']]) assert.throws(() => f.service.patch(a.id, { revision: a.revision, dependsOn, reason: '调整依赖' }));
  for (const patch of [{ priority: ['high'] }, { deliveryKind: ['document'] }, { criteria: [] }, { criteria: Array(13).fill('条件') }, { targetDate: '2026-02-30' }]) assert.throws(() => f.service.patch(a.id, { revision: a.revision, ...patch }));
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.throws(() => f.service.assertRunnable(b.id), /上游/);
});

test('实现类交付需要可归属文件，独立验收状态与实际报告都要有效', t => {
  const f = fixture(t); const item = f.create(); const thread = f.complete(item, false);
  assert.throws(() => f.service.submit(item.id, { revision: f.service.get(item.id).revision }), /可归属/);
  const doc = f.create('设计报告', { deliveryKind: 'document' }); const docThread = f.complete(doc, false);
  const review = join(f.artifacts, docThread.id, 'review-r1.md');
  const content = '正文中的 DECISION: PASS 仅为示例。\nDECISION: REWORK';
  writeFileSync(review, content); docThread.artifacts.find(artifact => artifact.name === 'review-r1.md')!.size = Buffer.byteLength(content);
  assert.throws(() => f.service.submit(doc.id, { revision: f.service.get(doc.id).revision }), /末行通过/);
  docThread.reviewDecision = 'UNKNOWN'; assert.throws(() => f.service.submit(doc.id, { revision: f.service.get(doc.id).revision }), /独立验收/);
  thread.projectId = 'two'; assert.throws(() => f.service.submit(item.id, { revision: f.service.get(item.id).revision }), /可用的研发会话/);
});

test('提交与验收前都校验实际文件，验收后保留证据副本供后续改动和重启追溯', t => {
  const f = fixture(t); const item = f.create(); const thread = f.complete(item);
  const file = join(thread.cwd, 'result.ts'); const original = readFileSync(file, 'utf8');
  writeFileSync(file, '验收之后被改动');
  assert.throws(() => f.service.submit(item.id, { revision: f.service.get(item.id).revision }), /验收后已改变/);
  writeFileSync(file, original);
  const submitted = f.service.submit(item.id, { revision: f.service.get(item.id).revision });
  assert.throws(() => f.service.accept(item.id, { revision: submitted.revision, checkedCriteria: [0], note: '少核对一条' }), /逐条/);
  writeFileSync(file, '提交之后被改动');
  assert.throws(() => f.service.accept(item.id, { revision: submitted.revision, checkedCriteria: [0, 1], note: '应拒绝' }), /验收后已改变/);
  writeFileSync(file, original);
  const accepted = f.service.accept(item.id, { revision: submitted.revision, checkedCriteria: [0, 1], note: '功能与边界均已核对' });
  assert.equal(accepted.status, 'accepted'); assert.equal(f.service.summary('one').percent, 100);
  const evidence = accepted.submission!.evidence.find(evidence => evidence.kind === 'workspace')!;
  writeFileSync(file, '后续工作项的合法新改动');
  const restored = f.createService();
  assert.equal(restored.summary('one').accepted, 1, '已验收交付按固定版本保留，不被后续工作区改动改写');
  assert.equal(restored.readEvidence(item.id, accepted.submission!.id, evidence.id).content, original);
});

test('提交后的阶段报告变化会阻止验收，重大模式不能省略第二道独立审阅', t => {
  const f = fixture(t); const item = f.create('文档交付', { deliveryKind: 'document' }); const thread = f.complete(item, false);
  thread.mode = 'major'; assert.throws(() => f.service.submit(item.id, { revision: f.service.get(item.id).revision }), /独立验收文档/);
  thread.mode = 'pipeline';
  const submitted = f.service.submit(item.id, { revision: f.service.get(item.id).revision });
  const name = 'dev-r1.md'; const changed = '不同的实现与验证记录'; writeFileSync(join(f.artifacts, thread.id, name), changed); thread.artifacts.find(artifact => artifact.name === name)!.size = Buffer.byteLength(changed);
  assert.throws(() => f.service.accept(item.id, { revision: submitted.revision, checkedCriteria: [0, 1], note: '应拒绝变化报告' }), /产物已变化/);
});

test('上游验收解锁下游，变更需求递归撤回旧验收且拒绝旧会话，旧证据仍可读取', t => {
  const f = fixture(t); const a = f.accept(f.create('接口定义')); const b = f.create('接口消费', { dependsOn: [a.id] });
  assert.doesNotThrow(() => f.service.assertRunnable(b.id));
  const context = f.service.context(b.id); assert.ok(context.includes(a.acceptanceId!)); assert.match(context, /需求第 1 版/);
  const completedB = f.accept(b);
  assert.equal(f.service.summary('one').accepted, 2);
  const oldThread = f.threads.find(thread => thread.workItem?.id === b.id)!;
  const oldSubmission = completedB.submission!;
  const changed = f.service.patch(a.id, { revision: f.service.get(a.id).revision, criteria: ['新接口协议得到验证'], reason: '接口协议变更' });
  assert.equal(changed.status, 'planned'); assert.equal(changed.requirementVersion, 2);
  const invalidated = f.service.get(b.id); assert.equal(invalidated.status, 'planned'); assert.equal(invalidated.acceptanceId, null);
  assert.ok(invalidated.generation > completedB.generation); assert.equal(invalidated.reviews[0].decision, 'accepted');
  assert.throws(() => f.service.assertThread(oldThread), /上游|已变化/);
  assert.equal(f.service.summary('one').accepted, 0);
  assert.ok(f.service.readEvidence(b.id, oldSubmission.id, oldSubmission.evidence[0].id).content);
});

test('下游执行中阻止上游需求变更，返工只撤回本项与其下游，保留已验收上游', t => {
  const f = fixture(t); const a = f.accept(f.create('上游')); const b = f.create('下游', { dependsOn: [a.id] });
  const running = f.bind(b); running.status = 'running';
  assert.throws(() => f.service.patch(a.id, { revision: f.service.get(a.id).revision, description: '变更', reason: '变更' }), /下游仍在研发/);
  running.status = 'cancelled';
  f.service.stopped(b.id, f.service.get(b.id).revision);
  f.threads.splice(f.threads.indexOf(running), 1);
  const doneB = f.accept(f.service.get(b.id));
  const rework = f.service.act(b.id, { action: 'rework', revision: doneB.revision, note: '补充边界错误处理' });
  assert.equal(rework.requirementVersion, 1); assert.ok(rework.generation > doneB.generation);
  assert.equal(f.service.get(a.id).status, 'accepted'); assert.equal(f.service.summary('one').accepted, 1);
  assert.equal(rework.reviews.at(-1)!.decision, 'rework');
});

test('取消阻塞依赖、重开保留原始需求，证据副本损坏不会继续计入有效交付', t => {
  const f = fixture(t); const a = f.accept(f.create('上游')); const b = f.create('下游', { dependsOn: [a.id] });
  const evidence = a.submission!.evidence.find(evidence => evidence.sha256)!;
  const blob = join(f.dir, 'work-item-deliveries', evidence.sha256 + '.bin'); writeFileSync(blob, '损坏的副本');
  assert.equal(f.service.summary('one').accepted, 0); assert.match(f.service.get(a.id).deliveryIssue!, /需复核/);
  assert.throws(() => f.service.readEvidence(a.id, a.submission!.id, evidence.id), /副本缺失或已改变/);
  assert.throws(() => f.service.assertRunnable(b.id), /上游/);
  let cancelled = f.service.act(b.id, { action: 'cancel', revision: b.revision, note: '暂不实施' });
  assert.equal(cancelled.status, 'cancelled'); assert.equal(f.service.summary('one').cancelled, 1);
  cancelled = f.service.act(b.id, { action: 'reopen', revision: cancelled.revision, note: '重新安排' });
  assert.equal(cancelled.requirementVersion, b.requirementVersion); assert.equal(cancelled.status, 'planned');
});

test('文件删除可作为交付证据，越界或未登记的文件不能进入交付', t => {
  const f = fixture(t); const item = f.create(); const thread = f.complete(item);
  unlinkSync(join(thread.cwd, 'result.ts')); thread.reviewedHashes!['result.ts'] = 'deleted';
  const submitted = f.service.submit(item.id, { revision: f.service.get(item.id).revision });
  assert.equal(submitted.submission!.evidence.find(evidence => evidence.kind === 'workspace')!.sha256, null);
  const other = f.create('另一项'); const bad = f.complete(other);
  bad.reviewedPaths = ['../outside.txt']; bad.reviewedHashes = { '../outside.txt': hash('outside') }; writeFileSync(join(f.dir, 'outside.txt'), 'outside');
  assert.throws(() => f.service.submit(other.id, { revision: f.service.get(other.id).revision }), /允许范围/);
});

test('损坏 JSON 与无效工作项状态保留原文件，不以空台账继续写入', t => {
  const f = fixture(t); const item = f.create(); const file = join(f.dir, 'project-work-items.json'); const valid = JSON.parse(readFileSync(file, 'utf8'));
  for (const broken of ['{broken', JSON.stringify({ version: 1, items: [{ ...valid.items[0], executions: [null] }] }), JSON.stringify({ version: 1, items: [{ ...valid.items[0], status: 'accepted', acceptanceId: 'fake' }] })]) {
    writeFileSync(file, broken); assert.throws(() => f.createService().get(item.id), /原文件已保留/);
    assert.throws(() => f.createService().create('one', { title: '不得覆盖', description: '不得覆盖', criteria: ['保留'] }), /原文件已保留/);
    assert.equal(readFileSync(file, 'utf8'), broken);
  }
});

function studioFixture(t: TestContext, failReview = false) {
  const monitors: LiveWorkspaceMonitor[] = [];
  const dir = directory(t, () => { for (const monitor of monitors) monitor.dispose(); }); const cwd = join(dir, 'repo'); mkdirSync(cwd);
  execFileSync('git', ['init'], { cwd, stdio: 'ignore' }); execFileSync('git', ['config', 'user.email', 'test@jws.local'], { cwd }); execFileSync('git', ['config', 'user.name', 'JwsTest'], { cwd });
  writeFileSync(join(cwd, 'app.ts'), 'export const value = 1;\n'); execFileSync('git', ['add', 'app.ts'], { cwd }); execFileSync('git', ['commit', '-m', 'initial'], { cwd, stdio: 'ignore' });
  const config = resolveStudioConfig({ jwsRoot: dir, projectsRoot: dir, hubDataDir: join(dir, 'hub-data'), studioDataDir: join(dir, 'studio') });
  const calls = { plan: 0, dev: 0, review: 0, manager: 0 };
  const runners: PipelineRunners = {
    async runCodex() { calls.plan++; return '实现接口并验证结果。'; },
    async runDeepSeek(request) {
      if (request.disableTools) { calls.manager++; return { finalResponse: request.systemPrompt?.includes('只输出 JSON') ? JSON.stringify({ summary: '任务拆解', tasks: [{ id: 'algorithm', role: 'algorithm', title: '实现接口', instruction: '修改接口并检查边界', acceptance: '功能与边界均验证', dependsOn: [] }] }) : '# 原始算法规划\n算法与边界说明，尚未实施。', finishReason: 'stop' }; }
      calls.dev++; if (!request.prompt.includes('NO_CODE_CHANGE')) writeFileSync(join(cwd, 'app.ts'), `export const value = ${calls.dev + 1};\n`); return { finalResponse: '已实现接口并检查边界。', finishReason: 'stop' };
    },
    async runAntigravity() { calls.review++; if (failReview && calls.review <= 2) throw new Error('review unavailable'); return '已独立检查 app.ts 的实际内容。\nDECISION: PASS'; },
    async dispose() {},
  };
  const create = () => { const monitor = new LiveWorkspaceMonitor(); monitors.push(monitor); return new StudioService(config, runners, monitor, undefined, null); };
  const studio = create(); const project = studio.createStudioProject({ name: '工程项目', cwd });
  return { dir, cwd, config, studio, project, calls, create };
}
async function settled(studio: StudioService, id: string) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) { const thread = studio.getThread(id); if (thread.status !== 'running') return thread; await new Promise(resolve => setTimeout(resolve, 20)); }
  throw new Error('测试研发流程未结束');
}

test('规划转工作项持久保存原始需求与来源，重复转入和跨重启准备不会重复建会话', async t => {
  const f = studioFixture(t);
  const run = f.studio.projectManager.start(f.project.id, '原始业务目标：修改接口返回值并覆盖边界'); await f.studio.projectManager.waitForIdle();
  const item = f.studio.createWorkItemFromPlan(run.id, 'algorithm');
  assert.equal(f.studio.createWorkItemFromPlan(run.id, 'algorithm').id, item.id);
  const first = f.studio.prepareWorkItemThread(item.id, item.revision);
  assert.equal(first.thread.status, 'idle'); assert.equal(f.calls.dev, 0);
  assert.match(first.thread.messages[0].text, /原始业务目标/); assert.match(first.thread.messages[0].text, /原始算法规划/);
  assert.equal(f.studio.prepareWorkItemThread(item.id, item.revision).thread.id, first.thread.id);
  const restarted = f.create(); assert.equal(restarted.prepareWorkItemThread(item.id, item.revision).thread.id, first.thread.id);
  assert.equal(restarted.listThreads().filter(thread => thread.workItem?.id === item.id).length, 1);
});

test('真实研发流水线回写待验收，重启后只续接失败的审阅，项目完成由工作项验收控制', async t => {
  const f = studioFixture(t, true);
  const item = f.studio.createProjectWorkItem(f.project.id, { title: '实现接口', description: '修改返回值并检查边界', criteria: ['返回值为 2', '独立检查通过'] });
  assert.throws(() => f.studio.projectManager.updateProfile(f.project.id, { status: 'completed' }), /全部未取消工作项/);
  const started = f.studio.startWorkItem(item.id, item.revision);
  assert.throws(() => f.studio.projectManager.updateProfile(f.project.id, { status: 'paused' }), /先停止项目中的研发/);
  assert.throws(() => f.studio.actProjectWorkItem(item.id, { action: 'cancel', revision: f.studio.workItems.get(item.id).revision, note: '' }), /操作说明/);
  assert.equal(f.studio.getThread(started.thread.id).status, 'running', '无效取消请求不能停止研发');
  const failed = await settled(f.studio, started.thread.id);
  assert.equal(failed.status, 'waiting_human'); assert.equal(f.calls.dev, 1);
  const restarted = f.create(); const current = restarted.workItems.get(item.id);
  const resumed = restarted.startWorkItem(item.id, current.revision); const passed = await settled(restarted, resumed.thread.id);
  assert.equal(passed.status, 'completed'); assert.equal(f.calls.dev, 1); assert.equal(f.calls.plan, 1); assert.equal(f.calls.review, 3);
  const review = restarted.workItems.get(item.id); assert.equal(review.status, 'review');
  const submission = restarted.workItems.submit(item.id, { revision: review.revision });
  restarted.workItems.accept(item.id, { revision: submission.revision, checkedCriteria: [0, 1], note: '人工核对接口与边界通过' });
  assert.equal(restarted.prepareWorkItemThread(item.id, item.revision).thread.id, resumed.thread.id, '已交付工作项的重复转入只打开原会话');
  assert.equal(restarted.projectManager.updateProfile(f.project.id, { status: 'completed' }).status, 'completed');
  assert.equal(restarted.projectManager.overview().projects.find(project => project.id === f.project.id)!.delivery!.percent, 100);
  assert.throws(() => restarted.deleteThread(resumed.thread.id), /交付记录/);
  assert.equal(restarted.getThread(resumed.thread.id).status, 'completed');
  assert.throws(() => restarted.deleteStudioProject(f.project.id), /交付记录/);
});

test('HTTP 完整交付流程：建项、研发、提交、逐条验收、读取证据与修订冲突', async t => {
  const f = studioFixture(t); const monitor = new LiveWorkspaceMonitor();
  const handler = createStudioApiHandler({ config: f.config, studio: f.studio, monitor, devMode: false });
  const server = createServer((req, res) => { void handler(req, res); }); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { monitor.dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address(); assert.ok(address && typeof address !== 'string'); const base = `http://127.0.0.1:${address.port}/api/studio/project-manager`;
  const request = (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => fetch(base + path, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const response = await request(`/projects/${f.project.id}/work-items`, { title: '接口交付', description: '修改返回值', criteria: ['接口返回 2'], clientId: 'http-stable' });
  assert.equal(response.status, 201); let item = await response.json() as ProjectWorkItemView;
  assert.equal((await request('/work-items/' + item.id, { revision: item.revision - 1, actualMinutes: 1 }, 'PATCH')).status, 409);
  const start = await request('/work-items/' + item.id + '/start', { revision: item.revision }); assert.equal(start.status, 200);
  const started = await start.json(); await settled(f.studio, started.thread.id);
  item = await (await request('/work-items/' + item.id)).json() as ProjectWorkItemView;
  const submit = await request('/work-items/' + item.id + '/submit', { revision: item.revision }); assert.equal(submit.status, 200); item = await submit.json() as ProjectWorkItemView;
  const evidence = item.submission!.evidence.find(evidence => evidence.kind === 'workspace')!;
  const preview = await request(`/work-items/${item.id}/evidence/${item.submission!.id}/${evidence.id}`); assert.equal(preview.status, 200); assert.match((await preview.json()).content, /value = 2/);
  assert.equal((await request('/work-items/' + item.id + '/accept', { revision: item.revision, checkedCriteria: [], note: '缺少勾选' })).status, 400);
  const accepted = await request('/work-items/' + item.id + '/accept', { revision: item.revision, checkedCriteria: [0], note: '已核对接口返回值' }); assert.equal(accepted.status, 200);
  const overview = await (await request(`/projects/${f.project.id}/work-items`)).json(); assert.equal(overview.summary.percent, 100);
  assert.equal((await request(`/work-items/${item.id}/evidence/missing/missing`)).status, 404);
  assert.equal((await request('/projects/missing/work-items')).status, 404);
});

test('连续工作项可续改已验收且未提交的上游文件，未知改动和同项目并发仍受保护', async t => {
  const f = studioFixture(t);
  const make = (title: string, dependsOn: string[] = []) => f.studio.createProjectWorkItem(f.project.id, { title, description: '按依赖交付当前接口', criteria: ['接口实现已核对'], dependsOn });
  const deliver = async (item: ProjectWorkItemView) => {
    const start = f.studio.startWorkItem(item.id, item.revision); await settled(f.studio, start.thread.id);
    const latest = f.studio.workItems.get(item.id); const submission = f.studio.workItems.submit(item.id, { revision: latest.revision });
    return f.studio.workItems.accept(item.id, { revision: submission.revision, checkedCriteria: [0], note: '已核对实际接口实现' });
  };
  const upstream = await deliver(make('上游接口'));
  const child = make('下游续改', [upstream.id]); const prepared = f.studio.prepareWorkItemThread(child.id, child.revision);
  const running = f.studio.startWorkItem(child.id, prepared.item.revision);
  const competing = make('不能并发写同目录');
  assert.throws(() => f.studio.startWorkItem(competing.id, competing.revision), /独占此工作区/);
  const aliasProject = f.studio.createStudioProject({ name: '同目录的另一项目', cwd: f.cwd });
  const aliasThread = f.studio.createThread({ projectId: aliasProject.id, mode: 'pipeline' });
  assert.throws(() => f.studio.sendMessage(aliasThread.id, { text: '另一个项目也不能同时修改同一目录' }), /独占此工作区/);
  await settled(f.studio, running.thread.id);
  assert.ok(f.studio.getThread(running.thread.id).reviewedPaths!.includes('app.ts'));
  const pending = f.studio.workItems.get(child.id); const submission = f.studio.workItems.submit(child.id, { revision: pending.revision });
  const accepted = f.studio.workItems.accept(child.id, { revision: submission.revision, checkedCriteria: [0], note: '已核对上游基础上的续改' });
  assert.equal(f.studio.workItems.get(upstream.id).status, 'accepted'); assert.equal(accepted.status, 'accepted');
  const noChange = f.studio.createProjectWorkItem(f.project.id, { title: '没有实际续改', description: 'NO_CODE_CHANGE', criteria: ['实现类必须有实际改动'], dependsOn: [child.id] });
  const unchanged = f.studio.startWorkItem(noChange.id, noChange.revision); await settled(f.studio, unchanged.thread.id);
  assert.throws(() => f.studio.workItems.submit(noChange.id, { revision: f.studio.workItems.get(noChange.id).revision }), /可归属/);
  const unknown = make('输入包含未验收改动', [child.id]); writeFileSync(join(f.cwd, 'app.ts'), 'export const outsideChange = 777;\n');
  const start = f.studio.startWorkItem(unknown.id, unknown.revision); await settled(f.studio, start.thread.id);
  assert.equal(f.studio.getThread(start.thread.id).reviewedPaths!.includes('app.ts'), false);
  assert.throws(() => f.studio.workItems.submit(unknown.id, { revision: f.studio.workItems.get(unknown.id).revision }), /可归属/);
});
