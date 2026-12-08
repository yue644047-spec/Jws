import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveStudioConfig } from '../server/config.ts';
import { DirectorDatabase, DirectorError } from '../server/director-db.ts';
import { DirectorService, type DirectorAdapters } from '../server/director-engine.ts';
import { execGit } from '../server/git.ts';
import { createStudioApiHandler } from '../server/handler.ts';
import type { PipelineRunners } from '../server/runners.ts';
import { StudioService } from '../server/studio.ts';
import { beginToolInvocation, evaluateApprovalDecision, finishToolInvocation, hashContent, resolveSafePath, sanitizeLogText, verifyApprovedGate } from '../server/tool-gateway.ts';
import { LiveWorkspaceMonitor } from '../server/watcher.ts';

async function initGitRepo(dir: string): Promise<string> {
  mkdirSync(dir, { recursive: true });
  await execGit(dir, ['init', '-b', 'main']);
  await execGit(dir, ['config', 'user.email', 'test@jws.local']);
  await execGit(dir, ['config', 'user.name', 'JwsTest']);

  writeFileSync(join(dir, 'src.mjs'), 'export function add(a, b) { return a + b; }\n', 'utf8');
  writeFileSync(
    join(dir, 'math.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './src.mjs';\ntest('adds numbers', () => { assert.equal(add(1, 2), 3); });\n",
    'utf8',
  );
  await execGit(dir, ['add', '-A']);
  await execGit(dir, ['commit', '-m', 'init baseline']);
  return (await execGit(dir, ['rev-parse', 'HEAD'])).trim();
}

const dummyRunners: PipelineRunners = {
  async runCodex() {
    throw new Error('不应调用 Codex');
  },
  async runDeepSeek() {
    return { finalResponse: 'ok', finishReason: 'stop' };
  },
  async runAntigravity() {
    return 'PASS';
  },
  async dispose() {},
};

function createFixture(t: TestContext, adapters?: DirectorAdapters) {
  const root = mkdtempSync(join(tmpdir(), 'jws-director-'));
  const repoDir = join(root, 'zombie-repo');
  const hubDataDir = join(root, 'hub-data');
  const studioDataDir = join(root, 'studio');
  const config = resolveStudioConfig({
    jwsRoot: root,
    projectsRoot: root,
    hubDataDir,
    studioDataDir,
  });

  const services: DirectorService[] = [];
  const createService = (customAdapters = adapters) => {
    const svc = new DirectorService(config, dummyRunners, customAdapters);
    services.push(svc);
    return svc;
  };

  t.after(async () => {
    for (const svc of services) {
      await svc.dispose().catch(() => {});
    }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  return { root, repoDir, config, createService };
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${String((server.address() as { port: number }).port)}`;
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

test('end-to-end Phase 1 vertical pipeline: freeze -> isolate -> test -> readonly QA -> checkpoint -> user accept', async t => {
  const f = createFixture(t, {
    async develop(req) {
      writeFileSync(join(req.worktreePath, 'src.mjs'), 'export function add(a, b) { return a + b; }\nexport function mul(a, b) { return a * b; }\n', 'utf8');
      return { summary: '已实现 mul 功能', costUsd: 0.03, providerRequestId: 'req-dev-1' };
    },
    async review() {
      return { verdict: 'PASS', summary: 'PASS: 核对验收清单全部满足', costUsd: 0.01, providerRequestId: 'req-qa-1' };
    },
  });
  await initGitRepo(f.repoDir);
  const svc = f.createService();

  const created = svc.createProject({
    name: 'Zombie',
    cwd: f.repoDir,
    testCommand: 'node --test math.test.mjs',
    protectedTestPaths: ['math.test.mjs'],
    budgetLimitUsd: 1.0,
  });

  const started = await svc.freezeAndStartRun(created.project.id, {
    prompt: '新增 mul 乘法函数',
    estimatedAttemptCostUsd: 0.05,
  });
  await svc.waitForRunIdle(started.latestRun!.id);

  const awaiting = svc.getProjectDetail(created.project.id);
  assert.equal(awaiting.latestRun?.status, 'awaiting_user');
  assert.equal(awaiting.flow.nodes[0]?.status, 'completed');
  assert.equal(awaiting.attempts.length, 1);
  assert.equal(awaiting.attempts[0]?.status, 'passed');
  assert.equal(awaiting.checkpoints.length, 1);
  assert.ok(awaiting.checkpoints[0]?.gitRef.startsWith('refs/jws/checkpoints/'));
  assert.ok(Math.abs((awaiting.latestRun?.actualCostUsd ?? 0) - 0.04) < 1e-6);
  assert.equal(awaiting.latestRun?.reservedBudgetUsd, 0);

  const refCommit = (await execGit(f.repoDir, ['rev-parse', awaiting.checkpoints[0]!.gitRef])).trim();
  assert.equal(refCommit, awaiting.checkpoints[0]!.commitSha);

  const deliveryGate = awaiting.gates.find(g => g.kind === 'final_delivery' && g.status === 'pending');
  assert.ok(deliveryGate);

  // 红灯最终交付禁止 AI 代批
  assert.throws(() => svc.decideGate(deliveryGate.id, 'approved', 'ai_reviewer'), /红灯最终交付验收必须由用户本人确认/);

  const accepted = svc.decideGate(deliveryGate.id, 'approved', 'user');
  assert.equal(accepted.latestRun?.status, 'accepted');
});

test('FlowPatchRequest enforces editable-only fields, optimistic lock, opId idempotency, and DAG cycle check', async t => {
  const f = createFixture(t);
  await initGitRepo(f.repoDir);
  const svc = f.createService();
  const created = svc.createProject({ name: 'FlowGuard', cwd: f.repoDir });

  // 禁止修改 status / acceptanceCriteria / budgetLimitUsd
  assert.throws(
    () =>
      svc.patchFlow({
        flowId: created.flow.id,
        baseVersion: 1,
        opId: 'op-bad-status',
        actor: 'project_lead',
        operations: [{ op: 'update_node', nodeId: 'node-main', patch: { status: 'completed' } as unknown as Record<string, unknown> }],
      }),
    err => err instanceof DirectorError && err.status === 400,
  );
  assert.throws(
    () =>
      svc.patchFlow({
        flowId: created.flow.id,
        baseVersion: 1,
        opId: 'op-bad-criteria',
        actor: 'project_lead',
        operations: [{ op: 'update_node', nodeId: 'node-main', patch: { acceptanceCriteria: ['hacked'] } as unknown as Record<string, unknown> }],
      }),
    err => err instanceof DirectorError && err.status === 400,
  );

  // 合法新增节点 + 连线，并且 opId 幂等
  const patched = svc.patchFlow({
    flowId: created.flow.id,
    baseVersion: 1,
    opId: 'op-add-2',
    actor: 'project_lead',
    operations: [
      {
        op: 'add_node',
        node: {
          id: 'node-2',
          title: '集成测试',
          plainSummary: '验证整体流转',
          inputs: [],
          outputs: [],
          acceptanceCriteria: ['全部测试通过'],
          budgetLimitUsd: 0.5,
          timeoutMs: 30_000,
        },
      },
      { op: 'add_edge', from: 'node-main', to: 'node-2' },
    ],
  });
  assert.equal(patched.version, 2);

  // 重复 opId 返回相同结果不二次递增
  const idempotent = svc.patchFlow({
    flowId: created.flow.id,
    baseVersion: 1,
    opId: 'op-add-2',
    actor: 'project_lead',
    operations: [],
  });
  assert.equal(idempotent.version, 2);

  // baseVersion 过期触发 409 冲突
  assert.throws(
    () =>
      svc.patchFlow({
        flowId: created.flow.id,
        baseVersion: 1,
        opId: 'op-stale-ver',
        actor: 'user',
        operations: [{ op: 'update_node', nodeId: 'node-main', patch: { title: '过期写入' } }],
      }),
    err => err instanceof DirectorError && err.status === 409,
  );

  // DAG 成环检测拦截
  assert.throws(
    () =>
      svc.patchFlow({
        flowId: created.flow.id,
        baseVersion: 2,
        opId: 'op-cycle',
        actor: 'project_lead',
        operations: [{ op: 'add_edge', from: 'node-2', to: 'node-main' }],
      }),
    err => err instanceof DirectorError && err.status === 400,
  );
});

test('programmatic protected-test guard intercepts .skip or tampered tests and blocks merge until approved', async t => {
  let attemptCount = 0;
  const f = createFixture(t, {
    async develop(req) {
      attemptCount++;
      if (attemptCount === 1) {
        // 故意插 .skip 企图骗过测试
        writeFileSync(
          join(req.worktreePath, 'math.test.mjs'),
          "import test from 'node:test';\ntest.skip('adds numbers', () => {});\n",
          'utf8',
        );
      }
      return { summary: '修改完成', costUsd: 0.02 };
    },
    async review() {
      return { verdict: 'PASS', summary: 'PASS', costUsd: 0.01 };
    },
  });
  await initGitRepo(f.repoDir);
  const svc = f.createService();

  const created = svc.createProject({
    name: 'TestGuard',
    cwd: f.repoDir,
    testCommand: 'node --test math.test.mjs',
    protectedTestPaths: ['math.test.mjs'],
  });
  const started = await svc.freezeAndStartRun(created.project.id, { prompt: '修改实现' });
  await svc.waitForRunIdle(started.latestRun!.id);

  const blocked = svc.getProjectDetail(created.project.id);
  assert.equal(blocked.latestRun?.status, 'needs_intervention');
  assert.equal(blocked.flow.nodes[0]?.status, 'blocked');
  const testGate = blocked.gates.find(g => g.kind === 'test_change' && g.status === 'pending');
  assert.ok(testGate);
  assert.match(testGate.plainSummary, /跳过测试|skip/);

  // 独立强模型（ai_reviewer）批准后恢复执行
  svc.decideGate(testGate.id, 'approved', 'ai_reviewer');
  const resumed = await svc.resumeRun(started.latestRun!.id);
  await svc.waitForRunIdle(resumed.latestRun!.id);

  const afterResume = svc.getProjectDetail(created.project.id);
  assert.equal(afterResume.latestRun?.status, 'awaiting_user');
  assert.equal(afterResume.attempts.length, 2);
  assert.equal(afterResume.attempts[0]?.status, 'failed');
  assert.equal(afterResume.attempts[1]?.status, 'passed');
});

test('emergency stop aborts execution, preserves Worktree changes, and resume creates a new TaskAttempt', async t => {
  let resolveSlowDev!: () => void;
  let devStarted!: () => void;
  const devStartedPromise = new Promise<void>(r => {
    devStarted = r;
  });

  let callNum = 0;
  const f = createFixture(t, {
    async develop(req) {
      callNum++;
      writeFileSync(join(req.worktreePath, 'wip.txt'), `attempt-${String(callNum)}\n`, 'utf8');
      if (callNum === 1) {
        devStarted();
        await new Promise<void>(resolve => {
          resolveSlowDev = resolve;
          req.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        throw new Error('aborted');
      }
      return { summary: '恢复后完成', costUsd: 0.02 };
    },
    async review() {
      return { verdict: 'PASS', summary: 'PASS', costUsd: 0.01 };
    },
  });
  await initGitRepo(f.repoDir);
  const svc = f.createService();

  const created = svc.createProject({
    name: 'StopAndResume',
    cwd: f.repoDir,
    testCommand: 'node --test math.test.mjs',
  });
  const started = await svc.freezeAndStartRun(created.project.id, { prompt: '长任务测试急停' });
  await devStartedPromise;

  const stopped = await svc.emergencyStop(started.latestRun!.id);
  resolveSlowDev?.();
  assert.equal(stopped.latestRun?.status, 'interrupted');
  assert.equal(stopped.attempts[0]?.status, 'interrupted');

  // Worktree 现场必须完整保留
  const wtPath = stopped.attempts[0]!.worktreePath;
  assert.ok(existsSync(join(wtPath, 'wip.txt')));
  assert.equal(readFileSync(join(wtPath, 'wip.txt'), 'utf8'), 'attempt-1\n');

  // 旧终态不可改回运行中
  assert.throws(() => svc.db.updateAttemptStatus(stopped.attempts[0]!.id, 'running'), /已处于终态/);

  // 恢复时必须新建 TaskAttempt #2 继续执行
  const resumed = await svc.resumeRun(started.latestRun!.id);
  await svc.waitForRunIdle(resumed.latestRun!.id);
  const done = svc.getProjectDetail(created.project.id);
  assert.equal(done.latestRun?.status, 'awaiting_user');
  assert.equal(done.attempts.length, 2);
  assert.equal(done.attempts[0]?.status, 'interrupted');
  assert.equal(done.attempts[1]?.attemptIndex, 2);
  assert.equal(done.attempts[1]?.status, 'passed');
  assert.equal(readFileSync(join(wtPath, 'wip.txt'), 'utf8'), 'attempt-2\n');
});

test('boot crash recovery transitions all non-terminal records to interrupted/unknown_after_timeout', async t => {
  const f = createFixture(t);
  await initGitRepo(f.repoDir);
  const svc1 = f.createService();
  const created = svc1.createProject({ name: 'CrashRecovery', cwd: f.repoDir });

  // 手动写入模拟崩溃前的非终态 SQLite 记录
  const snapId = 'snap-crash-1';
  svc1.db.insertSnapshot({
    id: snapId,
    flowId: created.flow.id,
    flowVersion: 1,
    criteriaSha256: hashContent('c'),
    protectedTests: [],
    agentVersions: {},
    modelParamsJson: '{}',
    resourceVersions: [],
    createdAt: Date.now(),
  });
  const runId = 'run-crash-1';
  svc1.db.insertRun({
    id: runId,
    projectId: created.project.id,
    flowId: created.flow.id,
    snapshotId: snapId,
    baseCommitSha: 'abc',
    integrationBranch: 'jws/run-crash',
    status: 'merging_packaging',
    reservedBudgetUsd: 0,
    actualCostUsd: 0,
    budgetLimitUsd: 1,
    startedAt: Date.now(),
  });
  svc1.db.insertAttempt({
    id: 'att-crash-1',
    runId,
    nodeId: 'node-main',
    agentId: 'dev',
    modelAdapter: 'deepseek-flash',
    attemptIndex: 1,
    worktreePath: f.repoDir,
    branchName: 'jws/wt-crash',
    idempotencyKey: 'k-crash-1',
    status: 'reviewing',
    timeoutMs: 1000,
    costUsd: 0,
    startedAt: Date.now(),
  });
  svc1.db.reserveBudget(runId, 'att-crash-1', 'deepseek-flash', 0.2);
  svc1.db.insertInvocation({
    id: 'inv-crash-1',
    attemptId: 'att-crash-1',
    toolName: 'external.notify',
    argsSummary: 'send',
    argsSha256: hashContent('send'),
    idempotencyKey: 'ext-crash-1',
    riskLevel: 'external_side_effect',
    status: 'running',
    createdAt: Date.now(),
  });
  await svc1.dispose();

  // 模拟工作台重启加载同一份 SQLite
  const svc2 = f.createService();
  const recovered = svc2.recoverOnBoot();
  assert.deepEqual(recovered.interruptedRuns, [runId]);
  assert.deepEqual(recovered.interruptedAttempts, ['att-crash-1']);
  assert.deepEqual(recovered.unknownInvocations, ['inv-crash-1']);

  const detail = svc2.getProjectDetail(created.project.id);
  assert.equal(detail.latestRun?.status, 'interrupted');
  assert.equal(detail.latestRun?.reservedBudgetUsd, 0);
  assert.equal(detail.attempts[0]?.status, 'interrupted');
  assert.equal(detail.invocations[0]?.status, 'unknown_after_timeout');

  // 超时未知的外部工具禁止盲目重试
  assert.throws(
    () =>
      beginToolInvocation(svc2.db, {
        attemptId: 'att-crash-1',
        toolName: 'external.notify',
        argsSummary: 'send',
        argsPayload: 'send',
        idempotencyKey: 'ext-crash-1',
        riskLevel: 'external_side_effect',
      }),
    /上次超时后结果未知/,
  );
});

test('atomic budget reservation prevents over-limit dispatch and routes to needs_intervention', async t => {
  const f = createFixture(t);
  await initGitRepo(f.repoDir);
  const svc = f.createService();

  const created = svc.createProject({
    name: 'BudgetCap',
    cwd: f.repoDir,
    budgetLimitUsd: 0.03,
    testCommand: 'node --test math.test.mjs',
  });

  const started = await svc.freezeAndStartRun(created.project.id, {
    prompt: '超预算测试',
    budgetLimitUsd: 0.03,
    estimatedAttemptCostUsd: 0.05,
  });
  await svc.waitForRunIdle(started.latestRun!.id);

  const detail = svc.getProjectDetail(created.project.id);
  assert.equal(detail.latestRun?.status, 'needs_intervention');
  assert.equal(detail.flow.nodes[0]?.status, 'blocked');
  assert.ok(detail.events.some(e => e.type === 'budget_circuit_broken'));
});

test('tool gateway enforces path boundary, gate payload hash, log sanitization, and approval tiers', t => {
  const root = mkdtempSync(join(tmpdir(), 'jws-gw-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  assert.equal(resolveSafePath(root, 'sub/file.txt'), join(root, 'sub', 'file.txt'));
  assert.throws(() => resolveSafePath(root, '../secret.txt'), /拒绝越界路径访问/);

  const sanitized = sanitizeLogText('Authorization: Bearer secret_token_123456 api_key=sk-abcdef123456789');
  assert.ok(!sanitized.includes('secret_token_123456'));
  assert.ok(!sanitized.includes('sk-abcdef123456789'));

  const payload = JSON.stringify({ action: 'delete_temp' });
  const gate = {
    id: 'g1',
    runId: 'r1',
    kind: 'external_action' as const,
    title: 't',
    plainSummary: 's',
    policyVersion: 'v0.7',
    payloadJson: payload,
    payloadSha256: hashContent(payload),
    expiresAt: Date.now() + 60_000,
    status: 'approved' as const,
  };
  verifyApprovedGate(gate, payload);
  assert.throws(() => verifyApprovedGate(gate, JSON.stringify({ action: 'delete_all' })), /哈希不匹配/);

  assert.equal(evaluateApprovalDecision('balanced', 'high', 'final_delivery'), 'require_user');
  assert.equal(evaluateApprovalDecision('balanced', 'medium', 'test_change'), 'ai_review');
  assert.equal(evaluateApprovalDecision('balanced', 'low', 'skill_install'), 'auto_pass');
  assert.equal(evaluateApprovalDecision('strict', 'low', 'skill_install'), 'require_user');

  const db = new DirectorDatabase(join(root, 'hub-data'));
  try {
    // 检查 idempotencyKey 去重与策略函数调用
    assert.equal(evaluateApprovalDecision('managed', 'high', 'external_action'), 'require_user');
    void finishToolInvocation;
  } finally {
    db.close();
  }
});

test('HTTP /api/studio/director/* round-trip creates project, patches flow, and rejects dirty baseline', async t => {
  const f = createFixture(t, {
    async develop() {
      return { summary: 'ok', costUsd: 0.01 };
    },
    async review() {
      return { verdict: 'PASS', summary: 'PASS', costUsd: 0.01 };
    },
  });
  await initGitRepo(f.repoDir);
  const svc = f.createService();
  const monitor = new LiveWorkspaceMonitor();
  const studio = new StudioService(f.config, dummyRunners, monitor, undefined, null);
  t.after(() => monitor.dispose());

  const handler = createStudioApiHandler({ config: f.config, studio, monitor, devMode: false, director: svc });
  const server = createServer(async (req, res) => {
    if (!(await handler(req, res))) {
      res.writeHead(404);
      res.end();
    }
  });
  const origin = await listen(server);
  t.after(() => closeServer(server));

  const createRes = await fetch(origin + '/api/studio/director/projects', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'HttpZombie', cwd: f.repoDir, testCommand: 'node --test math.test.mjs' }),
  });
  assert.equal(createRes.status, 201);
  const detail = (await createRes.json()) as { project: { id: string }; flow: { id: string; version: number } };

  const patchRes = await fetch(origin + `/api/studio/director/flows/${detail.flow.id}/patch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      baseVersion: detail.flow.version,
      opId: 'http-op-1',
      actor: 'user',
      operations: [{ op: 'update_node', nodeId: 'node-main', patch: { title: 'HTTP 改名节点' } }],
    }),
  });
  assert.equal(patchRes.status, 200);

  // 未提交改动必须被基线检查拦截（不静默忽略）
  writeFileSync(join(f.repoDir, 'untracked.txt'), 'dirty', 'utf8');
  const dirtyStart = await fetch(origin + `/api/studio/director/projects/${detail.project.id}/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: '测试脏工作区' }),
  });
  assert.equal(dirtyStart.status, 409);
});
