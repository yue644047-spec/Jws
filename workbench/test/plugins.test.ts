import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentPluginError, AgentPluginFactory } from '../server/agent-plugins.ts';
import { createBuiltinAgentRegistry } from '../server/agent-tools.ts';
import { resolveStudioConfig } from '../server/config.ts';
import { runStandaloneDeepSeekAgent } from '../server/deepseek-agent.ts';
import { createStudioApiHandler } from '../server/handler.ts';
import { fetchPublicPage, isPublicAddress, publicTarget } from '../server/public-web.ts';
import type { PipelineRunners } from '../server/runners.ts';
import { StudioService } from '../server/studio.ts';
import { LiveWorkspaceMonitor } from '../server/watcher.ts';

function fixture(t: TestContext, autoCleanup = true) {
  const root = mkdtempSync(join(tmpdir(), 'jws-plugins-'));
  const cwd = join(root, 'project');
  mkdirSync(cwd);
  const config = resolveStudioConfig({ jwsRoot: cwd, projectsRoot: root, hubDataDir: join(root, 'hub-data'), studioDataDir: join(root, 'studio') });
  if (autoCleanup) t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return { root, cwd, config };
}
async function until(predicate: () => boolean, timeout = 5000) {
  const end = Date.now() + timeout;
  while (!predicate()) { if (Date.now() > end) throw new Error('等待插件状态超时'); await new Promise(resolve => setTimeout(resolve, 10)); }
}
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}
interface Payload { tools?: Array<{ function: { name: string } }>; messages: Array<{ role: string; content?: string }> }
const call = (name: string, args: unknown, id = name) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const toolsReply = (...calls: ReturnType<typeof call>[]) => ({ choices: [{ finish_reason: 'tool_calls', message: { content: '', tool_calls: calls } }] });
const finalReply = (content = '已按回答继续完成') => ({ choices: [{ finish_reason: 'stop', message: { content } }] });
async function harness(t: TestContext, respond: (payload: Payload, turn: number) => unknown) {
  const f = fixture(t, false);
  const cleanup: Array<() => void> = [];
  const payloads: Payload[] = [];
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const payload = JSON.parse(Buffer.concat(chunks).toString()) as Payload;
    payloads.push(payload);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(respond(payload, payloads.length)));
  });
  const modelOrigin = await listen(model);
  const runners: PipelineRunners = {
    runDeepSeek: request => runStandaloneDeepSeekAgent({ ...request, apiKey: 'test-key', baseUrl: modelOrigin, model: 'deepseek-chat', timeoutMs: 5000 }),
    async runCodex() { return '读取并规划完成'; }, async runAntigravity() { return 'DECISION: PASS'; }, async dispose() {},
  };
  const monitor = new LiveWorkspaceMonitor();
  const studio = new StudioService(f.config, runners, monitor, undefined, null);
  const handler = createStudioApiHandler({ config: f.config, studio, monitor, devMode: false });
  const api = createServer(async (req, res) => { if (!await handler(req, res)) { res.writeHead(404); res.end(); } });
  const origin = await listen(api);
  t.after(async () => {
    for (const callback of cleanup) callback();
    for (const thread of studio.listThreads()) if (thread.status === 'running') studio.cancelThread(thread.id);
    monitor.dispose();
    await close(api); await close(model);
    await rm(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return { ...f, studio, runners, monitor, origin, modelOrigin, payloads, cleanup };
}

test('file plugins search real contents, parse documents and reject secrets and link escapes', async t => {
  const { root, cwd } = fixture(t);
  mkdirSync(join(cwd, 'docs'));
  writeFileSync(join(cwd, 'docs', 'intro.md'), '第一行\nJws Plugin Factory\n');
  writeFileSync(join(cwd, '.env'), 'PRIVATE_ONLY_VALUE');
  mkdirSync(join(cwd, 'node_modules'));
  writeFileSync(join(cwd, 'node_modules', 'hidden.md'), 'Jws');
  const outside = join(root, 'outside'); mkdirSync(outside);
  symlinkSync(outside, join(cwd, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const registry = createBuiltinAgentRegistry({ cwd });
  const glob = await registry.execute('glob', JSON.stringify({ pattern: '**/*.md' }));
  assert.equal(glob.output, 'docs/intro.md');
  const grep = await registry.execute('grep', JSON.stringify({ query: 'plugin factory', pattern: '**/*.md' }));
  assert.match(grep.output, /docs\/intro.md:2: Jws Plugin Factory/);
  assert.match((await registry.execute('read_document', JSON.stringify({ path: 'docs/intro.md' }))).output, /第一行/);
  await assert.rejects(registry.execute('grep', '{"path":"../","query":"x"}'), /越界/);
  await assert.rejects(registry.execute('read_file', '{"path":".env"}'), /敏感/);
  await assert.rejects(registry.execute('write_file', '{"path":"linked/new/sub/file.txt","content":"escape"}'), /符号链接/);
  await assert.rejects(registry.execute('list_dir', 'null'), /JSON 对象/);
  writeFileSync(join(cwd, 'literal.txt'), 'a needle b');
  await registry.execute('edit_file', JSON.stringify({ path: 'literal.txt', target: 'needle', replacement: '$&' }));
  assert.equal(readFileSync(join(cwd, 'literal.txt'), 'utf8'), 'a $& b');
});

test('factory creates working tools immediately, persists them and enforces dependencies and switches', async t => {
  const { cwd, config } = fixture(t);
  mkdirSync(join(cwd, 'docs')); writeFileSync(join(cwd, 'docs', 'readme.md'), 'unique fact');
  const factory = new AgentPluginFactory(config, () => null);
  const registry = factory.registry({ cwd });
  const input = { id: 'docs_search', name: '资料搜索', description: '查项目文档', template: 'workspace_search', path: 'docs', pattern: '**/*.md' };
  await registry.execute('create_plugin', JSON.stringify(input));
  assert.ok(registry.definitions().some(t => t.function.name === 'plugin_docs_search'));
  assert.match((await registry.execute('plugin_docs_search', '{"input":"unique"}')).output, /unique fact/);
  const reloaded = new AgentPluginFactory(config, () => null);
  assert.ok(reloaded.snapshot().plugins.some(p => p.id === 'docs_search' && p.enabled));
  factory.setEnabled('search', false);
  assert.ok(!registry.definitions().some(t => t.function.name === 'plugin_docs_search'));
  await assert.rejects(registry.execute('plugin_docs_search', '{"input":"unique"}'), /停用/);
  assert.match(factory.snapshot().plugins.find(p => p.id === 'docs_search')?.reason ?? '', /依赖/);
  factory.setEnabled('search', true); factory.setEnabled('docs_search', false);
  await assert.rejects(registry.execute('plugin_docs_search', '{"input":"unique"}'), /停用/);
  assert.throws(() => factory.create(input), /已存在/);
  assert.throws(() => factory.create({ ...input, id: 'bad_path', path: '../' }), /越过/);
  assert.throws(() => factory.create({ ...input, id: 'shell_escape', template: 'project_check', script: 'test; whoami' }), /检查插件/);
  factory.remove('docs_search');
  assert.ok(!new AgentPluginFactory(config, () => null).snapshot().plugins.some(p => p.id === 'docs_search'));
});

test('corrupt plugin configuration is preserved and never replaced with defaults', async t => {
  const { config } = fixture(t);
  mkdirSync(config.studioDataDir);
  const file = join(config.studioDataDir, 'plugins.json'); writeFileSync(file, '{broken');
  const factory = new AgentPluginFactory(config, () => null);
  assert.throws(() => factory.snapshot(), /原文件已保留/);
  assert.equal(readFileSync(file, 'utf8'), '{broken');
});

test('plugin factory HTTP routes create, toggle and delete generated plugins', async t => {
  const h = await harness(t, () => finalReply());
  const endpoint = h.origin + '/api/studio/plugins';
  const body = { id: 'http_docs', name: '项目文档', description: '检索文档', template: 'workspace_search', pattern: '**/*.md' };
  const send = (url: string, method: string, value?: unknown) => fetch(url, { method, headers: { 'content-type': 'application/json' }, ...(value ? { body: JSON.stringify(value) } : {}) });
  const initial = await fetch(endpoint); assert.equal(initial.status, 200);
  assert.equal((await initial.json() as { plugins: unknown[] }).plugins.length, 12);
  assert.equal((await send(endpoint, 'POST', body)).status, 201);
  assert.equal((await send(endpoint, 'POST', body)).status, 409);
  assert.equal((await send(endpoint + '/http_docs', 'PATCH', { enabled: 'false' })).status, 400);
  assert.equal((await send(endpoint + '/http_docs', 'PATCH', { enabled: false })).status, 200);
  assert.equal((await send(endpoint + '/workspace', 'DELETE')).status, 400);
  assert.equal((await send(endpoint + '/http_docs', 'DELETE')).status, 200);
  assert.equal((await send(endpoint + '/http_docs', 'DELETE')).status, 404);
});

test('local marketplace installs curated presets, prevents duplicates and exports portable packages', async t => {
  const { cwd, config } = fixture(t);
  mkdirSync(join(cwd, 'docs')); writeFileSync(join(cwd, 'docs', 'market.md'), 'market-proof');
  const factory = new AgentPluginFactory(config, () => null);
  const market = factory.marketplace();
  assert.ok(market.items.length >= 10);
  assert.ok(market.categories.some(item => item.id === 'check'));
  assert.equal(market.items.find(item => item.id === 'docs_search')?.installedId, null);
  const snapshot = factory.installMarket('docs_search');
  const installed = snapshot.plugins.find(plugin => plugin.id === 'market_docs_search')!;
  assert.equal(installed.source, 'docs_search');
  assert.equal(factory.marketplace().items.find(item => item.id === 'docs_search')?.installedId, 'market_docs_search');
  assert.match((await factory.registry({ cwd }).execute('plugin_market_docs_search', '{"input":"market-proof"}')).output, /market-proof/);
  assert.throws(() => factory.installMarket('docs_search'), /已安装/);
  assert.throws(() => factory.installMarket('missing_preset'), /不存在/);
  const pkg = factory.exportPackage('market_docs_search');
  assert.equal(pkg.format, 'jws-plugin'); assert.equal(pkg.version, 1); assert.equal(pkg.plugin.source, 'docs_search');
  assert.throws(() => factory.exportPackage('workspace'), /自建插件/);
  factory.remove('market_docs_search');
  assert.equal(factory.marketplace().items.find(item => item.id === 'docs_search')?.installedId, null);
  assert.throws(() => factory.importPackage({ ...pkg, format: 'other' }), /插件包/);
  assert.throws(() => factory.importPackage({ ...pkg, plugin: { ...pkg.plugin, id: 'workspace' } }), /内置插件重名/);
  assert.throws(() => factory.importPackage({ ...pkg, plugin: { ...pkg.plugin, path: '../' } }), /越过/);
  const imported = factory.importPackage(pkg);
  const restored = imported.plugins.find(plugin => plugin.id === 'market_docs_search')!;
  assert.equal(restored.source, null, '导入包不应跨设备恢复市场来源');
  assert.equal(factory.marketplace().items.find(item => item.id === 'docs_search')?.installedId, null);
  assert.throws(() => factory.importPackage(pkg), /已存在/);
  factory.setEnabled('factory', false);
  assert.throws(() => factory.installMarket('web_reader'), /启用插件工厂/);
});

test('marketplace HTTP routes list, install, export and import plugin packages', async t => {
  const h = await harness(t, () => finalReply());
  const send = (url: string, method: string, value?: unknown) => fetch(url, { method, headers: { 'content-type': 'application/json' }, ...(value ? { body: JSON.stringify(value) } : {}) });
  const marketResponse = await fetch(h.origin + '/api/studio/plugins/market');
  assert.equal(marketResponse.status, 200);
  const market = await marketResponse.json() as { items: Array<{ id: string; installedId: string | null }>; categories: Array<{ id: string }> };
  assert.ok(market.items.some(item => item.id === 'docs_search' && item.installedId === null));
  assert.equal(market.categories.length, 5);
  assert.equal((await send(h.origin + '/api/studio/plugins/market/missing_preset/install', 'POST')).status, 404);
  const installed = await send(h.origin + '/api/studio/plugins/market/docs_search/install', 'POST');
  assert.equal(installed.status, 201);
  assert.equal(((await installed.json()) as { plugins: Array<{ id: string; source: string | null }> }).plugins.find(plugin => plugin.id === 'market_docs_search')?.source, 'docs_search');
  assert.equal((await send(h.origin + '/api/studio/plugins/market/docs_search/install', 'POST')).status, 409);
  const exported = await fetch(h.origin + '/api/studio/plugins/market_docs_search/export');
  assert.equal(exported.status, 200);
  const pkg = await exported.json() as { format: string; plugin: { id: string } };
  assert.equal(pkg.format, 'jws-plugin'); assert.equal(pkg.plugin.id, 'market_docs_search');
  assert.equal((await send(h.origin + '/api/studio/plugins/market_docs_search/export', 'POST')).status, 404);
  assert.equal((await send(h.origin + '/api/studio/plugins/market_docs_search', 'DELETE')).status, 200);
  assert.equal((await send(h.origin + '/api/studio/plugins/import', 'POST', pkg)).status, 201);
  assert.equal((await send(h.origin + '/api/studio/plugins/import', 'POST', { format: 'jws-plugin', version: 2, plugin: pkg.plugin })).status, 400);
});

test('knowledge plugin keeps the trusted project scope and reuses the injected brain', async t => {
  const { cwd, config } = fixture(t);
  let requested: unknown;
  const brain = {
    async recall(request: unknown) { requested = request; return { query: '问题', global: [], domain: [], project: [], graphContext: [], contextText: '真实资料', estimatedTokens: 3 }; },
    async remember(): Promise<never> { throw new Error('不得写入'); }, async promoteLesson(): Promise<never> { throw new Error('不得写入'); },
  };
  const registry = new AgentPluginFactory(config, () => brain).registry({ cwd, projectId: 'trusted-project', domainId: 'work' });
  assert.match((await registry.execute('search_knowledge', '{"query":"问题","projectId":"other-project","crossProjects":["other-project"]}')).output, /真实资料/);
  assert.deepEqual(requested, { query: '问题', projectId: 'trusted-project', domainId: 'work', crossProjects: [], graphHops: 1, tokenBudget: 3000 });
});

test('DeepSeek discovers and executes a generated plugin in the same conversation', async t => {
  const h = await harness(t, (_payload, turn) => turn === 1 ? toolsReply(call('create_plugin', { id: 'my_docs', name: '读文档', description: '查项目文档', template: 'workspace_search', pattern: '**/*.md' }))
    : turn === 2 ? toolsReply(call('plugin_my_docs', { input: 'factory-proof' })) : finalReply('已检索到真实资料'));
  writeFileSync(join(h.cwd, 'README.md'), 'factory-proof');
  const thread = h.studio.createThread({ cwd: h.cwd, mode: 'chat' });
  h.studio.sendMessage(thread.id, { text: '创建文档检索插件并检索资料' });
  await until(() => thread.status !== 'running');
  assert.equal(thread.status, 'completed');
  assert.ok(h.payloads[1]?.tools?.some(tool => tool.function.name === 'plugin_my_docs'));
  assert.ok(h.payloads[2]?.messages.some(message => message.role === 'tool' && message.content?.includes('README.md:1: factory-proof')));
});

test('interactive question pauses API calls, accepts an explicit answer once and resumes with a visible plan', async t => {
  const h = await harness(t, (_payload, turn) => turn === 1 ? toolsReply(
    call('update_plan', { steps: [{ step: '确认范围', status: 'in_progress' }, { step: '完成任务', status: 'pending' }] }),
    call('ask_user', { question: '要处理哪个范围？', options: [{ label: '当前项目', description: '只查当前目录' }, { label: '指定资料' }] }),
  ) : finalReply());
  const thread = h.studio.createThread({ cwd: h.cwd, mode: 'chat' });
  h.studio.sendMessage(thread.id, { text: '先确认范围再执行' });
  await until(() => thread.question?.status === 'pending');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(h.payloads.length, 1, '等待用户时不得继续调用模型');
  assert.equal(thread.status, 'running');
  assert.equal(thread.agentPlan?.steps[0]?.status, 'in_progress');
  const saved = JSON.parse(readFileSync(join(h.config.studioDataDir, 'threads.json'), 'utf8')) as Array<{ question: { status: string } }>;
  assert.equal(saved[0]?.question.status, 'pending');
  const endpoint = `${h.origin}/api/studio/threads/${thread.id}/questions/${thread.question!.id}/answer`;
  const post = (body: unknown, url = endpoint) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post({ selected: [] })).status, 400);
  assert.equal((await post({ selected: ['自动假定'] })).status, 400);
  assert.equal((await post({ selected: ['当前项目'] }, endpoint.replace(thread.id, 'other-thread'))).status, 404);
  assert.equal((await post({ selected: ['当前项目'], text: '保留原始文件' })).status, 200);
  assert.equal((await post({ selected: ['当前项目'] })).status, 409);
  await until(() => thread.status !== 'running');
  assert.equal(thread.status, 'completed');
  assert.equal(thread.question?.status, 'answered');
  assert.ok(h.payloads[1]?.messages.some(message => message.role === 'tool' && message.content?.includes('保留原始文件')));
  const askedIndex = thread.messages.findIndex(message => message.kind === 'question' && message.text.includes('要处理哪个范围'));
  const answeredIndex = thread.messages.findIndex(message => message.role === 'user' && message.text.includes('保留原始文件'));
  const finalReplyIndex = thread.messages.findIndex(message => message.role === 'assistant' && message.kind === 'text' && message.text.includes('已按回答继续完成'));
  assert.ok(askedIndex >= 0, '提问应作为独立消息落地');
  assert.equal(thread.messages[askedIndex]?.id, thread.question?.id);
  assert.equal(thread.messages[askedIndex]?.title, '交互问答');
  assert.ok(answeredIndex > askedIndex, '回答消息必须排在提问消息之后');
  assert.ok(finalReplyIndex > answeredIndex, '收到回答后的最终助手回复必须排在用户回答消息之后，不能倒写进问答前的旧气泡');
  assert.equal(thread.messages.some(message => message.text.includes('正在思考并检索工作区')), false, '问答前的占位文案应已收口清理');

  // 开启下一轮新任务时，上一轮残留的 agentPlan 必须清空，不能继续钉在新对话底部。
  h.studio.sendMessage(thread.id, { text: '开启一个全新无关的问题' });
  assert.equal(thread.agentPlan, undefined, '新一轮对话必须清空上一轮的执行计划');
  await until(() => thread.status !== 'running');
  assert.equal(thread.agentPlan, undefined);
});

test('cancelling a pending question stops the agent and rejects stale answers', async t => {
  const h = await harness(t, () => toolsReply(call('ask_user', { question: '请提供要求' })));
  const thread = h.studio.createThread({ cwd: h.cwd, mode: 'chat' });
  h.studio.sendMessage(thread.id, { text: '需要问我一个问题' });
  await until(() => thread.question?.status === 'pending');
  const questionId = thread.question!.id;
  h.studio.cancelThread(thread.id);
  await until(() => thread.messages.some(message => message.kind === 'error'));
  assert.equal(thread.question?.status, 'cancelled');
  assert.equal(thread.status, 'cancelled');
  assert.ok(thread.messages.some(message => message.kind === 'question' && String(message.title).includes('未回答')));
  assert.ok(!thread.messages.some(message => message.role === 'user' && message.text.startsWith('回答：')));
  assert.equal(h.payloads.length, 1);
  assert.throws(() => h.studio.answerQuestion(thread.id, questionId, { text: '迟到回答' }), error => error instanceof AgentPluginError && error.status === 409);
});

test('multiple choices and a follow-up free-text question both continue the same tool conversation', async t => {
  const h = await harness(t, (_payload, turn) => turn === 1 ? toolsReply(call('ask_user', { question: '需要哪些格式？', multiple: true, options: [{ label: 'Word' }, { label: 'PDF' }, { label: 'Markdown' }] }))
    : turn === 2 ? toolsReply(call('ask_user', { question: '请填写文档标题' }, 'follow-up')) : finalReply());
  const thread = h.studio.createThread({ cwd: h.cwd, mode: 'chat' }); h.studio.sendMessage(thread.id, { text: '先收集输出要求' });
  await until(() => thread.question?.status === 'pending');
  const firstId = thread.question!.id;
  h.studio.answerQuestion(thread.id, firstId, { selected: ['Word', 'PDF'] });
  await until(() => thread.question?.status === 'pending' && thread.question.id !== firstId);
  h.studio.answerQuestion(thread.id, thread.question!.id, { text: '项目阶段报告' });
  await until(() => thread.status !== 'running');
  assert.equal(thread.status, 'completed');
  assert.ok(h.payloads[2]?.messages.some(message => message.role === 'tool' && message.content?.includes('Word') && message.content.includes('PDF')));
  assert.ok(h.payloads[2]?.messages.some(message => message.role === 'tool' && message.content?.includes('项目阶段报告')));
});

test('restart marks a pending question interrupted and chat resume asks again without running the pipeline', async t => {
  const h = await harness(t, payload => payload.messages.at(-1)?.role === 'tool' ? finalReply() : toolsReply(call('ask_user', { question: '请明确输入要求' })));
  const thread = h.studio.createThread({ cwd: h.cwd, mode: 'chat' }); h.studio.sendMessage(thread.id, { text: '请先提问' });
  await until(() => thread.question?.status === 'pending');
  const savedThreads = readFileSync(join(h.config.studioDataDir, 'threads.json'));
  const savedProjects = readFileSync(join(h.config.studioDataDir, 'projects.json'));
  h.studio.cancelThread(thread.id); await until(() => thread.messages.some(message => message.kind === 'error'));
  const restartDir = join(h.root, 'restarted'); mkdirSync(restartDir);
  writeFileSync(join(restartDir, 'threads.json'), savedThreads); writeFileSync(join(restartDir, 'projects.json'), savedProjects);
  const monitor = new LiveWorkspaceMonitor();
  const restarted = new StudioService({ ...h.config, studioDataDir: restartDir }, h.runners, monitor, undefined, null);
  h.cleanup.push(() => { for (const item of restarted.listThreads()) if (item.status === 'running') restarted.cancelThread(item.id); monitor.dispose(); });
  const restored = restarted.getThread(thread.id);
  assert.equal(restored.question?.status, 'interrupted');
  assert.ok(restored.messages.some(message => message.kind === 'question' && String(message.title).includes('服务重启')));
  assert.equal(restored.status, 'cancelled');
  assert.throws(() => restarted.answerQuestion(thread.id, restored.question!.id, { text: '旧问题回答' }), /服务重启/);
  restarted.resumeThread(thread.id);
  await until(() => restored.question?.status === 'pending');
  restarted.answerQuestion(thread.id, restored.question!.id, { text: '新的明确要求' });
  await until(() => restored.status !== 'running');
  assert.equal(restored.mode, 'chat'); assert.equal(restored.status, 'completed');
});

test('disabled tools cannot run even when a model returns a forged tool call', async t => {
  const h = await harness(t, (_payload, turn) => turn === 1 ? toolsReply(call('write_file', { path: 'forged.txt', content: 'bad' })) : finalReply());
  let executions = 0;
  await runStandaloneDeepSeekAgent({ cwd: h.cwd, prompt: '只做总结', apiKey: 'test', baseUrl: h.modelOrigin, model: 'test', timeoutMs: 5000, disableTools: true,
    toolRegistry: { definitions: () => [], execute: async () => { executions++; return { output: '不应发生' }; } },
  });
  assert.equal(executions, 0);
  assert.equal(h.payloads[0]?.tools, undefined);
  assert.ok(h.payloads[1]?.messages.some(message => message.role === 'tool' && message.content?.includes('已禁用工具')));
  h.studio.plugins.setEnabled('workspace', false);
  const registry = h.studio.plugins.registry({ cwd: h.cwd });
  assert.ok(!registry.definitions().some(tool => tool.function.name === 'write_file'));
  await assert.rejects(registry.execute('write_file', '{"path":"forged.txt","content":"bad"}'), /停用/);
});

test('web reader pins public DNS, extracts sources and refuses private redirects', async () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '::1', '::ffff:127.0.0.1', 'fc00::1', '192.168.1.1']) assert.equal(isPublicAddress(address), false);
  await assert.rejects(publicTarget('http://example.com'), /HTTPS/);
  await assert.rejects(publicTarget('https://example.com', async () => [{ address: '10.0.0.1', family: 4 }]), /内网/);
  const resolveHost = async () => [{ address: '1.1.1.1', family: 4 }];
  const output = await fetchPublicPage('https://example.com/article', undefined, { resolveHost, load: async (_url, address) => {
    assert.equal(address.address, '1.1.1.1');
    return { status: 200, contentType: 'text/html', body: '<title>Test &amp; source</title><script>bad code</script><p>Real evidence</p>' };
  } });
  assert.match(output, /来源：https:\/\/example.com\/article/); assert.match(output, /Test & source/); assert.match(output, /Real evidence/); assert.doesNotMatch(output, /bad code/);
  let loads = 0;
  await assert.rejects(fetchPublicPage('https://example.com', undefined, { resolveHost, load: async () => { loads++; return { status: 302, contentType: '', location: 'https://127.0.0.1/private', body: '' }; } }), /公开 HTTPS/);
  assert.equal(loads, 1);
});

