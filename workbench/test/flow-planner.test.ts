import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveStudioConfig } from '../server/config.ts';
import { DirectorError } from '../server/director-db.ts';
import { DirectorService } from '../server/director-engine.ts';
import { buildHeuristicFlowPlan, buildHeuristicFlowSuite, parseAndValidateFlowPlan } from '../server/flow-planner.ts';
import { execGit } from '../server/git.ts';
import { createStudioApiHandler } from '../server/handler.ts';
import type { PipelineRunners } from '../server/runners.ts';
import { StudioService } from '../server/studio.ts';
import { LiveWorkspaceMonitor } from '../server/watcher.ts';
import type { AgentManifest, GenerateFlowResponse } from '../shared/director.ts';

async function initGitRepo(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await execGit(dir, ['init', '-b', 'main']);
  await execGit(dir, ['config', 'user.email', 'test@jws.local']);
  await execGit(dir, ['config', 'user.name', 'JwsTest']);
  writeFileSync(join(dir, 'src.mjs'), 'export const v = 1;\n', 'utf8');
  writeFileSync(join(dir, 'app.test.mjs'), "import test from 'node:test';\ntest('ok', () => {});\n", 'utf8');
  await execGit(dir, ['add', '-A']);
  await execGit(dir, ['commit', '-m', 'init']);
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

const sampleAgents: AgentManifest[] = [
  {
    id: 'project-lead-builtin',
    version: '1.0.0',
    name: '主 Agent',
    category: 'lead',
    summary: 'lead',
    systemPrompt: 'lead',
    skills: [],
    requiredCapabilities: [],
    contextContract: [],
    permissionCap: { canWriteCode: false, canRunGit: false, canRunShell: false, canAccessNetwork: false, maxRiskTier: 'medium' },
    createdBy: 'system',
    updatedAt: 1,
  },
  {
    id: 'dev-builtin',
    version: '1.0.0',
    name: '开发',
    category: 'engineering',
    summary: 'dev',
    systemPrompt: 'dev',
    skills: [],
    requiredCapabilities: [],
    contextContract: [],
    permissionCap: { canWriteCode: true, canRunGit: true, canRunShell: true, canAccessNetwork: false, maxRiskTier: 'medium' },
    createdBy: 'system',
    updatedAt: 1,
  },
  {
    id: 'qa-readonly',
    version: '1.0.0',
    name: '只读验收',
    category: 'qa',
    summary: 'qa',
    systemPrompt: 'qa',
    skills: [],
    requiredCapabilities: [],
    contextContract: [],
    permissionCap: { canWriteCode: false, canRunGit: false, canRunShell: false, canAccessNetwork: false, maxRiskTier: 'low' },
    createdBy: 'system',
    updatedAt: 1,
  },
];

function createFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'jws-flow-planner-'));
  const repoDir = join(root, 'game-repo');
  const config = resolveStudioConfig({
    jwsRoot: root,
    projectsRoot: root,
    hubDataDir: join(root, 'hub-data'),
    studioDataDir: join(root, 'studio'),
  });
  const services: DirectorService[] = [];
  const createService = () => {
    const svc = new DirectorService(config, dummyRunners);
    services.push(svc);
    return svc;
  };
  t.after(async () => {
    for (const svc of services) await svc.dispose().catch(() => {});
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

test('parseAndValidateFlowPlan extracts fenced JSON, normalizes unknown agents, and strips cycles', () => {
  const raw = [
    '下面是为您拆解的流程图：',
    '```json',
    JSON.stringify({
      title: '僵尸生存主线',
      kind: 'blueprint',
      rationale: '拆分为冻结、并行开发和验收四步',
      nodes: [
        { id: 'n1', title: '冻结基线', assignedAgentId: 'project-lead-builtin' },
        { id: 'n2', title: '核心移动与射击', assignedAgentId: 'nonexistent-agent' },
        { id: 'n3', title: '只读验收', assignedAgentId: 'qa-readonly' },
      ],
      edges: [
        { from: 'n1', to: 'n2', label: '开始' },
        { from: 'n2', to: 'n3', label: '验收' },
        { from: 'n3', to: 'n1', label: '非法环回' },
      ],
    }),
    '```',
  ].join('\n');

  const parsed = parseAndValidateFlowPlan(raw, '兜底标题', sampleAgents, 2.0);
  assert.ok(parsed);
  assert.equal(parsed.title, '僵尸生存主线');
  assert.equal(parsed.kind, 'blueprint');
  assert.equal(parsed.nodes.length, 3);
  // Unknown agent must be constrained back to valid dev-builtin
  assert.equal(parsed.nodes[1]!.assignedAgentId, 'dev-builtin');
  // Cycle edge n3 -> n1 must be dropped automatically
  assert.equal(parsed.edges.length, 2);
  assert.equal(parsed.edges.some(e => e.from === 'n3' && e.to === 'n1'), false);
});

test('buildHeuristicFlowPlan creates parallel DAG from natural language and appends node on conversational modify', () => {
  const plan = buildHeuristicFlowPlan(
    '做一款打僵尸生存小游戏，包含移动射击、波次刷怪和血条 HUD',
    null,
    sampleAgents,
    3.0,
  );
  assert.equal(plan.kind, 'blueprint');
  assert.ok(plan.nodes.length >= 4);
  assert.ok(plan.edges.length >= 4);

  // Conversational edit on existing flow: "在最后加一个压力测试"
  const existingFlow = {
    id: 'flow-1',
    projectId: 'dp-1',
    title: plan.title,
    kind: plan.kind,
    version: 1,
    nodes: plan.nodes.map(n => ({ ...n, status: 'pending' as const, artifactIds: [], retryCount: 0 })),
    edges: plan.edges,
    updatedAt: Date.now(),
  };
  const modified = buildHeuristicFlowPlan('再加一个压力性能测试', existingFlow, sampleAgents, 3.0);
  assert.equal(modified.nodes.length, plan.nodes.length + 1);
  assert.equal(modified.edges.length, plan.edges.length + 1);
  assert.match(modified.nodes[modified.nodes.length - 1]!.title, /压力性能测试/);
});

test('DirectorService.generateFlowFromPrompt & HTTP POST /flows/generate replace/new_flow and enforce active-run guard', async t => {
  const f = createFixture(t);
  await initGitRepo(f.repoDir);
  const director = f.createService();
  const detail = director.createProject({ name: 'AutoFlow', cwd: f.repoDir, testCommand: 'node --test app.test.mjs' });
  const pid = detail.project.id;

  // Replace default 1-node flow via service
  const generated = await director.generateFlowFromPrompt(pid, {
    prompt: '做一个命令行工具，包含参数解析、文件处理与前端预览界面',
    mode: 'replace',
  });
  assert.ok(generated.detail.flow.nodes.length >= 4);
  assert.ok(generated.detail.flow.edges.length >= 4);
  assert.ok(generated.detail.events.some(e => e.type === 'lead_flow_generated'));

  // HTTP end-to-end: new_flow mode creates a second Flow automatically
  const monitor = new LiveWorkspaceMonitor();
  const studio = new StudioService(f.config, dummyRunners, monitor, undefined, null);
  t.after(() => monitor.dispose());
  const handler = createStudioApiHandler({ config: f.config, studio, monitor, devMode: false, director });
  const server = createServer((req, res) => {
    void handler(req, res).then(handled => {
      if (!handled) {
        res.statusCode = 404;
        res.end();
      }
    });
  });
  const baseUrl = await listen(server);
  t.after(() => closeServer(server));

  const res = await fetch(`${baseUrl}/api/studio/director/projects/${pid}/flows/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: '调研 WebGPU 与 WebGL2 渲染性能对比', mode: 'new_flow' }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as GenerateFlowResponse;
  assert.equal(body.detail.flows.length, 2);
  const newFlow = body.detail.flows.find(fl => fl.id === body.flowId)!;
  assert.equal(newFlow.kind, 'research');
  assert.equal(newFlow.nodes.length, 3);
  assert.equal(newFlow.edges.length, 2);

  // Guard: simulate active running state on project -> replace must reject with 409
  const runningSnapId = 'snap-guard';
  director.db.insertSnapshot({
    id: runningSnapId,
    flowId: detail.flow.id,
    flowVersion: 2,
    criteriaSha256: 'abc',
    protectedTests: [],
    agentVersions: {},
    modelParamsJson: '{}',
    resourceVersions: [],
    createdAt: Date.now(),
  });
  director.db.insertRun({
    id: 'run-active-guard',
    projectId: pid,
    flowId: detail.flow.id,
    snapshotId: runningSnapId,
    baseCommitSha: '0000',
    integrationBranch: 'jws/int/test',
    status: 'running',
    reservedBudgetUsd: 0.1,
    actualCostUsd: 0,
    budgetLimitUsd: 2,
    startedAt: Date.now(),
  });
  await assert.rejects(
    () => director.generateFlowFromPrompt(pid, { prompt: '重画流程', mode: 'replace' }),
    err => err instanceof DirectorError && err.status === 409,
  );
});

test('Lead agent auto-planning assigns differentiated specialized agents and requiredSkills across subsystems', async t => {
  const f = createFixture(t);
  await initGitRepo(f.repoDir);
  const director = f.createService();
  const detail = director.createProject({ name: 'SpecializedFlow', cwd: f.repoDir, testCommand: 'node --test app.test.mjs' });

  const res = await director.generateFlowFromPrompt(detail.project.id, {
    prompt: '用 Godot 开发打僵尸游戏，包含敌人寻路 AI、HUD 血条界面和背景音效',
    mode: 'replace',
  });

  const nodes = res.detail.flow.nodes;
  const assignedIds = nodes.map(n => n.assignedAgentId);
  // Different subsystems receive distinct specialized roles & skills rather than one generic dev-builtin
  assert.ok(assignedIds.includes('dev-gameplay-ai'));
  assert.ok(assignedIds.includes('dev-frontend-ui'));
  assert.ok(assignedIds.includes('dev-tech-art-audio'));
  assert.ok(assignedIds.includes('qa-readonly'));

  const aiNode = nodes.find(n => n.assignedAgentId === 'dev-gameplay-ai')!;
  const uiNode = nodes.find(n => n.assignedAgentId === 'dev-frontend-ui')!;
  const audioNode = nodes.find(n => n.assignedAgentId === 'dev-tech-art-audio')!;
  assert.ok((aiNode.requiredSkills ?? []).length >= 1);
  assert.ok((uiNode.requiredSkills ?? []).some(s => s.includes('ui') || s.includes('feel') || s.includes('input')));
  assert.ok((audioNode.requiredSkills ?? []).some(s => s.includes('audio') || s.includes('shader') || s.includes('assets')));
});

test('buildHeuristicFlowSuite splits game requirements into coordinated domain Flows', t => {
  const f = createFixture(t);
  const director = f.createService();
  const agents = director.listAgents();

  const suite = buildHeuristicFlowSuite(
    '用 Godot 做一个 2D 横版动作游戏，带音效、Shader、背包界面和导出到 itch.io',
    agents,
    3,
  );
  const slugs = suite.flows.map(fl => fl.slug);
  assert.ok(slugs.includes('blueprint'));
  assert.ok(slugs.includes('gameplay'));
  assert.ok(slugs.includes('frontend'));
  assert.ok(slugs.includes('art_audio'));
  assert.ok(slugs.includes('qa'));
  assert.ok(slugs.includes('release'));

  const qaFlow = suite.flows.find(fl => fl.slug === 'qa')!;
  const relFlow = suite.flows.find(fl => fl.slug === 'release')!;
  assert.ok(qaFlow.upstreamSlugs.includes('gameplay'));
  assert.ok(qaFlow.upstreamSlugs.includes('frontend'));
  assert.ok(qaFlow.upstreamSlugs.includes('art_audio'));
  assert.deepEqual(relFlow.upstreamSlugs, ['qa']);
});

test('buildHeuristicFlowSuite splits web SaaS software without irrelevant art_audio Flow', t => {
  const f = createFixture(t);
  const director = f.createService();
  const agents = director.listAgents();

  const suite = buildHeuristicFlowSuite(
    '开发一个 Web 任务管理看板应用，支持前后端接口、数据库权限控制',
    agents,
    2.5,
  );
  const kinds = suite.flows.map(fl => fl.kind);
  assert.ok(kinds.includes('blueprint'));
  assert.ok(kinds.includes('backend'));
  assert.ok(kinds.includes('frontend'));
  assert.ok(kinds.includes('qa'));
  assert.ok(!kinds.includes('art_audio'));
  assert.ok(!kinds.includes('gameplay'));
});

test('HTTP POST /flows/generate with mode=split_suite persists multi-Flow suite and upstreamFlowIds', async t => {
  const f = createFixture(t);
  await initGitRepo(f.repoDir);
  const director = f.createService();
  const detail = director.createProject({ name: 'SuiteHttpProj', cwd: f.repoDir, testCommand: 'node --test app.test.mjs' });
  const monitor = new LiveWorkspaceMonitor();
  const studio = new StudioService(f.config, dummyRunners, monitor, undefined, null);
  t.after(() => monitor.dispose());
  const handler = createStudioApiHandler({ config: f.config, studio, monitor, devMode: false, director });
  const server = createServer((req, res) => {
    void handler(req, res).then(handled => {
      if (!handled) {
        res.statusCode = 404;
        res.end();
      }
    });
  });
  const baseUrl = await listen(server);
  t.after(() => closeServer(server));

  const res = await fetch(`${baseUrl}/api/studio/director/projects/${detail.project.id}/flows/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt: '用 Godot 开发平台跳跃游戏，带血条 HUD 界面并支持发布打包',
      mode: 'split_suite',
    }),
  });
  assert.equal(res.status, 200);
  const payload = (await res.json()) as GenerateFlowResponse;
  assert.ok((payload.createdFlowIds ?? []).length >= 4);

  const createdFlows = payload.detail.flows.filter(fl => (payload.createdFlowIds ?? []).includes(fl.id));
  const kinds = createdFlows.map(fl => fl.kind);
  assert.equal(kinds[0], 'blueprint');
  assert.ok(kinds.includes('gameplay'));
  assert.ok(kinds.includes('frontend'));
  assert.ok(kinds.includes('qa'));
  assert.ok(kinds.includes('release'));

  const qaFlow = createdFlows.find(fl => fl.kind === 'qa')!;
  const gameplayFlow = createdFlows.find(fl => fl.kind === 'gameplay')!;
  assert.ok((qaFlow.upstreamFlowIds ?? []).includes(gameplayFlow.id));
  assert.ok(payload.detail.events.some(e => e.type === 'lead_flow_suite_generated'));
});

test('Lead agent auto-planning assigns general non-game specialized agents across non-game prompts', async t => {
  const f = createFixture(t);
  await initGitRepo(f.repoDir);
  const director = f.createService();
  const detail = director.createProject({ name: 'GeneralSoftwareFlow', cwd: f.repoDir, testCommand: 'node --test app.test.mjs' });

  const res = await director.generateFlowFromPrompt(detail.project.id, {
    prompt: '制作一个 Python AI 数据清洗工具，包含管理后台美化界面以及安全审计压力测试',
    mode: 'replace',
  });

  const assignedIds = res.detail.flow.nodes.map(n => n.assignedAgentId);
  assert.ok(assignedIds.includes('dev-python-ai'));
  assert.ok(assignedIds.includes('dev-ui-design'));
  assert.ok(assignedIds.includes('qa-test-security'));
});
