import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { KnowledgeBrainService, runBrainBackfill, embedText, hashContent } from '../src/brain/index.ts';
import type { BrainChunk, BrainEntry, RecallResult } from '../src/brain/types.ts';
import { AssistantError, AssistantService } from '../src/assistant/service.ts';
import { Store } from '../src/store.ts';
import { defaults } from '../src/config.ts';
import { createHub } from '../src/server.ts';

const now = Date.parse('2026-12-03T10:00:00+08:00');
const options = { timeZone: 'Asia/Shanghai', quietHours: [23, 8], dailyReminderLimit: 5, defaultReminderHour: 18 };
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'jws-recall-'));
  const brain = new KnowledgeBrainService({ dataDir: dir, clock: () => now, mirrorMarkdown: false });
  const sources = new Store(dir, () => now);
  const assistant = new AssistantService(sources, options, () => now);
  return { dir, brain, sources, assistant, clean: async () => { await brain.dispose(); rmSync(dir, { recursive: true, force: true }); } };
}

async function embeddingServer(handler: (path: string, body: Record<string, unknown>) => { status?: number; data?: unknown; text?: string }) {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const server = createServer(async (req, res) => {
    const buffers: Buffer[] = [];
    for await (const chunk of req) buffers.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(buffers).toString('utf8'));
    const path = req.url ?? '';
    calls.push({ path, body });
    const reply = handler(path, body);
    res.writeHead(reply.status ?? 200, { 'content-type': reply.text ? 'text/plain' : 'application/json' });
    res.end(reply.text ?? JSON.stringify(reply.data));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  return { url: 'http://127.0.0.1:' + address.port, calls,
    close: async () => { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); } };
}

test('向量使用新版 API 的实际模型，全文不截断；旧 API 只在路由明确不支持时使用', async () => {
  let legacy = false; let missingModel = false;
  const server = await embeddingServer(path => path === '/api/embed'
    ? missingModel ? { status: 404, data: { error: 'model missing' } } : legacy ? { status: 404, text: '404 page not found' } : { data: { model: 'actual-model:latest', embeddings: [[1, 2, 3]] } }
    : { data: { embedding: [1, 2, 3] } });
  try {
    const text = '长文'.repeat(1800) + '最后一段';
    const result = await embedText(text, { ollamaUrl: server.url, model: 'alias' });
    assert.equal(result.model, 'ollama-embed:actual-model:latest');
    assert.equal(server.calls[0].path, '/api/embed');
    assert.equal(server.calls[0].body.input, text); assert.equal(server.calls[0].body.truncate, false);
    legacy = true;
    assert.equal((await embedText('旧版正文', { ollamaUrl: server.url, model: 'alias' })).model, 'ollama-legacy:alias');
    assert.equal(server.calls.at(-1)!.path, '/api/embeddings');
    assert.equal(server.calls.at(-1)!.body.prompt, '旧版正文');
    missingModel = true;
    const before = server.calls.length;
    assert.equal((await embedText('未安装模型', { ollamaUrl: server.url, model: 'alias' })).model, 'local-hash-128');
    assert.equal(server.calls.length, before + 1, '模型 404 不应触发旧 API');
  } finally { await server.close(); }
});

test('无效向量和服务错误明确降级，不持久化混合类型、空向量或零向量', async () => {
  let data: unknown = { model: 'bad', embeddings: [[1, 'bad']] };
  const server = await embeddingServer(() => ({ data }));
  try {
    for (const vector of [[1, 'bad'], [], [0, 0], [1, null], [1e308, 1]]) {
      data = { model: 'bad', embeddings: [vector] };
      const result = await embedText('有效检索词', { ollamaUrl: server.url, model: 'configured' });
      assert.equal(result.model, 'local-hash-128'); assert.match(result.reason!, /响应无效/);
      assert.ok(result.vector.every(value => Number.isFinite(value)));
    }
  } finally { await server.close(); }
});

