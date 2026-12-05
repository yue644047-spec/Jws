import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer, request as httpRequest } from 'node:http';
import { once } from 'node:events';
import { parseProjectWorkPlan } from '../server/project-work-plan.ts';
import { ProjectWorkItemService } from '../server/project-work-items.ts';
import { StudioService } from '../server/studio.ts';
import { resolveStudioConfig } from '../server/config.ts';
import { LiveWorkspaceMonitor } from '../server/watcher.ts';
import { createStudioApiHandler } from '../server/handler.ts';
import type { ProjectWorkPlanPreview } from '../shared/project-manager.ts';
import type { PipelineRunners } from '../server/runners.ts';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const source = { runId: 'run-one', taskId: 'decompose', outputHash: digest('原始需求与计划来源') };
const task = (key = 'api', dependsOn: string[] = []) => ({ key, title: '实现 ' + key, description: '核对需求并交付 ' + key, criteria: ['实际交付已核对'], deliveryKind: 'implementation', dependsOn });
const plan = () => ({ version: 1, summary: '交付接口和联调；估计为初步安排', tasks: [task('integration', ['api']), { ...task('api'), milestone: '第一阶段', targetDate: '2026-12-10', estimatedMinutes: 30 }] });
function fixture(t: TestContext) {
  // Import tests never change a workspace; avoid unrelated Windows fs.watch handles.
  class ImportMonitor extends LiveWorkspaceMonitor { override watchWorkspace(_cwd: string): void {} }
  const dir = mkdtempSync(join(tmpdir(), 'jws-work-plan-')); const monitor = new ImportMonitor();
  t.after(async () => { monitor.dispose(); assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + sep)); assert.match(dir.split(/[\\/]/).at(-1)!, /^jws-work-plan-/); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const cwd = join(dir, 'repo'); mkdirSync(cwd);
  const projects = ['one', 'two'].map(id => ({ id, name: id, cwd, description: '', pinned: false, previewUrl: null, demoEntry: null, createdAt: 1, updatedAt: 1 }));
  let currentSource = '原始需求与计划来源';
  const create = () => new ProjectWorkItemService(dir, { projects: () => projects, threads: () => [], readArtifact: () => ({ content: '' }), sourceOutput: () => currentSource });
  const service = create();
  const importPlan = (input: unknown = plan()) => { const preview = service.previewPlan('one', source, input); return service.importPlan('one', source, preview.plan, preview.fingerprint); };
  return { dir, cwd, monitor, service, create, importPlan, changeSource: (text: string) => { currentSource = text; } };
}

test('解析完整或单代码块计划，按依赖排序并保留完整需求和安排', () => {
  const input = plan(); input.tasks[0]!.description = '尾部边界。'.repeat(900);
  const parsed = parseProjectWorkPlan('```json\n' + JSON.stringify(input) + '\n```');
  assert.deepEqual(parsed.tasks.map(task => task.key), ['api', 'integration']);
  assert.equal(parsed.tasks[1]!.description, input.tasks[0]!.description);
  assert.equal(parsed.tasks[0]!.estimatedMinutes, 30); assert.equal(parsed.tasks[1]!.targetDate, null);
  assert.throws(() => parseProjectWorkPlan('说明\n' + JSON.stringify(input)), /完整 JSON/);
});

test('循环、自依赖、悬空引用、重复编号、越界数量和执行字段不能导入', () => {
  const invalid = [
    { ...plan(), tasks: [task('a', ['b']), task('b', ['a'])] }, { ...plan(), tasks: [task('a', ['a'])] },
    { ...plan(), tasks: [task('a', ['other-project-id'])] }, { ...plan(), tasks: [task('a'), task('a')] },
    { ...plan(), tasks: Array.from({ length: 51 }, (_, i) => task('t' + i)) }, { ...plan(), tasks: [] },
    { ...plan(), tasks: [{ ...task(), status: 'accepted' }] }, { ...plan(), cwd: 'D:\\other' },
    { ...plan(), tasks: [{ ...task(), dependsOn: ['a', 'a'] }] },
  ];
  for (const input of invalid) assert.throws(() => parseProjectWorkPlan(input));
});

