import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { DomainRegistry } from '../server/domains/index.ts';
import { resolveStudioConfig } from '../server/config.ts';
import type { PipelineRunners } from '../server/runners.ts';
import { StudioService } from '../server/studio.ts';
import { SelfTuner } from '../server/tuner.ts';
import { LiveWorkspaceMonitor } from '../server/watcher.ts';
import { KnowledgeBrainService } from '../../hub/src/brain/service.ts';

test('DomainRegistry routes composite multi-domain commands in dependency order and supports custom packs', () => {
  const registry = new DomainRegistry();

  const composite = registry.route('把会议纪要整理成 Word 方案，顺便修复接口 bug 并提醒我明早发给王总');
  assert.equal(composite.isComposite, true);
  assert.deepEqual(
    composite.subtasks.map(s => s.domainId),
    ['docs', 'code', 'ops'],
  );
  assert.deepEqual(composite.subtasks[1]?.dependsOn, ['docs']);
  assert.deepEqual(composite.subtasks[2]?.dependsOn, ['code']);

  registry.register({
    id: 'design',
    name: '视觉设计域',
    description: '概念图与海报出图',
    matchKeywords: ['概念图', '海报', '插画'],
    defaultBudgetTokens: 80_000,
    defaultMaxAutoRounds: 2,
    systemGuidance: '保持统一视觉色板',
    verifyChecklist: ['分辨率与比例正确'],
  });
  const custom = registry.route('帮我画一张赛博朋克风格的概念图');
  assert.equal(custom.primaryDomain, 'design');
  assert.equal(custom.isComposite, false);
});

test('SelfTuner absorbs user corrections, auto-promotes recurring lessons, and rolls back degraded policies via Eval Gate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jws-tuner-'));
  const brain = new KnowledgeBrainService({ dataDir: dir });
  try {
    await brain.init();
    const tuner = new SelfTuner(dir, brain, { evalWindowSize: 3, rollbackDegradationThreshold: 0.2 });

    // Baseline v1: 3/3 first-pass rate = 1.0
    for (let i = 0; i < 3; i++) {
      await tuner.recordOutcome({
        domainId: 'code',
        projectId: 'Jws',
        passedOnFirstRound: true,
        finalPassed: true,
        rounds: 1,
        userCorrected: false,
      });
    }
    assert.equal(tuner.getMetrics('code', 1).firstPassRate, 1);

    // Explicit user correction creates v2 policy and writes preference to brain
    await tuner.recordOutcome({
      domainId: 'code',
      projectId: 'Jws',
      passedOnFirstRound: true,
      finalPassed: true,
      rounds: 1,
      userCorrected: true,
      userCorrectionNote: '所有新增接口必须附带参数校验和中文错误提示',
    });
    const v2 = tuner.getActivePolicy('code');
    assert.equal(v2.version, 2);
    assert.match(tuner.formatGuidanceForPrompt('code'), /参数校验/);

    // Recurring error across 2 distinct projects auto-promotes lesson to global memory
    const lesson = await brain.remember({
      scopeType: 'project',
      scopeId: 'ProjectA',
      kind: 'lesson',
      title: 'Windows spawn 调 .cmd 需经 cmd.exe',
      content: '直接 spawn .cmd 在 Windows 下会抛 EINVAL，需通过 cmd.exe /d /s /c。',
    });
    const r1 = await tuner.recordOutcome({
      domainId: 'code',
      projectId: 'ProjectA',
      passedOnFirstRound: false,
      finalPassed: true,
      rounds: 2,
      userCorrected: false,
      errorSignature: 'win-spawn-cmd',
      lessonEntryId: lesson.id,
    });
    assert.equal(r1.promotedToGlobal, false);

    const r2 = await tuner.recordOutcome({
      domainId: 'code',
      projectId: 'ProjectB',
      passedOnFirstRound: false,
      finalPassed: true,
      rounds: 2,
      userCorrected: false,
      errorSignature: 'win-spawn-cmd',
      lessonEntryId: lesson.id,
    });
    assert.equal(r2.promotedToGlobal, true);

    // Third failed first-pass sample in v2 triggers Eval Gate auto-rollback to v1
    const r3 = await tuner.recordOutcome({
      domainId: 'code',
      projectId: 'ProjectC',
      passedOnFirstRound: false,
      finalPassed: true,
      rounds: 3,
      userCorrected: false,
    });
    assert.equal(r3.rolledBackToVersion, 1);
    assert.equal(tuner.getActivePolicy('code').version, 1);

    const globalEntries = await brain.storage.listEntries({ scopeType: 'global', scopeId: 'global', kind: 'lesson' });
    assert.ok(globalEntries.some(e => e.title.includes('Windows spawn')));
  } finally {
    await brain.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('StudioService orchestrator drives multi-domain collaboration steps sequentially until completed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jws-orch-'));
  const repo = join(dir, 'repo');
  execFileSync('git', ['init', repo], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@jws.local'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'JwsTest'], { stdio: 'ignore' });

  const monitor = new LiveWorkspaceMonitor();
  const config = resolveStudioConfig({
    projectsRoot: dir,
    hubDataDir: join(dir, 'hub-data'),
    studioDataDir: join(dir, 'studio-data'),
  });
  const executedPrompts: string[] = [];
  const runners: PipelineRunners = {
    async runCodex() { return 'Plan OK'; },
    async runDeepSeek(req) {
      if (!req.disableTools) executedPrompts.push(req.prompt);
      return { finalResponse: '本步骤已完成产出', finishReason: 'stop' };
    },
    async runAntigravity() { return '验收通过\nDECISION: PASS'; },
    async dispose() {},
  };

  const studio = new StudioService(config, runners, monitor);
  try {
    const run = studio.startOrchestration({
      text: '整理会议方案写成 Word 文档，同时修复登录接口 bug',
      cwd: repo,
      mode: 'pipeline',
    });
    assert.equal(run.steps.length, 3);
    assert.deepEqual(run.steps.map(s => s.domainId), ['docs', 'code', 'ops']);

    const deadline = Date.now() + 8000;
    let latest = run;
    while (Date.now() < deadline) {
      latest = studio.listOrchestrations().find(r => r.id === run.id) ?? latest;
      if (latest.status === 'completed' || latest.status === 'failed') break;
      await new Promise(r => setTimeout(r, 80));
    }
    assert.equal(latest.status, 'completed');
    assert.ok(latest.steps.every(s => s.status === 'completed' && s.threadId));
    assert.equal(executedPrompts.length, 3);
  } finally {
    monitor.dispose();
    await new Promise(r => setTimeout(r, 80));
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
