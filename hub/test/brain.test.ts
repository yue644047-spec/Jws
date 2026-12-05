import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { KnowledgeBrainService, runBrainBackfill } from '../src/brain/index.ts';

test('KnowledgeBrain enforces project isolation while sharing domain and global memory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jws-brain-scope-'));
  const brain = new KnowledgeBrainService({ dataDir: dir });
  try {
    await brain.init();
    await brain.remember({
      scopeType: 'global',
      kind: 'preference',
      title: '全局回复风格偏好',
      content: '始终结论先行，代码改动必须运行类型检查和单元测试。',
      tags: ['风格', '规范'],
    });
    await brain.remember({
      scopeType: 'domain',
      scopeId: 'code',
      kind: 'knowledge',
      title: 'Windows 子进程执行规范',
      content: '在 Windows 上执行 .cmd 脚本必须通过 cmd.exe /d /s /c 调用。',
      tags: ['windows', 'spawn'],
    });
    await brain.remember({
      scopeType: 'project',
      scopeId: 'ProjectAlpha',
      kind: 'fact',
      title: 'Alpha 专属加密协议',
      content: 'Alpha 使用私有端口 9876 与 AlphaSecretHeader。',
      tags: ['alpha'],
    });
    await brain.remember({
      scopeType: 'project',
      scopeId: 'ProjectBeta',
      kind: 'fact',
      title: 'Beta 专属部署说明',
      content: 'Beta 部署在端口 8123，依赖 BetaWorker.ts。',
      tags: ['beta'],
    });

    const recallBeta = await brain.recall({
      query: 'AlphaSecretHeader BetaWorker Windows 单元测试 结论先行',
      projectId: 'ProjectBeta',
      domainId: 'code',
    });

    assert.ok(recallBeta.global.some(h => h.entry.title.includes('全局回复风格偏好')));
    assert.ok(recallBeta.domain.some(h => h.entry.title.includes('Windows 子进程执行规范')));
    assert.ok(recallBeta.project.some(h => h.entry.title.includes('Beta 专属部署说明')));
    assert.equal(
      recallBeta.project.some(h => h.entry.title.includes('Alpha')),
      false,
      'ProjectBeta recall must not leak ProjectAlpha private entries',
    );
    assert.ok(existsSync(join(dir, 'brain', 'mirror', 'global', 'shared-memory.md')));
    assert.ok(existsSync(join(dir, 'brain', 'mirror', 'projects', 'ProjectBeta.md')));
  } finally {
    await brain.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('KnowledgeBrain builds Knowledge Graph, expands multi-hop relations, and promotes project lessons to global memory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jws-brain-kg-'));
  const brain = new KnowledgeBrainService({ dataDir: dir });
  try {
    await brain.init();
    const projectLesson = await brain.remember({
      scopeType: 'project',
      scopeId: 'Jws',
      kind: 'lesson',
      title: '避免误将 Electron 桌面版识别为 Antigravity CLI',
      content: '在 executables.ts 中检测 Antigravity.exe 时遇到 ENOENT 或 GUI 启动问题，需跳过含 resources.pak 的目录。',
      tags: ['cli', 'electron'],
      entities: ['AntigravityCLI'],
    });

    const graph = await brain.getGraph({ scopeType: 'project', scopeId: 'Jws' });
    assert.ok(graph.entities.some(e => e.name === 'executables.ts'));
    assert.ok(graph.entities.some(e => e.name === 'ENOENT'));
    assert.ok(graph.relations.some(r => r.relationType === 'fixed_in' || r.relationType === 'caused_by'));

    const promoted = await brain.promoteLesson(projectLesson.id, 'global', undefined, {
      title: 'CLI 路径探测必须排除 Electron GUI 壳程序',
      content: '解析本地 CLI 可执行文件时应检查同目录是否存在 resources.pak，避免误启动桌面 GUI。',
    });
    assert.equal(promoted.scopeType, 'global');
    assert.equal(promoted.originScope, 'project:Jws');

    const otherProjectRecall = await brain.recall({
      query: '如何解析本地 CLI 避免误启动 Electron GUI',
      projectId: 'AnotherProject',
      domainId: 'code',
      graphHops: 2,
    });
    assert.ok(otherProjectRecall.global.some(h => h.entry.id === promoted.id));
    assert.ok(otherProjectRecall.contextText.includes('共同记忆与全局偏好'));

    const globalGraph = await brain.getGraph({ scopeType: 'global', scopeId: 'global' });
    assert.ok(globalGraph.relations.some(r => r.relationType === 'promoted_to'));
  } finally {
    await brain.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runBrainBackfill imports historical data stores idempotently into scoped Knowledge Brain', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-brain-backfill-'));
  const hubData = join(root, 'hub', 'data');
  mkdirSync(join(hubData, 'runtime'), { recursive: true });
  mkdirSync(join(hubData, 'crypto', 'daily'), { recursive: true });
  mkdirSync(join(hubData, 'studio'), { recursive: true });
  mkdirSync(join(root, 'docs'), { recursive: true });

  writeFileSync(
    join(hubData, 'runtime', 'memory.json'),
    JSON.stringify({ version: 1, entries: [{ kind: 'person', subject: '王总', text: '偏好简洁周报', tags: ['联系人'] }] }),
  );
  writeFileSync(
    join(hubData, 'crypto', 'daily', 'BTC.md'),
    '# BTC 7天趋势复盘\n\nFOMC 利率决议影响 BTC 中期波动结构。\n',
  );
  writeFileSync(
    join(hubData, 'studio', 'threads.json'),
    JSON.stringify([{
      id: 't1',
      projectName: 'Vestra',
      title: '修复生成队列超时',
      messages: [{ actor: 'Antigravity', decision: 'REWORK', text: '缺少超时重试逻辑' }],
    }]),
  );
  writeFileSync(join(root, 'docs', 'guide.md'), '# Jws 架构说明\n\n多端协同与分域记忆。\n');

  const brain = new KnowledgeBrainService({ dataDir: hubData });
  try {
    const first = await runBrainBackfill(brain, { jwsRoot: root, hubDataDir: hubData });
    assert.equal(first.ingested, 4);
    assert.equal(first.errors.length, 0);

    const second = await runBrainBackfill(brain, { jwsRoot: root, hubDataDir: hubData });
    assert.equal(second.ingested, 0);
    assert.equal(second.skippedUnchanged, 4);

    const st = await brain.stats();
    assert.ok(st.byScope.global >= 1);
    assert.ok(st.byScope.domain >= 1);
    assert.ok(st.projects.includes('Vestra'));
    assert.ok(st.projects.includes('Jws'));
    assert.ok(st.domains.includes('research.crypto'));

    const mirrorText = readFileSync(join(hubData, 'brain', 'mirror', 'projects', 'Vestra.md'), 'utf8');
    assert.match(mirrorText, /验收返工教训/);
  } finally {
    await brain.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('LocalBrainStore keeps user data across alternating writers, restarts, and refuses to overwrite corrupt files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jws-brain-shared-'));
  const file = join(dir, 'brain', 'local-brain.json');
  const first = new KnowledgeBrainService({ dataDir: dir });
  try {
    await first.init();
    await first.remember({ scopeType: 'global', kind: 'fact', title: '第一条', content: '来自实例一', tags: ['a'] });

    // 第二个实例在第一个实例写入之后启动：必须读到已落盘的数据，而不是空状态
    const second = new KnowledgeBrainService({ dataDir: dir });
    await second.init();
    const seen = await second.recall({ query: '第一条', tokenBudget: 800 });
    assert.ok(seen.global.length >= 1, '第二个实例必须读到第一个实例已落盘的数据');

    // 交替写入：两个实例各自写入后，重启必须能看到两条记录
    await second.remember({ scopeType: 'global', kind: 'fact', title: '第二条', content: '来自实例二', tags: ['b'] });
    await first.remember({ scopeType: 'global', kind: 'fact', title: '第三条', content: '来自实例一再次写入', tags: ['c'] });
    await second.dispose();
    await first.dispose();

    const reopened = new KnowledgeBrainService({ dataDir: dir });
    await reopened.init();
    const stats = await reopened.stats();
    assert.ok(stats.totalEntries >= 3, `重启后应保留全部写入，实际 ${String(stats.totalEntries)}`);
    await reopened.dispose();

    // 删除必须真正落盘：不能被磁盘旧快照“复活”
    const reopenedForDelete = new KnowledgeBrainService({ dataDir: dir });
    await reopenedForDelete.init();
    const deleteBackend = (reopenedForDelete as unknown as {
      backend: { listEntries: (filter?: { limit?: number }) => Promise<Array<{ id: string; title: string }>>; deleteEntry: (id: string) => Promise<boolean> };
    }).backend;
    const beforeDelete = await deleteBackend.listEntries({ limit: 100 });
    const target = beforeDelete.find(entry => entry.title === '第二条');
    assert.ok(target, '应能读到待删除记录');
    const deleted = await deleteBackend.deleteEntry(target.id);
    assert.equal(deleted, true);
    await reopenedForDelete.dispose();

    const afterDelete = new KnowledgeBrainService({ dataDir: dir });
    await afterDelete.init();
    const remaining = await (afterDelete as unknown as {
      backend: { listEntries: (filter?: { limit?: number }) => Promise<Array<{ id: string; title: string }>> };
    }).backend.listEntries({ limit: 100 });
    assert.equal(remaining.some(entry => entry.id === target.id), false, '已删除记录不得被磁盘旧快照复活');
    assert.equal(remaining.some(entry => entry.title === '第一条'), true, '删除不得影响其他记录');
    await afterDelete.dispose();

    // 替换 chunks 必须真正覆盖旧 chunks，不得残留累积
    const chunkOwner = remaining[0] as { id: string; scopeType: string; scopeId: string };
    const chunkStore = new KnowledgeBrainService({ dataDir: dir });
    await chunkStore.init();
    const store = (chunkStore as unknown as { backend: { replaceChunks: (id: string, chunks: unknown[]) => Promise<void>; listChunksByScopes: (scopes: Array<{ scopeType: string; scopeId: string }>) => Promise<unknown[]> } }).backend;
    const makeChunk = (id: string) => ({
      id, entryId: chunkOwner.id, scopeType: chunkOwner.scopeType, scopeId: chunkOwner.scopeId,
      ordinal: 0, text: 'chunk-' + id, tokens: 1, createdAt: 1,
    });
    await store.replaceChunks(chunkOwner.id, [makeChunk('c1'), makeChunk('c2')]);
    await store.replaceChunks(chunkOwner.id, [makeChunk('c3')]);
    const chunks = await store.listChunksByScopes([{ scopeType: chunkOwner.scopeType, scopeId: chunkOwner.scopeId }]);
    const own = chunks.filter(chunk => (chunk as { entryId: string }).entryId === chunkOwner.id);
    assert.equal(own.length, 1, `替换 chunks 后不得残留旧 chunks，实际 ${String(own.length)}`);
    assert.equal((own[0] as { id: string }).id, 'c3');
    await chunkStore.dispose();

    // 损坏文件：必须保留原文件并报错，禁止以空状态覆盖
    const corrupt = '{ this is not json';
    writeFileSync(file, corrupt, 'utf8');
    const broken = new KnowledgeBrainService({ dataDir: dir });
    await assert.rejects(() => broken.init(), /损坏|无法读取/u);
    assert.equal(readFileSync(file, 'utf8'), corrupt, '损坏文件必须原样保留');
    await broken.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
