import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createServer, request as httpRequest } from 'node:http';
import { AgentDocsService } from '../server/agent-docs.ts';
import { QaTemplateService } from '../server/qa-templates.ts';
import { createStudioApiHandler } from '../server/handler.ts';
import { resolveStudioConfig } from '../server/config.ts';
import { LiveWorkspaceMonitor } from '../server/watcher.ts';
import type { StudioService } from '../server/studio.ts';

function fixture(t: TestContext) {
  const root = join(tmpdir(), 'jws-agent-docs-tests');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'case-'));
  const workspace = join(dir, 'DemoApp');
  mkdirSync(workspace, { recursive: true });
  const libraryRoot = join(dir, 'agent.md');
  let now = 1_000_000;
  const service = new AgentDocsService({ libraryRoot, allowedRoots: [dir], now: () => now });
  const templates = new QaTemplateService(join(dir, 'studio'), () => now);
  t.after(async () => {
    assert.ok(resolve(dir).startsWith(resolve(root) + sep));
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, workspace, libraryRoot, service, templates, advance: (ms: number) => { now += ms; } };
}

test('agent.md 首次读取为空，保存后写入规则仓库并保留备份', t => {
  const f = fixture(t);
  const empty = f.service.read(f.workspace);
  assert.equal(empty.workspaceName, 'DemoApp');
  assert.equal(empty.library.exists, false);
  assert.equal(empty.workspace.exists, false);
  assert.equal(empty.libraryRoot, f.libraryRoot);

  const saved = f.service.save(f.workspace, 'library', '# 底层规则\n\n- 先读文档再改代码\n');
  assert.equal(saved.library.exists, true);
  assert.match(saved.library.content, /先读文档再改代码/u);
  assert.equal(saved.library.backupAt, null);
  assert.equal(existsSync(join(f.libraryRoot, 'DemoApp.md')), true);
  assert.deepEqual(saved.entries.map(entry => entry.workspaceName), ['DemoApp']);

  f.advance(1000);
  const again = f.service.save(f.workspace, 'library', '# 底层规则\n\n- 先读文档再改代码\n- 禁止直接改生产配置\n');
  assert.match(again.library.content, /禁止直接改生产配置/u);
  assert.equal(again.library.backupAt !== null, true);
  assert.match(readFileSync(join(f.libraryRoot, 'DemoApp.md.bak'), 'utf8'), /先读文档再改代码/u);
});

test('agent.md 可写入工作区根目录，且拒绝越界与超长内容', t => {
  const f = fixture(t);
  const saved = f.service.save(f.workspace, 'workspace', '# 项目规则\n');
  assert.equal(saved.workspace.exists, true);
  assert.equal(readFileSync(join(f.workspace, 'agent.md'), 'utf8'), '# 项目规则\n');
  assert.equal(saved.library.exists, false);

  assert.throws(() => f.service.read(join(f.dir, '..')), /允许管理规则的工作区/u);
  assert.throws(() => f.service.save(f.workspace, 'library', 'x'.repeat(200_001)), /200KB/u);
  assert.throws(() => f.service.save(join(f.dir, 'missing'), 'library', 'x'), /不存在/u);
});

test('删除只清理规则仓库副本，不动工作区内的 agent.md', t => {
  const f = fixture(t);
  f.service.save(f.workspace, 'library', '# 仓库规则\n');
  f.service.save(f.workspace, 'workspace', '# 项目规则\n');
  const after = f.service.remove(f.workspace);
  assert.equal(after.library.exists, false);
  assert.equal(after.workspace.exists, true);
  assert.equal(existsSync(join(f.workspace, 'agent.md')), true);
});