test('相同维度和请求别名也必须隔离不同实际模型；模型失败后仍能按词语找到资料', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jws-model-identity-'));
  let actual = 'model-a'; let unavailable = false;
  const server = await embeddingServer(() => unavailable ? { status: 500, data: { error: 'unavailable' } } : { data: { model: actual, embeddings: [[1, 0, 0]] } });
  const brain = new KnowledgeBrainService({ dataDir: dir, ollamaUrl: server.url, embeddingModel: 'shared-alias', mirrorMarkdown: false });
  try {
    const a = await brain.remember({ scopeType: 'global', kind: 'knowledge', title: '旧资料', content: '旧模型的独立内容。' });
    actual = 'model-b';
    const b = await brain.remember({ scopeType: 'global', kind: 'knowledge', title: '新资料', content: '可用于离线匹配的钛合金接头说明。' });
    const legacy = await brain.remember({ scopeType: 'global', kind: 'knowledge', title: '旧版未核实模型索引', content: '历史 API 的独立记录。' });
    const legacyChunks = (await brain.storage.listChunksByScopes([{ scopeType: 'global', scopeId: 'global' }])).filter(chunk => chunk.entryId === legacy.id);
    await brain.storage.replaceChunks(legacy.id, legacyChunks.map(chunk => ({ ...chunk, embeddingModel: 'ollama:model-b' })));
    const semantic = await brain.recall({ query: 'opaque-unmatched-query', graphHops: 0 });
    assert.equal(semantic.global.some(hit => hit.entry.id === a.id), false);
    assert.equal(semantic.global[0].entry.id, b.id);
    assert.equal(semantic.global.some(hit => hit.entry.id === legacy.id), false, '旧版索引不能因标签相同而冒充新版向量');
    assert.equal(semantic.retrieval!.embeddingModel, 'ollama-embed:model-b');
    assert.ok(semantic.retrieval!.skippedIncompatible > 0);
    unavailable = true;
    const local = await brain.recall({ query: '钛合金接头', graphHops: 0 });
    assert.equal(local.retrieval!.mode, 'local'); assert.match(local.retrieval!.reason!, /不可用/);
    assert.ok(local.global.some(hit => hit.entry.id === b.id && hit.matchedBy.includes('keyword')));
    assert.equal(local.global.some(hit => hit.matchedBy.includes('rag')), false);
  } finally { await brain.dispose(); await server.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('多片段命中保留最相关原文，引用指向该片段且摘要遵守预算', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jws-best-quote-'));
  const server = await embeddingServer(() => ({ data: { model: 'same', embeddings: [[1, 0]] } }));
  const brain = new KnowledgeBrainService({ dataDir: dir, ollamaUrl: server.url, embeddingModel: 'same', mirrorMarkdown: false });
  try {
    const strong = '这段是主要依据：' + '主要信息'.repeat(100);
    const weak = '这段仅作为背景：' + '背景信息'.repeat(100);
    const entry = await brain.remember({ scopeType: 'global', kind: 'knowledge', title: '多段资料', content: strong + '\n' + weak });
    const chunks: BrainChunk[] = [strong, weak].map((text, i) => ({ id: 'chunk-' + i, entryId: entry.id, scopeType: 'global', scopeId: 'global', chunkIndex: i,
      chunkText: text, contentHash: hashContent(text), tokenCount: 100, embeddingModel: 'ollama-embed:same', embedding: i ? [0.8, 0.6] : [1, 0], createdAt: now }));
    await brain.storage.replaceChunks(entry.id, chunks);
    const result = await brain.recall({ query: 'opaque-only', graphHops: 0, tokenBudget: 300 });
    assert.match(result.global[0].snippet, /^这段是主要依据/);
    assert.equal(result.global[0].citation!.chunkId, 'chunk-0');
    assert.equal(result.global[0].citation!.quote, result.global[0].snippet);
    assert.equal(result.global[0].citation!.contentHash, hashContent(entry.content));
    assert.ok(result.estimatedTokens <= 300);
  } finally { await brain.dispose(); await server.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('检索覆盖第 500 条以外的旧资料和第 4000 个以外的片段，保持项目隔离', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jws-recall-pages-'));
  mkdirSync(join(dir, 'brain'), { recursive: true });
  const entries: BrainEntry[] = Array.from({ length: 610 }, (_, i) => ({ id: i === 0 ? 'zz-old' : 'entry-' + i,
    scopeType: 'project', scopeId: 'North', kind: 'knowledge', title: '来源 ' + i, content: i === 0 ? '长期保存的正确依据。' : '普通背景。',
    tags: [], entities: [], confidence: 0.8, hitCount: 0, sourceRefs: [], status: 'active', createdAt: i + 1, updatedAt: i + 1, lastUsedAt: null }));
  entries[1].id = 'aa-current';
  const chunks: BrainChunk[] = Array.from({ length: 4005 }, (_, i) => {
    const target = i === 4004; const text = target ? entries[0].content : entries[1].content;
    return { id: 'chunk-' + i, entryId: target ? 'zz-old' : 'aa-current', scopeType: 'project', scopeId: 'North', chunkIndex: i,
      chunkText: text, tokenCount: 20, contentHash: hashContent(text), embeddingModel: 'ollama-embed:same', embedding: target ? [1, 0] : [0, 1], createdAt: i + 1 };
  });
  entries.push({ ...entries[0], id: 'other-project', scopeId: 'South', content: 'opaque-only 私有资料' });
  writeFileSync(join(dir, 'brain/local-brain.json'), JSON.stringify({ version: 1, entries, chunks, entities: [], relations: [], cursors: {} }));
  const server = await embeddingServer(() => ({ data: { model: 'same', embeddings: [[1, 0]] } }));
  const brain = new KnowledgeBrainService({ dataDir: dir, ollamaUrl: server.url, embeddingModel: 'same', mirrorMarkdown: false });
  try {
    const result = await brain.recall({ query: 'opaque-only', projectId: 'North', graphHops: 0 });
    assert.equal(result.project[0].entry.id, 'zz-old');
    assert.equal(result.retrieval!.scannedEntries, 610); assert.equal(result.retrieval!.scannedChunks, 4005);
    assert.equal(result.project.some(hit => hit.entry.scopeId === 'South'), false);
  } finally { await brain.dispose(); await server.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('同标题同开头的不同正文分别保留，来源缩短更新仍替换全文和旧片段', async () => {
  const f = fixture();
  try {
    const prefix = '相同开头'.repeat(40);
    const first = await f.brain.remember({ scopeType: 'global', kind: 'knowledge', title: '同名资料', content: prefix + '版本甲' });
    const second = await f.brain.remember({ scopeType: 'global', kind: 'knowledge', title: '同名资料', content: prefix + '版本乙' });
    assert.notEqual(first.id, second.id);
    const source = { sourceType: 'note' as const, path: '/known/source.md', at: now };
    const old = await f.brain.remember({ scopeType: 'global', kind: 'knowledge', title: '来源旧名', content: '旧内容'.repeat(300), sourceRefs: [source], replaceSource: true });
    const fresh = await f.brain.remember({ scopeType: 'global', kind: 'knowledge', title: '来源新名', content: '修订后缩短的内容', sourceRefs: [{ ...source, at: now + 1 }], replaceSource: true });
    assert.equal(fresh.id, old.id); assert.equal(fresh.content, '修订后缩短的内容');
    const result = await f.brain.recall({ query: '修订后缩短', graphHops: 0 });
    const hit = result.global.find(hit => hit.entry.id === old.id)!;
    assert.match(hit.snippet, /修订后缩短/); assert.equal(hit.citation!.sourceRefs[0].at, now + 1);
    const stored = await f.brain.storage.listChunksByScopes([{ scopeType: 'global', scopeId: 'global' }]);
    assert.ok(stored.filter(chunk => chunk.entryId === old.id).every(chunk => !chunk.chunkText.includes('旧内容')));
  } finally { await f.clean(); }
});

test('旧版截短导入会重新读取全文，长文尾部能召回，重复导入不再截断或增殖', async () => {
  const f = fixture();
  const docs = join(f.dir, 'docs'); mkdirSync(docs);
  const file = join(docs, 'guide.md');
  const raw = '# 接口手册\n\n' + '前部通用背景。'.repeat(500) + '\n\n最后规定：防水接头型号必须为 ZX-尾部。';
  writeFileSync(file, raw);
  try {
    const legacy = await f.brain.remember({ scopeType: 'project', scopeId: 'Jws', kind: 'knowledge', title: '---', content: raw.slice(0, 2400), sourceRefs: [{ sourceType: 'note', path: file, at: now }] });
    await f.brain.storage.saveCursor({ sourcePath: file, sourceType: 'note', fileHash: hashContent(raw), lastMtime: now, processedAt: now });
    const first = await runBrainBackfill(f.brain, { jwsRoot: f.dir, hubDataDir: f.dir });
    assert.equal(first.ingested, 1); assert.equal(first.errors.length, 0);
    const result = await f.brain.recall({ query: '防水接头型号', projectId: 'Jws', graphHops: 0 });
    const hit = result.project.find(hit => hit.entry.id === legacy.id)!;
    assert.equal(hit.entry.content, raw); assert.equal(hit.entry.title, '接口手册');
    assert.match(hit.snippet, /防水接头型号/); assert.ok(raw.includes(hit.citation!.quote));
    const broad = await f.brain.recall({ query: '接口手册 王工 防水接头型号', projectId: 'Jws', graphHops: 0 });
    assert.match(broad.project.find(hit => hit.entry.id === legacy.id)!.snippet, /防水接头型号/);
    const repeated = await runBrainBackfill(f.brain, { jwsRoot: f.dir, hubDataDir: f.dir });
    assert.equal(repeated.ingested, 0); assert.equal(repeated.skippedUnchanged, 1);
    assert.equal((await f.brain.stats()).totalEntries, 1);
  } finally { await f.clean(); }
});

test('旧版合并的多个文件刷新时拆开来源，并移除已被正文替换的图谱关系', async () => {
  const f = fixture();
  try {
    const a = { sourceType: 'note' as const, path: '/notes/a.md', at: now };
    const b = { sourceType: 'note' as const, path: '/notes/b.md', at: now };
    const legacy = await f.brain.remember({ scopeType: 'global', kind: 'knowledge', title: '旧版合并文档', content: 'WrongWorker.ts 曾是旧描述。', sourceRefs: [a, b] });
    const updatedA = await f.brain.remember({ scopeType: 'global', kind: 'knowledge', title: 'A 来源', content: 'AWorker.ts 对应文档 A。', sourceRefs: [a], replaceSource: true });
    assert.notEqual(updatedA.id, legacy.id);
    assert.deepEqual((await f.brain.storage.getEntry(legacy.id))!.sourceRefs.map(ref => ref.path), [b.path]);
    const updatedB = await f.brain.remember({ scopeType: 'global', kind: 'knowledge', title: 'B 来源', content: 'BWorker.ts 对应文档 B。', sourceRefs: [b], replaceSource: true });
    assert.equal(updatedB.id, legacy.id);
    assert.deepEqual(updatedA.sourceRefs.map(ref => ref.path), [a.path]);
    const graph = await f.brain.getGraph();
    assert.equal(graph.entities.some(entity => entity.name === 'WrongWorker.ts'), false);
    assert.ok(graph.entities.some(entity => entity.name === 'AWorker.ts'));
    assert.ok(graph.entities.some(entity => entity.name === 'BWorker.ts'));
  } finally { await f.clean(); }
});

test('任务查询同时命中标题和长文尾部时，引用优先展示正文依据', async () => {
  const f = fixture();
  try {
    const content = '# 北辰报价资料\n\n' + '通用背景说明。'.repeat(500) + '\n\n北辰报价最终依据：接头型号 ZX-9，需包含安装范围。';
    await f.brain.remember({ scopeType: 'project', scopeId: '北辰', kind: 'knowledge', title: '北辰报价资料', content });
    const result = await f.brain.recall({ query: '核对北辰报价 王工 北辰', projectId: '北辰', graphHops: 0 });
    assert.match(result.project[0].citation!.quote, /接头型号 ZX-9/);
    assert.ok(content.includes(result.project[0].citation!.quote));
  } finally { await f.clean(); }
});

test('分批导入跳过不变文件继续向后，敏感采集来源排除且旧索引保留为归档', async () => {
  const f = fixture();
  const docs = join(f.dir, 'docs'); mkdirSync(docs);
  for (let i = 0; i < 3; i++) writeFileSync(join(docs, `doc-${i}.md`), `# 文档 ${i}\n\n普通知识内容 ${i}`);
  const received = f.sources.receive({ kind: 'text', source: 'workbench', device: 'test', clientId: 'sensitive', title: '登录通知', text: '本次验证码：123456，五分钟内有效。' });
  const sensitivePath = join(f.dir, 'items', new Date(now).toISOString().slice(0, 10), received.ack.id + '.md');
  try {
    await f.brain.remember({ scopeType: 'domain', scopeId: 'ops', kind: 'fact', title: '旧登录通知', content: '普通通知内容，不含一次性凭证。' });
    const old = await f.brain.remember({ scopeType: 'domain', scopeId: 'ops', kind: 'fact', title: '旧登录通知', content: '本次验证码：123456', sourceRefs: [{ sourceType: 'item', path: sensitivePath, at: now }] });
    for (let i = 0; i < 3; i++) {
      const summary = await runBrainBackfill(f.brain, { jwsRoot: f.dir, hubDataDir: f.dir, maxFilesPerSource: 1 });
      assert.equal(summary.ingested, 1); assert.equal(summary.deferred, 2 - i);
      if (i === 0) assert.equal(summary.skippedSensitive, 1);
    }
    const completed = await runBrainBackfill(f.brain, { jwsRoot: f.dir, hubDataDir: f.dir, maxFilesPerSource: 1 });
    assert.equal(completed.ingested, 0); assert.equal(completed.deferred, 0);
    assert.equal((await f.brain.storage.getEntry(old.id))!.status, 'archived');
    assert.equal((await f.brain.recall({ query: '123456', domainId: 'ops' })).domain.length, 0);
    assert.equal((await f.brain.getGraph()).entities.some(entity => entity.summary.includes('123456')), false);
    assert.ok(readFileSync(sensitivePath, 'utf8').includes('123456'), '原始采集记录仍保留');
  } finally { await f.clean(); }
});

test('事项按项目准备带来源引用，人工草稿、改期和重启都保留引用', async () => {
  const f = fixture();
  try {
    const allowed = await f.brain.remember({ scopeType: 'project', scopeId: '北辰', kind: 'knowledge', title: '北辰报价核对', content: '王工要求核对设备型号与安装范围。', sourceRefs: [{ sourceType: 'note', path: '/archive/北辰.md', at: now }] });
    await f.brain.remember({ scopeType: 'project', scopeId: '海岚', kind: 'knowledge', title: '北辰报价相似案例', content: '王工要求核对海岚项目的私有报价。' });
    let task = f.assistant.create({ title: '核对北辰报价', person: '王工', project: '北辰', dueAt: now + 3600000 });
    const self = await f.brain.remember({ scopeType: 'domain', scopeId: 'ops', kind: 'fact', title: '核对北辰报价的旧草稿', content: '王工的北辰报价草稿，仅为本事项的历史准备。', sourceRefs: [{ sourceType: 'assistant', path: '/assistant/tasks/' + task.id + '.md', at: now }] });
    task = f.assistant.act(task.id, { action: 'save-draft', revision: task.revision, draft: '人工核对后的草稿，不自动发送。' });
    task = await f.assistant.prepareWithKnowledge(task.id, { action: 'prepare', revision: task.revision }, f.brain);
    assert.equal(task.preparation!.draft, '人工核对后的草稿，不自动发送。');
    assert.ok(task.preparation!.citations!.some(citation => citation.entryId === allowed.id));
    assert.equal(task.preparation!.citations!.some(citation => citation.scopeId === '海岚'), false);
    assert.equal(task.preparation!.citations!.some(citation => citation.entryId === self.id), false);
    task = f.assistant.act(task.id, { action: 'prepare', revision: task.revision });
    assert.equal(task.preparation!.draft, '人工核对后的草稿，不自动发送。');
    task = f.assistant.act(task.id, { action: 'reschedule', revision: task.revision, localDue: '2026-12-04T18:00' });
    const restored = new AssistantService(new Store(f.dir, () => now), options, () => now);
    assert.deepEqual(restored.get(task.id).preparation!.citations, task.preparation!.citations);
    assert.match(readFileSync(join(f.dir, 'assistant/tasks', task.id + '.md'), 'utf8'), /已引用的知识资料/);
    const degraded = await restored.prepareWithKnowledge(task.id, { action: 'prepare', revision: task.revision }, { recall: async () => { throw new Error('unavailable'); } });
    assert.equal(degraded.preparation!.knowledge!.state, 'unavailable');
    assert.deepEqual(degraded.preparation!.citations, task.preparation!.citations);
  } finally { await f.clean(); }
});

test('整理期间手工修改触发修订冲突，不覆盖新草稿或新安排', async () => {
  const f = fixture();
  try {
    const task = f.assistant.create({ title: '整理报价', dueAt: now + 3600000 });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const preparing = f.assistant.prepareWithKnowledge(task.id, { action: 'prepare', revision: task.revision }, {
      recall: async () => { await gate; return { query: '报价', global: [], domain: [], project: [], graphContext: [], contextText: '', estimatedTokens: 0 } satisfies RecallResult; },
    });
    const edited = f.assistant.act(task.id, { action: 'save-draft', revision: task.revision, draft: '整理过程中刚改的新内容' });
    release();
    await assert.rejects(preparing, (error: unknown) => error instanceof AssistantError && error.status === 409);
    assert.equal(f.assistant.get(task.id).revision, edited.revision);
    assert.equal(f.assistant.get(task.id).preparation!.draft, '整理过程中刚改的新内容');
  } finally { await f.clean(); }
});

test('HTTP 完整流程可整理引用和读取知识原文，鉴权、无效查询和归档状态正确返回', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jws-source-http-'));
  const cfg = { ...defaults(), dataDir: dir, host: '127.0.0.1', port: 0, dashboardPort: 0, token: 'local-source-test-only-012345', enableAi: false, desktopReminders: false, copyVerificationCodes: false };
  const hub = createHub(cfg, { clock: () => now, startScheduler: false });
  try {
    hub.server.listen(0, '127.0.0.1'); await once(hub.server, 'listening');
    const address = hub.server.address(); assert.ok(address && typeof address !== 'string');
    const base = 'http://127.0.0.1:' + address.port;
    const headers = { authorization: 'Bearer ' + cfg.token, 'content-type': 'application/json' };
    const entry = await hub.brain.remember({ scopeType: 'domain', scopeId: 'ops', kind: 'knowledge', title: '设备报价核对资料', content: '设备报价需要核对安装范围和交付日期。', sourceRefs: [{ sourceType: 'note', path: '/archive/quote.md', at: now }] });
    const task = hub.assistant.create({ title: '设备报价核对', dueAt: now + 3600000 });
    const prepared = await fetch(base + '/api/tasks/' + task.id, { method: 'PATCH', headers, body: JSON.stringify({ action: 'prepare', revision: task.revision }) });
    assert.equal(prepared.status, 200);
    const body = await prepared.json(); assert.equal(body.preparation.citations[0].entryId, entry.id);
    const source = await fetch(base + '/api/brain/entries/' + entry.id, { headers });
    assert.equal(source.status, 200); assert.equal((await source.json()).content, entry.content);
    assert.equal((await fetch(base + '/api/brain/entries/' + entry.id)).status, 401);
    assert.equal((await fetch(base + '/api/brain/recall', { method: 'POST', headers, body: JSON.stringify({ query: ' ' }) })).status, 400);
    await hub.brain.archiveSource('/archive/quote.md');
    assert.equal((await fetch(base + '/api/brain/entries/' + entry.id, { headers })).status, 410);
    assert.equal((await fetch(base + '/api/brain/entries/missing', { headers })).status, 404);
  } finally { await hub.dispose(); rmSync(dir, { recursive: true, force: true }); }
});
