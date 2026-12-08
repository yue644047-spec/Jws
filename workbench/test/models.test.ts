import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DEEPSEEK_MODELS, normalizeDeepSeekModel, resolveDeepSeekModel } from '../shared/models.ts';
import { normalizeModelId, runStandaloneDeepSeekAgent } from '../server/deepseek-agent.ts';
import { resolveStudioConfig } from '../server/config.ts';
import { createStudioApiHandler } from '../server/handler.ts';
import type { PipelineRunners } from '../server/runners.ts';
import { StudioError, StudioService } from '../server/studio.ts';
import { LiveWorkspaceMonitor } from '../server/watcher.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'jws-models-'));
  const cwd = join(root, 'project'); mkdirSync(cwd);
  const config = resolveStudioConfig({ jwsRoot: root, projectsRoot: root, hubDataDir: join(root, 'hub-data'), studioDataDir: join(root, 'studio') });
  const monitors: LiveWorkspaceMonitor[] = [];
  const services: StudioService[] = [];
  let requestedModel = '';
  const runners: PipelineRunners = {
    async runCodex() { throw new Error('不应调用 Codex'); }, async runAntigravity() { throw new Error('不应调用验收'); }, async dispose() {},
    async runDeepSeek(request) { requestedModel = request.model ?? ''; return { finalResponse: '测试完成', finishReason: 'stop' }; },
  };
  const service = () => { const monitor = new LiveWorkspaceMonitor(); monitors.push(monitor); const studio = new StudioService(config, runners, monitor, undefined, null); services.push(studio); return { studio, monitor }; };
  t.after(async () => { for (const studio of services) for (const thread of studio.listThreads()) if (thread.status === 'running') studio.cancelThread(thread.id); for (const monitor of monitors) monitor.dispose(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  return { root, cwd, config, service, requestedModel: () => requestedModel };
}
async function listen(server: Server) { await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); return `http://127.0.0.1:${(server.address() as { port: number }).port}`; }
async function close(server: Server) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
async function until(check: () => boolean) { const end = Date.now() + 5000; while (!check()) { if (Date.now() > end) throw new Error('等待模型请求超时'); await new Promise(resolve => setTimeout(resolve, 10)); } }

test('canonical Flash and Pro IDs are preserved and retired aliases only migrate to Flash', () => {
  assert.deepEqual(DEEPSEEK_MODELS, ['deepseek-flash', 'deepseek-v4-pro']);
  for (const model of DEEPSEEK_MODELS) { assert.equal(resolveDeepSeekModel(model), model); assert.equal(normalizeModelId(model), model); }
  for (const old of ['deepseek-chat', 'deepseek-reasoner', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp']) assert.equal(normalizeDeepSeekModel(old, 'deepseek-v4-pro'), 'deepseek-flash');
  assert.equal(normalizeModelId(''), 'deepseek-flash');
  assert.equal(resolveDeepSeekModel('unknown-model'), undefined);
  assert.equal(resolveDeepSeekModel('__proto__'), undefined);
});

test('workspace defaults preserve configured Flash and Pro and migrate retired defaults', t => {
  const f = fixture(t); mkdirSync(join(f.root, 'hub'));
  assert.equal(resolveStudioConfig({ jwsRoot: f.root }).defaultModel, 'deepseek-flash');
  for (const model of DEEPSEEK_MODELS) {
    writeFileSync(join(f.root, 'hub', 'model-api.json'), JSON.stringify({ model }));
    assert.equal(resolveStudioConfig({ jwsRoot: f.root }).defaultModel, model);
  }
  assert.equal(resolveStudioConfig({ jwsRoot: f.root, defaultModel: 'deepseek-chat' }).defaultModel, 'deepseek-flash');
});

test('create, update and send accept Flash/Pro, while invalid models do not partially modify a thread', async t => {
  const f = fixture(t); const { studio } = f.service();
  const thread = studio.createThread({ cwd: f.cwd, mode: 'chat', model: 'deepseek-flash' });
  assert.equal(thread.model, 'deepseek-flash');
  studio.updateThreadMeta(thread.id, { model: 'deepseek-v4-pro' }); assert.equal(thread.model, 'deepseek-v4-pro');
  const savedTitle = thread.title;
  assert.throws(() => studio.updateThreadMeta(thread.id, { title: '不应保存', pinned: true, model: 'unknown-model' }), error => error instanceof StudioError && error.status === 400);
  assert.equal(thread.title, savedTitle); assert.equal(thread.pinned, false); assert.equal(thread.model, 'deepseek-v4-pro');
  assert.throws(() => studio.sendMessage(thread.id, { text: '不应发送', model: 'unknown-model' }), /不支持的模型/);
  assert.equal(thread.status, 'idle'); assert.equal(thread.messages.length, 0);
  studio.sendMessage(thread.id, { text: '验证 Flash', model: 'deepseek-flash' }); await until(() => thread.status !== 'running');
  assert.equal(thread.status, 'completed'); assert.equal(f.requestedModel(), 'deepseek-flash');
  studio.sendMessage(thread.id, { text: '验证 Pro', model: 'deepseek-v4-pro' }); await until(() => thread.status !== 'running');
  assert.equal(f.requestedModel(), 'deepseek-v4-pro');
});

test('loading old conversations migrates retired IDs and keeps existing Flash/Pro choices', t => {
  const f = fixture(t); const { studio } = f.service();
  const models = ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-chat', 'deepseek-reasoner'];
  const ids = models.map(() => studio.createThread({ cwd: f.cwd }).id);
  const file = join(f.config.studioDataDir, 'threads.json');
  const saved = JSON.parse(readFileSync(file, 'utf8')) as Array<{ id: string; model: string }>;
  for (let i = 0; i < ids.length; i++) saved.find(thread => thread.id === ids[i])!.model = models[i]!;
  writeFileSync(file, JSON.stringify(saved));
  const restored = f.service().studio;
  assert.deepEqual(ids.map(id => restored.getThread(id).model), ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-flash', 'deepseek-flash']);
});

test('HTTP bootstrap and model changes use the same Flash/Pro catalogue', async t => {
  const f = fixture(t); const { studio, monitor } = f.service();
  const handler = createStudioApiHandler({ config: f.config, studio, monitor, devMode: false });
  const server = createServer(async (req, res) => { if (!await handler(req, res)) { res.writeHead(404); res.end(); } });
  const origin = await listen(server);
  try {
    const boot = await (await fetch(origin + '/api/studio/bootstrap')).json() as { defaultModel: string; models: string[] };
    assert.deepEqual(boot.models, [...DEEPSEEK_MODELS]); assert.equal(boot.defaultModel, 'deepseek-flash');
    const create = await fetch(origin + '/api/studio/threads', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd: f.cwd, model: 'deepseek-flash' }) });
    assert.equal(create.status, 201);
    const thread = await create.json() as { id: string; model: string }; assert.equal(thread.model, 'deepseek-flash');
    const update = await fetch(origin + '/api/studio/threads/' + thread.id, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'deepseek-v4-pro' }) });
    assert.equal(update.status, 200); assert.equal((await update.json() as { model: string }).model, 'deepseek-v4-pro');
    const send = await fetch(origin + '/api/studio/threads/' + thread.id + '/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '测试模型参数', model: 'deepseek-flash' }) });
    assert.equal(send.status, 202); await until(() => studio.getThread(thread.id).status !== 'running'); assert.equal(f.requestedModel(), 'deepseek-flash');
  } finally { await close(server); }
});