test('问答模板自带出厂模板，支持增改删与恢复默认', t => {
  const f = fixture(t);
  const initial = f.templates.snapshot();
  assert.ok(initial.templates.length >= 5);
  assert.ok(initial.templates.every(item => item.id && item.title && item.prompt));

  const created = f.templates.create({ title: '写单元测试', prompt: '请为这段代码补一组边界条件测试。', tag: '产出' });
  const added = created.templates.find(item => item.title === '写单元测试');
  assert.ok(added);
  assert.equal(added.tag, '产出');

  const updated = f.templates.update(added.id, { title: '写单元测试', prompt: '请补一组边界条件测试并说明覆盖点。' });
  assert.equal(updated.templates.find(item => item.id === added.id)?.tag, undefined);

  assert.throws(() => f.templates.create({ title: '', prompt: 'x' }), /标题不能为空/u);
  assert.throws(() => f.templates.create({ title: 'x', prompt: '' }), /内容不能为空/u);
  assert.throws(() => f.templates.update('missing', { title: 'x', prompt: 'y' }), /模板不存在/u);

  const removed = f.templates.remove(added.id);
  assert.equal(removed.templates.some(item => item.id === added.id), false);
  assert.throws(() => f.templates.remove(added.id), /模板不存在/u);

  const restored = f.templates.restoreDefaults();
  assert.equal(restored.templates.some(item => item.title === '写单元测试'), false);
  assert.equal(restored.templates.length, initial.templates.length);
});

test('问答模板落盘后重启仍可读回', t => {
  const f = fixture(t);
  f.templates.create({ title: '自定义模板', prompt: '请总结这次会话。' });
  const restarted = new QaTemplateService(join(f.dir, 'studio'));
  assert.equal(restarted.snapshot().templates.some(item => item.title === '自定义模板'), true);
});

test('agent.md 与问答模板接口走真实 HTTP 协议并返回明确状态码', async t => {
  const f = fixture(t);
  const monitor = new LiveWorkspaceMonitor();
  t.after(() => monitor.dispose());
  const handler = createStudioApiHandler({
    config: resolveStudioConfig({ jwsRoot: f.dir, projectsRoot: f.dir }),
    studio: {} as StudioService,
    monitor,
    devMode: false,
    agentDocs: f.service,
    qaTemplates: f.templates,
  });
  const server = createServer((req, res) => {
    void handler(req, res).then(handled => { if (!handled) { res.writeHead(404); res.end(); } });
  });
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => new Promise<void>(resolveClose => { server.closeAllConnections(); server.close(() => setImmediate(resolveClose)); }));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${String(address.port)}/api/studio`;
  const request = (path: string, method: string, body?: unknown) => new Promise<{ status: number; json: () => Promise<any> }>((resolveResponse, rejectResponse) => {
    const req = httpRequest(base + path, { method, agent: false, headers: { 'content-type': 'application/json', connection: 'close' } }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolveResponse({ status: res.statusCode ?? 0, json: async () => JSON.parse(data) }));
    });
    req.on('error', rejectResponse);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const cwd = encodeURIComponent(f.workspace);

  const read = await request(`/agent-docs?cwd=${cwd}`, 'GET');
  assert.equal(read.status, 200);
  assert.equal((await read.json() as { workspaceName: string }).workspaceName, 'DemoApp');

  const saved = await request(`/agent-docs?cwd=${cwd}`, 'PUT', { scope: 'library', content: '# 规则\n' });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json() as { library: { exists: boolean } }).library.exists, true);

  assert.equal((await request(`/agent-docs?cwd=${cwd}`, 'PUT', { scope: 'bad', content: 'x' })).status, 400);
  assert.equal((await request(`/agent-docs?cwd=${cwd}`, 'PUT', { scope: 'library', content: 1 })).status, 400);
  assert.equal((await request('/agent-docs?cwd=not-a-dir', 'GET')).status, 400);

  const list = await request('/qa-templates', 'GET');
  assert.equal(list.status, 200);
  const created = await request('/qa-templates', 'POST', { title: '接口模板', prompt: '请解释这段配置。' });
  assert.equal(created.status, 200);
  const template = (await created.json() as { templates: Array<{ id: string; title: string }> }).templates.find(item => item.title === '接口模板');
  assert.ok(template);
  assert.equal((await request(`/qa-templates/${template.id}`, 'PATCH', { title: '接口模板', prompt: '请解释这段配置的含义。' })).status, 200);
  assert.equal((await request(`/qa-templates/${template.id}`, 'DELETE')).status, 200);
  assert.equal((await request(`/qa-templates/${template.id}`, 'DELETE')).status, 404);
  assert.equal((await request('/qa-templates', 'POST', { title: '', prompt: 'x' })).status, 400);
});

test('规则仓库目录不存在时不会误建文件', t => {
  const f = fixture(t);
  assert.equal(existsSync(f.libraryRoot), false);
  assert.deepEqual(f.service.listLibrary(), []);
  writeFileSync(join(f.dir, 'note.txt'), 'x');
  assert.deepEqual(f.service.listLibrary(), []);
});
