import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentPluginFactory } from '../server/agent-plugins.ts';
import { resolveStudioConfig } from '../server/config.ts';
import { DshPluginRuntime, validateInstallSpec, type DshToolHost } from '../server/dsh-plugins.ts';
import { createStudioApiHandler } from '../server/handler.ts';
import type { PipelineRunners } from '../server/runners.ts';
import { StudioService } from '../server/studio.ts';
import { LiveWorkspaceMonitor } from '../server/watcher.ts';

function fakeDshRoot(root: string): string {
  const dsh = join(root, 'deepseek-harness');
  mkdirSync(join(dsh, 'apps', 'cli', 'lib'), { recursive: true });
  writeFileSync(join(dsh, 'apps', 'cli', 'lib', 'bin.js'), '// fake dsh cli\n');
  writeFileSync(join(dsh, 'apps', 'cli', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.3-alpha.3' }));
  return dsh;
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'jws-dsh-'));
  const cwd = join(root, 'project');
  mkdirSync(cwd);
  const config = resolveStudioConfig({
    jwsRoot: cwd,
    projectsRoot: root,
    hubDataDir: join(root, 'hub-data'),
    studioDataDir: join(root, 'studio'),
    dshRoot: fakeDshRoot(root),
    dshHome: join(root, 'dsh-home'),
  });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return { root, cwd, config };
}

