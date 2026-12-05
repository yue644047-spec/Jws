import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createServer, request as httpRequest } from 'node:http';
import { readProjectCatalog } from '../server/project-catalog.ts';
import { resolveStudioConfig } from '../server/config.ts';
import { StudioService } from '../server/studio.ts';
import { LiveWorkspaceMonitor } from '../server/watcher.ts';
import { createStudioApiHandler } from '../server/handler.ts';
import type { DeepSeekRunRequest, PipelineRunners } from '../server/runners.ts';

function fixture(t: TestContext) {
  const base = resolve(tmpdir(), 'jws-project-catalog-tests');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'case-'));
  const appRoot = join(dir, 'app');
  const jwsRoot = join(appRoot, 'jws');
  mkdirSync(join(jwsRoot, 'docs'), { recursive: true });
  const rows = [['alpha', '代码工程'], ['beta', '公共组件'], ['research', '研究实验'], ['environment', '运行环境'], ['upstream', '上游副本']].map(([name, kind]) => {
    const path = join(appRoot, name); mkdirSync(path);
    writeFileSync(join(path, 'README.md'), `# ${name}\n仅属于 ${name} 的资料`);
    return { name, kind, path, codeRoot: path, category: '测试分类', summary: `目标 ${name}`, stage: `阶段 ${name}`, stack: ['Python'], nextStep: `下一步 ${name}`, sources: [join(path, 'README.md')] };
  });
  const file = join(jwsRoot, 'docs', 'app-project-catalog-20261201.json');
  const raw = { schemaVersion: 1, asOfDate: '2026-12-01', projects: rows };
  const writeCatalog = (value: unknown = raw) => writeFileSync(file, JSON.stringify(value));
  writeCatalog();
  const config = resolveStudioConfig({ jwsRoot, projectsRoot: appRoot, hubDataDir: join(dir, 'data'), studioDataDir: join(dir, 'data', 'studio') });
  const calls: DeepSeekRunRequest[] = [];
  const runners: PipelineRunners = {
    runDeepSeek: async request => {
      calls.push(request);
      return { finalResponse: request.systemPrompt?.includes('只输出 JSON') ? JSON.stringify({ summary: '完成资料收集', tasks: [{ id: 'collect', role: 'collect', title: '核对资料', instruction: '按项目核对', acceptance: '给出来源', dependsOn: [] }] }) : '当前项目的资料已整理', finishReason: 'stop' };
    },
    runCodex: async () => '计划', runAntigravity: async () => 'PASS', dispose: async () => {},
  };
  const monitors: LiveWorkspaceMonitor[] = [];
  const create = () => { const monitor = new LiveWorkspaceMonitor(); monitors.push(monitor); return new StudioService(config, runners, monitor, undefined, null); };
  t.after(async () => { for (const monitor of monitors) monitor.dispose(); assert.ok(resolve(dir).startsWith(base + sep)); await rm(dir, { recursive: true, force: true }); });
  return { dir, appRoot, jwsRoot, rows, raw, file, config, runners, calls, writeCatalog, create };
}

test('catalog distinguishes manageable work from reference directories and associates metadata', t => {
  const f = fixture(t);
  const catalog = readProjectCatalog(f.jwsRoot, f.appRoot)!;
  assert.equal(catalog.entries.length, 5);
  assert.equal(catalog.entries.filter(entry => entry.enrollable).length, 3);
  assert.ok(catalog.entries.every(entry => entry.available));
  const studio = f.create();
  const existing = studio.createStudioProject({ name: '我的项目', cwd: f.rows[0].path });
  const overview = studio.projectManager.overview();
  assert.equal(overview.projects.length, 1, 'reading the catalog does not register projects');
  assert.equal(overview.projects[0].id, existing.id);
  assert.equal(overview.projects[0].catalog?.stage, '阶段 alpha');
  assert.equal(f.calls.length, 0);
});

