import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createWorkspaceDirectory, resolveStudioConfig } from '../server/config.ts';
import { runStandaloneDeepSeekAgent } from '../server/deepseek-agent.ts';
import { parseInputDocument } from '../server/documents.ts';
import { inspectToolAvailability, resolveAntigravityExecutable, resolveCodexExecutable, resolveDeepSeekCredentials, resolveTraeExecutable } from '../server/executables.ts';
import { captureGitBaseline, collectWorkspaceDiff, commitAndPush, hashPaths, listChangedPaths } from '../server/git.ts';
import { createStudioApiHandler } from '../server/handler.ts';
import {
  getLegacyOverview,
  listLegacyNotes,
  listLegacySessions,
  listLegacyTodos,
  readLegacySessionDigest,
} from '../server/legacy.ts';
import type { PipelineRunners } from '../server/runners.ts';
import { StudioService, parseReviewDecision } from '../server/studio.ts';
import { TrafficGuard } from '../server/traffic.ts';
import type { WorkspaceDiff } from '../server/types.ts';
import { LiveWorkspaceMonitor } from '../server/watcher.ts';
import {
  listWorkspaceEntries,
  readWorkspaceFile,
  resolvePreviewFile,
  scanWorkspaceCatalog,
} from '../server/workspace-assets.ts';