test('严格校验类型、日期和验收，不静默截断超限需求或输入', () => {
  for (const changes of [{ criteria: [] }, { criteria: Array(13).fill('条件') }, { description: '界'.repeat(8001) }, { targetDate: '2026-02-30' }, { priority: ['high'] }, { priority: null }, { estimatedMinutes: null }, { estimatedMinutes: -1 }, { estimatedMinutes: 0.5 }, { deliveryKind: null }]) {
    assert.throws(() => parseProjectWorkPlan({ ...plan(), tasks: [{ ...task(), ...changes }] }));
  }
  assert.throws(() => parseProjectWorkPlan('界'.repeat(200000)), /512 KiB/);
  assert.throws(() => parseProjectWorkPlan({ ...plan(), version: 2 }), /version/);
});

test('预览只核对计划，不写文件或启动研发；日期矛盾明确提示', t => {
  const f = fixture(t); const input = plan(); input.tasks[0] = { ...input.tasks[0]!, targetDate: '2026-12-01' };
  const preview = f.service.previewPlan('one', source, input);
  assert.deepEqual(preview.counts, { items: 2, dependencies: 1, milestones: 1, estimatedMinutes: 30 });
  assert.match(preview.warnings[0]!, /上游目标日期/); assert.equal(preview.imported, null);
  assert.equal(existsSync(join(f.dir, 'project-work-items.json')), false);
});

test('整批导入持久保存依赖与来源，重启重试不重复，也不覆盖已编辑需求', t => {
  const f = fixture(t); const first = f.importPlan();
  assert.equal(first.created, true); assert.equal(first.items.length, 2);
  assert.deepEqual(first.items[1]!.dependsOn, [first.items[0]!.id]); assert.equal(first.items[1]!.blockedBy[0]!.id, first.items[0]!.id);
  for (const item of first.items) { assert.equal(item.status, 'planned'); assert.equal(item.execution, null); assert.equal(item.source?.importId, first.batch.id); }
  const edited = f.service.patch(first.items[0]!.id, { revision: first.items[0]!.revision, description: '人工补充了实现边界', reason: '细化需求' });
  const restarted = f.create(); const second = restarted.importPlan('one', source, first.batch.plan, first.batch.fingerprint);
  assert.equal(second.created, false); assert.equal(second.batch.id, first.batch.id); assert.equal(second.items[0]!.description, edited.description);
  assert.equal(second.items[0]!.requirementVersion, 2); assert.equal(restarted.list('one').items.length, 2);
  assert.equal(first.batch.plan.tasks[0]!.description, '核对需求并交付 api');
  assert.equal(restarted.previewPlan('one', source, '# 旧版文字报告').imported!.id, first.batch.id, '导入后从后台回执读取，不依赖浏览器草稿或原产物格式');
});