test('sync enriches existing projects, preserves manual fields and sessions, and plans new projects', t => {
  const f = fixture(t);
  const studio = f.create();
  const existing = studio.createStudioProject({ name: '自定义名称', cwd: f.rows[0].path, description: '手写简介', pinned: true });
  studio.projectManager.updateProfile(existing.id, { goal: '手写目标', nextStep: '手写下一步', priority: 'high', status: 'paused', targetDate: '2027-01-01' });
  const thread = studio.createThread({ projectId: existing.id, mode: 'chat' });
  const threadsFile = join(f.config.studioDataDir, 'threads.json');
  const beforeThreads = readFileSync(threadsFile, 'utf8');
  const result = studio.syncProjectCatalog();
  assert.deepEqual(result, { created: 2, existing: 1, managedProjects: 3, referenceEntries: 2 });
  assert.equal(studio.getStudioProject(existing.id).name, '自定义名称');
  assert.equal(studio.getStudioProject(existing.id).description, '手写简介');
  const overview = studio.projectManager.overview();
  const preserved = overview.projects.find(project => project.id === existing.id)!;
  assert.equal(preserved.profile.goal, '手写目标'); assert.equal(preserved.profile.nextStep, '手写下一步');
  assert.equal(preserved.profile.priority, 'high'); assert.equal(preserved.profile.status, 'paused'); assert.equal(preserved.profile.targetDate, '2027-01-01');
  assert.ok(overview.projects.filter(project => project.id !== existing.id).every(project => project.profile.status === 'planned' && project.profile.goal && project.profile.nextStep));
  assert.ok(!overview.projects.some(project => ['environment', 'upstream'].includes(project.name)));
  assert.equal(studio.getThread(thread.id).projectId, existing.id);
  assert.equal(readFileSync(threadsFile, 'utf8'), beforeThreads);
  assert.equal(f.calls.length, 0, 'registration never dispatches model tasks');
  assert.equal(f.create().projectManager.overview().projects.length, 3);
});

test('sync fills empty goals, keeps existing active status and is idempotent after edits', t => {
  const f = fixture(t); const studio = f.create();
  const original = studio.createStudioProject({ name: 'alpha', cwd: f.rows[0].path });
  studio.syncProjectCatalog();
  const first = studio.projectManager.overview();
  assert.equal(first.projects.find(project => project.id === original.id)?.profile.goal, '目标 alpha');
  assert.equal(first.projects.find(project => project.id === original.id)?.profile.status, 'active');
  studio.projectManager.updateProfile(original.id, { goal: '之后修改的目标', nextStep: '之后修改的下一步', status: 'completed' });
  assert.equal(studio.syncProjectCatalog().created, 0);
  const second = studio.projectManager.overview();
  assert.deepEqual(second.projects.map(project => project.id).sort(), first.projects.map(project => project.id).sort());
  assert.equal(second.projects.find(project => project.id === original.id)?.profile.goal, '之后修改的目标');
  assert.equal(second.projects.find(project => project.id === original.id)?.profile.status, 'completed');
});

test('invalid, out-of-root and duplicate catalogs fail before changing registered projects', t => {
  const f = fixture(t); const studio = f.create();
  const existing = studio.createStudioProject({ cwd: f.rows[0].path });
  const before = readFileSync(join(f.config.studioDataDir, 'projects.json'), 'utf8');
  const bad = [
    { ...f.raw, projects: [{ ...f.rows[0], path: join(f.dir, 'outside') }] },
    { ...f.raw, projects: [f.rows[0], f.rows[0]] },
    { ...f.raw, projects: [{ ...f.rows[0], kind: 'unknown' }] },
    { ...f.raw, projects: [{ ...f.rows[0], sources: [join(f.dir, 'outside.md')] }] },
  ];
  for (const value of bad) {
    f.writeCatalog(value); assert.throws(() => studio.syncProjectCatalog());
    assert.equal(studio.listStudioProjects().length, 1); assert.equal(studio.listStudioProjects()[0].id, existing.id);
    assert.equal(readFileSync(join(f.config.studioDataDir, 'projects.json'), 'utf8'), before);
  }
  writeFileSync(f.file, '{broken'); assert.throws(() => studio.syncProjectCatalog(), /无法读取/u);
  assert.equal(readFileSync(f.file, 'utf8'), '{broken');
});