test('DSH runtime creates an isolated profile and writes the managed bridge and index patch', async t => {
  const { config } = fixture(t);
  const runtime = new DshPluginRuntime(config);
  runtime.ensureProfile();
  const profile = join(config.dshHome, 'profiles', 'jws-plugins');
  const manifest = JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8')) as { dsh: { profile: { bundles: string[] } }; dependencies: Record<string, string> };
  assert.deepEqual(manifest.dsh.profile.bundles, [
    '@deepseek-ai/dsh-base',
    '@deepseek-ai/dsh-sdk-app',
    '@deepseek-ai/dsh-experimental-plugin-market-bundle',
  ]);
  assert.ok(readFileSync(join(profile, 'jws-bridge.mjs'), 'utf8').includes('JWS_DSH_BRIDGE_TOKEN'));
  const patch = readFileSync(join(profile, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /tool-plugin-market/);
  assert.match(patch, /indexes: \[\]/);
  await runtime.setIndexes(['https://example.com/index.json']);
  assert.match(readFileSync(join(profile, 'cordis.patch.yml'), 'utf8'), /https:\/\/example\.com\/index\.json/);
  const state = JSON.parse(readFileSync(join(config.studioDataDir, 'dsh-market.json'), 'utf8')) as { indexes: string[] };
  assert.deepEqual(state.indexes, ['https://example.com/index.json']);
  assert.equal(runtime.toolSnapshot().available, false);
  assert.match(runtime.toolSnapshot().reason ?? '', /未启动/);
  await assert.rejects(runtime.setIndexes(['ftp://example.com/index.json']), /只支持 http\/https/);
  await assert.rejects(runtime.setIndexes(['https://example.com/a.json', 'https://example.com/a.json']), /不能重复/);
  await runtime.dispose();
});

test('DSH install specs accept npm and Git targets and reject local code paths', () => {
  for (const spec of ['dsh-plugin-foo', '@scope/dsh-foo', 'dsh-foo@1.2.3', 'https://github.com/acme/dsh-plugins', 'git+https://github.com/acme/dsh-plugins.git#0123456789abcdef']) {
    assert.equal(validateInstallSpec(spec), spec);
  }
  for (const spec of ['link:D:/tmp/plugin', 'file:../plugin', 'C:\\plugins\\bad', '/tmp/plugin', 'dsh foo', 'dsh\nfoo', '']) {
    assert.throws(() => validateInstallSpec(spec), /安装标识|长度|本地路径|受信任/);
  }
  assert.equal(
    validateInstallSpec('link:D:/app/deepseek-harness/packages/subagent/subagent-codex', 'D:/app/deepseek-harness'),
    'link:D:/app/deepseek-harness/packages/subagent/subagent-codex',
  );
  assert.throws(() => validateInstallSpec('link:D:/app/other/plugin', 'D:/app/deepseek-harness'), /受信任/);
});

test('agent plugin registry forwards DSH plugin tools and respects the dsh switch', async t => {
  const { cwd, config } = fixture(t);
  let executed: { name: string; args: unknown } | null = null;
  const fake: DshToolHost = {
    toolSnapshot: () => ({ available: true, reason: null, tools: [{ name: 'hello', description: 'Say hello', parameters: { type: 'object', properties: { who: { type: 'string' } }, required: ['who'], additionalProperties: false } }] }),
    executeTool: async (name, args) => { executed = { name, args }; return { output: `hello ${String((args as { who?: unknown }).who ?? '')}` }; },
  };
  const factory = new AgentPluginFactory(config, () => null, fake);
  const registry = factory.registry({ cwd });
  const definition = registry.definitions().find(tool => tool.function.name === 'dsh_hello');
  assert.ok(definition);
  assert.match(definition.function.description ?? '', /Say hello/);
  assert.match((await registry.execute('dsh_hello', '{"who":"Jws"}')).output, /hello Jws/);
  assert.deepEqual(executed, { name: 'hello', args: { who: 'Jws' } });
  const dsh = factory.snapshot().plugins.find(plugin => plugin.id === 'dsh');
  assert.equal(dsh?.available, true);
  assert.deepEqual(dsh?.tools, ['dsh_hello']);
  factory.setEnabled('dsh', false);
  assert.ok(!registry.definitions().some(tool => tool.function.name === 'dsh_hello'));
  await assert.rejects(registry.execute('dsh_hello', '{"who":"Jws"}'), /不存在、已停用/);
});

test('stopped DSH runtime still exposes prepared state and refuses unconfirmed mutations over HTTP', async t => {
  const { root, cwd, config } = fixture(t);
  const runners: PipelineRunners = {
    async runDeepSeek() { return { finalResponse: '', finishReason: null }; }, async runCodex() { return ''; }, async runAntigravity() { return ''; }, async dispose() {},
  };
  const monitor = new LiveWorkspaceMonitor();
  const studio = new StudioService(config, runners, monitor, undefined, null);
  const handler = createStudioApiHandler({ config, studio, monitor, devMode: false });
  const api = createServer(async (req, res) => { if (!await handler(req, res)) { res.writeHead(404); res.end(); } });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
  const send = (path: string, method: string, body?: unknown) => new Promise<{ status: number; text: string }>((resolveRequest, rejectRequest) => {
    const req = httpRequest(new URL(origin + path), {
      method,
      agent: false,
      headers: { 'content-type': 'application/json', connection: 'close' },
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(Buffer.from(chunk)));
      res.on('end', () => resolveRequest({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', rejectRequest);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
  t.after(async () => {
    monitor.dispose();
    await new Promise<void>(resolve => api.close(() => resolve()));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const initial = await send('/api/studio/dsh', 'GET');
  assert.equal(initial.status, 200);
  const snapshot = JSON.parse(initial.text) as { status: { state: string; rootAvailable: boolean }; bundles: unknown[] };
  assert.equal(snapshot.status.state, 'stopped');
  assert.equal(snapshot.status.rootAvailable, true);
  assert.deepEqual(snapshot.bundles, []);
  assert.equal((await send('/api/studio/dsh/runtime', 'POST', { action: 'invalid' })).status, 400);
  assert.equal((await send('/api/studio/dsh/bundle', 'POST', { name: '@deepseek-ai/dsh-timeline', enabled: true })).status, 400);
  assert.equal((await send('/api/studio/dsh/install', 'POST', { spec: 'dsh-plugin-foo', confirm: false })).status, 400);
  assert.equal((await send('/api/studio/dsh/install', 'POST', { spec: 'dsh-plugin-foo', confirm: true })).status, 409);
  const indexes = await send('/api/studio/dsh/indexes', 'PUT', { indexes: ['https://example.com/index.json'] });
  assert.equal(indexes.status, 200);
  const updated = JSON.parse(indexes.text) as { snapshot: { indexes: Array<{ url: string }> } };
  assert.deepEqual(updated.snapshot.indexes.map(item => item.url), ['https://example.com/index.json']);
  assert.match(readFileSync(join(config.dshHome, 'profiles', 'jws-plugins', 'cordis.patch.yml'), 'utf8'), /example\.com\/index\.json/);
  assert.equal((await send('/api/studio/dsh/market?index=https%3A%2F%2Fexample.com%2Findex.json', 'GET')).status, 409);
  assert.equal((await send('/api/studio/dsh/market?index=https%3A%2F%2Fevil.example%2Findex.json', 'GET')).status, 400);
});