test('outgoing requests retain the exact canonical Flash/Pro model selected by the user', async t => {
  const f = fixture(t); const observed: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    observed.push((JSON.parse(Buffer.concat(chunks).toString()) as { model: string }).model);
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'OK' } }] }));
  });
  const origin = await listen(server);
  try {
    for (const model of DEEPSEEK_MODELS) await runStandaloneDeepSeekAgent({ cwd: f.cwd, prompt: '测试', apiKey: 'test', baseUrl: origin, model, timeoutMs: 5000, disableTools: true });
    assert.deepEqual(observed, [...DEEPSEEK_MODELS]);
  } finally { await close(server); }
});

for (const stream of [false, true]) test(`tool continuation keeps required model context (${stream ? 'SSE' : 'JSON'})`, async t => {
  const f = fixture(t); let turn = 0; let returnedContext = ''; const visible: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const payload = JSON.parse(Buffer.concat(chunks).toString()) as { model: string; messages: Array<{ role: string; reasoning_content?: string; tool_calls?: unknown[] }> };
    turn++;
    if (turn === 1) {
      const call = { id: 'read-once', type: 'function', function: { name: 'list_dir', arguments: '{}' } };
      if (stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: 'synthetic-' } }] }) + '\n\n');
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: 'context', tool_calls: [{ index: 0, ...call }] }, finish_reason: 'tool_calls' }] }) + '\n\n'); res.end('data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ finish_reason: 'tool_calls', message: { content: '', reasoning_content: 'synthetic-context', tool_calls: [call] } }] }));
      }
      return;
    }
    returnedContext = payload.messages.find(message => message.role === 'assistant' && message.tool_calls)?.reasoning_content ?? '';
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '目录核对完成' } }] }));
  });
  const origin = await listen(server);
  try {
    const result = await runStandaloneDeepSeekAgent({ cwd: f.cwd, prompt: '核对目录', apiKey: 'test', baseUrl: origin, model: 'deepseek-flash', timeoutMs: 5000, maxSteps: 1, onEvent: event => visible.push(event.text) });
    assert.equal(result.truncated, false); assert.equal(returnedContext, 'synthetic-context');
    assert.equal(visible.some(text => text.includes('synthetic-context')), false); assert.equal(result.finalResponse, '目录核对完成');
  } finally { await close(server); }
});