test('single selection rejects missing or reference directories without creating anything', t => {
  const f = fixture(t); const studio = f.create();
  assert.throws(() => studio.syncProjectCatalog(['environment']), /参考目录/u);
  assert.throws(() => studio.syncProjectCatalog(['missing']), /不在当前盘点/u);
  assert.throws(() => studio.syncProjectCatalog([]), /有效/u);
  f.writeCatalog({ ...f.raw, projects: [{ ...f.rows[0], path: join(f.appRoot, 'missing'), codeRoot: join(f.appRoot, 'missing'), sources: [] }] });
  assert.throws(() => studio.syncProjectCatalog(), /目录不可用/u);
  assert.equal(studio.listStudioProjects().length, 0);
  f.writeCatalog();
  assert.equal(studio.syncProjectCatalog(['research']).created, 1);
  assert.equal(studio.listStudioProjects()[0].name, 'research');
});

test('profile persistence failure rolls back newly registered projects and keeps existing records', t => {
  const f = fixture(t); const studio = f.create();
  const existing = studio.createStudioProject({ name: '保留名称', cwd: f.rows[0].path });
  studio.projectManager.overview();
  const ledger = join(f.config.studioDataDir, 'project-manager.json'); mkdirSync(ledger);
  try {
    assert.throws(() => studio.syncProjectCatalog(), /保存失败/u);
    assert.equal(studio.listStudioProjects().length, 1);
    assert.equal(studio.getStudioProject(existing.id).description, '');
    assert.equal(f.create().listStudioProjects().length, 1);
  } finally { rmdirSync(ledger); }
  assert.equal(studio.syncProjectCatalog().created, 2);
  assert.equal(studio.projectManager.overview().projects.filter(project => project.profile.status === 'planned').length, 2);
});

test('real path matching reuses an existing project opened through a directory junction', t => {
  const f = fixture(t); const studio = f.create();
  const alias = join(f.appRoot, 'alpha-alias');
  symlinkSync(f.rows[0].path, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const existing = studio.createStudioProject({ name: '通过链接打开', cwd: alias });
  const result = studio.syncProjectCatalog();
  assert.equal(result.created, 2);
  assert.equal(studio.projectManager.overview().projects.find(project => project.id === existing.id)?.catalog?.name, 'alpha');
});

test('agent context contains only the selected catalog entry after registration', async t => {
  const f = fixture(t); const studio = f.create(); studio.syncProjectCatalog();
  const project = studio.listStudioProjects().find(project => project.name === 'alpha')!;
  studio.projectManager.updateProfile(project.id, { status: 'active' });
  const run = studio.projectManager.start(project.id, '核对当前项目'); await studio.projectManager.waitForIdle();
  assert.equal(studio.projectManager.getRun(run.id).status, 'completed');
  assert.equal(f.calls.length, 2);
  for (const call of f.calls) { assert.match(call.prompt, /阶段 alpha/u); assert.doesNotMatch(call.prompt, /目标 beta|阶段 beta|下一步 research/u); }
});

test('HTTP catalog sync returns enrollment counts and the enriched overview', async t => {
  const f = fixture(t); const studio = f.create(); const monitor = new LiveWorkspaceMonitor();
  const handler = createStudioApiHandler({ config: f.config, studio, monitor, devMode: false });
  const server = createServer((req, res) => { void handler(req, res); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(async () => { monitor.dispose(); await new Promise<void>(done => server.close(() => done())); });
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const request = (path: string, body?: object) => new Promise<{ status: number; body: Record<string, unknown> }>((done, reject) => {
    const payload = body ? JSON.stringify(body) : '';
    const req = httpRequest(`http://127.0.0.1:${address.port}/api/studio/project-manager${path}`, { method: body ? 'POST' : 'GET', agent: false, headers: { 'content-type': 'application/json', ...(payload ? { 'content-length': Buffer.byteLength(payload) } : {}) } }, res => {
      let raw = ''; res.setEncoding('utf8'); res.on('data', chunk => { raw += chunk; });
      res.on('end', () => { try { done({ status: res.statusCode ?? 0, body: JSON.parse(raw) as Record<string, unknown> }); } catch (error) { reject(error); } });
    });
    req.on('error', reject); req.end(payload);
  });
  assert.equal((await request('/catalog/sync', { names: ['environment'] })).status, 400);
  const synced = await request('/catalog/sync', {}); assert.equal(synced.status, 200); assert.equal(synced.body.created, 3);
  const overview = await request(''); assert.equal(overview.status, 200);
  assert.equal((overview.body.projects as unknown[]).length, 3);
  assert.equal((overview.body.catalog as { entries: unknown[] }).entries.length, 5);
});