function initTempGitRepo(root: string): string {
  const repo = join(root, 'demo-project');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@jws.local'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'JwsTest'], { cwd: repo, stdio: 'ignore' });
  writeFileSync(join(repo, 'app.ts'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
  return repo;
}

async function waitForThreadSettled(studio: StudioService, id: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const t = studio.getThread(id);
    if (t.status !== 'running') return t;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('Thread did not settle in time');
}

test('parseReviewDecision recognizes PASS, REWORK, Chinese verdicts and unknown', () => {
  assert.equal(parseReviewDecision('检查通过\nDECISION: PASS'), 'PASS');
  assert.equal(parseReviewDecision('发现遗漏\nDECISION: REWORK'), 'REWORK');
  assert.equal(parseReviewDecision('验收结论：通过'), 'PASS');
  assert.equal(parseReviewDecision('验收结论：不通过'), 'REWORK');
  assert.equal(parseReviewDecision('只有普通描述，没有明确结论'), 'UNKNOWN');
});

test('parseReviewDecision only trusts an unambiguous verdict on the final line', () => {
  // 正文中的判定示例不能触发通过。
  assert.equal(parseReviewDecision('示例：DECISION: PASS\n实际仍有遗漏，需要返工'), 'UNKNOWN');
  assert.equal(parseReviewDecision('DECISION: PASS\nDECISION: REWORK'), 'REWORK');
  assert.equal(parseReviewDecision('DECISION: REWORK\nDECISION: PASS'), 'PASS');
  // 末行带附加说明或冲突标记时不得判定。
  assert.equal(parseReviewDecision('核对完成\nDECISION: PASS（示例）'), 'UNKNOWN');
  assert.equal(parseReviewDecision('核对完成\nDECISION: PASS 或 DECISION: REWORK'), 'UNKNOWN');
  assert.equal(parseReviewDecision('核对完成\nDECISION: PASS\n\n'), 'PASS');
  assert.equal(parseReviewDecision(''), 'UNKNOWN');
});

test('discover standalone tools and Jws DeepSeek credentials without DSH checkout', () => {
  const jwsRoot = resolve(import.meta.dirname, '..', '..');
  const config = resolveStudioConfig({ jwsRoot });
  const tools = inspectToolAvailability(config);
  assert.equal(tools.length, 4);
  assert.ok(tools.some(t => t.id === 'codex'));
  assert.ok(tools.some(t => t.id === 'deepseek'));
  assert.ok(tools.some(t => t.id === 'antigravity'));
  assert.ok(tools.some(t => t.id === 'trae'));
  if (resolveCodexExecutable()) {
    assert.equal(tools.find(t => t.id === 'codex')?.available, true);
  }
  if (resolveDeepSeekCredentials(config)) {
    assert.equal(tools.find(t => t.id === 'deepseek')?.available, true);
  }
  if (resolveAntigravityExecutable(jwsRoot)) {
    assert.equal(tools.find(t => t.id === 'antigravity')?.available, true);
  }
  if (resolveTraeExecutable()) {
    assert.equal(tools.find(t => t.id === 'trae')?.available, true);
  }
});

test('runStandaloneDeepSeekAgent executes workspace tools and rejects path escapes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-ds-agent-'));
  let turn = 0;
  let capturedToolOutput = '';
  const srv = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      messages: Array<{ role: string; content?: string }>;
    };
    turn++;
    if (turn === 1) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            content: '',
            tool_calls: [
              { id: 'c1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'out.txt', content: 'ok-from-agent' }) } },
              { id: 'c2', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: '../outside.txt' }) } },
            ],
          },
        }],
      }));
      return;
    }
    capturedToolOutput = payload.messages.filter(m => m.role === 'tool').map(m => m.content ?? '').join('\n');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { content: '已完成 out.txt 写入并阻止越界访问。' } }],
    }));
  });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;

  try {
    const result = await runStandaloneDeepSeekAgent({
      cwd: root,
      prompt: '写 out.txt',
      apiKey: 'test-key',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'deepseek-flash',
      timeoutMs: 10_000,
    });
    assert.match(result.finalResponse, /已完成 out\.txt/);
    assert.equal(readFileSync(join(root, 'out.txt'), 'utf8'), 'ok-from-agent');
    assert.match(capturedToolOutput, /路径越界/);
  } finally {
    srv.closeAllConnections();
    srv.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('parseInputDocument validates UTF-8 text and rejects invalid inputs', async () => {
  const bases = [resolve(import.meta.dirname, '..', '..')];
  const ok = await parseInputDocument({
    name: 'spec.md',
    base64: Buffer.from('# 需求文档\n实现独立流水线', 'utf8').toString('base64'),
  }, bases);
  assert.equal(ok.name, 'spec.md');
  assert.match(ok.content, /独立流水线/);

  await assert.rejects(
    () => parseInputDocument({ name: 'bad.txt', base64: Buffer.from([0xff, 0xfe]).toString('base64') }, bases),
    /UTF-8/,
  );
  await assert.rejects(
    () => parseInputDocument({ name: 'bad.exe', base64: Buffer.from('MZ').toString('base64') }, bases),
    /仅支持/,
  );
});

test('collectWorkspaceDiff tracks both modified files and untracked new files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-diff-'));
  try {
    const repo = initTempGitRepo(root);
    writeFileSync(join(repo, 'app.ts'), 'export const v = 2;\nexport const ok = true;\n', 'utf8');
    writeFileSync(join(repo, 'added.ts'), 'console.log("hi");\n', 'utf8');

    const diff = await collectWorkspaceDiff(repo);
    assert.equal(diff.isGitRepo, true);
    assert.equal(diff.files.length, 2);
    const appDiff = diff.files.find(f => f.path === 'app.ts');
    const addedDiff = diff.files.find(f => f.path === 'added.ts');
    assert.ok(appDiff && appDiff.additions >= 2 && appDiff.deletions === 1);
    assert.ok(addedDiff && addedDiff.status === 'untracked' && addedDiff.additions === 1);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

test('StudioService runs Codex plan -> DeepSeek dev -> Antigravity review -> rework loop and persists state', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-studio-'));
  const monitor = new LiveWorkspaceMonitor();
  try {
    const repo = initTempGitRepo(root);
    const jwsRoot = resolve(import.meta.dirname, '..', '..');
    const studioDataDir = join(root, 'studio-data');
    const config = resolveStudioConfig({
      jwsRoot,
      projectsRoot: root,
      studioDataDir,
    });

    let agyRound = 0;
    const calls: string[] = [];
    const runners: PipelineRunners = {
      async runCodex(req) {
        calls.push(`codex:${req.role}`);
        if (req.role === 'plan') {
          return '## 1. 读取任务与现状\n当前 app.ts 需补充功能。\n## 2. 实施计划\n修改 app.ts。';
        }
        return 'Codex 第二道复核无异议。\nDECISION: PASS';
      },
      async runDeepSeek(req) {
        calls.push(`deepseek:${req.history?.length ?? 0}`);
        req.onEvent?.({ kind: 'tool_start', name: 'write_file', text: '写入 app.ts' });
        writeFileSync(
          join(repo, 'app.ts'),
          agyRound === 0 ? 'export const v = 2;\n' : 'export const v = 3;\nexport const tested = true;\n',
          'utf8',
        );
        req.onEvent?.({ kind: 'tool_done', name: 'write_file', text: '完成 write_file' });
        return {
          finalResponse: agyRound === 0 ? '已完成初次开发。' : '已按验收意见返工修复并测试。',
          finishReason: 'stop',
        };
      },
      async runAntigravity() {
        agyRound++;
        calls.push(`antigravity:r${agyRound}`);
        if (agyRound === 1) {
          return '缺少测试字段 tested。\nDECISION: REWORK';
        }
        return '复核 app.ts 已包含 tested 字段，验证通过。\nDECISION: PASS';
      },
      async dispose() {},
    };

    const studio = new StudioService(config, runners, monitor);
    const thread = studio.createThread({ cwd: repo, title: '新增 tested 导出', mode: 'pipeline', autoAdvance: false });
    studio.sendMessage(thread.id, { text: '在 app.ts 中增加 tested 导出' });

    const firstDone = await waitForThreadSettled(studio, thread.id);
    assert.equal(firstDone.status, 'needs_rework');
    assert.equal(firstDone.reviewDecision, 'REWORK');
    assert.deepEqual(calls, ['codex:plan', 'deepseek:0', 'antigravity:r1']);
    assert.ok(existsSync(join(studioDataDir, 'artifacts', thread.id, '02-codex-plan-r1.md')));
    assert.ok(existsSync(join(studioDataDir, 'artifacts', thread.id, '04-antigravity-review-r1.md')));

    studio.reworkThread(thread.id, '补全 tested 常量');
    const reworked = await waitForThreadSettled(studio, thread.id);
    assert.equal(reworked.status, 'completed');
    assert.equal(reworked.reviewDecision, 'PASS');
    assert.equal(calls.length, 5);
    assert.equal(calls[3]?.startsWith('deepseek:'), true);
    assert.equal(calls[4], 'antigravity:r2');

    const reloaded = new StudioService(config, runners, monitor);
    const persisted = reloaded.getThread(thread.id);
    assert.equal(persisted.status, 'completed');
    assert.equal(persisted.round, 2);
    assert.match(reloaded.readArtifact(thread.id, '04-antigravity-review-r2.md').content, /DECISION: PASS/);

    monitor.dispose();
  } finally {
    monitor.dispose();
    await new Promise(r => setTimeout(r, 60));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

/** 建立带本地 bare 上游的临时仓库，避免任何测试触碰真实远端。 */
function initRepoWithUpstream(root: string): string {
  // 调用方可能传入尚未创建的 project-a / project-b 子目录；
  // execFileSync 的 cwd 必须已存在，否则在 Windows 上会抛 ENOENT 并伪装成「找不到 git」。
  mkdirSync(root, { recursive: true });
  const upstream = join(root, 'upstream.git');
  execFileSync('git', ['init', '--bare', upstream], { cwd: root, stdio: 'ignore' });
  const repo = initTempGitRepo(root);
  execFileSync('git', ['remote', 'add', 'origin', upstream], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['push', '-u', 'origin', 'HEAD'], { cwd: repo, stdio: 'ignore' });
  return repo;
}

test('collectWorkspaceDiff lists every changed file beyond the old 60-file cap and labels ownership', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-diff-paging-'));
  try {
    const repo = initRepoWithUpstream(root);
    // 任务开始前就存在的脏文件：不得归属到本轮任务。
    writeFileSync(join(repo, 'preexisting.txt'), 'before task\n', 'utf8');

    const baseline = await captureGitBaseline(repo);
    assert.ok(baseline);

    // 本轮任务产生 70 个新文件，超过旧的 60 文件上限。
    for (let i = 0; i < 70; i += 1) {
      writeFileSync(join(repo, `task-${String(i).padStart(2, '0')}.txt`), `task ${i}\n`, 'utf8');
    }

    const all = await collectWorkspaceDiff(repo, undefined, { limit: 500, baseline });
    assert.equal(all.totalFiles, 71);
    assert.equal(all.files.length, 71);
    assert.equal(all.truncated, false);
    assert.equal(all.files.find(f => f.path === 'preexisting.txt')?.ownership, 'preexisting');
    assert.equal(all.files.find(f => f.path === 'task-00.txt')?.ownership, 'task');

    // 分页读取不丢文件。
    const page = await collectWorkspaceDiff(repo, undefined, { offset: 60, limit: 20, baseline });
    assert.equal(page.files.length, 11);
    assert.equal(page.offset, 60);
    assert.equal(page.totalFiles, 71);

    // 逐文件读取只返回目标文件。
    const single = await collectWorkspaceDiff(repo, undefined, { path: 'task-42.txt', baseline });
    assert.equal(single.files.length, 1);
    assert.equal(single.files[0]?.path, 'task-42.txt');

    // 缺少基线时一律标记为无法确认。
    const noBaseline = await collectWorkspaceDiff(repo, undefined, { limit: 500 });
    assert.ok(noBaseline.files.every(f => f.ownership === 'unknown'));

    // 全量枚举不受展示上限影响。
    const changed = await listChangedPaths(repo);
    assert.equal(changed.length, 71);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('watcher diff broadcasts carry the thread baseline so preexisting edits are not reported as task work', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-watcher-baseline-'));
  const monitor = new LiveWorkspaceMonitor();
  try {
    const repo = initRepoWithUpstream(root);
    // 任务开始前就脏的文件。
    writeFileSync(join(repo, 'preexisting.txt'), 'before task\n', 'utf8');
    const baseline = await captureGitBaseline(repo);
    assert.ok(baseline);

    const diffs: WorkspaceDiff[] = [];
    monitor.subscribe((event, payload) => {
      if (event === 'diff') diffs.push(payload as WorkspaceDiff);
    });

    // 带基线监听：任务前脏文件必须标为 preexisting，本轮新文件标为 task。
    monitor.watchWorkspace(repo, () => baseline);
    writeFileSync(join(repo, 'task-new.txt'), 'task work\n', 'utf8');

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !diffs.some(d => d.files.some(f => f.path === 'task-new.txt'))) {
      await new Promise(r => setTimeout(r, 40));
    }
    const withBaseline = diffs.find(d => d.files.some(f => f.path === 'task-new.txt'));
    assert.ok(withBaseline, 'watcher should broadcast a diff containing the new task file');
    assert.equal(withBaseline.files.find(f => f.path === 'preexisting.txt')?.ownership, 'preexisting');
    assert.equal(withBaseline.files.find(f => f.path === 'task-new.txt')?.ownership, 'task');

    // 无基线监听：不得把历史脏改动冒充成本轮交付，一律保守标为 preexisting。
    diffs.length = 0;
    monitor.watchWorkspace(repo, undefined);
    writeFileSync(join(repo, 'task-second.txt'), 'more work\n', 'utf8');

    const deadline2 = Date.now() + 5000;
    while (Date.now() < deadline2 && !diffs.some(d => d.files.some(f => f.path === 'task-second.txt'))) {
      await new Promise(r => setTimeout(r, 40));
    }
    const withoutBaseline = diffs.find(d => d.files.some(f => f.path === 'task-second.txt'));
    assert.ok(withoutBaseline, 'watcher should still broadcast without a baseline');
    assert.ok(
      withoutBaseline.files.every(f => f.ownership === 'preexisting'),
      'without a baseline every change must be treated as preexisting, never as task work',
    );
  } finally {
    monitor.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('two projects watched at once keep their own baselines and never report each other changes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-multi-project-'));
  const monitor = new LiveWorkspaceMonitor();
  try {
    // 两个独立仓库，各自有任务前就脏的文件，模拟两个项目并行开发。
    const repoA = initRepoWithUpstream(join(root, 'project-a'));
    const repoB = initRepoWithUpstream(join(root, 'project-b'));
    writeFileSync(join(repoA, 'a-preexisting.txt'), 'a before\n', 'utf8');
    writeFileSync(join(repoB, 'b-preexisting.txt'), 'b before\n', 'utf8');
    const baselineA = await captureGitBaseline(repoA);
    const baselineB = await captureGitBaseline(repoB);
    assert.ok(baselineA);
    assert.ok(baselineB);

    const diffs: WorkspaceDiff[] = [];
    monitor.subscribe((event, payload) => {
      if (event === 'diff') diffs.push(payload as WorkspaceDiff);
    });

    // 两个项目各自绑定自己的基线。
    monitor.watchWorkspace(repoA, () => baselineA);
    monitor.watchWorkspace(repoB, () => baselineB);

    writeFileSync(join(repoA, 'a-task.txt'), 'a task work\n', 'utf8');
    writeFileSync(join(repoB, 'b-task.txt'), 'b task work\n', 'utf8');

    const deadline = Date.now() + 8000;
    const hasA = () => diffs.some(d => d.files.some(f => f.path === 'a-task.txt'));
    const hasB = () => diffs.some(d => d.files.some(f => f.path === 'b-task.txt'));
    while (Date.now() < deadline && !(hasA() && hasB())) {
      await new Promise(r => setTimeout(r, 40));
    }

    const diffA = diffs.find(d => d.files.some(f => f.path === 'a-task.txt'));
    const diffB = diffs.find(d => d.files.some(f => f.path === 'b-task.txt'));
    assert.ok(diffA, 'project A should broadcast its own diff');
    assert.ok(diffB, 'project B should broadcast its own diff');

    // 每个项目的广播只能包含自己的文件，不得串入另一个项目。
    assert.ok(diffA.files.every(f => !f.path.startsWith('b-')), 'project A diff must not contain project B files');
    assert.ok(diffB.files.every(f => !f.path.startsWith('a-')), 'project B diff must not contain project A files');

    // 各自的归属判定必须基于各自的基线。
    assert.equal(diffA.files.find(f => f.path === 'a-preexisting.txt')?.ownership, 'preexisting');
    assert.equal(diffA.files.find(f => f.path === 'a-task.txt')?.ownership, 'task');
    assert.equal(diffB.files.find(f => f.path === 'b-preexisting.txt')?.ownership, 'preexisting');
    assert.equal(diffB.files.find(f => f.path === 'b-task.txt')?.ownership, 'task');

    // 停掉 A 的监听后，B 仍继续正常广播，互不影响。
    monitor.stopWatch(repoA);
    assert.deepEqual(monitor.listWatched(), [resolve(repoB)], 'only project B should remain watched');
    diffs.length = 0;
    writeFileSync(join(repoB, 'b-after-stop.txt'), 'b still watched\n', 'utf8');
    const deadline2 = Date.now() + 5000;
    while (Date.now() < deadline2 && !diffs.some(d => d.files.some(f => f.path === 'b-after-stop.txt'))) {
      await new Promise(r => setTimeout(r, 40));
    }
    const afterStop = diffs.find(d => d.files.some(f => f.path === 'b-after-stop.txt'));
    assert.ok(afterStop, 'stopping project A must not stop project B watching');
    assert.equal(afterStop.files.find(f => f.path === 'b-after-stop.txt')?.ownership, 'task');
  } finally {
    monitor.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('commitAndPush only commits reviewed task changes and refuses unsafe deliveries', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-commit-guard-'));
  try {
    const repo = initRepoWithUpstream(root);
    writeFileSync(join(repo, 'preexisting.txt'), 'before task\n', 'utf8');
    const baseline = await captureGitBaseline(repo);
    assert.ok(baseline);

    writeFileSync(join(repo, 'task-a.txt'), 'a\n', 'utf8');
    writeFileSync(join(repo, 'task-b.txt'), 'b\n', 'utf8');
    const reviewed = ['task-a.txt', 'task-b.txt'];
    const reviewedHashes = hashPaths(repo, reviewed);

    // 缺少基线：拒绝提交。
    await assert.rejects(
      () => commitAndPush(repo, 'no baseline', undefined, { allowPaths: reviewed }),
      /基线/u,
    );

    // 验收后内容被改动：拒绝提交并指出漂移文件。
    writeFileSync(join(repo, 'task-b.txt'), 'b changed after review\n', 'utf8');
    await assert.rejects(
      () => commitAndPush(repo, 'drifted', undefined, { baseline, allowPaths: reviewed, reviewedHashes }),
      /task-b\.txt/u,
    );
    writeFileSync(join(repo, 'task-b.txt'), 'b\n', 'utf8');

    // 任务期间新出现的暂存改动：拒绝提交。
    writeFileSync(join(repo, 'sneaky.txt'), 'sneaky\n', 'utf8');
    execFileSync('git', ['add', 'sneaky.txt'], { cwd: repo, stdio: 'ignore' });
    await assert.rejects(
      () => commitAndPush(repo, 'staged intruder', undefined, { baseline, allowPaths: reviewed, reviewedHashes }),
      /暂存/u,
    );
    execFileSync('git', ['reset'], { cwd: repo, stdio: 'ignore' });

    // 正常交付：只提交白名单内的任务改动，任务前脏文件保持未提交。
    const result = await commitAndPush(repo, 'task delivery', undefined, {
      baseline,
      allowPaths: reviewed,
      reviewedHashes,
    });
    assert.deepEqual([...result.committedPaths].sort(), ['task-a.txt', 'task-b.txt']);
    const committed = execFileSync('git', ['show', '--name-only', '--pretty=format:', 'HEAD'], { cwd: repo, encoding: 'utf8' })
      .split('\n').map(s => s.trim()).filter(Boolean).sort();
    assert.deepEqual(committed, ['task-a.txt', 'task-b.txt']);
    const status = execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' });
    assert.match(status, /preexisting\.txt/u);
    assert.match(status, /sneaky\.txt/u);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('StudioService major mode requires both Antigravity and Codex acceptance', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-major-'));
  const monitor = new LiveWorkspaceMonitor();
  try {
    const repo = initTempGitRepo(root);
    const config = resolveStudioConfig({ projectsRoot: root, studioDataDir: join(root, '.studio') });

    const runners: PipelineRunners = {
      async runCodex(req) {
        if (req.role === 'plan') return 'Plan';
        return 'Codex 发现边界隐患。\nDECISION: REWORK';
      },
      async runDeepSeek() {
        return { finalResponse: '已实现', finishReason: 'stop' };
      },
      async runAntigravity() {
        return '初验通过。\nDECISION: PASS';
      },
      async dispose() {},
    };

    const studio = new StudioService(config, runners, monitor);
    const t = studio.createThread({ cwd: repo, mode: 'major', autoAdvance: false });
    studio.sendMessage(t.id, { text: '重大变更重构' });

    const settled = await waitForThreadSettled(studio, t.id);
    assert.equal(settled.status, 'needs_rework');
    assert.equal(settled.stages.find(s => s.id === 'antigravity_review')?.decision, 'PASS');
    assert.equal(settled.stages.find(s => s.id === 'codex_review')?.decision, 'REWORK');
  } finally {
    monitor.dispose();
    await new Promise(r => setTimeout(r, 60));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('StudioService suspends major-mode codex_review on an ambiguous verdict instead of treating it as rework', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-major-unknown-'));
  const monitor = new LiveWorkspaceMonitor();
  try {
    const repo = initTempGitRepo(root);
    const config = resolveStudioConfig({ projectsRoot: root, studioDataDir: join(root, '.studio') });

    let dsCalls = 0;
    let codexReviewCalls = 0;
    const runners: PipelineRunners = {
      async runCodex(req) {
        if (req.role === 'plan') return 'Plan';
        codexReviewCalls += 1;
        // 复核正文里出现判定示例，但末行没有明确结论 → 必须挂起，不得当作返工。
        return '复核时参考了格式示例 DECISION: REWORK\n但证据不足，暂不给出结论。';
      },
      async runDeepSeek() {
        dsCalls += 1;
        return { finalResponse: '已实现', finishReason: 'stop' };
      },
      async runAntigravity() {
        return '初验通过。\nDECISION: PASS';
      },
      async dispose() {},
    };

    const studio = new StudioService(config, runners, monitor);
    const t = studio.createThread({ cwd: repo, mode: 'major', autoAdvance: false });
    studio.sendMessage(t.id, { text: '重大变更重构' });

    const settled = await waitForThreadSettled(studio, t.id);
    assert.equal(settled.status, 'waiting_human');
    assert.equal(settled.interruptKind, 'review_unknown');
    assert.equal(settled.currentStage, 'codex_review');
    assert.equal(settled.reviewDecision, null);
    // 阶段上记录的是解析结果 UNKNOWN（明确表示“无结论”），而不是 PASS/REWORK。
    assert.equal(settled.stages.find(s => s.id === 'codex_review')?.decision, 'UNKNOWN');
    assert.equal(dsCalls, 1, '复核无结论不得触发 DeepSeek 返工');
    assert.equal(codexReviewCalls, 1);

    // 人工恢复：只重跑验收，不重跑开发。
    const dsBeforeResume = dsCalls;
    studio.resumeThread(t.id);
    const recovered = await waitForThreadSettled(studio, t.id);
    assert.equal(dsCalls, dsBeforeResume, '恢复验收不得重跑开发');
    assert.equal(recovered.stages.find(s => s.id === 'deepseek_dev')?.status, 'skipped');
  } finally {
    monitor.dispose();
    await new Promise(r => setTimeout(r, 60));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('StudioService resumes a persisted restart-interrupted plan stage by rerunning planning', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-restart-plan-'));
  const monitor = new LiveWorkspaceMonitor();
  try {
    const repo = initTempGitRepo(root);
    const config = resolveStudioConfig({ projectsRoot: root, studioDataDir: join(root, '.studio') });

    const planPrompts: string[] = [];
    let dsCalls = 0;
    const runners: PipelineRunners = {
      async runCodex(req) {
        if (req.role === 'plan') planPrompts.push(req.prompt ?? '');
        return '## 1. 读取\n已读取\n## 2. 计划\n实现\n## 3. 验收\n通过';
      },
      async runDeepSeek() {
        dsCalls += 1;
        return { finalResponse: '已完成修改', finishReason: 'stop', truncated: false, stepsUsed: 3 };
      },
      async runAntigravity() {
        return '核对全部改动无误\nDECISION: PASS';
      },
      async dispose() {},
    };

    const studio = new StudioService(config, runners, monitor);
    const t = studio.createThread({ cwd: repo, mode: 'pipeline' });
    studio.sendMessage(t.id, { text: '规划阶段中断恢复' });
    const done = await waitForThreadSettled(studio, t.id);
    assert.equal(done.status, 'completed');

    // 真实落盘：把线程改写成“规划阶段仍在运行”，再由新实例 load() 触发重启中断处理。
    const threadsFile = join(config.studioDataDir, 'threads.json');
    const persisted = JSON.parse(readFileSync(threadsFile, 'utf8')) as Array<Record<string, unknown>>;
    const row = persisted.find(item => item.id === t.id);
    assert.ok(row, '线程必须已落盘');
    row.status = 'running';
    row.reviewDecision = null;
    row.interruptKind = null;
    row.currentStage = null;
    row.stages = (row.stages as Array<Record<string, unknown>>).map(st => ({
      ...st,
      status: st.id === 'codex_plan' ? 'running' : 'pending',
      decision: null,
    }));
    writeFileSync(threadsFile, JSON.stringify(persisted, null, 2), 'utf8');

    const restarted = new StudioService(config, runners, monitor);
    const loaded = restarted.getThread(t.id);
    assert.equal(loaded.status, 'cancelled');
    assert.equal(loaded.interruptKind, 'cancelled');
    assert.equal(loaded.currentStage, 'codex_plan');

    const plansBefore = planPrompts.length;
    const dsBefore = dsCalls;
    restarted.resumeThread(t.id);
    const recovered = await waitForThreadSettled(restarted, t.id);
    assert.equal(recovered.status, 'completed');
    assert.equal(planPrompts.length, plansBefore + 1, '规划阶段中断必须重新执行规划');
    assert.equal(recovered.stages.find(s => s.id === 'codex_plan')?.status, 'completed');
    assert.equal(dsCalls, dsBefore + 1, '重新规划后仍需继续开发');
  } finally {
    monitor.dispose();
    await new Promise(r => setTimeout(r, 60));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('HTTP handler serves bootstrap, chat turn, diff, and SSE events', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-http-'));
  try {
    const repo = initTempGitRepo(root);
    const config = resolveStudioConfig({ jwsRoot: repo, projectsRoot: root, studioDataDir: join(root, '.studio') });
    const monitor = new LiveWorkspaceMonitor();
    const runners: PipelineRunners = {
      async runCodex() { return 'unused'; },
      async runAntigravity() { return 'unused'; },
      async runDeepSeek(req) {
        req.onEvent?.({ kind: 'delta', text: '你好！已检查工作区。' });
        return { finalResponse: '你好！已检查工作区。', finishReason: 'stop' };
      },
      async dispose() {},
    };
    const studio = new StudioService(config, runners, monitor);
    const api = createStudioApiHandler({ config, studio, monitor, devMode: true });

    const srv = createServer((req, res) => { void api(req, res); });
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;
    const origin = `http://127.0.0.1:${port}`;

    try {
      const bootRes = await fetch(`${origin}/api/studio/bootstrap`);
      assert.equal(bootRes.status, 200);
      const boot = await bootRes.json() as { devMode: boolean; projects: unknown[] };
      assert.equal(boot.devMode, true);
      assert.equal(boot.projects.length, 1);

      const createRes = await fetch(`${origin}/api/studio/threads`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd: repo, mode: 'chat' }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json() as { id: string };

      const sendRes = await fetch(`${origin}/api/studio/threads/${created.id}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '汇报工作区状态', mode: 'chat' }),
      });
      assert.equal(sendRes.status, 202);

      const settled = await waitForThreadSettled(studio, created.id);
      assert.equal(settled.status, 'completed');
      assert.match(settled.messages.at(-1)?.text ?? '', /已检查工作区/);
      assert.equal(readFileSync(join(root, '.studio', 'threads.json'), 'utf8').includes('已检查工作区'), true);

      const sumRes = await fetch(`${origin}/api/studio/threads/${created.id}/summarize`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ force: true }),
      });
      assert.equal(sumRes.status, 200);
      const summarized = await sumRes.json() as { contextSummary?: { text: string; messageCount: number } | null };
      assert.ok(summarized.contextSummary?.text);
      assert.equal(summarized.contextSummary?.messageCount, 2);
    } finally {
      monitor.dispose();
      srv.closeAllConnections();
      srv.close();
    }
  } finally {
    await new Promise(r => setTimeout(r, 60));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('legacy vault helpers read brain.sqlite and session digests safely', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-legacy-'));
  try {
    const empty = getLegacyOverview(root);
    assert.equal(empty.available, false);
    assert.equal(empty.counts.notes, 0);

    mkdirSync(join(root, 'storages'), { recursive: true });
    const db = new DatabaseSync(join(root, 'storages', 'brain.sqlite'));
    db.exec('CREATE TABLE u_brain_notes (key TEXT PRIMARY KEY, value TEXT);');
    db.exec('CREATE TABLE u_brain_todos (key TEXT PRIMARY KEY, value TEXT);');
    db.exec('CREATE TABLE u_brain_projects (key TEXT PRIMARY KEY, value TEXT);');
    db.exec('CREATE TABLE u_brain_spaces (key TEXT PRIMARY KEY, value TEXT);');
    db.exec('CREATE TABLE u_brain_agents (key TEXT PRIMARY KEY, value TEXT);');
    db.prepare('INSERT INTO u_brain_projects VALUES (?, ?)').run('p1', JSON.stringify({ id: 'p1', name: '币圈研究项目', workspacePath: 'D:\\app\\Jws', updatedAt: 10 }));
    db.prepare('INSERT INTO u_brain_notes VALUES (?, ?)').run('n1', JSON.stringify({ id: 'n1', title: 'BTC 策略记录', content: '测试正文', tags: ['crypto'], projectId: 'p1', createdAt: 1, updatedAt: 20 }));
    db.prepare('INSERT INTO u_brain_todos VALUES (?, ?)').run('t1', JSON.stringify({ id: 't1', text: '核对 24h 预测', done: false, projectId: 'p1', createdAt: 5 }));
    db.close();

    mkdirSync(join(root, 'session-digests', 'md', '2026-11-29'), { recursive: true });
    writeFileSync(join(root, 'session-digests', 'md', '2026-11-29', 'demo-sess.md'), '# 会话摘要\n内容', 'utf8');
    writeFileSync(join(root, 'session-digests', 'index.jsonl'), JSON.stringify({
      id: 'session-demo-1',
      title: '历史工作台排查',
      cwd: 'D:\\app\\Jws',
      start: 100,
      date: '2026-11-29',
      md: 'C:\\old\\.archived\\session-digests\\md\\2026-11-29\\demo-sess.md',
      tags: ['Jws'],
    }) + '\n', 'utf8');

    const ov = getLegacyOverview(root);
    assert.equal(ov.available, true);
    assert.equal(ov.counts.notes, 1);
    assert.equal(ov.counts.openTodos, 1);
    assert.equal(ov.counts.sessions, 1);

    const notes = listLegacyNotes(root, { q: 'BTC' });
    assert.equal(notes.total, 1);
    assert.equal(notes.notes[0]?.title, 'BTC 策略记录');

    const todos = listLegacyTodos(root, { done: 'false' });
    assert.equal(todos.total, 1);

    const sessions = listLegacySessions(root, { q: '排查' });
    assert.equal(sessions.total, 1);
    const detail = readLegacySessionDigest(root, 'session-demo-1');
    assert.match(detail?.content ?? '', /会话摘要/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('StudioService manages project-to-session trees, parent context inheritance, and cascade delete', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-tree-'));
  const monitor = new LiveWorkspaceMonitor();
  try {
    const repo = initTempGitRepo(root);
    const config = resolveStudioConfig({ jwsRoot: repo, projectsRoot: root, studioDataDir: join(root, '.studio') });
    let capturedPrompt = '';
    const runners: PipelineRunners = {
      async runCodex() { return 'unused'; },
      async runAntigravity() { return 'unused'; },
      async runDeepSeek(req) {
        capturedPrompt = req.prompt;
        return { finalResponse: '已基于父会话记录给出方案。', finishReason: 'stop' };
      },
      async dispose() {},
    };
    const studio = new StudioService(config, runners, monitor);

    const proj = studio.createStudioProject({ name: '产品原型大任务', cwd: repo, previewUrl: 'http://127.0.0.1:5173' });
    const rootSess = studio.createThread({ projectId: proj.id, title: '总体架构讨论' });
    assert.equal(rootSess.mode, 'chat');
    assert.equal(rootSess.projectId, proj.id);
    assert.equal(rootSess.parentId, null);

    studio.sendMessage(rootSess.id, { text: '先确定三联栏交互方案', mode: 'chat' });
    await waitForThreadSettled(studio, rootSess.id);

    const childSess = studio.createThread({ parentId: rootSess.id, title: '右侧产品演示子方案' });
    assert.equal(childSess.projectId, proj.id);
    assert.equal(childSess.parentId, rootSess.id);
    assert.equal(childSess.mode, 'chat');

    studio.sendMessage(childSess.id, { text: '细化产品演示栏能力', mode: 'chat' });
    await waitForThreadSettled(studio, childSess.id);
    assert.match(capturedPrompt, /总体架构讨论/);
    assert.match(capturedPrompt, /先确定三联栏交互方案/);

    const reloaded = new StudioService(config, runners, monitor);
    assert.equal(reloaded.listStudioProjects().length, 1);
    assert.equal(reloaded.getThread(childSess.id).parentId, rootSess.id);

    reloaded.deleteThread(rootSess.id);
    assert.equal(reloaded.listThreads().length, 0);

    reloaded.deleteStudioProject(proj.id);
    assert.equal(reloaded.listStudioProjects().length, 0);
  } finally {
    monitor.dispose();
    await new Promise(r => setTimeout(r, 60));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('StudioService summarizes full parent conversation before child runs and caches across siblings', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-summary-'));
  const monitor = new LiveWorkspaceMonitor();
  try {
    const repo = initTempGitRepo(root);
    const config = resolveStudioConfig({ jwsRoot: repo, projectsRoot: root, studioDataDir: join(root, '.studio') });
    let summarizeCalls = 0;
    const childPrompts: string[] = [];
    const runners: PipelineRunners = {
      async runCodex() { return 'unused'; },
      async runAntigravity() { return 'unused'; },
      async runDeepSeek(req) {
        if (req.disableTools && req.prompt.includes('【母对话完整记录】')) {
          summarizeCalls += 1;
          assert.match(req.prompt, /约束A-零外网CDN/);
          assert.match(req.prompt, /阶段二补充要求/);
          return {
            finalResponse: `母对话摘要第${summarizeCalls}版：必须遵守约束A-零外网CDN，并完成三联栏演示。`,
            finishReason: 'stop',
          };
        }
        if (req.prompt.includes('【用户输入】')) {
          childPrompts.push(req.prompt);
        }
        return { finalResponse: '已基于母对话总结继续推进。', finishReason: 'stop' };
      },
      async dispose() {},
    };

    const studio = new StudioService(config, runners, monitor);
    const parent = studio.createThread({ cwd: repo, title: '总需求母对话', mode: 'chat' });

    studio.sendMessage(parent.id, { text: '首轮核心目标：遵守 约束A-零外网CDN', mode: 'chat' });
    await waitForThreadSettled(studio, parent.id);
    studio.sendMessage(parent.id, { text: '阶段二补充要求：保持三联栏响应式设计', mode: 'chat' });
    await waitForThreadSettled(studio, parent.id);
    studio.sendMessage(parent.id, { text: '阶段三定稿：先输出测试与演示骨架', mode: 'chat' });
    await waitForThreadSettled(studio, parent.id);

    const child1 = studio.createThread({ parentId: parent.id, title: '前端演示子会话' });
    studio.sendMessage(child1.id, { text: '落实前端展示页面', mode: 'chat' });
    await waitForThreadSettled(studio, child1.id);

    assert.equal(summarizeCalls, 1);
    const latestPrompt = childPrompts.at(-1) ?? '';
    assert.match(latestPrompt, /【母对话「总需求母对话」内容总结（基于 6 条记录）】/);
    assert.match(latestPrompt, /母对话摘要第1版：必须遵守约束A-零外网CDN/);

    const cachedSummary = studio.getThread(parent.id).contextSummary;
    assert.ok(cachedSummary);
    assert.equal(cachedSummary.messageCount, 6);

    // Sibling thread reuses cached summary without re-summarizing parent
    const sibling = studio.createThread({ parentId: parent.id, title: '后端校验子会话' });
    studio.sendMessage(sibling.id, { text: '补充参数校验', mode: 'chat' });
    await waitForThreadSettled(studio, sibling.id);
    assert.equal(summarizeCalls, 1);

    // Reload preserves cached summary, and adding a new parent turn invalidates stale summary
    const reloaded = new StudioService(config, runners, monitor);
    assert.equal(reloaded.getThread(parent.id).contextSummary?.messageCount, 6);

    reloaded.sendMessage(parent.id, { text: '阶段四补充：导出离线报告', mode: 'chat' });
    await waitForThreadSettled(reloaded, parent.id);
    reloaded.sendMessage(sibling.id, { text: '同步支持离线报告导出', mode: 'chat' });
    await waitForThreadSettled(reloaded, sibling.id);
    assert.equal(summarizeCalls, 2);
    assert.equal(reloaded.getThread(parent.id).contextSummary?.messageCount, 8);
  } finally {
    monitor.dispose();
    await new Promise(r => setTimeout(r, 60));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('workspace-assets enforces path confinement, protects secrets, scans docs/demos, and serves /preview safely', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-assets-'));
  try {
    const repo = initTempGitRepo(root);
    mkdirSync(join(repo, 'docs'), { recursive: true });
    mkdirSync(join(repo, 'demo'), { recursive: true });
    writeFileSync(join(repo, 'README.md'), '# 项目说明\n欢迎使用工作台', 'utf8');
    writeFileSync(join(repo, 'docs', 'design.md'), '## 架构设计', 'utf8');
    writeFileSync(join(repo, 'demo', 'index.html'), '<!doctype html><h1>Product Demo</h1>', 'utf8');
    writeFileSync(join(repo, '.env'), 'SECRET=top-secret', 'utf8');

    const rootEntries = listWorkspaceEntries(repo, '');
    assert.ok(rootEntries.entries.some(e => e.name === 'README.md'));
    assert.equal(rootEntries.entries.some(e => e.name === '.env'), false);

    assert.throws(() => readWorkspaceFile(repo, '.env'), /受保护/);
    assert.throws(() => readWorkspaceFile(repo, '../outside.txt'), /越界/);

    const doc = readWorkspaceFile(repo, 'docs/design.md');
    assert.match(doc.content, /架构设计/);

    const catalog = scanWorkspaceCatalog(repo);
    assert.ok(catalog.docs.some(d => d.path === 'README.md'));
    assert.ok(catalog.docs.some(d => d.path === 'docs/design.md'));
    assert.ok(catalog.demos.some(d => d.path === 'demo/index.html' && d.kind === 'html'));

    const preview = resolvePreviewFile(repo, 'demo/index.html');
    assert.equal(preview.mimeType, 'text/html; charset=utf-8');
    assert.throws(() => resolvePreviewFile(repo, 'README.md'), /不支持预览/);

    const monitor = new LiveWorkspaceMonitor();
    const config = resolveStudioConfig({ jwsRoot: repo, projectsRoot: root, studioDataDir: join(root, '.studio') });
    const studio = new StudioService(config, {
      async runCodex() { return ''; },
      async runAntigravity() { return ''; },
      async runDeepSeek() { return { finalResponse: 'ok', finishReason: 'stop' }; },
      async dispose() {},
    }, monitor);
    const previewToken = 'preview-secret-123';
    const api = createStudioApiHandler({ config, studio, monitor, devMode: false, previewToken });
    const srv = createServer((req, res) => { void api(req, res); });
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
    const origin = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

    try {
      const catRes = await fetch(`${origin}/api/studio/catalog?cwd=${encodeURIComponent(repo)}`);
      assert.equal(catRes.status, 200);
      const catBody = await catRes.json() as { docs: unknown[]; demos: unknown[] };
      assert.equal(catBody.docs.length, 2);
      assert.equal(catBody.demos.length, 1);

      const cwdB64 = Buffer.from(repo, 'utf8').toString('base64url');
      const okPreview = await fetch(`${origin}/preview/${previewToken}/${cwdB64}/demo/index.html`);
      assert.equal(okPreview.status, 200);
      assert.match(await okPreview.text(), /Product Demo/);

      const badTokenPreview = await fetch(`${origin}/preview/wrong-token/${cwdB64}/demo/index.html`);
      assert.equal(badTokenPreview.status, 401);

      const secretPreview = await fetch(`${origin}/preview/${previewToken}/${cwdB64}/.env`);
      assert.equal(secretPreview.status, 404);
    } finally {
      monitor.dispose();
      srv.closeAllConnections();
      srv.close();
    }
  } finally {
    await new Promise(r => setTimeout(r, 60));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('createWorkspaceDirectory creates empty directories safely and rejects path escapes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-empty-proj-'));
  try {
    const dir = createWorkspaceDirectory(root, 'live-calc-demo');
    assert.equal(existsSync(dir), true);
    assert.throws(() => createWorkspaceDirectory(root, '../escape'), /不合法/);
    assert.throws(() => createWorkspaceDirectory(root, 'a/b'), /不合法/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('runStandaloneDeepSeekAgent parses SSE streams with chunked tool calls and emits path telemetry', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-sse-agent-'));
  let turn = 0;
  const events: Array<{ kind: string; path?: string; text: string }> = [];
  const srv = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    turn++;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    if (turn === 1) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc1', type: 'function', function: { name: 'write_file', arguments: '{"path":"index.ht' } }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ finish_reason: 'tool_calls', delta: { tool_calls: [{ index: 0, function: { arguments: 'ml","content":"<h1>Live Demo</h1>"}' } }] } }] })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '已流式生成 ' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ finish_reason: 'stop', delta: { content: 'index.html！' } }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;

  try {
    const out = await runStandaloneDeepSeekAgent({
      cwd: root,
      prompt: '生成 index.html',
      apiKey: 'test-key',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'deepseek-flash',
      timeoutMs: 10_000,
      onEvent: ev => events.push({ kind: ev.kind, path: ev.path, text: ev.text }),
    });
    assert.equal(out.finalResponse, '已流式生成 index.html！');
    assert.equal(readFileSync(join(root, 'index.html'), 'utf8'), '<h1>Live Demo</h1>');
    assert.ok(events.some(e => e.kind === 'tool_done' && e.path === 'index.html'));
    assert.ok(events.some(e => e.kind === 'delta' && e.text.includes('流式生成')));
  } finally {
    srv.closeAllConnections();
    srv.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('StudioService autopilot creates empty project, decomposes tree of child sessions, and emits workspace_file events', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-autopilot-'));
  const monitor = new LiveWorkspaceMonitor();
  const fileEvents: Array<{ path: string; action: string }> = [];
  const unsub = monitor.subscribe((evName, payload) => {
    if (evName === 'workspace_file') {
      const p = payload as { path: string; action: string };
      fileEvents.push(p);
    }
  });
  try {
    const config = resolveStudioConfig({ jwsRoot: root, projectsRoot: root, studioDataDir: join(root, '.studio') });
    let stepCall = 0;
    const runners: PipelineRunners = {
      async runCodex() { return ''; },
      async runAntigravity() { return ''; },
      async runDeepSeek(req) {
        if (req.disableTools) {
          return {
            finalResponse: JSON.stringify({
              overview: '分 2 步从零生成可演示计算器',
              tasks: [
                { title: '1. 生成设计文档与骨架页面', goal: '写 README.md 与初始 index.html' },
                { title: '2. 完善交互界面', goal: '升级 index.html 为完整交互版' },
              ],
            }),
            finishReason: 'stop',
          };
        }
        stepCall++;
        if (stepCall === 1) {
          req.onEvent?.({ kind: 'tool_start', name: 'write_file', path: 'README.md', action: 'write', text: '写 README.md' });
          writeFileSync(join(req.cwd, 'README.md'), '# 直播项目\n自动构建测试', 'utf8');
          req.onEvent?.({ kind: 'tool_done', name: 'write_file', path: 'README.md', action: 'write', text: '完成 README.md' });
          return { finalResponse: '已写 README.md', finishReason: 'stop' };
        }
        req.onEvent?.({ kind: 'tool_start', name: 'write_file', path: 'index.html', action: 'write', text: '写 index.html' });
        writeFileSync(join(req.cwd, 'index.html'), '<!doctype html><h1>Live Calc Ready</h1>', 'utf8');
        req.onEvent?.({ kind: 'tool_done', name: 'write_file', path: 'index.html', action: 'write', text: '完成 index.html' });
        return { finalResponse: '已完成交互产品 index.html', finishReason: 'stop' };
      },
      async dispose() {},
    };

    const studio = new StudioService(config, runners, monitor);
    const project = studio.createStudioProject({ name: '直播计算器', folderName: 'live-calc', createEmptyDir: true });
    assert.equal(existsSync(project.cwd), true);

    const commander = studio.createThread({ projectId: project.id, mode: 'autopilot', title: '总控直播任务' });
    studio.sendMessage(commander.id, { text: '做一个可交互的计算器演示页面', mode: 'autopilot' });

    const settled = await waitForThreadSettled(studio, commander.id);
    assert.equal(settled.status, 'completed');
    assert.equal(settled.stages.length, 3);
    assert.ok(settled.stages.every(s => s.status === 'completed'));

    const allThreads = studio.listThreads();
    const children = allThreads.filter(t => t.parentId === commander.id);
    assert.equal(children.length, 2);
    assert.ok(children.every(c => c.status === 'completed'));
    assert.ok(fileEvents.some(e => e.path === 'README.md' && e.action === 'write'));
    assert.ok(fileEvents.some(e => e.path === 'index.html' && e.action === 'write'));
  } finally {
    unsub();
    monitor.dispose();
    await new Promise(r => setTimeout(r, 60));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('StudioService auto-advances REWORK rounds automatically until PASS', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-auto-advance-'));
  const monitor = new LiveWorkspaceMonitor();
  try {
    const repo = initTempGitRepo(root);
    const config = resolveStudioConfig({ projectsRoot: root, hubDataDir: join(root, 'hub-data'), studioDataDir: join(root, '.studio') });
    let agyRound = 0;
    const runners: PipelineRunners = {
      async runCodex() { return '## 1. 现状\nOK\n## 2. 计划\n修改 app.ts'; },
      async runDeepSeek() {
        writeFileSync(join(repo, 'app.ts'), `export const round = ${agyRound + 1};\n`, 'utf8');
        return { finalResponse: `完成第 ${agyRound + 1} 轮修改`, finishReason: 'stop' };
      },
      async runAntigravity() {
        agyRound++;
        if (agyRound < 3) return `第 ${agyRound} 轮仍缺少字段 f${agyRound}。\nDECISION: REWORK`;
        return '所有字段完整，验收通过。\nDECISION: PASS';
      },
      async dispose() {},
    };

    const studio = new StudioService(config, runners, monitor);
    const thread = studio.createThread({ cwd: repo, mode: 'pipeline', title: '自动推进闭环测试' });
    studio.sendMessage(thread.id, { text: '自动推进直到验收通过' });

    const settled = await waitForThreadSettled(studio, thread.id);
    assert.equal(settled.status, 'completed');
    assert.equal(settled.reviewDecision, 'PASS');
    assert.equal(settled.round, 3);
    assert.equal(agyRound, 3);
  } finally {
    monitor.dispose();
    await new Promise(r => setTimeout(r, 60));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('StudioService pauses with waiting_human on stagnant REWORK and resumes via resumeThread', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-stagnant-'));
  const monitor = new LiveWorkspaceMonitor();
  try {
    const repo = initTempGitRepo(root);
    const config = resolveStudioConfig({ projectsRoot: root, hubDataDir: join(root, 'hub-data'), studioDataDir: join(root, '.studio') });
    let allowPass = false;
    const runners: PipelineRunners = {
      async runCodex() { return 'Plan'; },
      async runDeepSeek() { return { finalResponse: '已尝试修复', finishReason: 'stop' }; },
      async runAntigravity() {
        if (allowPass) return '人工介入后已修复。\nDECISION: PASS';
        return '仍然缺少关键导出。\nDECISION: REWORK';
      },
      async dispose() {},
    };

    const studio = new StudioService(config, runners, monitor);
    const thread = studio.createThread({
      cwd: repo,
      mode: 'pipeline',
      autoAdvance: { enabled: true, maxAutoRounds: 5, maxStagnantRounds: 2 },
    });
    studio.sendMessage(thread.id, { text: '验证停滞保护' });

    const paused = await waitForThreadSettled(studio, thread.id);
    assert.equal(paused.status, 'waiting_human');
    assert.match(paused.pauseReason ?? '', /停滞保护/);
    assert.equal(paused.round, 2);

    allowPass = true;
    studio.resumeThread(thread.id, '补充导出后重试');
    const done = await waitForThreadSettled(studio, thread.id);
    assert.equal(done.status, 'completed');
    assert.equal(done.reviewDecision, 'PASS');
  } finally {
    monitor.dispose();
    await new Promise(r => setTimeout(r, 60));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('TrafficGuard tracks usage, halts pipeline on budget exhaustion, and resumes after budget update', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-traffic-'));
  const monitor = new LiveWorkspaceMonitor();
  try {
    const repo = initTempGitRepo(root);
    const hubDataDir = join(root, 'hub-data');
    const config = resolveStudioConfig({ projectsRoot: root, hubDataDir, studioDataDir: join(root, '.studio') });
    const traffic = new TrafficGuard(hubDataDir, { budget: { dailyTokenLimit: 1000, threadTokenLimit: 1000 } });

    const runners: PipelineRunners = {
      async runCodex(req) {
        return await traffic.wrap(
          { provider: 'codex', model: 'codex-cli', threadId: req.threadId, promptText: 'x'.repeat(5000) },
          async () => 'Plan generated',
        );
      },
      async runDeepSeek(req) {
        return await traffic.wrap(
          { provider: 'deepseek', model: 'deepseek-flash', threadId: req.threadId, promptText: 'dev' },
          async () => ({ finalResponse: 'Done', finishReason: 'stop' }),
        );
      },
      async runAntigravity(req) {
        return await traffic.wrap(
          { provider: 'antigravity', model: 'antigravity-cli', threadId: req.threadId, promptText: 'review' },
          async () => 'OK\nDECISION: PASS',
        );
      },
      async dispose() {},
    };

    const studio = new StudioService(config, runners, monitor, traffic);
    const thread = studio.createThread({ cwd: repo, mode: 'pipeline' });
    studio.sendMessage(thread.id, { text: '测试预算熔断' });

    const paused = await waitForThreadSettled(studio, thread.id);
    assert.equal(paused.status, 'waiting_human');
    assert.match(paused.pauseReason ?? '', /预算已耗尽/);
    assert.equal(studio.getTrafficSummary().budgetExceeded, true);
    assert.ok(studio.getTrafficSummary().todayTokens >= 1000);

    studio.updateTrafficBudget({ dailyTokenLimit: 100_000, threadTokenLimit: 100_000 });
    assert.equal(studio.getTrafficSummary().budgetExceeded, false);
    studio.resumeThread(thread.id, '已提额放行');
    const completed = await waitForThreadSettled(studio, thread.id);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.reviewDecision, 'PASS');
  } finally {
    monitor.dispose();
    await new Promise(r => setTimeout(r, 60));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('runStandaloneDeepSeekAgent summarizes cleanly when maxSteps is reached', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-ds-maxsteps-'));
  let turn = 0;
  let lastReqHasTools = true;
  const srv = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { tools?: unknown[] };
    turn++;
    lastReqHasTools = Array.isArray(payload.tools) && payload.tools.length > 0;
    if (turn <= 2) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            content: '',
            tool_calls: [
              { id: `c${turn}`, type: 'function', function: { name: 'list_dir', arguments: JSON.stringify({ path: '.' }) } },
            ],
          },
        }],
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { content: '阶段汇总：已完成目录扫描，待继续核对细节。' } }],
    }));
  });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;

  try {
    const result = await runStandaloneDeepSeekAgent({
      cwd: root,
      prompt: '检查目录',
      apiKey: 'sk-test-123',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'deepseek-chat',
      timeoutMs: 10_000,
      maxSteps: 2,
      maxContinuations: 0,
    });
    assert.equal(turn, 3);
    assert.equal(lastReqHasTools, false);
    assert.equal(result.truncated, true);
    assert.match(result.finalResponse, /阶段汇总：已完成目录扫描/);
  } finally {
    srv.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('StudioService carries prior goal, plan and interrupt reason into the next round and never passes on an ambiguous verdict', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-studio-resume-ctx-'));
  const repo = initTempGitRepo(root);
  const config = resolveStudioConfig({
    jwsRoot: root,
    projectsRoot: root,
    studioDataDir: join(root, 'studio-data'),
    hubDataDir: join(root, 'hub-data'),
    hubConfigPath: join(root, 'hub-config.json'),
  });
  const monitor = new LiveWorkspaceMonitor();

  const codexPrompts: string[] = [];
  let dsCalls = 0;
  let agyCalls = 0;
  const runners: PipelineRunners = {
    async runCodex(input) {
      codexPrompts.push(input.prompt ?? '');
      return '## 1. 读取\n已读取\n## 2. 计划\n实现\n## 3. 验收\n通过';
    },
    async runDeepSeek() {
      dsCalls += 1;
      // 第一次：工具步数耗尽（截断），两次自动续接后仍截断 → 必须挂起，不得标记完成。
      if (dsCalls <= 3) {
        return { finalResponse: '阶段进展：改了一半', finishReason: 'length', truncated: true, stepsUsed: 36 };
      }
      return { finalResponse: '续接完成：已运行测试并通过', finishReason: 'stop', truncated: false, stepsUsed: 4 };
    },
    async runAntigravity() {
      agyCalls += 1;
      // 第一次验收：正文里出现判定示例，但末行没有明确结论 → 必须挂起，不得 PASS。
      if (agyCalls === 1) {
        return '核对过程中参考了格式示例 DECISION: PASS\n但仍有 2 个文件未核对，暂不给出结论。';
      }
      return '核对全部改动无误\nDECISION: PASS';
    },
    async dispose() {},
  };

  try {
    const studio = new StudioService(config, runners, monitor);
    const thread = studio.createThread({ cwd: repo, mode: 'pipeline' });
    studio.sendMessage(thread.id, { text: '检查当前工作台研发进度' });

    // 第一轮：截断续接耗尽 → 挂起，不进入验收。
    const paused = await waitForThreadSettled(studio, thread.id);
    assert.equal(paused.status, 'waiting_human');
    assert.equal(paused.interruptKind, 'dev_truncated');
    assert.equal(paused.currentStage, 'deepseek_dev');
    assert.equal(paused.reviewDecision, null);
    assert.equal(paused.stages.find(s => s.id === 'deepseek_dev')?.status, 'failed');
    assert.equal(agyCalls, 0, '开发未收尾时不得进入验收');
    assert.match(paused.pauseReason ?? '', /续接/);

    // 第二轮：用户说“继续 work”，规划输入必须带上上一轮真实目标、计划正文与中断原因。
    studio.sendMessage(thread.id, { text: '继续 work' });
    const settled = await waitForThreadSettled(studio, thread.id);
    const resumePrompt = codexPrompts.at(-1) ?? '';
    assert.match(resumePrompt, /同线程续接上下文/u);
    assert.match(resumePrompt, /检查当前工作台研发进度/u);
    assert.match(resumePrompt, /继续 work/u);
    assert.match(resumePrompt, /dev_truncated/u);
    assert.match(resumePrompt, /已有计划正文/u);
    assert.match(resumePrompt, /以最新用户补充为准/u);

    // 验收正文含判定示例但末行无结论 → 挂起等待人工，不得 PASS，也不得当作返工。
    assert.equal(settled.status, 'waiting_human');
    assert.equal(settled.interruptKind, 'review_unknown');
    assert.equal(settled.reviewDecision, null);
    assert.equal(settled.stages.find(s => s.id === 'antigravity_review')?.status, 'failed');

    // 人工恢复：只重跑验收，不重复调用规划与开发。
    const dsBeforeResume = dsCalls;
    studio.resumeThread(thread.id);
    const recovered = await waitForThreadSettled(studio, thread.id);
    assert.equal(recovered.status, 'completed');
    assert.equal(recovered.reviewDecision, 'PASS');
    assert.equal(dsCalls, dsBeforeResume, '恢复验收不得重跑开发');
    assert.equal(recovered.stages.find(s => s.id === 'codex_plan')?.status, 'skipped');
    assert.equal(recovered.stages.find(s => s.id === 'deepseek_dev')?.status, 'skipped');
  } finally {
    monitor.dispose();
    await new Promise(r => setTimeout(r, 60));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('StudioService resumes a restart-interrupted review stage without rerunning development', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-studio-restart-'));
  const repo = initTempGitRepo(root);
  const config = resolveStudioConfig({
    jwsRoot: root,
    projectsRoot: root,
    studioDataDir: join(root, 'studio-data'),
    hubDataDir: join(root, 'hub-data'),
    hubConfigPath: join(root, 'hub-config.json'),
  });
  const monitor = new LiveWorkspaceMonitor();

  let dsCalls = 0;
  const runners: PipelineRunners = {
    async runCodex() {
      return '## 1. 读取\n已读取\n## 2. 计划\n实现\n## 3. 验收\n通过';
    },
    async runDeepSeek() {
      dsCalls += 1;
      return { finalResponse: '已完成修改', finishReason: 'stop', truncated: false, stepsUsed: 3 };
    },
    async runAntigravity() {
      return '核对全部改动无误\nDECISION: PASS';
    },
    async dispose() {},
  };

  try {
    const studio = new StudioService(config, runners, monitor);
    const thread = studio.createThread({ cwd: repo, mode: 'pipeline' });
    studio.sendMessage(thread.id, { text: '测试重启中断恢复' });
    const done = await waitForThreadSettled(studio, thread.id);
    assert.equal(done.status, 'completed');
    const dsAfterFirstRun = dsCalls;

    // 模拟服务重启：把线程改成“重启中断在验收阶段”的状态。
    const raw = studio.getThread(thread.id);
    raw.status = 'cancelled';
    raw.interruptKind = 'cancelled';
    raw.currentStage = 'antigravity_review';
    raw.reviewDecision = null;
    raw.pauseReason = '服务重启，流水线在验收阶段中断';

    studio.resumeThread(thread.id);
    const recovered = await waitForThreadSettled(studio, thread.id);
    assert.equal(recovered.status, 'completed');
    assert.equal(recovered.reviewDecision, 'PASS');
    assert.equal(dsCalls, dsAfterFirstRun, '验收阶段中断恢复不得重跑开发');
    assert.equal(recovered.stages.find(s => s.id === 'deepseek_dev')?.status, 'skipped');
  } finally {
    monitor.dispose();
    await new Promise(r => setTimeout(r, 60));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('StudioService auto-continues truncated DeepSeek, retries transient Antigravity failure, and resumes failed thread', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-studio-self-heal-'));
  const repo = initTempGitRepo(root);
  const studioDataDir = join(root, 'studio-data');
  const config = resolveStudioConfig({
    jwsRoot: root,
    projectsRoot: root,
    studioDataDir,
    hubDataDir: join(root, 'hub-data'),
    hubConfigPath: join(root, 'hub-config.json'),
  });
  const monitor = new LiveWorkspaceMonitor();

  let dsCalls = 0;
  let agyCalls = 0;
  let failAllAgy = false;
  const runners: PipelineRunners = {
    async runCodex() {
      return '## 1. 读取\n已读取\n## 2. 计划\n实现\n## 3. 验收\n通过';
    },
    async runDeepSeek() {
      dsCalls += 1;
      if (dsCalls === 1) {
        return { finalResponse: '阶段进展：已完成一半修改', finishReason: 'length', truncated: true, stepsUsed: 36 };
      }
      return { finalResponse: '续接完成：已运行测试并通过', finishReason: 'stop', truncated: false, stepsUsed: 4 };
    },
    async runAntigravity() {
      agyCalls += 1;
      if (failAllAgy || agyCalls === 1) {
        throw new Error('Antigravity 未返回验收结果');
      }
      return '核对全部改动无误\nDECISION: PASS';
    },
    async dispose() {},
  };

  try {
    const studio = new StudioService(config, runners, monitor);
    const thread = studio.createThread({ cwd: repo, mode: 'pipeline' });
    studio.sendMessage(thread.id, { text: '测试自循环续接与验收重试' });

    const settled = await waitForThreadSettled(studio, thread.id);
    assert.equal(settled.status, 'completed');
    assert.equal(settled.reviewDecision, 'PASS');
    assert.equal(dsCalls, 2);
    assert.equal(agyCalls, 2);
    const devMsg = settled.messages.find(m => m.actor === 'DeepSeek');
    assert.match(devMsg?.text ?? '', /阶段进展：已完成一半修改/);
    assert.match(devMsg?.text ?? '', /自动续接 1/);

    // 验收工具连续故障不是评审意见：必须挂起等待人工，不能标记 failed 或当作返工。
    failAllAgy = true;
    const thread2 = studio.createThread({ cwd: repo, mode: 'pipeline' });
    studio.sendMessage(thread2.id, { text: '测试中断恢复' });
    const failed = await waitForThreadSettled(studio, thread2.id);
    assert.equal(failed.status, 'waiting_human');
    assert.equal(failed.interruptKind, 'review_tool_failure');
    assert.equal(failed.currentStage, 'antigravity_review');
    assert.equal(failed.reviewDecision, null);
    assert.match(failed.pauseReason ?? '', /验收工具连续 2 次异常/);

    failAllAgy = false;
    studio.resumeThread(thread2.id);
    const recovered = await waitForThreadSettled(studio, thread2.id);
    assert.equal(recovered.status, 'completed');
    assert.equal(recovered.reviewDecision, 'PASS');
    // 恢复只重跑验收，不重复调用规划与开发（thread2 开发阶段共 1 次调用，恢复时不再新增）。
    assert.equal(dsCalls, 3);
    assert.equal(recovered.stages.find(s => s.id === 'codex_plan')?.status, 'skipped');
    assert.equal(recovered.stages.find(s => s.id === 'deepseek_dev')?.status, 'skipped');
  } finally {
    monitor.dispose();
    await new Promise(r => setTimeout(r, 60));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