test('编辑或来源变化要求重新预览，同一产物的另一版不能叠加为重复工作项', t => {
  const f = fixture(t); const preview = f.service.previewPlan('one', source, plan()); const changed = structuredClone(preview.plan); changed.tasks[0]!.title = '新的需求标题';
  assert.throws(() => f.service.importPlan('one', source, changed, preview.fingerprint), /重新校验/);
  assert.equal(existsSync(join(f.dir, 'project-work-items.json')), false);
  f.service.importPlan('one', source, preview.plan, preview.fingerprint); const file = join(f.dir, 'project-work-items.json'); const before = readFileSync(file, 'utf8');
  const modifiedPreview = f.service.previewPlan('one', source, changed);
  assert.throws(() => f.service.importPlan('one', source, changed, modifiedPreview.fingerprint), /已导入过另一版/);
  f.changeSource('来源发生了变化');
  assert.throws(() => f.service.importPlan('one', source, preview.plan, preview.fingerprint), /来源已变化/);
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('项目与不同协作来源的编号分别映射，单项转入不会误认批量子项', t => {
  const f = fixture(t); const first = f.importPlan();
  const another = { ...source, runId: 'run-two' }; const secondPreview = f.service.previewPlan('one', another, plan());
  const second = f.service.importPlan('one', another, plan(), secondPreview.fingerprint);
  const crossPreview = f.service.previewPlan('two', source, plan()); const cross = f.service.importPlan('two', source, plan(), crossPreview.fingerprint);
  assert.notEqual(first.items[0]!.id, second.items[0]!.id); assert.notEqual(first.items[0]!.id, cross.items[0]!.id);
  assert.throws(() => f.service.importPlan('two', source, plan(), first.batch.fingerprint), /重新校验/);
  const single = f.service.create('one', { title: '整份报告', description: '作为独立文档处理', criteria: ['报告已核对'], deliveryKind: 'document' }, source);
  assert.notEqual(single.id, first.items[0]!.id); assert.equal(f.service.create('one', { title: '重试' }, source).id, single.id);
});

test('整批校验失败不留下部分工作项，旧台账兼容且损坏的导入关联保留原文件', t => {
  const f = fixture(t); f.service.create('one', { title: '既有工作', description: '保留', criteria: ['保留'] });
  const file = join(f.dir, 'project-work-items.json'); const before = readFileSync(file, 'utf8');
  const bad = plan(); bad.tasks[1]!.criteria = [];
  assert.throws(() => f.service.previewPlan('one', source, bad)); assert.equal(readFileSync(file, 'utf8'), before);
  const batch = f.importPlan(); const state = JSON.parse(readFileSync(file, 'utf8')); state.imports[0].items[0].id = 'missing';
  const corrupt = JSON.stringify(state); writeFileSync(file, corrupt);
  assert.throws(() => f.create().importPlan('one', source, batch.batch.plan, batch.batch.fingerprint), /原文件已保留/);
  assert.equal(readFileSync(file, 'utf8'), corrupt);
});

test('台账保存失败保留原始工作项且无半批导入，恢复写入后可以安全重试', t => {
  const f = fixture(t); f.service.create('one', { title: '原始工作项', description: '保留原始记录', criteria: ['可追溯'] });
  const file = join(f.dir, 'project-work-items.json'); const before = readFileSync(file, 'utf8');
  const preview = f.service.previewPlan('one', source, plan()); const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => { if (String(to) === file) throw new Error('simulated disk failure'); return rename(from, to); });
  syncBuiltinESMExports();
  try { assert.throws(() => f.service.importPlan('one', source, preview.plan, preview.fingerprint), /保存失败/); }
  finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.equal(readFileSync(file, 'utf8'), before); assert.equal(f.create().list('one').items.length, 1);
  assert.equal(f.service.importPlan('one', source, preview.plan, preview.fingerprint).created, true);
  assert.equal(f.create().list('one').items.length, 3);
});

async function studioFixture(t: TestContext) {
  const f = fixture(t); let devCalls = 0;
  const runners: PipelineRunners = {
    async runCodex() { throw new Error('导入不能调用研发'); }, async runAntigravity() { throw new Error('导入不能调用审阅'); },
    async runDeepSeek(request) { if (!request.disableTools) { devCalls++; throw new Error('导入不能实施'); }
      return { finalResponse: request.systemPrompt?.includes('只输出 JSON') ? JSON.stringify({ summary: '拆解', tasks: [{ id: 'decompose', role: 'decompose', title: '工程拆解', instruction: '拆成接口及联调', dependsOn: [], acceptance: '需求和依赖明确' }] }) : JSON.stringify(plan()), finishReason: 'stop' };
    }, async dispose() {},
  };
  const config = resolveStudioConfig({ jwsRoot: f.dir, projectsRoot: f.dir, hubDataDir: join(f.dir, 'hub'), studioDataDir: join(f.dir, 'studio') });
  const studio = new StudioService(config, runners, f.monitor, undefined, null); const project = studio.createStudioProject({ name: '导入工程', cwd: f.cwd });
  const run = studio.projectManager.start(project.id, '原始业务需求：交付接口再联调'); await studio.projectManager.waitForIdle();
  return { ...f, config, studio, project, run, devCalls: () => devCalls };
}

test('实际项目经理产物导入后可以准备研发，原始需求保留且不自动实施', async t => {
  const f = await studioFixture(t); const preview = f.studio.previewProjectWorkPlan(f.run.id, 'decompose');
  const result = f.studio.importProjectWorkPlan(f.run.id, 'decompose', { plan: preview.plan, fingerprint: preview.fingerprint });
  const upstream = result.items.find(item => item.source?.planTaskKey === 'api')!; const downstream = result.items.find(item => item.source?.planTaskKey === 'integration')!;
  assert.throws(() => f.studio.prepareWorkItemThread(downstream.id, downstream.revision), /上游/);
  const prepared = f.studio.prepareWorkItemThread(upstream.id, upstream.revision);
  assert.equal(prepared.thread.status, 'idle'); assert.equal(f.devCalls(), 0); assert.match(prepared.thread.messages[0]!.text, /原始业务需求/);
  assert.equal(f.studio.importProjectWorkPlan(f.run.id, 'decompose', { plan: preview.plan, fingerprint: preview.fingerprint }).created, false);
  assert.equal(f.studio.listThreads().length, 1);
});

test('HTTP 预览、修正后重校验、导入、重复导入与失效预览均符合事务约定', async t => {
  const f = await studioFixture(t); const handler = createStudioApiHandler({ config: f.config, studio: f.studio, monitor: f.monitor, devMode: false });
  const server = createServer((req, res) => { void handler(req, res); }); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address(); assert.ok(address && typeof address !== 'string'); const base = `http://127.0.0.1:${address.port}/api/studio/project-manager/runs/${f.run.id}/tasks/decompose/work-plan/`;
  const request = (action: string, body: unknown) => new Promise<{ status: number; json: () => Promise<any> }>((resolve, reject) => {
    const req = httpRequest(base + action, { method: 'POST', agent: false, headers: { 'content-type': 'application/json' } }, res => {
      const chunks: Buffer[] = []; res.on('data', chunk => chunks.push(Buffer.from(chunk))); res.on('error', reject);
      res.on('end', () => { const body = JSON.parse(Buffer.concat(chunks).toString('utf8')); resolve({ status: res.statusCode!, json: async () => body }); });
    }); req.on('error', reject); req.end(JSON.stringify(body));
  });
  const response = await request('preview', {}); assert.equal(response.status, 200); const preview = await response.json() as ProjectWorkPlanPreview;
  assert.equal(f.studio.workItems.list(f.project.id).items.length, 0);
  const changed = structuredClone(preview.plan); changed.tasks[0]!.estimatedMinutes = 75;
  assert.equal((await request('import', { plan: changed, fingerprint: preview.fingerprint })).status, 409);
  assert.equal((await request('preview', { plan: { ...plan(), tasks: [task('x', ['missing'])] } })).status, 400);
  const fresh = await (await request('preview', { plan: changed })).json() as ProjectWorkPlanPreview;
  const imported = await request('import', { plan: changed, fingerprint: fresh.fingerprint }); assert.equal(imported.status, 200); assert.equal((await imported.json()).created, true);
  assert.equal((await (await request('import', { plan: changed, fingerprint: fresh.fingerprint })).json()).created, false);
  assert.equal(f.studio.workItems.list(f.project.id).items.length, 2); assert.equal(f.devCalls(), 0);
  const receipt = await (await request('preview', { plan: '# 旧版文字报告' })).json() as ProjectWorkPlanPreview;
  assert.equal(receipt.plan.tasks[0]!.estimatedMinutes, 75); assert.ok(receipt.imported);
});
