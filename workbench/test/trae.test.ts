import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveStudioConfig } from '../server/config.ts';
import type { DevAgent } from '../server/config.ts';
import { inspectToolAvailability, resolveTraeExecutable } from '../server/executables.ts';
import type { CliRunRequest, PipelineRunners } from '../server/runners.ts';
import { buildTraeConfigYaml, buildTraeTaskPrompt, defaultTraeTools, parseTraeTrajectory } from '../server/runners.ts';
import { StudioService, buildStages, parseReviewDecision } from '../server/studio.ts';
import { ensureTraeAgentBashPatch, patchBashToolSource } from '../server/trae-patch.ts';
import { LiveWorkspaceMonitor } from '../server/watcher.ts';

test('trae config yaml carries every field trae-cli requires and stays BOM/tab free', () => {
  const yaml = buildTraeConfigYaml({ apiKey: 'sk-test', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', maxSteps: 42 });
  for (const required of [
    'agents:',
    'trae_agent:',
    'max_steps: 42',
    'model_providers:',
    'provider: openrouter',
    'base_url: https://api.deepseek.com/v1',
    'models:',
    'model_provider: deepseek_openai',
    'model: deepseek-flash',
    'top_p:',
    'top_k:',
    'parallel_tool_calls: false',
    'max_retries:',
  ]) {
    assert.ok(yaml.includes(required), `缺少字段 ${required}`);
  }
  // 并行工具调用会让 bash 会话的 restart 与其他命令竞争，实测直接导致 400 中断。
  // provider 必须走 Chat Completions 兼容通道：openai 通道调用 Responses API，
  // DeepSeek 在工具结果回传时返回 400 "No tool output found for tool call"。
  assert.ok(!yaml.includes('provider: openai'), '不能走 Responses API 通道');
  assert.ok(!yaml.includes('parallel_tool_calls: true'), '并行工具调用必须关闭');
  assert.ok(!yaml.includes('\t'), 'YAML 不允许制表符');
  assert.notEqual(yaml.charCodeAt(0), 0xfeff, 'YAML 不能带 BOM');
});

test('bash tool is kept on every platform so Trae can run builds and tests', () => {
  // Trae 承担开发阶段时必须能跑构建/测试，因此两个平台都保留 bash；
  // Windows 的解码问题由 trae-patch 修，而不是靠剔除工具绕过。
  for (const platform of ['win32', 'linux', 'darwin'] as const) {
    assert.deepEqual(defaultTraeTools(platform), ['bash', 'str_replace_based_edit_tool', 'sequentialthinking', 'task_done']);
  }

  const base = { apiKey: 'sk-test', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', maxSteps: 6 };
  assert.ok(buildTraeConfigYaml({ ...base, tools: defaultTraeTools('win32') }).includes('- bash'));
});

test('trae-agent bash patch only rewrites the two strict decodes and stays idempotent', () => {
  const source = [
    'output: str = self._process.stdout._buffer.decode()  # type: ignore',
    'error: str = self._process.stderr._buffer.decode()  # type: ignore',
  ].join('\n');

  const first = patchBashToolSource(source);
  assert.equal(first.changed, true);
  assert.ok(first.source.includes('_jws_decode_console(self._process.stdout._buffer)'));
  assert.ok(first.source.includes('_jws_decode_console(self._process.stderr._buffer)'));
  assert.ok(first.source.includes('data.decode("gbk", errors="replace")'), '必须退回 GBK 且不抛错');
  assert.ok(!first.source.includes('_buffer.decode()'), '严格 UTF-8 解码必须全部替换');

  // 重复执行不能二次插入 helper，否则 uv tool upgrade 后重打会污染文件。
  const second = patchBashToolSource(first.source);
  assert.equal(second.changed, false);
  assert.equal(second.source, first.source);

  assert.throws(() => patchBashToolSource('print("unexpected")'), /结构与预期不符/u);
});

test('trae-agent bash patch is a no-op outside Windows', () => {
  const result = ensureTraeAgentBashPatch({ platform: 'linux', candidates: [] });
  assert.equal(result.status, 'skipped');

  const missing = ensureTraeAgentBashPatch({ platform: 'win32', candidates: [join(tmpdir(), 'nope-bash_tool.py')] });
  assert.equal(missing.status, 'not-found');
  assert.match(missing.message, /未找到/u);
});

test('trae trajectory parsing prefers final_result and reports failures', () => {
  const ok = parseTraeTrajectory(JSON.stringify({
    success: true,
    final_result: '已完成核对。\nDECISION: PASS',
    agent_steps: [{ step_number: 1, error: null }, { step_number: 2, error: null }],
  }));
  assert.equal(ok.success, true);
  assert.equal(ok.steps, 2);
  assert.equal(ok.lastError, null);
  assert.equal(parseReviewDecision(ok.finalResult), 'PASS');

  const failed = parseTraeTrajectory(JSON.stringify({ success: false, final_result: '', agent_steps: [{ step_number: 1, error: '模型调用失败' }] }));
  assert.equal(failed.success, false);
  assert.equal(failed.lastError, '模型调用失败');

  assert.deepEqual(parseTraeTrajectory(''), { success: false, finalResult: '', lastError: null, steps: 0 });
  assert.deepEqual(parseTraeTrajectory('{"success": tr'), { success: false, finalResult: '', lastError: null, steps: 0 });
});

test('empty final_result falls back to the last non-empty reply body', () => {
  // 实测现象：模型只发 task_done（该工具无参数）而正文留空，success=true 但结论为空。
  const recovered = parseTraeTrajectory(JSON.stringify({
    success: true,
    final_result: '',
    agent_steps: [
      { step_number: 1, llm_response: { content: '我先读取 README。' } },
      { step_number: 2, llm_response: { content: '' } },
      { step_number: 3, llm_response: { content: '总结：这是 demo 工作区。\nDECISION: PASS' } },
    ],
  }));
  assert.equal(recovered.success, true);
  assert.equal(recovered.steps, 3);
  assert.equal(parseReviewDecision(recovered.finalResult), 'PASS');

  const nothing = parseTraeTrajectory(JSON.stringify({ success: true, final_result: '', agent_steps: [] }));
  assert.equal(nothing.finalResult, '');
});

test('trae task prompt pins the constraints found in real runs', () => {
  const win = buildTraeTaskPrompt('复核这些改动', { platform: 'win32' });
  assert.ok(win.startsWith('复核这些改动'), '原始任务正文必须保留在最前面');
  assert.match(win, /正文/u, '必须要求把结论写进回复正文');
  assert.match(win, /task_done/u);
  assert.match(win, /cmd\.exe/u, 'Windows 下必须说明底层是 cmd.exe');
  assert.match(win, /只发一个工具调用/u, '有 bash 时必须禁止并行工具调用');

  const posix = buildTraeTaskPrompt('复核这些改动', { platform: 'linux' });
  assert.match(posix, /只发一个工具调用/u, '有 bash 时必须禁止并行工具调用');
  assert.ok(!posix.includes('cmd.exe'), 'Linux 不该提 cmd');

  // 显式去掉 bash（补丁打不上时的降级路径）仍需说明只能用 view 读文件。
  const noBash = buildTraeTaskPrompt('复核这些改动', { platform: 'win32', tools: ['str_replace_based_edit_tool', 'task_done'] });
  assert.match(noBash, /str_replace_based_edit_tool 的 command="view"/u);
  assert.ok(!noBash.includes('cmd.exe'));
});

test('pipeline stages only include the Trae review when the flag is on', () => {
  const base = buildStages('pipeline').map(stage => stage.id);
  assert.deepEqual(base, ['codex_plan', 'deepseek_dev', 'antigravity_review']);

  const withTrae = buildStages('pipeline', true);
  assert.deepEqual(withTrae.map(stage => stage.id), ['codex_plan', 'deepseek_dev', 'antigravity_review', 'trae_review']);
  assert.equal(withTrae.find(stage => stage.id === 'trae_review')?.actor, 'Trae');

  const major = buildStages('major', true).map(stage => stage.id);
  assert.deepEqual(major, ['codex_plan', 'deepseek_dev', 'antigravity_review', 'trae_review', 'codex_review']);
  assert.deepEqual(buildStages('chat', true), []);
});

test('studio config exposes the Trae flag and step budget with safe defaults', () => {
  const defaults = resolveStudioConfig({ jwsRoot: join(tmpdir(), 'jws-trae-nonexistent') });
  assert.equal(typeof defaults.traeReview, 'boolean');
  assert.equal(defaults.devAgent, 'deepseek', '未显式指定时开发阶段仍由 DeepSeek 执行');
  assert.ok(defaults.traeMaxSteps >= 1 && defaults.traeMaxSteps <= 400);

  const on = resolveStudioConfig({ traeReview: true, traeMaxSteps: 25 });
  assert.equal(on.traeReview, true);
  assert.equal(on.traeMaxSteps, 25);
});

test('dev agent can be switched to Trae without touching the review flag', () => {
  const stages = buildStages('pipeline', false, 'trae');
  assert.deepEqual(stages.map(stage => stage.id), ['codex_plan', 'trae_dev', 'antigravity_review']);
  const dev = stages.find(stage => stage.id === 'trae_dev');
  assert.equal(dev?.actor, 'Trae');
  assert.match(dev?.title ?? '', /Trae Agent/u);

  // 开发换人不应顺带打开第四道复核。
  assert.ok(!stages.some(stage => stage.id === 'trae_review'));
  // 两道开关互相独立：Trae 开发 + Trae 复核可以并存，阶段表里出现两个 Trae 阶段。
  const both = buildStages('pipeline', true, 'trae').map(stage => stage.id);
  assert.deepEqual(both, ['codex_plan', 'trae_dev', 'antigravity_review', 'trae_review']);
  assert.equal(buildStages('major', false, 'trae').at(-1)?.id, 'codex_review');
  assert.equal(buildStages('pipeline', false, 'deepseek')[1]?.id, 'deepseek_dev');
  assert.deepEqual(buildStages('chat', false, 'trae'), []);
});

test('trae availability is reported separately from the other three agents', async t => {
  const root = mkdtempSync(join(tmpdir(), 'jws-trae-'));
  mkdirSync(join(root, 'hub'), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const config = resolveStudioConfig({ jwsRoot: root, hubDataDir: join(root, 'hub-data'), studioDataDir: join(root, 'studio') });
  const tools = inspectToolAvailability(config);
  assert.equal(tools.length, 4);
  const trae = tools.find(tool => tool.id === 'trae');
  assert.ok(trae);
  const exe = resolveTraeExecutable();
  assert.equal(trae.available, exe !== null);
  if (exe) assert.equal(trae.path, exe);
  else assert.ok(trae.reason && trae.reason.includes('trae-cli'));
});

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

async function waitForThreadSettled(studio: StudioService, id: string, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const thread = studio.getThread(id);
    if (thread.status !== 'running') return thread;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('thread did not settle in time');
}

interface TraeHarness {
  studio: StudioService;
  threadId: string;
  studioDataDir: string;
  calls: string[];
  cleanup: () => Promise<void>;
}

/**
 * 用替身 runner 驱动真实 StudioService，只把 Trae 的行为作为参数注入。
 * 前三道 agent 一律返回通过，确保流水线一定会走到 trae_review 阶段。
 */
async function createHarness(t: test.TestContext, options: {
  traeReview: boolean;
  devAgent?: DevAgent;
  trae?: (req: CliRunRequest) => Promise<string>;
  /** 覆盖 Antigravity 验收结论，用于构造 REWORK 返工轮次。 */
  antigravity?: () => Promise<string>;
}): Promise<TraeHarness> {
  const root = mkdtempSync(join(tmpdir(), 'jws-trae-pipe-'));
  const monitor = new LiveWorkspaceMonitor();
  const repo = initTempGitRepo(root);
  const studioDataDir = join(root, 'studio-data');
  const config = resolveStudioConfig({
    jwsRoot: resolve(import.meta.dirname, '..', '..'),
    projectsRoot: root,
    studioDataDir,
    traeReview: options.traeReview,
    devAgent: options.devAgent ?? 'deepseek',
  });
  const calls: string[] = [];
  const runners: PipelineRunners = {
    async runCodex(req) {
      calls.push(`codex:${req.role}`);
      if (req.role === 'plan') return '## 1. 现状\napp.ts 需补充功能。\n## 2. 计划\n修改 app.ts。';
      return 'Codex 复核无异议。\nDECISION: PASS';
    },
    async runDeepSeek(req) {
      calls.push('deepseek');
      writeFileSync(join(repo, 'app.ts'), `export const v = ${String(calls.length)};\n`, 'utf8');
      return { finalResponse: '已完成开发。', finishReason: 'stop' };
    },
    async runAntigravity() {
      calls.push('antigravity');
      if (options.antigravity) return await options.antigravity();
      return 'Antigravity 初验通过。\nDECISION: PASS';
    },
    ...(options.trae
      ? {
          async runTrae(req) {
            calls.push(`trae:${req.role}`);
            return await options.trae!(req);
          },
        }
      : {}),
    async dispose() {},
  };
  const studio = new StudioService(config, runners, monitor);
  const thread = studio.createThread({ cwd: repo, title: 'Trae 复核流水线', mode: 'pipeline', autoAdvance: false });
  const cleanup = async () => {
    monitor.dispose();
    await new Promise(r => setTimeout(r, 60));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  };
  t.after(cleanup);
  return { studio, threadId: thread.id, studioDataDir, calls, cleanup };
}

test('pipeline runs the Trae review as the fourth gate and stops on PASS', async t => {
  const h = await createHarness(t, {
    traeReview: true,
    trae: async () => '独立复核 app.ts 与需求一致，无遗漏。\nDECISION: PASS',
  });
  h.studio.sendMessage(h.threadId, { text: '在 app.ts 中增加 tested 导出' });
  const settled = await waitForThreadSettled(h.studio, h.threadId);

  assert.deepEqual(h.calls, ['codex:plan', 'deepseek', 'antigravity', 'trae:review']);
  assert.equal(settled.status, 'completed');
  assert.equal(settled.reviewDecision, 'PASS');
  const stage = settled.stages.find(s => s.id === 'trae_review');
  assert.equal(stage?.status, 'completed');
  assert.equal(stage?.actor, 'Trae');
  assert.equal(stage?.decision, 'PASS');
  assert.equal(stage?.artifactName, '05-trae-review-r1.md');
  assert.match(h.studio.readArtifact(h.threadId, '05-trae-review-r1.md').content, /DECISION: PASS/u);

  const message = settled.messages.find(m => m.actor === 'Trae' && m.kind === 'stage_result');
  assert.ok(message);
  assert.equal(message.decision, 'PASS');
});

test('Trae REWORK sends the pipeline back to development with a second round', async t => {
  let round = 0;
  const h = await createHarness(t, {
    traeReview: true,
    trae: async () => {
      round += 1;
      return round === 1
        ? '发现 tested 字段在 app.ts 中缺失。\nDECISION: REWORK'
        : '第二轮核对 app.ts 已包含 tested。\nDECISION: PASS';
    },
  });
  h.studio.sendMessage(h.threadId, { text: '在 app.ts 中增加 tested 导出' });
  const first = await waitForThreadSettled(h.studio, h.threadId);

  assert.equal(first.status, 'needs_rework');
  assert.equal(first.reviewDecision, 'REWORK');
  // 返工不占用 currentStage：与 Antigravity 分支一致，只有挂起等人工时才记录停在哪一阶段。
  assert.equal(first.currentStage ?? null, null);
  assert.equal(first.stages.find(s => s.id === 'antigravity_review')?.decision, 'PASS');
  const traeStage = first.stages.find(s => s.id === 'trae_review');
  assert.equal(traeStage?.status, 'failed');
  assert.equal(traeStage?.decision, 'REWORK');
  assert.ok(existsSync(join(h.studioDataDir, 'artifacts', h.threadId, '05-trae-review-r1.md')));

  h.studio.reworkThread(h.threadId, '补上 tested 字段');
  const second = await waitForThreadSettled(h.studio, h.threadId);

  assert.equal(second.status, 'completed');
  assert.equal(second.round, 2);
  assert.equal(second.reviewDecision, 'PASS');
  assert.deepEqual(h.calls, ['codex:plan', 'deepseek', 'antigravity', 'trae:review', 'deepseek', 'antigravity', 'trae:review']);
  assert.ok(existsSync(join(h.studioDataDir, 'artifacts', h.threadId, '05-trae-review-r2.md')));
});

test('Trae UNKNOWN verdict suspends the thread instead of guessing a decision', async t => {
  const h = await createHarness(t, {
    traeReview: true,
    trae: async () => '复核意见：整体可用，但存在若干细节存疑。',
  });
  h.studio.sendMessage(h.threadId, { text: '在 app.ts 中增加 tested 导出' });
  const settled = await waitForThreadSettled(h.studio, h.threadId);

  assert.equal(settled.status, 'waiting_human');
  assert.equal(settled.interruptKind, 'review_unknown');
  assert.equal(settled.currentStage, 'trae_review');
  const stage = settled.stages.find(s => s.id === 'trae_review');
  assert.equal(stage?.status, 'failed');
  assert.equal(stage?.decision, 'UNKNOWN');
  assert.match(settled.pauseReason ?? '', /DECISION/u);
});

test('Trae tool failure retries twice then asks for a human instead of failing the task', async t => {
  let attempts = 0;
  const h = await createHarness(t, {
    traeReview: true,
    trae: async () => {
      attempts += 1;
      throw new Error('Trae Agent 未成功完成（已执行 0 步）');
    },
  });
  h.studio.sendMessage(h.threadId, { text: '在 app.ts 中增加 tested 导出' });
  const settled = await waitForThreadSettled(h.studio, h.threadId);

  assert.equal(attempts, 2);
  assert.equal(settled.status, 'waiting_human');
  assert.equal(settled.interruptKind, 'review_tool_failure');
  assert.equal(settled.stages.find(s => s.id === 'trae_review')?.status, 'failed');
  assert.match(settled.lastError ?? '', /连续 2 次异常/u);
});

test('the Trae stage is never invoked while the flag is off', async t => {
  const h = await createHarness(t, {
    traeReview: false,
    trae: async () => {
      throw new Error('不应被调用');
    },
  });
  h.studio.sendMessage(h.threadId, { text: '在 app.ts 中增加 tested 导出' });
  const settled = await waitForThreadSettled(h.studio, h.threadId);

  assert.deepEqual(h.calls, ['codex:plan', 'deepseek', 'antigravity']);
  assert.equal(settled.status, 'completed');
  assert.equal(settled.stages.some(s => s.id === 'trae_review'), false);
});

// ── Trae 承担开发阶段（JWS_DEV_AGENT=trae） ─────────────────────────────

test('Trae develops the workspace and the artifact belongs to the trae_dev stage', async t => {
  const h = await createHarness(t, {
    traeReview: false,
    devAgent: 'trae',
    trae: async req => {
      assert.equal(req.role, 'dev');
      writeFileSync(join(req.cwd, 'app.ts'), 'export const v = 1;\nexport const tested = true;\n', 'utf8');
      return '已修改 app.ts 导出 tested，并运行 tsc 通过。';
    },
  });
  h.studio.sendMessage(h.threadId, { text: '在 app.ts 中增加 tested 导出' });
  const settled = await waitForThreadSettled(h.studio, h.threadId);

  // DeepSeek 完全不参与开发，只在 Codex 规划与 Antigravity 验收之间插一道 Trae。
  assert.deepEqual(h.calls, ['codex:plan', 'trae:dev', 'antigravity']);
  assert.equal(settled.status, 'completed');
  assert.equal(settled.reviewDecision, 'PASS');

  const dev = settled.stages.find(s => s.id === 'trae_dev');
  assert.equal(dev?.status, 'completed');
  assert.equal(dev?.actor, 'Trae');
  assert.equal(dev?.artifactName, '03-trae-dev-r1.md');
  assert.equal(settled.stages.some(s => s.id === 'deepseek_dev'), false);
  // 改动必须计入可归属路径，否则项目交付会判成「没有可归属的项目改动」。
  assert.deepEqual(settled.reviewedPaths, ['app.ts']);
  assert.ok(existsSync(join(h.studioDataDir, 'artifacts', h.threadId, '03-trae-dev-r1.md')));
  assert.match(h.studio.readArtifact(h.threadId, '03-trae-dev-r1.md').content, /tested/u);
});

test('a Trae development failure suspends the thread instead of running review on untouched code', async t => {
  const h = await createHarness(t, {
    traeReview: false,
    devAgent: 'trae',
    trae: async () => {
      throw new Error('trae-cli exited with code 1');
    },
  });
  h.studio.sendMessage(h.threadId, { text: '在 app.ts 中增加 tested 导出' });
  const settled = await waitForThreadSettled(h.studio, h.threadId);

  assert.equal(settled.status, 'waiting_human');
  assert.equal(settled.interruptKind, 'dev_tool_failure');
  assert.equal(settled.currentStage, 'trae_dev');
  assert.equal(settled.stages.find(s => s.id === 'trae_dev')?.status, 'failed');
  // 开发没产出就不能进验收：Antigravity 一次都不能被调用。
  assert.deepEqual(h.calls, ['codex:plan', 'trae:dev']);
  assert.match(settled.pauseReason ?? '', /trae-cli exited with code 1/u);
});

test('a REWORK verdict sends Trae development into a second round', async t => {
  let devRound = 0;
  let reviewRound = 0;
  const h = await createHarness(t, {
    traeReview: false,
    devAgent: 'trae',
    trae: async req => {
      devRound += 1;
      writeFileSync(join(req.cwd, 'app.ts'), `export const v = ${String(devRound)};\nexport const tested = true;\n`, 'utf8');
      return `第 ${devRound} 轮开发完成。`;
    },
    antigravity: async () => {
      reviewRound += 1;
      return reviewRound === 1
        ? 'app.ts 缺少边界处理。\nDECISION: REWORK'
        : '已修订，符合计划。\nDECISION: PASS';
    },
  });
  h.studio.sendMessage(h.threadId, { text: '在 app.ts 中增加 tested 导出' });
  const first = await waitForThreadSettled(h.studio, h.threadId);

  assert.equal(first.status, 'needs_rework');
  assert.equal(first.reviewDecision, 'REWORK');
  assert.equal(devRound, 1);
  assert.equal(h.studio.readArtifact(h.threadId, '03-trae-dev-r1.md').content.includes('第 1 轮开发完成'), true);

  h.studio.reworkThread(h.threadId, '补上边界处理');
  const second = await waitForThreadSettled(h.studio, h.threadId);

  assert.equal(second.status, 'completed');
  assert.equal(second.round, 2);
  assert.equal(second.reviewDecision, 'PASS');
  // 返工轮必须重新调用 Trae 开发，并生成第二份产物。
  assert.equal(devRound, 2);
  assert.deepEqual(h.calls, ['codex:plan', 'trae:dev', 'antigravity', 'trae:dev', 'antigravity']);
  assert.ok(existsSync(join(h.studioDataDir, 'artifacts', h.threadId, '03-trae-dev-r2.md')));
  assert.match(h.studio.readArtifact(h.threadId, '03-trae-dev-r2.md').content, /第 2 轮/u);
});

test('review-only rerun skips the trae_dev stage and keeps the existing artifact', async t => {
  const h = await createHarness(t, {
    traeReview: false,
    devAgent: 'trae',
    trae: async req => {
      writeFileSync(join(req.cwd, 'app.ts'), 'export const tested = true;\n', 'utf8');
      return '已完成开发。';
    },
  });
  h.studio.sendMessage(h.threadId, { text: '在 app.ts 中增加 tested 导出' });
  await waitForThreadSettled(h.studio, h.threadId);

  // 模拟服务重启：流水线在验收阶段被标记为 cancelled。
  const raw = h.studio.getThread(h.threadId);
  raw.status = 'cancelled';
  raw.interruptKind = 'cancelled';
  raw.currentStage = 'antigravity_review';
  raw.reviewDecision = null;
  raw.pauseReason = '服务重启，流水线在验收阶段中断';

  h.studio.resumeThread(h.threadId);
  const settled = await waitForThreadSettled(h.studio, h.threadId);

  // 开发阶段一次都不该被重跑：trae:dev 全程只出现一次。
  assert.equal(h.calls.filter(c => c === 'trae:dev').length, 1);
  const dev = settled.stages.find(s => s.id === 'trae_dev');
  assert.equal(dev?.status, 'skipped');
  // 跳过的阶段不重挂 artifactName，产物靠 artifacts 列表回退（project-work-items 的取证路径依赖这点）。
  assert.equal(dev?.artifactName ?? null, null);
  const devArtifact = [...settled.artifacts].reverse().find(a => a.stageId === 'trae_dev');
  assert.equal(devArtifact?.name, '03-trae-dev-r1.md');
  assert.ok(existsSync(join(h.studioDataDir, 'artifacts', h.threadId, '03-trae-dev-r1.md')));
  assert.equal(settled.status, 'completed');
  assert.equal(settled.reviewDecision, 'PASS');
});