test('verification plugin runs the declared script and returns a real failing exit code', async t => {
  const { cwd } = fixture(t);
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "console.log(12345);process.exit(5)"' } }));
  const registry = createBuiltinAgentRegistry({ cwd });
  const output = await registry.execute('run_tests', '{}');
  assert.match(output.output, /exitCode=5/); assert.match(output.output, /12345/);
  await assert.rejects(registry.execute('run_tests', '{"script":"test; whoami"}'), /只允许/);
});

test('Git plugin excludes secrets and keeps subdirectory workspaces inside their scope', async t => {
  const { cwd } = fixture(t);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });
  git('init'); git('config', 'user.name', 'Plugin Test'); git('config', 'user.email', 'plugins@jws.local');
  mkdirSync(join(cwd, 'sub')); writeFileSync(join(cwd, 'sub', 'a.txt'), 'before'); writeFileSync(join(cwd, 'other.txt'), 'before'); writeFileSync(join(cwd, '.env'), 'OLD_SECRET');
  git('add', '-A'); git('commit', '-m', 'fixture');
  writeFileSync(join(cwd, 'sub', 'a.txt'), 'scope-visible'); writeFileSync(join(cwd, 'other.txt'), 'OUTSIDE_SCOPE_VALUE'); writeFileSync(join(cwd, '.env'), 'NEW_SECRET');
  const root = await createBuiltinAgentRegistry({ cwd }).execute('git_diff', '{}');
  assert.match(root.output, /scope-visible/); assert.doesNotMatch(root.output, /NEW_SECRET|OLD_SECRET/);
  const sub = await createBuiltinAgentRegistry({ cwd: join(cwd, 'sub') }).execute('git_diff', '{}');
  assert.match(sub.output, /scope-visible/); assert.doesNotMatch(sub.output, /OUTSIDE_SCOPE_VALUE/);
});
