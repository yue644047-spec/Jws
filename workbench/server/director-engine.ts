import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type {
  AgentCategory,
  AgentContextContractItem,
  AgentHireCheckResult,
  AgentManifest,
  AgentPermissionCap,
  ApprovalDecisionBy,
  ApprovalGate,
  ApprovalPolicy,
  Artifact,
  Checkpoint,
  CheckpointRollbackPreview,
  CheckpointRollbackResult,
  CopiedResourceMeta,
  CreateDirectorProjectInput,
  DirectorBackupInfo,
  DirectorProject,
  DirectorProjectDetail,
  DirectorProjectLifecycle,
  DistillProjectSummaryResult,
  ExistingProjectOnboardResult,
  FlowEdge,
  FlowGraph,
  FlowKind,
  FlowNode,
  FlowPatchRequest,
  GenerateFlowInput,
  GenerateFlowResponse,
  L3MemoryGrant,
  LoadedSkillExcerpt,
  LocalRepoHealth,
  ModelCapabilityEntry,
  ProjectDeliveryOverview,
  ProjectMemoryEntry,
  ProjectMemorySection,
  ResourceAsset,
  ResourceKind,
  Run,
  RunContextSnapshot,
  SkillCatalogItem,
  StaleImpactReport,
  StartDirectorRunInput,
  TaskAttempt,
} from '../shared/director.ts';
import type { StudioConfig } from './config.ts';
import { isAllowedProjectPath } from './config.ts';
import {
  authorPureTextSkill,
  checkBeforeHiring,
  claimResourceToProject,
  describeAgentRoleBoundary,
  diffResourceRevisions,
  hireOrUpdateAgent,
  initLocalGitRepository,
  inspectExistingRepository,
  recommendAgentForTask,
  resolveAgentExecutionTrack,
  resolveAgentSkillContext,
  rollbackResourceAsset,
  saveResourceRevision,
  scanExternalSkillPackage,
  scanLocalRepositories,
  scanLocalSkills,
  trialChatAgent,
  upgradeAgentFromFeedback,
  type AgentExecutionTrack,
} from './director-assets.ts';
import { DirectorDatabase, DirectorError } from './director-db.ts';
import {
  collectProtectedDiff,
  commitWorktreeChanges,
  createIntegrationBranch,
  createNodeWorktree,
  createPersistentCheckpointRef,
  executeSafeCheckpointRollback,
  inspectBaseline,
  mergeBranchIntoIntegration,
  mergeIntegrationIntoMain,
  previewCheckpointRollback,
  runManagedCommand,
} from './director-git.ts';
import { inspectModelMatrix, selectCompatibleFallback } from './model-adapter.ts';
import {
  planFlowSuiteWithLeadAgent,
  planFlowWithLeadAgent,
  type FlowPlanResult,
} from './flow-planner.ts';
import type { PipelineRunners } from './runners.ts';
import {
  beginToolInvocation,
  evaluateApprovalDecision,
  finishToolInvocation,
  hashContent,
  hashFile,
  sanitizeLogText,
  snapshotProtectedTests,
  verifyApprovedGate,
  verifyProtectedTests,
} from './tool-gateway.ts';

export interface DirectorDevelopRequest {
  run: Run;
  node: FlowNode;
  attempt: TaskAttempt;
  worktreePath: string;
  prompt: string;
  acceptanceCriteria: string[];
  assignedAgent?: AgentManifest;
  executionTrack?: AgentExecutionTrack;
  upstreamContext?: string;
  loadedSkills?: LoadedSkillExcerpt[];
  sharedMemories?: ProjectMemoryEntry[];
  l3Authorized?: boolean;
  previousError?: string;
  signal: AbortSignal;
}

export interface DirectorDevelopResult {
  summary: string;
  costUsd: number;
  providerRequestId?: string;
}

export interface DirectorReviewRequest {
  run: Run;
  node: FlowNode;
  attempt: TaskAttempt;
  worktreePath: string;
  acceptanceCriteria: string[];
  assignedAgent?: AgentManifest;
  executionTrack?: AgentExecutionTrack;
  upstreamContext?: string;
  loadedSkills?: LoadedSkillExcerpt[];
  sharedMemories?: ProjectMemoryEntry[];
  l3Authorized?: boolean;
  testStdout: string;
  testStderr: string;
  signal: AbortSignal;
}

export interface DirectorReviewResult {
  verdict: 'PASS' | 'REWORK';
  summary: string;
  costUsd: number;
  providerRequestId?: string;
}

export interface DirectorAdapters {
  develop: (req: DirectorDevelopRequest) => Promise<DirectorDevelopResult>;
  review: (req: DirectorReviewRequest) => Promise<DirectorReviewResult>;
  planFlow?: (req: {
    project: DirectorProject;
    prompt: string;
    existingFlow: FlowGraph | null;
    agents: AgentManifest[];
    memories: ProjectMemoryEntry[];
    kind?: FlowKind;
  }) => Promise<FlowPlanResult>;
}

function createDefaultAdapters(runners: PipelineRunners): DirectorAdapters {
  return {
    async develop(req) {
      const track =
        req.executionTrack ??
        (req.assignedAgent ? resolveAgentExecutionTrack(req.assignedAgent) : 'code_engineering');
      const isReadonlyDesign = track === 'readonly_design';
      const roleBoundary = req.assignedAgent ? describeAgentRoleBoundary(req.assignedAgent) : '';
      const skillBlock =
        req.loadedSkills && req.loadedSkills.length > 0
          ? [
              `【当前专精岗位：${req.assignedAgent?.name ?? req.attempt.agentId}】`,
              ...req.loadedSkills.map(s => `### Skill: ${s.id} (${s.name})\n${s.excerpt}`),
            ].join('\n\n')
          : '';
      const prompt = [
        isReadonlyDesign
          ? `你正在只读规划/设计轨中执行节点任务：${req.node.title}`
          : `你正在隔离工作区中执行节点任务：${req.node.title}`,
        req.assignedAgent ? `你的岗位定位：${req.assignedAgent.name} — ${req.assignedAgent.summary}` : '',
        roleBoundary,
        `任务目标：${req.prompt}`,
        req.upstreamContext ? `上游专业岗位已交付契约与摘要：\n${req.upstreamContext}` : '',
        '冻结验收标准：',
        ...req.acceptanceCriteria.map((c, idx) => `${String(idx + 1)}. ${c}`),
        isReadonlyDesign
          ? '请输出清晰可执行的 Markdown 方案/接口契约/验收清单（严禁要求或假装修改了仓库源码），供下游工程岗位直接消费。'
          : '',
        skillBlock,
        req.previousError ? `上次失败原因，请先修复：\n${req.previousError}` : '',
      ]
        .filter(Boolean)
        .join('\n\n');

      const out = await runners.runDeepSeek({
        cwd: req.worktreePath,
        prompt,
        ...(isReadonlyDesign ? { disableTools: true, maxSteps: 1 } : {}),
        ...(req.assignedAgent?.systemPrompt ? { systemPrompt: req.assignedAgent.systemPrompt } : {}),
        projectId: req.run.projectId,
        threadId: req.run.id,
        signal: req.signal,
      });
      return {
        summary: sanitizeLogText(
          out.finalResponse.slice(0, isReadonlyDesign ? 2400 : 600) ||
            (isReadonlyDesign ? '只读规划与契约产物已生成' : '开发执行完成'),
        ),
        costUsd: isReadonlyDesign ? 0.01 : 0.02,
      };
    },

    async review(req) {
      const reviewPrompt = [
        `请作为只读独立验收官核对节点「${req.node.title}」是否满足冻结验收标准：`,
        ...req.acceptanceCriteria.map((c, idx) => `${String(idx + 1)}. ${c}`),
        req.upstreamContext ? `上游交付契约参考：\n${req.upstreamContext}` : '',
        `测试标准输出摘要：\n${req.testStdout.slice(0, 1200)}`,
        '请只读审查工作区改动并明确给出 PASS 或 REWORK 及理由。',
      ]
        .filter(Boolean)
        .join('\n\n');

      try {
        const result = await runners.runAntigravity({
          cwd: req.worktreePath,
          prompt: reviewPrompt,
          role: 'review',
          projectId: req.run.projectId,
          threadId: req.run.id,
          signal: req.signal,
        });
        const pass = /\bPASS\b/iu.test(result) && !/\bREWORK\b/iu.test(result);
        return {
          verdict: pass ? 'PASS' : 'REWORK',
          summary: sanitizeLogText(result.slice(0, 600) || (pass ? '独立验收通过' : '独立验收要求返工')),
          costUsd: 0.01,
        };
      } catch {
        const fallback = await runners.runDeepSeek({
          cwd: req.worktreePath,
          prompt: reviewPrompt,
          disableTools: true,
          projectId: req.run.projectId,
          threadId: req.run.id,
          signal: req.signal,
        });
        const pass = /\bPASS\b/iu.test(fallback.finalResponse) && !/\bREWORK\b/iu.test(fallback.finalResponse);
        return {
          verdict: pass ? 'PASS' : 'REWORK',
          summary: sanitizeLogText(fallback.finalResponse.slice(0, 600) || '只读验收完成'),
          costUsd: 0.01,
        };
      }
    },
  };
}

function topologicalOrder(nodes: readonly FlowNode[], edges: readonly FlowEdge[]): FlowNode[] {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();

  for (const node of nodes) {
    inDegree.set(node.id, 0);
    adj.set(node.id, []);
  }
  for (const edge of edges) {
    if (!byId.has(edge.from) || !byId.has(edge.to)) {
      throw new DirectorError(400, `Flow 连线引用不存在的节点: ${edge.from} -> ${edge.to}`);
    }
    adj.get(edge.from)!.push(edge.to);
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id);
  }

  const ordered: FlowNode[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    ordered.push(byId.get(id)!);
    for (const next of adj.get(id) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }

  if (ordered.length !== nodes.length) {
    throw new DirectorError(400, '可执行 Flow 存在循环依赖，无法调度执行');
  }
  return ordered;
}

interface ActiveRunControl {
  controller: AbortController;
  promise: Promise<void>;
  maxRetriesPerNode: number;
  prompt: string;
  modelAdapter: string;
  estimatedAttemptCostUsd: number;
}

export class DirectorService {
  readonly db: DirectorDatabase;
  private readonly config: StudioConfig;
  private readonly runners: PipelineRunners;
  private readonly adapters: DirectorAdapters;
  private readonly artifactsRoot: string;
  private readonly worktreesRoot: string;
  private readonly resourceAssetsRoot: string;
  private readonly activeRuns = new Map<string, ActiveRunControl>();

  constructor(config: StudioConfig, runners: PipelineRunners, customAdapters?: DirectorAdapters) {
    this.config = config;
    this.runners = runners;
    this.db = new DirectorDatabase(config.hubDataDir);
    this.adapters = customAdapters ?? createDefaultAdapters(runners);
    this.artifactsRoot = join(config.hubDataDir, 'director-artifacts');
    this.worktreesRoot = join(config.hubDataDir, 'director-worktrees');
    this.resourceAssetsRoot = join(config.hubDataDir, 'director-resources');
    mkdirSync(this.artifactsRoot, { recursive: true });
    mkdirSync(this.worktreesRoot, { recursive: true });
    mkdirSync(this.resourceAssetsRoot, { recursive: true });
  }

  recoverOnBoot(): { interruptedRuns: string[]; interruptedAttempts: string[]; unknownInvocations: string[] } {
    return this.db.recoverInterruptedOnBoot();
  }

  async dispose(): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const control of this.activeRuns.values()) {
      control.controller.abort();
      pending.push(control.promise.catch(() => {}));
    }
    await Promise.all(pending);
    this.db.close();
  }

  listProjects(): DirectorProject[] {
    return this.db.listProjects();
  }

  createProject(input: CreateDirectorProjectInput): DirectorProjectDetail {
    const name = input.name.trim();
    if (!name) throw new DirectorError(400, '项目名称不能为空');
    const cwd = input.cwd.trim();
    if (!cwd || !isAllowedProjectPath(cwd, this.config.projectsRoot, this.config.jwsRoot) || !existsSync(cwd)) {
      throw new DirectorError(400, '无效或未授权的项目目录');
    }

    const now = Date.now();
    const projectId = `dp-${randomUUID().slice(0, 8)}`;
    const flowId = `flow-${randomUUID().slice(0, 8)}`;

    const project: DirectorProject = {
      id: projectId,
      name,
      cwd,
      approvalPolicy: input.approvalPolicy ?? 'balanced',
      budgetLimitUsd: input.budgetLimitUsd ?? 2.0,
      testCommand: input.testCommand?.trim() || 'node --test',
      protectedTestPaths: (input.protectedTestPaths ?? []).map(p => p.trim()).filter(Boolean),
      leadAgentId: 'project-lead-builtin',
      createdAt: now,
      updatedAt: now,
    };

    const flow: FlowGraph = {
      id: flowId,
      projectId,
      title: '主线交付 Flow',
      version: 1,
      nodes: [
        {
          id: 'node-main',
          title: input.nodeTitle?.trim() || '核心功能实现与验证',
          plainSummary: input.nodeSummary?.trim() || '在隔离工作区实现需求并通过自动测试与只读验收',
          inputs: ['项目需求描述', '本地仓库基线'],
          outputs: ['可验证代码改动', '测试日志', '只读验收报告'],
          acceptanceCriteria: input.acceptanceCriteria?.length
            ? input.acceptanceCriteria
            : ['完成需求定义的功能实现', '全部自动化测试通过且受保护测试未被擅改', '通过独立只读验收核查'],
          budgetLimitUsd: project.budgetLimitUsd,
          timeoutMs: 120_000,
          assignedAgentId: 'dev-builtin',
          status: 'pending',
          artifactIds: [],
          retryCount: 0,
        },
      ],
      edges: [],
      updatedAt: now,
    };

    this.db.createProjectWithFlow(project, flow);
    this.db.appendEvent({
      projectId,
      type: 'project_created',
      headline: `已创建指挥台项目「${name}」`,
      plainDetail: `已初始化默认交付 Flow，内置项目主 Agent（${project.leadAgentId}）就位。`,
    });

    return this.getProjectDetail(projectId);
  }

  updateProjectPolicy(projectId: string, approvalPolicy: ApprovalPolicy): DirectorProject {
    const updated = this.db.updateProjectSettings(projectId, { approvalPolicy });
    this.db.appendEvent({
      projectId,
      type: 'policy_updated',
      headline: `审批策略已切换为「${approvalPolicy}」`,
      plainDetail: `后续黄灯中风险审批将按「${approvalPolicy}」模式处理，红灯高风险仍必须人工确认。`,
    });
    return updated;
  }

  getProjectDetail(projectId: string, afterSeq = 0): DirectorProjectDetail {
    const project = this.db.getProject(projectId);
    const flow = this.db.getPrimaryFlow(projectId);
    const flows = this.db.listFlows(projectId);
    const latestRun = this.db.getLatestRun(projectId);
    const snapshot = latestRun ? this.db.getSnapshot(latestRun.snapshotId) : null;
    const attempts = latestRun ? this.db.listAttempts(latestRun.id) : [];
    const invocations = latestRun ? this.db.listInvocations(latestRun.id) : [];
    const usageLedger = latestRun ? this.db.listUsageLedger(latestRun.id) : [];
    const gates = latestRun ? this.db.listGates(latestRun.id) : [];
    const artifacts = latestRun ? this.db.listArtifacts(latestRun.id) : [];
    const checkpoints = this.db.listCheckpoints(projectId);
    const events = this.db.listEvents(projectId, afterSeq);
    const memories = this.db.listMemories(projectId, false);
    const l3Grant = this.db.getL3Grant(projectId);
    const backups = this.db.listBackups();
    const resourceCopies = this.db.listResourceCopies(projectId);
    const stats = this.db.getProjectRunStats(projectId);
    const totalFlows = flows.length;
    const completedFlows = flows.filter(
      f => f.nodes.length > 0 && f.nodes.every(n => n.status === 'completed'),
    ).length;
    let totalNodes = 0;
    let completedNodes = 0;
    let staleNodes = 0;
    for (const f of flows) {
      for (const n of f.nodes) {
        totalNodes += 1;
        if (n.status === 'completed') completedNodes += 1;
        else if (n.status === 'stale') staleNodes += 1;
      }
    }
    const deliveryOverview: ProjectDeliveryOverview = {
      totalFlows,
      completedFlows,
      totalNodes,
      completedNodes,
      staleNodes,
      totalRuns: stats.totalRuns,
      mergedRuns: stats.mergedRuns,
      totalSpentUsd: stats.totalSpentUsd,
      latestCheckpointRef: checkpoints[0]?.gitRef ?? null,
      latestCheckpointCommit: checkpoints[0]?.commitSha ?? null,
      allFlowsCompleted: totalFlows > 0 && completedFlows === totalFlows,
    };

    return {
      project,
      flow,
      flows,
      deliveryOverview,
      latestRun,
      snapshot,
      attempts,
      invocations,
      usageLedger,
      gates,
      artifacts,
      checkpoints,
      events,
      memories,
      l3Grant,
      backups,
      resourceCopies,
    };
  }

  patchFlow(request: FlowPatchRequest): FlowGraph {
    const flow = this.db.applyFlowPatch(request);
    this.db.appendEvent({
      projectId: flow.projectId,
      type: 'flow_patched',
      headline: `已更新流程图（v${String(flow.version)}）`,
      plainDetail: `已通过乐观锁校验与环检测，共应用 ${String(request.operations.length)} 条结构变更。`,
    });
    return flow;
  }

  async freezeAndStartRun(projectId: string, input: StartDirectorRunInput): Promise<DirectorProjectDetail> {
    const prompt = input.prompt.trim();
    if (!prompt) throw new DirectorError(400, '需求说明不能为空');

    const project = this.db.getProject(projectId);
    if (project.lifecycleStatus === 'archived') {
      throw new DirectorError(409, '项目已归档，请先恢复为进行中再派单');
    }
    if (project.lifecycleStatus === 'delivered') {
      this.db.updateProjectLifecycle(projectId, { lifecycleStatus: 'active', archivedAt: null });
    }
    let flow = input.flowId?.trim() ? this.db.getFlow(input.flowId.trim()) : this.db.getPrimaryFlow(projectId);
    if (flow.projectId !== projectId) {
      throw new DirectorError(400, `Flow ${flow.id} 不属于项目 ${projectId}`);
    }
    const existingLatest = this.db.getLatestRun(projectId);
    if (existingLatest && (existingLatest.status === 'running' || existingLatest.status === 'merging_packaging')) {
      throw new DirectorError(409, `当前已有正在运行的任务 ${existingLatest.id}，请先等待完成或点击急停`);
    }

    const baseline = await inspectBaseline(project.cwd);
    if (baseline.dirty && !input.allowDirtyBaseline) {
      throw new DirectorError(
        409,
        `工作区存在未提交改动（${baseline.changedFiles.slice(0, 5).join(', ')}），请先提交或暂存后再启动自动开发`,
      );
    }

    if (input.acceptanceCriteria?.length && flow.nodes[0]) {
      flow = this.db.setFlowNodeRuntime(flow.id, flow.nodes[0].id, {
        acceptanceCriteria: input.acceptanceCriteria,
      });
    }

    for (const node of flow.nodes) {
      flow = this.db.setFlowNodeRuntime(flow.id, node.id, {
        status: 'pending',
        retryCount: 0,
        artifactIds: [],
      });
    }

    const orderedNodes = topologicalOrder(flow.nodes, flow.edges);
    if (orderedNodes.length === 0) {
      throw new DirectorError(400, 'Flow 中至少需要一个可执行节点');
    }

    const protectedPaths = input.protectedTestPaths ?? project.protectedTestPaths;
    const protectedTests = snapshotProtectedTests(project.cwd, protectedPaths);
    const criteriaBlob = JSON.stringify(orderedNodes.map(n => ({ id: n.id, criteria: n.acceptanceCriteria })));

    const runId = `run-${randomUUID().slice(0, 10)}`;
    const snapshotId = `snap-${randomUUID().slice(0, 10)}`;
    const now = Date.now();
    const requestedAdapter = input.modelAdapter?.trim() || 'deepseek-flash';
    const probeKey = requestedAdapter === 'deepseek-flash' ? 'deepseek' : requestedAdapter;
    const matrix = this.getModelMatrix();
    const fallbackEval = selectCompatibleFallback(matrix, probeKey, { requiresTools: true });
    const modelAdapter =
      fallbackEval.usedFallback && fallbackEval.selected ? fallbackEval.selected.id : requestedAdapter;
    if (fallbackEval.usedFallback && fallbackEval.selected) {
      this.db.appendEvent({
        projectId,
        type: 'model_fallback',
        headline: `模型已自动兼容切换至 ${fallbackEval.selected.id}`,
        plainDetail: fallbackEval.reason,
      });
    }
    const budgetLimitUsd = input.budgetLimitUsd ?? project.budgetLimitUsd;

    const allManifests = this.db.listAgentManifests();
    const agentVersions: Record<string, string> = {
      [project.leadAgentId]: '1.0.0',
      'dev-builtin': '1.0.0',
      'qa-readonly': '1.0.0',
    };
    for (const node of orderedNodes) {
      const aid = node.assignedAgentId?.trim();
      if (!aid) continue;
      const found = allManifests.find(a => a.id === aid);
      if (found) agentVersions[aid] = found.version;
    }

    const snapshot: RunContextSnapshot = {
      id: snapshotId,
      flowId: flow.id,
      flowVersion: flow.version,
      criteriaSha256: hashContent(criteriaBlob),
      protectedTests,
      agentVersions,
      modelParamsJson: JSON.stringify({ modelAdapter, testCommand: project.testCommand }),
      resourceVersions: [],
      createdAt: now,
    };
    this.db.createBackup(7);
    this.db.insertSnapshot(snapshot);

    const integrationBranch = await createIntegrationBranch(project.cwd, runId, baseline.headSha);
    const run: Run = {
      id: runId,
      projectId,
      flowId: flow.id,
      snapshotId,
      baseCommitSha: baseline.headSha,
      integrationBranch,
      status: 'running',
      reservedBudgetUsd: 0,
      actualCostUsd: 0,
      budgetLimitUsd,
      summary: prompt,
      startedAt: now,
    };
    this.db.insertRun(run);

    this.db.appendEvent({
      projectId,
      runId,
      type: 'run_frozen_started',
      headline: '需求与验收清单已冻结，开始隔离自动推进',
      plainDetail: `基线提交 ${baseline.headSha.slice(0, 8)}，已锁定 ${String(protectedTests.length)} 个受保护测试文件，预算上限 $${budgetLimitUsd.toFixed(2)}。`,
    });

    this.launchRunExecution(run, {
      prompt,
      maxRetriesPerNode: input.maxRetriesPerNode ?? 3,
      modelAdapter,
      estimatedAttemptCostUsd: input.estimatedAttemptCostUsd ?? 0.05,
    });

    return this.getProjectDetail(projectId);
  }

  async emergencyStop(runId: string): Promise<DirectorProjectDetail> {
    const run = this.db.getRun(runId);
    const control = this.activeRuns.get(runId);
    if (control) {
      control.controller.abort();
    }

    const attempts = this.db.listAttempts(runId);
    const nonTerminal = new Set(['queued', 'running', 'verifying', 'reviewing']);
    for (const attempt of attempts) {
      if (nonTerminal.has(attempt.status)) {
        this.db.updateAttemptStatus(attempt.id, 'interrupted', { errorSummary: '用户触发红色一键急停，现场已保留' });
      }
    }

    for (const ledger of this.db.listUsageLedger(runId)) {
      if (ledger.status === 'reserved') {
        this.db.releaseBudget(ledger.id);
      }
    }

    if (run.status === 'running' || run.status === 'merging_packaging') {
      this.db.updateRunStatus(runId, 'interrupted', {
        summary: '已触发一键急停：进程已中止，Worktree 代码现场完整保留',
        finishedAt: Date.now(),
      });
    }

    this.db.appendEvent({
      projectId: run.projectId,
      runId,
      type: 'emergency_stopped',
      headline: '已触发一键急停，现场完整保留',
      plainDetail: '在途执行进程与模型请求已立即中止，原有 Worktree 改动未删除，可选择从现场恢复。',
    });

    if (control) {
      await control.promise.catch(() => {});
    }

    return this.getProjectDetail(run.projectId);
  }

  async resumeRun(runId: string, options?: { estimatedAttemptCostUsd?: number }): Promise<DirectorProjectDetail> {
    const run = this.db.getRun(runId);
    if (run.status !== 'interrupted' && run.status !== 'needs_intervention') {
      throw new DirectorError(409, `Run ${runId} 当前状态为 ${run.status}，不需要或不允许从中断现场恢复`);
    }
    if (this.activeRuns.has(runId)) {
      throw new DirectorError(409, `Run ${runId} 正在执行中`);
    }

    const pendingGates = this.db.listGates(runId).filter(g => g.status === 'pending');
    if (pendingGates.length > 0) {
      throw new DirectorError(409, `仍有待审批闸门（${pendingGates[0]!.title}），请先完成审批再恢复`);
    }

    this.db.updateRunStatus(runId, 'running', { finishedAt: null });
    this.db.appendEvent({
      projectId: run.projectId,
      runId,
      type: 'run_resumed',
      headline: '正在从保留的 Worktree 现场新建尝试恢复运行',
      plainDetail: '历史终态记录保持只读不动，系统已创建新一轮 TaskAttempt 接着未完成节点继续推进。',
    });

    this.launchRunExecution(run, {
      prompt: run.summary || '继续完成本轮未完结节点',
      maxRetriesPerNode: 3,
      modelAdapter: 'deepseek-flash',
      estimatedAttemptCostUsd: options?.estimatedAttemptCostUsd ?? 0.05,
    });

    return this.getProjectDetail(run.projectId);
  }

  decideGate(gateId: string, decision: 'approved' | 'rejected', decidedBy: ApprovalDecisionBy = 'user'): DirectorProjectDetail {
    const gate = this.db.getGate(gateId);
    const run = this.db.getRun(gate.runId);
    if (gate.status !== 'pending') {
      throw new DirectorError(409, `审批闸门 ${gateId} 已处理（${gate.status}）`);
    }
    if (Date.now() > gate.expiresAt) {
      this.db.updateGateDecision(gateId, 'expired');
      throw new DirectorError(403, `审批闸门 ${gateId} 已过期`);
    }

    if (gate.kind === 'final_delivery' && decision === 'approved' && decidedBy !== 'user') {
      throw new DirectorError(403, '红灯最终交付验收必须由用户本人确认，AI 不能代批');
    }

    const updatedGate = this.db.updateGateDecision(gateId, decision, decidedBy);

    if (gate.kind === 'test_change') {
      if (decision === 'approved') {
        verifyApprovedGate(updatedGate, gate.payloadJson);
        const payload = JSON.parse(gate.payloadJson) as { worktreePath?: string; protectedPaths?: string[] };
        if (payload.worktreePath && Array.isArray(payload.protectedPaths)) {
          const refreshed = snapshotProtectedTests(payload.worktreePath, payload.protectedPaths);
          this.db.updateSnapshotProtectedTests(run.snapshotId, refreshed);
        }
        if (gate.nodeId) {
          this.db.setFlowNodeRuntime(run.flowId, gate.nodeId, { status: 'pending' });
        }
        this.db.appendEvent({
          projectId: run.projectId,
          runId: run.id,
          ...(gate.nodeId ? { nodeId: gate.nodeId } : {}),
          type: 'gate_approved',
          headline: `已放行测试变更审批（${decidedBy}）`,
          plainDetail: '已刷新受保护测试基线哈希，可点击恢复执行继续验证与独立验收。',
        });
      } else {
        this.db.appendEvent({
          projectId: run.projectId,
          runId: run.id,
          type: 'gate_rejected',
          headline: '已驳回受保护测试修改',
          plainDetail: '开发阶段对受保护测试的更改未获批准，需恢复测试后再试。',
        });
      }
    } else if (gate.kind === 'final_delivery') {
      if (decision === 'approved') {
        verifyApprovedGate(updatedGate, gate.payloadJson);
        this.db.updateRunStatus(run.id, 'accepted', {
          summary: '用户最终验收通过，本轮交付正式完成',
          finishedAt: Date.now(),
        });
        this.db.appendEvent({
          projectId: run.projectId,
          runId: run.id,
          type: 'run_accepted',
          headline: '用户最终验收通过',
          plainDetail: '本轮交付已正式验收（Run = accepted），已解锁合入主分支与推送远程权限。',
        });
      } else {
        this.db.updateRunStatus(run.id, 'discussing', {
          summary: '用户退回交付，回到需求讨论阶段',
          finishedAt: Date.now(),
        });
        this.db.appendEvent({
          projectId: run.projectId,
          runId: run.id,
          type: 'gate_rejected',
          headline: '已退回本轮交付',
          plainDetail: '已回到讨论状态，可根据反馈调整需求后重跑。',
        });
      }
    } else if (gate.kind === 'stale_reassess') {
      if (decision === 'approved') {
        const payload = JSON.parse(gate.payloadJson) as {
          flowId?: string;
          affectedNodeIds?: string[];
          affectedFlows?: Array<{ flowId: string; nodeIds: string[] }>;
        };
        let resetCount = 0;
        if (Array.isArray(payload.affectedFlows) && payload.affectedFlows.length > 0) {
          for (const af of payload.affectedFlows) {
            if (af.flowId && Array.isArray(af.nodeIds) && af.nodeIds.length > 0) {
              this.db.resetStaleNodesToPending(af.flowId, af.nodeIds);
              resetCount += af.nodeIds.length;
            }
          }
        } else if (payload.flowId) {
          this.db.resetStaleNodesToPending(payload.flowId, payload.affectedNodeIds);
          resetCount = (payload.affectedNodeIds ?? []).length;
        }
        const flowCount = payload.affectedFlows?.length ?? (payload.flowId ? 1 : 0);
        this.db.appendEvent({
          projectId: run.projectId,
          runId: run.id,
          type: 'stale_reassess_approved',
          headline: `已批准受影响节点重做（${decidedBy}）`,
          plainDetail: `已跨越 ${String(flowCount)} 条 Flow 将 ${String(resetCount)} 个过期（stale）节点重置为待执行状态。`,
        });
      } else {
        this.db.appendEvent({
          projectId: run.projectId,
          runId: run.id,
          type: 'gate_rejected',
          headline: '暂缓重做受影响节点',
          plainDetail: '下游节点保留 stale 标记，可先调整流程或需求后再派单。',
        });
      }
    }

    return this.getProjectDetail(run.projectId);
  }

  async waitForRunIdle(runId: string): Promise<void> {
    const active = this.activeRuns.get(runId);
    if (active) await active.promise;
  }

  private launchRunExecution(
    run: Run,
    opts: { prompt: string; maxRetriesPerNode: number; modelAdapter: string; estimatedAttemptCostUsd: number },
  ): void {
    const controller = new AbortController();
    const promise = this.executeRun(run.id, { ...opts, signal: controller.signal }).finally(() => {
      this.activeRuns.delete(run.id);
    });
    this.activeRuns.set(run.id, { controller, promise, ...opts });
  }

  private writeArtifactFile(runId: string, name: string, content: string): { filePath: string; sha256: string; bytes: number } {
    const dir = join(this.artifactsRoot, runId);
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, name);
    const buf = Buffer.from(content, 'utf8');
    writeFileSync(filePath, buf);
    return { filePath, sha256: hashFile(filePath), bytes: buf.byteLength };
  }

  private async executeRun(
    runId: string,
    opts: { prompt: string; maxRetriesPerNode: number; modelAdapter: string; estimatedAttemptCostUsd: number; signal: AbortSignal },
  ): Promise<void> {
    const run = this.db.getRun(runId);
    const project = this.db.getProject(run.projectId);
    const snapshot = this.db.getSnapshot(run.snapshotId);
    if (!snapshot) throw new DirectorError(500, '缺少 RunContextSnapshot');

    const flow = this.db.getFlow(run.flowId);
    const orderedNodes = topologicalOrder(flow.nodes, flow.edges);
    const runWorktreeDir = join(this.worktreesRoot, runId);
    const completedBranches: Array<{ nodeId: string; branchName: string }> = [];
    const upstreamDeliverables = new Map<string, string>();
    const buildUpstreamContext = (targetNodeId: string): string | undefined => {
      const parentIds = flow.edges.filter(e => e.to === targetNodeId).map(e => e.from);
      const chunks = parentIds
        .map(pid => upstreamDeliverables.get(pid))
        .filter((item): item is string => Boolean(item));
      return chunks.length > 0 ? chunks.join('\n\n---\n\n') : undefined;
    };

    for (const node of orderedNodes) {
      if (opts.signal.aborted) return;

      const latestFlow = this.db.getFlow(run.flowId);
      const currentNode = latestFlow.nodes.find(n => n.id === node.id) ?? node;
      const existingAttempts = this.db.listAttempts(runId).filter(a => a.nodeId === node.id);

      if (currentNode.status === 'completed') {
        const passed = existingAttempts.find(a => a.status === 'passed');
        if (passed && passed.branchName && passed.branchName !== run.integrationBranch) {
          completedBranches.push({ nodeId: node.id, branchName: passed.branchName });
        }
        continue;
      }

      let assignedAgent: AgentManifest;
      try {
        assignedAgent = this.db.getAgentManifest(currentNode.assignedAgentId ?? 'dev-builtin');
      } catch {
        assignedAgent = this.db.getAgentManifest('dev-builtin');
      }
      const executionTrack = resolveAgentExecutionTrack(assignedAgent);
      const upstreamContext = buildUpstreamContext(node.id);

      let previousError: string | undefined = existingAttempts[existingAttempts.length - 1]?.errorSummary;
      let nodeSucceeded = false;

      for (let retry = currentNode.retryCount; retry < opts.maxRetriesPerNode; retry++) {
        if (opts.signal.aborted) return;

        const attemptIndex = existingAttempts.length + (retry - currentNode.retryCount) + 1;
        const attemptId = `att-${randomUUID().slice(0, 10)}`;

        // 仅工程写代码轨需要创建隔离 Git Worktree；只读规划轨使用隔离暂存目录（绝不污染主工作区），只读验收轨基于当前基线审查。
        const lastAttempt = existingAttempts[existingAttempts.length - 1];
        let wt: { worktreePath: string; branchName: string };
        if (executionTrack === 'code_engineering') {
          wt =
            lastAttempt && existsSync(lastAttempt.worktreePath) && lastAttempt.branchName !== run.integrationBranch
              ? { worktreePath: lastAttempt.worktreePath, branchName: lastAttempt.branchName }
              : await createNodeWorktree(project.cwd, runWorktreeDir, runId, node.id, attemptIndex, run.integrationBranch);
        } else if (executionTrack === 'readonly_design') {
          const readonlyDir = join(runWorktreeDir, `readonly-${node.id}-a${String(attemptIndex)}`);
          mkdirSync(readonlyDir, { recursive: true });
          wt = { worktreePath: readonlyDir, branchName: run.integrationBranch };
        } else {
          wt = { worktreePath: project.cwd, branchName: run.integrationBranch };
        }

        const attempt: TaskAttempt = {
          id: attemptId,
          runId,
          nodeId: node.id,
          agentId: assignedAgent.id,
          modelAdapter: opts.modelAdapter,
          attemptIndex,
          worktreePath: wt.worktreePath,
          branchName: wt.branchName,
          idempotencyKey: `${runId}:${node.id}:a${String(attemptIndex)}`,
          status: 'running',
          timeoutMs: currentNode.timeoutMs,
          costUsd: 0,
          startedAt: Date.now(),
        };
        this.db.insertAttempt(attempt);
        this.db.setFlowNodeRuntime(run.flowId, node.id, { status: 'running', latestAttemptId: attemptId, retryCount: retry });

        let ledgerId = '';
        try {
          const ledger = this.db.reserveBudget(runId, attemptId, opts.modelAdapter, opts.estimatedAttemptCostUsd);
          ledgerId = ledger.id;
        } catch (err) {
          const msg = err instanceof Error ? err.message : '预算超限';
          this.db.updateAttemptStatus(attemptId, 'failed', { errorSummary: msg });
          this.db.setFlowNodeRuntime(run.flowId, node.id, { status: 'blocked' });
          this.db.updateRunStatus(runId, 'needs_intervention', { summary: msg, finishedAt: Date.now() });
          this.db.appendEvent({
            projectId: project.id,
            runId,
            nodeId: node.id,
            type: 'budget_circuit_broken',
            headline: '预算达到上限，已熔断等待人工干预',
            plainDetail: msg,
          });
          return;
        }

        const skillCtx = resolveAgentSkillContext(
          this.config.jwsRoot,
          this.config.hubDataDir,
          assignedAgent,
          currentNode.requiredSkills ?? [],
          `${currentNode.title} ${currentNode.plainSummary} ${opts.prompt}`,
        );
        if (skillCtx.loadedSkills.length > 0) {
          this.db.appendEvent({
            projectId: project.id,
            runId,
            nodeId: node.id,
            type: 'agent_skills_loaded',
            headline: `已为「${assignedAgent.name}」装载 ${String(skillCtx.loadedSkills.length)} 个专精技能包`,
            plainDetail: `技能清单：${skillCtx.loadedSkills.map(s => s.id).join(', ')}`,
          });
        }

        // === 分轨 A：只读规划 / 策划 / 架构文档 / 调研轨（不改代码，产出契约文档供下游消费） ===
        if (executionTrack === 'readonly_design') {
          const invPlan = beginToolInvocation(this.db, {
            attemptId,
            toolName: 'adapter.readonly_design',
            argsSummary: `${assignedAgent.name} · ${node.title} (尝试 #${String(attemptIndex)})`,
            argsPayload: JSON.stringify({ nodeId: node.id, agentId: assignedAgent.id, attemptIndex, track: executionTrack }),
            idempotencyKey: `design:${attempt.idempotencyKey}`,
            riskLevel: 'read_only',
          });

          this.db.appendEvent({
            projectId: project.id,
            runId,
            nodeId: node.id,
            type: 'attempt_started',
            headline: `只读规划轨开始：「${assignedAgent.name}」执行「${node.title}」`,
            plainDetail: '该岗位为只读设计/调研角色，仅产出契约或方案文档，不修改源码分支。',
          });

          let designResult: DirectorDevelopResult;
          try {
            const sharedMemories = this.db.listMemories(project.id, false);
            const l3Grant = this.db.getL3Grant(project.id);
            designResult = await this.adapters.develop({
              run,
              node: currentNode,
              attempt,
              worktreePath: wt.worktreePath,
              prompt: opts.prompt,
              acceptanceCriteria: currentNode.acceptanceCriteria,
              assignedAgent,
              executionTrack,
              upstreamContext,
              loadedSkills: skillCtx.loadedSkills,
              sharedMemories,
              l3Authorized: l3Grant.granted,
              previousError,
              signal: opts.signal,
            });
            finishToolInvocation(this.db, invPlan.invocation.id, 'succeeded', designResult.summary);
          } catch (err) {
            if (opts.signal.aborted) {
              finishToolInvocation(this.db, invPlan.invocation.id, 'failed', '急停中止');
              this.db.releaseBudget(ledgerId);
              const cur = this.db.getAttempt(attemptId);
              if (cur.status === 'running') this.db.updateAttemptStatus(attemptId, 'interrupted', { errorSummary: '急停中止' });
              return;
            }
            const msg = sanitizeLogText(err instanceof Error ? err.message : '只读规划执行失败');
            finishToolInvocation(this.db, invPlan.invocation.id, 'failed', msg);
            this.db.releaseBudget(ledgerId);
            this.db.updateAttemptStatus(attemptId, 'rework', { errorSummary: msg });
            previousError = msg;
            continue;
          }

          if (opts.signal.aborted) {
            this.db.releaseBudget(ledgerId);
            const cur = this.db.getAttempt(attemptId);
            if (cur.status === 'running') this.db.updateAttemptStatus(attemptId, 'interrupted');
            return;
          }

          const docMeta = this.writeArtifactFile(
            runId,
            `${node.id}-a${String(attemptIndex)}-deliverable.md`,
            `# ${node.title}\n\n- 负责岗位：${assignedAgent.name}（${assignedAgent.id}）\n- 执行轨道：只读规划/契约轨（无代码写权限）\n\n## 交付内容\n\n${designResult.summary}\n`,
          );
          const docArtifact: Artifact = {
            id: `art-${randomUUID().slice(0, 8)}`,
            runId,
            nodeId: node.id,
            kind: 'doc',
            title: `${assignedAgent.name} · 契约/方案交付物`,
            ...docMeta,
            createdAt: Date.now(),
          };
          this.db.insertArtifact(docArtifact);
          this.db.settleBudget(ledgerId, designResult.costUsd, designResult.providerRequestId);
          this.db.updateAttemptStatus(attemptId, 'passed', { costUsd: designResult.costUsd });
          this.db.setFlowNodeRuntime(run.flowId, node.id, {
            status: 'completed',
            latestAttemptId: attemptId,
            artifactIds: [...currentNode.artifactIds, docArtifact.id],
            retryCount: retry,
          });
          upstreamDeliverables.set(node.id, `【${assignedAgent.name} · ${node.title}】\n${designResult.summary}`);
          this.db.appendEvent({
            projectId: project.id,
            runId,
            nodeId: node.id,
            type: 'node_completed',
            headline: `节点「${node.title}」已由「${assignedAgent.name}」产出只读契约并移交下游`,
            plainDetail: '只读规划/设计轨已完成文档落盘，未修改工作区源码。',
          });
          nodeSucceeded = true;
          break;
        }

        // === 分轨 B：独立只读验收轨（跳过代码改动，直接校验测试并只读评审） ===
        let devResult: DirectorDevelopResult = { summary: '独立只读验收轨（跳过代码修改）', costUsd: 0 };

        if (executionTrack === 'code_engineering') {
          const invStart = beginToolInvocation(this.db, {
            attemptId,
            toolName: 'adapter.develop',
            argsSummary: `${assignedAgent.name} · ${node.title} (尝试 #${String(attemptIndex)})`,
            argsPayload: JSON.stringify({ nodeId: node.id, agentId: assignedAgent.id, attemptIndex, worktreePath: wt.worktreePath }),
            idempotencyKey: `dev:${attempt.idempotencyKey}`,
            riskLevel: 'workspace_write',
          });

          this.db.appendEvent({
            projectId: project.id,
            runId,
            nodeId: node.id,
            type: 'attempt_started',
            headline: `开始执行「${node.title}」（${assignedAgent.name} · 第 ${String(attemptIndex)} 次尝试）`,
            plainDetail: `已在隔离分支 ${wt.branchName} 派发给「${assignedAgent.name}」。`,
          });

          try {
            const sharedMemories = this.db.listMemories(project.id, false);
            const l3Grant = this.db.getL3Grant(project.id);
            devResult = await this.adapters.develop({
              run,
              node: currentNode,
              attempt,
              worktreePath: wt.worktreePath,
              prompt: opts.prompt,
              acceptanceCriteria: currentNode.acceptanceCriteria,
              assignedAgent,
              executionTrack,
              upstreamContext,
              loadedSkills: skillCtx.loadedSkills,
              sharedMemories,
              l3Authorized: l3Grant.granted,
              previousError,
              signal: opts.signal,
            });
            finishToolInvocation(this.db, invStart.invocation.id, 'succeeded', devResult.summary);
          } catch (err) {
            if (opts.signal.aborted) {
              finishToolInvocation(this.db, invStart.invocation.id, 'failed', '急停中止');
              this.db.releaseBudget(ledgerId);
              const cur = this.db.getAttempt(attemptId);
              if (cur.status === 'running') this.db.updateAttemptStatus(attemptId, 'interrupted', { errorSummary: '急停中止，保留 Worktree' });
              return;
            }
            const msg = sanitizeLogText(err instanceof Error ? err.message : '开发执行失败');
            finishToolInvocation(this.db, invStart.invocation.id, 'failed', msg);
            this.db.releaseBudget(ledgerId);
            this.db.updateAttemptStatus(attemptId, 'rework', { errorSummary: msg });
            previousError = msg;
            continue;
          }
        } else {
          this.db.appendEvent({
            projectId: project.id,
            runId,
            nodeId: node.id,
            type: 'attempt_started',
            headline: `独立只读验收轨开始：「${assignedAgent.name}」审查「${node.title}」`,
            plainDetail: '该岗位为只读验收角色，跳过源码修改，直接执行测试核验与独立审查。',
          });
        }

        if (opts.signal.aborted) {
          this.db.releaseBudget(ledgerId);
          const cur = this.db.getAttempt(attemptId);
          if (cur.status === 'running') this.db.updateAttemptStatus(attemptId, 'interrupted');
          return;
        }

        // 1) 运行自动构建与测试
        this.db.updateAttemptStatus(attemptId, 'verifying');
        const testRes = await runManagedCommand(wt.worktreePath, project.testCommand, {
          timeoutMs: currentNode.timeoutMs,
          signal: opts.signal,
        });

        if (testRes.aborted || opts.signal.aborted) {
          this.db.releaseBudget(ledgerId);
          const cur = this.db.getAttempt(attemptId);
          if (cur.status === 'verifying') this.db.updateAttemptStatus(attemptId, 'interrupted', { errorSummary: '测试执行中收到急停信号' });
          return;
        }

        const testLogText = `COMMAND: ${project.testCommand}\nEXIT: ${String(testRes.exitCode)}\n\nSTDOUT:\n${testRes.stdout}\n\nSTDERR:\n${testRes.stderr}`;
        const testLogMeta = this.writeArtifactFile(runId, `${node.id}-a${String(attemptIndex)}-test.log`, testLogText);
        const testArtifact: Artifact = {
          id: `art-${randomUUID().slice(0, 8)}`,
          runId,
          nodeId: node.id,
          kind: 'test_log',
          title: `第 ${String(attemptIndex)} 次测试日志`,
          ...testLogMeta,
          createdAt: Date.now(),
        };
        this.db.insertArtifact(testArtifact);

        if (testRes.timedOut || testRes.exitCode !== 0) {
          const errMsg = testRes.timedOut
            ? '自动化测试超时'
            : `自动化测试未通过 (退出码 ${String(testRes.exitCode)}): ${(testRes.stderr || testRes.stdout).slice(0, 300)}`;
          this.db.settleBudget(ledgerId, devResult.costUsd, devResult.providerRequestId);
          this.db.updateAttemptStatus(attemptId, testRes.timedOut ? 'timed_out' : 'rework', {
            costUsd: devResult.costUsd,
            errorSummary: errMsg,
          });
          this.db.appendEvent({
            projectId: project.id,
            runId,
            nodeId: node.id,
            type: 'test_failed',
            headline: `测试未通过，准备自修（第 ${String(retry + 1)}/${String(opts.maxRetriesPerNode)} 轮）`,
            plainDetail: errMsg,
          });
          previousError = errMsg;
          continue;
        }

        // 2) 程序强制检查受保护测试文件完整性（防开发 Agent 删改测试或插 .skip）
        const currentSnapshot = this.db.getSnapshot(run.snapshotId)!;
        const testIntegrity = verifyProtectedTests(wt.worktreePath, currentSnapshot.protectedTests);
        if (!testIntegrity.ok) {
          this.db.settleBudget(ledgerId, devResult.costUsd, devResult.providerRequestId);
          this.db.updateAttemptStatus(attemptId, 'failed', {
            costUsd: devResult.costUsd,
            errorSummary: testIntegrity.summary,
          });
          this.db.setFlowNodeRuntime(run.flowId, node.id, { status: 'blocked', artifactIds: [...currentNode.artifactIds, testArtifact.id] });

          const protectedPaths = currentSnapshot.protectedTests.map(t => t.path);
          const diffText = await collectProtectedDiff(wt.worktreePath, run.baseCommitSha, protectedPaths);
          const payloadJson = JSON.stringify({
            worktreePath: wt.worktreePath,
            protectedPaths,
            tampered: testIntegrity.tampered,
            diff: diffText.slice(0, 6000),
          });
          const gate: ApprovalGate = {
            id: `gate-${randomUUID().slice(0, 8)}`,
            runId,
            nodeId: node.id,
            kind: 'test_change',
            title: '检测到受保护测试被修改或跳过，等待审批',
            plainSummary: `${testIntegrity.summary}\n必须经过审批才可放行。`,
            toolName: 'protected_test_guard',
            argsSummary: protectedPaths.join(', '),
            riskLevel: 'medium',
            policyVersion: 'v0.7-phase1',
            payloadJson,
            payloadSha256: hashContent(payloadJson),
            expiresAt: Date.now() + 24 * 3600_000,
            status: 'pending',
          };
          this.db.insertGate(gate);

          const decisionMode = evaluateApprovalDecision(project.approvalPolicy, 'medium', 'test_change');
          this.db.updateRunStatus(runId, 'needs_intervention', {
            summary: `程序拦截到受保护测试变更（审批模式 ${decisionMode}），请审查 Diff 后决定放行或驳回`,
            finishedAt: Date.now(),
          });
          this.db.appendEvent({
            projectId: project.id,
            runId,
            nodeId: node.id,
            type: 'protected_test_blocked',
            headline: '程序硬拦截：受保护测试发生未经批准的变更',
            plainDetail: testIntegrity.summary,
          });
          return;
        }

        // 3) 独立只读验收官审查
        this.db.updateAttemptStatus(attemptId, 'reviewing');
        this.db.setFlowNodeRuntime(run.flowId, node.id, { status: 'reviewing' });
        const reviewMemories = this.db.listMemories(project.id, false);
        const reviewL3Grant = this.db.getL3Grant(project.id);
        const reviewRes = await this.adapters.review({
          run,
          node: currentNode,
          attempt,
          worktreePath: wt.worktreePath,
          acceptanceCriteria: currentNode.acceptanceCriteria,
          assignedAgent,
          executionTrack,
          upstreamContext,
          loadedSkills: skillCtx.loadedSkills,
          sharedMemories: reviewMemories,
          l3Authorized: reviewL3Grant.granted,
          testStdout: testRes.stdout,
          testStderr: testRes.stderr,
          signal: opts.signal,
        });

        const totalCost = devResult.costUsd + reviewRes.costUsd;
        this.db.settleBudget(ledgerId, totalCost, reviewRes.providerRequestId ?? devResult.providerRequestId);

        const qaMeta = this.writeArtifactFile(
          runId,
          `${node.id}-a${String(attemptIndex)}-qa.md`,
          `# 独立只读验收报告\n\n- 结论：${reviewRes.verdict}\n- 摘要：${reviewRes.summary}\n`,
        );
        const qaArtifact: Artifact = {
          id: `art-${randomUUID().slice(0, 8)}`,
          runId,
          nodeId: node.id,
          kind: 'qa_report',
          title: `独立验收报告（${reviewRes.verdict}）`,
          ...qaMeta,
          createdAt: Date.now(),
        };
        this.db.insertArtifact(qaArtifact);

        if (reviewRes.verdict !== 'PASS') {
          this.db.updateAttemptStatus(attemptId, 'rework', {
            costUsd: totalCost,
            errorSummary: `独立验收打回：${reviewRes.summary}`,
          });
          this.db.appendEvent({
            projectId: project.id,
            runId,
            nodeId: node.id,
            type: 'qa_rework',
            headline: `独立验收要求返工（第 ${String(retry + 1)} 轮）`,
            plainDetail: reviewRes.summary,
          });
          previousError = reviewRes.summary;
          continue;
        }

        // 4) 提交隔离分支改动（仅工程编码轨），由确定性状态机独占将节点翻绿
        if (executionTrack === 'code_engineering') {
          await commitWorktreeChanges(wt.worktreePath, `jws: ${node.title} (attempt ${String(attemptIndex)})`);
          completedBranches.push({ nodeId: node.id, branchName: wt.branchName });
        }
        this.db.updateAttemptStatus(attemptId, 'passed', { costUsd: totalCost });
        this.db.setFlowNodeRuntime(run.flowId, node.id, {
          status: 'completed',
          latestAttemptId: attemptId,
          artifactIds: [...currentNode.artifactIds, testArtifact.id, qaArtifact.id],
          retryCount: retry,
        });
        upstreamDeliverables.set(
          node.id,
          `【${assignedAgent.name} · ${node.title}】\n${executionTrack === 'code_engineering' ? devResult.summary : reviewRes.summary}`,
        );
        this.db.appendEvent({
          projectId: project.id,
          runId,
          nodeId: node.id,
          type: 'node_completed',
          headline: `节点「${node.title}」已由「${assignedAgent.name}」通过测试与独立验收`,
          plainDetail: '状态机已核验测试日志、测试完整性与只读验收报告，正式将节点标记为完成。',
        });

        nodeSucceeded = true;
        break;
      }

      if (!nodeSucceeded) {
        this.db.setFlowNodeRuntime(run.flowId, node.id, { status: 'blocked' });
        this.db.updateRunStatus(runId, 'needs_intervention', {
          summary: `节点「${node.title}」已达自动修复上限（${String(opts.maxRetriesPerNode)} 轮），需要人工介入`,
          finishedAt: Date.now(),
        });
        this.db.appendEvent({
          projectId: project.id,
          runId,
          nodeId: node.id,
          type: 'retry_limit_circuit_broken',
          headline: '重试达到上限，已熔断等待人工干预',
          plainDetail: previousError ?? '连续重试未通过，请检查保留的 Worktree 现场。',
        });
        return;
      }
    }

    if (opts.signal.aborted) return;

    // 5) 集成分支拓扑合并 + 完整回归测试 + 持久快照 + 等待用户最终验收
    this.db.updateRunStatus(runId, 'merging_packaging', { summary: '正在合并集成分支并运行回归验证' });
    let integrationCommitSha = run.baseCommitSha;
    let integrationWorktreePath = project.cwd;

    for (let idx = 0; idx < completedBranches.length; idx++) {
      const item = completedBranches[idx]!;
      const mergeRes = await mergeBranchIntoIntegration(project.cwd, runWorktreeDir, runId, run.integrationBranch, item.branchName);
      integrationWorktreePath = mergeRes.integrationWorktreePath;
      if (!mergeRes.ok) {
        const payloadJson = JSON.stringify({ branch: item.branchName, conflicts: mergeRes.conflicts });
        this.db.insertGate({
          id: `gate-${randomUUID().slice(0, 8)}`,
          runId,
          nodeId: item.nodeId,
          kind: 'merge_conflict',
          title: '集成分支合并冲突，需要人工处理',
          plainSummary: `分支 ${item.branchName} 合并冲突文件：${mergeRes.conflicts.join(', ') || mergeRes.errorMessage || '未知冲突'}`,
          riskLevel: 'high',
          policyVersion: 'v0.7-phase1',
          payloadJson,
          payloadSha256: hashContent(payloadJson),
          expiresAt: Date.now() + 24 * 3600_000,
          status: 'pending',
        });
        this.db.updateRunStatus(runId, 'needs_intervention', { summary: '集成分支发生合并冲突，等待人工介入', finishedAt: Date.now() });
        this.db.appendEvent({
          projectId: project.id,
          runId,
          nodeId: item.nodeId,
          type: 'merge_conflict',
          headline: '合并集成分支遇到冲突，已暂停',
          plainDetail: `冲突文件：${mergeRes.conflicts.join(', ') || '请查看冲突日志'}`,
        });
        return;
      }
      if (mergeRes.mergedSha) integrationCommitSha = mergeRes.mergedSha;

      if (idx < completedBranches.length - 1) {
        const incRes = await runManagedCommand(integrationWorktreePath, project.testCommand, {
          timeoutMs: 120_000,
          signal: opts.signal,
        });
        if (incRes.aborted || opts.signal.aborted) {
          this.db.updateRunStatus(runId, 'interrupted', { summary: '增量回归验证期间收到急停信号', finishedAt: Date.now() });
          return;
        }
        if (incRes.timedOut || incRes.exitCode !== 0) {
          this.db.updateRunStatus(runId, 'needs_intervention', {
            summary: `节点合并增量测试失败（${item.branchName}，退出码 ${String(incRes.exitCode)}），已停止后续合并`,
            finishedAt: Date.now(),
          });
          this.db.appendEvent({
            projectId: project.id,
            runId,
            nodeId: item.nodeId,
            type: 'incremental_regression_failed',
            headline: `合并 ${item.branchName} 后增量测试失败`,
            plainDetail: (incRes.stderr || incRes.stdout).slice(0, 300),
          });
          return;
        }
        this.db.appendEvent({
          projectId: project.id,
          runId,
          nodeId: item.nodeId,
          type: 'incremental_regression_passed',
          headline: `合并 ${item.branchName} 后增量回归通过`,
          plainDetail: `已验证 ${String(idx + 1)}/${String(completedBranches.length)} 个节点分支的集成兼容性。`,
        });
      }
    }

    const regressionRes = await runManagedCommand(integrationWorktreePath, project.testCommand, {
      timeoutMs: 120_000,
      signal: opts.signal,
    });
    if (regressionRes.aborted || opts.signal.aborted) {
      this.db.updateRunStatus(runId, 'interrupted', { summary: '回归验证期间收到急停信号', finishedAt: Date.now() });
      return;
    }
    if (regressionRes.timedOut || regressionRes.exitCode !== 0) {
      this.db.updateRunStatus(runId, 'needs_intervention', {
        summary: `集成分支完整回归测试失败 (退出码 ${String(regressionRes.exitCode)})，请人工排查`,
        finishedAt: Date.now(),
      });
      this.db.appendEvent({
        projectId: project.id,
        runId,
        type: 'regression_failed',
        headline: '集成分支完整回归测试失败',
        plainDetail: (regressionRes.stderr || regressionRes.stdout).slice(0, 300),
      });
      return;
    }

    const checkpointId = `cp-${randomUUID().slice(0, 8)}`;
    const gitRef = await createPersistentCheckpointRef(project.cwd, checkpointId, integrationCommitSha);
    const bundleMeta = this.writeArtifactFile(
      runId,
      `${checkpointId}-delivery-brief.md`,
      `# 交付简报\n\n- 集成分支：${run.integrationBranch}\n- 快照提交：${integrationCommitSha}\n- 持久 Git 引用：${gitRef}\n- 回归测试：通过\n`,
    );
    const bundleArtifact: Artifact = {
      id: `art-${randomUUID().slice(0, 8)}`,
      runId,
      nodeId: orderedNodes[orderedNodes.length - 1]!.id,
      kind: 'build_bundle',
      title: '本轮交付简报与可验证基线',
      ...bundleMeta,
      createdAt: Date.now(),
    };
    this.db.insertArtifact(bundleArtifact);

    const checkpoint: Checkpoint = {
      id: checkpointId,
      projectId: project.id,
      runId,
      label: `自动交付快照 (${run.integrationBranch})`,
      gitRef,
      commitSha: integrationCommitSha,
      manifestSha256: hashContent(JSON.stringify({ runId, integrationCommitSha, bundleSha256: bundleMeta.sha256 })),
      bundleArtifactId: bundleArtifact.id,
      bundleSha256: bundleMeta.sha256,
      createdBy: 'auto_delivery',
      createdAt: Date.now(),
    };
    this.db.insertCheckpoint(checkpoint);

    const deliveryPayload = JSON.stringify({ checkpointId, gitRef, integrationCommitSha, bundleSha256: bundleMeta.sha256 });
    this.db.insertGate({
      id: `gate-${randomUUID().slice(0, 8)}`,
      runId,
      kind: 'final_delivery',
      title: '本轮自动交付已完成，请最终验收',
      plainSummary: `全部节点已通过独立验收并合入 ${run.integrationBranch}，已生成持久快照 ${gitRef}。确认通过后将标记 Run 为 accepted。`,
      riskLevel: 'high',
      policyVersion: 'v0.7-phase1',
      payloadJson: deliveryPayload,
      payloadSha256: hashContent(deliveryPayload),
      expiresAt: Date.now() + 7 * 24 * 3600_000,
      status: 'pending',
    });

    this.db.updateRunStatus(runId, 'awaiting_user', {
      summary: '自动化开发与独立验收已完成，等待用户最终验收确认',
    });

    this.db.appendEvent({
      projectId: project.id,
      runId,
      type: 'awaiting_user_delivery',
      headline: '自动交付打包完成，等待你最终验收',
      plainDetail: `已打下持久快照 ${gitRef}，请在审批闸门确认通过或退回修改。`,
    });
  }

  addProjectMemory(
    projectId: string,
    input: {
      section: ProjectMemorySection;
      title: string;
      content: string;
      source?: ProjectMemoryEntry['source'];
      supersedesId?: string | null;
    },
  ): DirectorProjectDetail {
    const entry = this.db.addOrSupersedeMemory({ projectId, ...input });
    this.db.appendEvent({
      projectId,
      type: 'memory_updated',
      headline: `已写入 L1 共享记忆：${entry.title}`,
      plainDetail: `分区 ${entry.section}${entry.supersedesId ? `（替代旧条目 ${entry.supersedesId}）` : ''}。`,
    });
    return this.getProjectDetail(projectId);
  }

  deactivateProjectMemory(projectId: string, memoryId: string): DirectorProjectDetail {
    const entry = this.db.deactivateMemory(projectId, memoryId);
    this.db.appendEvent({
      projectId,
      type: 'memory_deactivated',
      headline: `已停用 L1 记忆条目：${entry.title}`,
      plainDetail: '历史记录已保留用于审计，不再向后续执行节点注入。',
    });
    return this.getProjectDetail(projectId);
  }

  setL3MemoryGrant(projectId: string, granted: boolean, note: string | null = null): DirectorProjectDetail {
    const grant: L3MemoryGrant = this.db.setL3Grant(projectId, granted, 'user', note);
    this.db.appendEvent({
      projectId,
      type: granted ? 'l3_memory_granted' : 'l3_memory_revoked',
      headline: granted ? '已授权读取跨项目 L3 经验记忆' : '已收回跨项目 L3 经验记忆权限',
      plainDetail: grant.note ?? (granted ? '后续节点可检索已授权的全局经验。' : '已默认隔离，仅使用本项目 L1 共享记忆。'),
    });
    return this.getProjectDetail(projectId);
  }

  async previewRollback(checkpointId: string): Promise<CheckpointRollbackPreview> {
    const cp = this.db.getCheckpointById(checkpointId);
    const project = this.db.getProject(cp.projectId);
    const preview = await previewCheckpointRollback(project.cwd, cp.gitRef);
    return {
      checkpointId: cp.id,
      runId: cp.runId ?? '',
      ...preview,
    };
  }

  async rollbackCheckpoint(checkpointId: string): Promise<CheckpointRollbackResult> {
    const cp = this.db.getCheckpointById(checkpointId);
    const project = this.db.getProject(cp.projectId);
    const result = await executeSafeCheckpointRollback(project.cwd, cp.gitRef);
    this.db.appendEvent({
      projectId: project.id,
      ...(cp.runId ? { runId: cp.runId } : {}),
      type: 'checkpoint_rolled_back',
      headline: `已回滚到快照 ${cp.label}`,
      plainDetail: result.safetyStashCreated
        ? `工作区原有未提交改动已安全保存至 ${result.safetyRef}，当前已恢复到 ${result.restoredCommit.slice(0, 8)}。`
        : `工作区已恢复到 ${result.restoredCommit.slice(0, 8)}。`,
    });
    return {
      checkpointId: cp.id,
      ...result,
      detail: this.getProjectDetail(project.id),
    };
  }

  async mergeAcceptedRunToMain(runId: string): Promise<DirectorProjectDetail> {
    const run = this.db.getRun(runId);
    if (run.status !== 'accepted') {
      throw new DirectorError(403, `仅当用户最终验收通过（accepted）后才允许合入主分支，当前状态为 ${run.status}`);
    }
    const project = this.db.getProject(run.projectId);
    const merged = await mergeIntegrationIntoMain(project.cwd, run.integrationBranch);
    const finishedAt = Date.now();
    const deliverySummary = `已安全合入主分支 ${merged.mainBranch}（${merged.mergedCommit.slice(0, 8)}）`;
    this.db.updateRunStatus(run.id, 'merged', {
      summary: deliverySummary,
      finishedAt,
    });
    this.db.updateProjectLifecycle(project.id, {
      lifecycleStatus: 'delivered',
      deliveredAt: finishedAt,
      archivedAt: null,
      deliverySummary,
      mergedCommitSha: merged.mergedCommit,
    });
    this.db.appendEvent({
      projectId: project.id,
      runId: run.id,
      type: 'merged_to_main',
      headline: `已将验收交付合入主分支 ${merged.mainBranch}`,
      plainDetail: `集成分支 ${run.integrationBranch} 已安全合入 ${merged.mainBranch}（${merged.mergedCommit.slice(0, 8)}），项目已标记为「已交付」。`,
    });
    return this.getProjectDetail(project.id);
  }

  setProjectLifecycle(
    projectId: string,
    lifecycleStatus: DirectorProjectLifecycle,
    note?: string,
  ): DirectorProjectDetail {
    const existing = this.db.getProject(projectId);
    if (lifecycleStatus === 'archived') {
      const latest = this.db.getLatestRun(projectId);
      if (latest && (latest.status === 'running' || latest.status === 'merging_packaging')) {
        throw new DirectorError(409, '当前仍有运行中的任务，请先急停后再归档项目');
      }
    }
    const now = Date.now();
    this.db.updateProjectLifecycle(projectId, {
      lifecycleStatus,
      ...(lifecycleStatus === 'delivered' ? { deliveredAt: existing.deliveredAt ?? now } : {}),
      ...(lifecycleStatus === 'archived' ? { archivedAt: now } : { archivedAt: null }),
      ...(note?.trim() ? { deliverySummary: note.trim() } : {}),
    });
    const labelMap: Record<DirectorProjectLifecycle, string> = {
      active: '进行中',
      delivered: '已交付',
      archived: '已归档',
    };
    this.db.appendEvent({
      projectId,
      type: 'project_lifecycle_updated',
      headline: `项目状态已切换为「${labelMap[lifecycleStatus]}」`,
      plainDetail: note?.trim() || `已更新项目「${existing.name}」生命周期状态为 ${lifecycleStatus}。`,
    });
    return this.getProjectDetail(projectId);
  }

  async startNextIteration(
    projectId: string,
    prompt: string,
    mode: 'new_flow' | 'split_suite' = 'split_suite',
  ): Promise<GenerateFlowResponse> {
    const cleanPrompt = prompt.trim();
    if (!cleanPrompt) {
      throw new DirectorError(400, '新一轮迭代需求不能为空');
    }
    const project = this.db.getProject(projectId);
    if (project.lifecycleStatus === 'delivered' || project.lifecycleStatus === 'archived') {
      this.db.updateProjectLifecycle(projectId, {
        lifecycleStatus: 'active',
        archivedAt: null,
      });
    }
    const genRes = await this.generateFlowFromPrompt(projectId, {
      prompt: cleanPrompt,
      mode: mode === 'new_flow' ? 'new_flow' : 'split_suite',
    });
    this.db.appendEvent({
      projectId,
      type: 'next_iteration_started',
      headline: '已开启新一轮项目迭代',
      plainDetail: `围绕「${cleanPrompt.slice(0, 60)}」已生成 ${(genRes.createdFlowIds ?? [genRes.flowId]).length} 条可执行 Flow，项目重新激活为进行中。`,
    });
    return {
      ...genRes,
      detail: this.getProjectDetail(projectId),
    };
  }

  distillProjectDelivery(
    projectId: string,
    input?: { title?: string; license?: string; enableL3?: boolean },
  ): DistillProjectSummaryResult {
    const detail = this.getProjectDetail(projectId);
    const overview = detail.deliveryOverview;
    const title = input?.title?.trim() || `${detail.project.name} · 交付复盘与架构基线`;
    const license = input?.license?.trim() || 'INTERNAL';

    const flowLines = detail.flows.map(fl => {
      const doneCount = fl.nodes.filter(n => n.status === 'completed').length;
      const nodeNames = fl.nodes.map(n => `- [${n.status}] ${n.title}（${n.assignedAgentId ?? 'dev-builtin'}）`).join('\n');
      return `### ${fl.title}（${fl.kind ?? 'execution'} · ${String(doneCount)}/${String(fl.nodes.length)}）\n${fl.summary ? `${fl.summary}\n` : ''}${nodeNames}`;
    });

    const memoryLines = detail.memories.map(m => `- [${m.section}] **${m.title}**：${m.content}`);
    const content = [
      `# ${title}`,
      '',
      `- 项目名称：${detail.project.name}`,
      `- 工作区目录：\`${detail.project.cwd}\``,
      `- 当前生命周期：${detail.project.lifecycleStatus ?? 'active'}`,
      `- 交付统计：Flow ${String(overview?.completedFlows ?? 0)}/${String(overview?.totalFlows ?? detail.flows.length)} 完成，节点 ${String(overview?.completedNodes ?? 0)}/${String(overview?.totalNodes ?? 0)} 完成，累计成本 $${(overview?.totalSpentUsd ?? 0).toFixed(4)}`,
      `- 主干合入提交：${detail.project.mergedCommitSha ?? '尚未合入'}`,
      `- 最新持久化快照：${overview?.latestCheckpointRef ?? '无'} (${overview?.latestCheckpointCommit?.slice(0, 8) ?? '-'})`,
      '',
      '## 流程图交付清单',
      ...flowLines,
      '',
      '## 关键记忆与工程约定',
      ...(memoryLines.length > 0 ? memoryLines : ['- 暂无激活中的共享记忆']),
      '',
    ].join('\n');

    const asset = saveResourceRevision(this.db, this.config.hubDataDir, {
      kind: 'doc',
      title,
      content,
      author: 'director-delivery',
      license,
      changeNote: `项目结项自动沉淀交付报告（${detail.project.id}）`,
    });

    let l3Granted = detail.l3Grant.granted;
    if (input?.enableL3) {
      const grant = this.db.setL3Grant(projectId, true, 'user', '结项复盘沉淀授权');
      l3Granted = grant.granted;
    }

    this.db.appendEvent({
      projectId,
      type: 'project_delivery_distilled',
      headline: `已将交付复盘沉淀至资源中心：${asset.title}`,
      plainDetail: `已生成带 SHA-256 校验的版本化复盘文档（${asset.id}）${l3Granted ? '，并已开启 L3 跨项目经验共享授权' : ''}。`,
    });

    return {
      asset,
      l3Granted,
      detail: this.getProjectDetail(projectId),
    };
  }

  async onboardExistingProject(input: {
    name?: string;
    cwd: string;
    goal?: string;
    approvalPolicy?: ApprovalPolicy;
    budgetLimitUsd?: number;
  }): Promise<ExistingProjectOnboardResult> {
    const cwd = input.cwd.trim();
    if (!cwd || !isAllowedProjectPath(cwd, this.config.projectsRoot, this.config.jwsRoot) || !existsSync(cwd)) {
      throw new DirectorError(400, `无效或未授权的项目目录: ${input.cwd}`);
    }

    const repoInfo = await inspectExistingRepository(cwd);
    const normalizedCwd = resolve(cwd).toLowerCase();
    const existingProject = this.db.listProjects().find(p => resolve(p.cwd).toLowerCase() === normalizedCwd);

    let project: DirectorProject;
    if (existingProject) {
      if (existingProject.lifecycleStatus === 'archived') {
        project = this.db.updateProjectLifecycle(existingProject.id, {
          lifecycleStatus: 'active',
          archivedAt: null,
        });
      } else {
        project = existingProject;
      }
    } else {
      const createdDetail = this.createProject({
        name: input.name?.trim() || basename(cwd) || '既有项目',
        cwd,
        approvalPolicy: input.approvalPolicy ?? 'balanced',
        budgetLimitUsd: input.budgetLimitUsd ?? 2.5,
        testCommand: repoInfo.detectedTestCommand,
        nodeTitle: '既有项目现状摸底与基线核对',
        nodeSummary: '只读核查既有仓库模块边界、测试配置与潜在回归点',
      });
      project = createdDetail.project;
    }

    const statusSummary = [
      `技术栈=${repoInfo.engine}`,
      `Git=${repoInfo.isGitRepo ? `分支 ${repoInfo.branch ?? 'detached'}（${repoInfo.dirty ? `${String(repoInfo.dirtyCount)} 处未提交` : '工作区干净'}）` : '尚未初始化 Git'}`,
      `顶层目录/文件=${repoInfo.topEntries.slice(0, 10).join(', ') || '空目录'}`,
      repoInfo.recentCommits.length > 0 ? `最近提交=${repoInfo.recentCommits.join(' | ')}` : '',
    ]
      .filter(Boolean)
      .join('；');

    this.addProjectMemory(project.id, {
      section: 'current_status',
      title: '既有仓库现状基线',
      content: statusSummary,
      source: 'system',
    });
    this.addProjectMemory(project.id, {
      section: 'conventions',
      title: '工程测试与约束基线',
      content: `自动测试探测=${repoInfo.hasTests ? '已检测到测试' : '未检测到完整测试'}，推荐验证命令「${repoInfo.detectedTestCommand}」；二期改动不得破坏已有主干功能与接口契约。`,
      source: 'system',
    });

    const beforeFlowIds = new Set(this.db.listFlows(project.id).map(f => f.id));
    this.createProjectFlow(project.id, {
      title: '既有项目现状摸底',
      kind: 'research',
      summary: '只读盘点老项目模块边界、测试基线与改造风险，不修改任何现有代码。',
      nodes: [
        {
          id: 'onboard-scan',
          title: '只读盘点目录结构、依赖与既有测试',
          plainSummary: `结合「${repoInfo.engine}」技术栈只读核查核心代码脉络、现有接口与历史提交风险点。`,
          inputs: ['本地既有仓库', '既有仓库现状基线记忆'],
          outputs: ['现状模块清单', '回归风险提示'],
          acceptanceCriteria: ['准确列出核心模块边界与现有测试入口', '零工作区代码修改'],
          budgetLimitUsd: project.budgetLimitUsd,
          timeoutMs: 120_000,
          assignedAgentId: 'researcher-builtin',
          requiredSkills: ['game-docs'],
        },
        {
          id: 'onboard-plan',
          title: '冻结二期改造边界与受保护基线',
          plainSummary: '基于摸底报告梳理哪些已有能力不可回归，为后续二期开发确立验收底线。',
          inputs: ['现状模块清单', '回归风险提示'],
          outputs: ['二期改造边界建议', '受保护测试清单'],
          acceptanceCriteria: ['明确给出后续迭代推荐测试与不可破坏边界'],
          budgetLimitUsd: project.budgetLimitUsd,
          timeoutMs: 120_000,
          assignedAgentId: 'project-lead-builtin',
          requiredSkills: ['game-docs'],
        },
      ],
      edges: [{ id: 'e-onboard-1', from: 'onboard-scan', to: 'onboard-plan', label: '收敛边界' }],
    });

    const createdFlowIds = this.db
      .listFlows(project.id)
      .map(f => f.id)
      .filter(id => !beforeFlowIds.has(id));

    const goal = input.goal?.trim();
    if (goal) {
      const gen = await this.generateFlowFromPrompt(project.id, {
        prompt: goal,
        mode: 'split_suite',
      });
      for (const id of gen.createdFlowIds ?? [gen.flowId]) {
        if (!createdFlowIds.includes(id)) createdFlowIds.push(id);
      }
    }

    this.db.appendEvent({
      projectId: project.id,
      type: 'existing_project_onboarded',
      headline: `已接手既有项目「${project.name}」（${repoInfo.engine}）`,
      plainDetail: `已写入 2 条现状与工程基线记忆，并生成 ${String(createdFlowIds.length)} 条只读摸底${goal ? '及二期协作' : ''} Flow。`,
    });

    return {
      engine: repoInfo.engine,
      branch: repoInfo.branch,
      dirty: repoInfo.dirty,
      dirtyCount: repoInfo.dirtyCount,
      hasTests: repoInfo.hasTests,
      detectedTestCommand: repoInfo.detectedTestCommand,
      topEntries: repoInfo.topEntries,
      memoriesCreated: 2,
      createdFlowIds,
      detail: this.getProjectDetail(project.id),
    };
  }

  getModelMatrix(): ModelCapabilityEntry[] {
    return inspectModelMatrix(this.config);
  }

  createManualBackup(): DirectorBackupInfo {
    return this.db.createBackup(7);
  }

  createProjectFlow(
    projectId: string,
    input: {
      title: string;
      kind?: FlowKind;
      summary?: string;
      upstreamFlowIds?: string[];
      nodes?: Array<Omit<FlowNode, 'status' | 'latestAttemptId' | 'artifactIds' | 'retryCount'>>;
      edges?: FlowEdge[];
    },
  ): DirectorProjectDetail {
    const project = this.db.getProject(projectId);
    const title = input.title.trim();
    if (!title) throw new DirectorError(400, 'Flow 标题不能为空');
    const kind: FlowKind = input.kind ?? 'blueprint';
    const summary = input.summary?.trim();
    const upstreamFlowIds = input.upstreamFlowIds?.filter(id => id.trim().length > 0);
    const defaultRec = recommendAgentForTask(
      this.db.listAgentManifests(),
      `${title} ${summary ?? ''}`.trim(),
      '',
      kind,
    );
    const nodes: FlowNode[] =
      input.nodes && input.nodes.length > 0
        ? input.nodes.map(n => ({ ...n, status: 'pending', artifactIds: [], retryCount: 0 }))
        : [
            {
              id: `node-${randomUUID().slice(0, 6)}`,
              title: `${title} · 起始步骤`,
              plainSummary: `由「${defaultRec.agent.name}」在「${title}」中完成第一阶段目标并核对输出产物`,
              inputs: ['已确认需求'],
              outputs: ['阶段文档或可执行改动'],
              acceptanceCriteria: ['交付内容完整且符合当前 Flow 目标'],
              budgetLimitUsd: project.budgetLimitUsd,
              timeoutMs: 120_000,
              assignedAgentId: defaultRec.agent.id,
              requiredSkills: defaultRec.matchedSkills,
              status: 'pending',
              artifactIds: [],
              retryCount: 0,
            },
          ];

    const flow: FlowGraph = {
      id: `flow-${randomUUID().slice(0, 8)}`,
      projectId,
      title,
      kind,
      ...(summary ? { summary } : {}),
      ...(upstreamFlowIds && upstreamFlowIds.length > 0 ? { upstreamFlowIds } : {}),
      version: 1,
      nodes,
      edges: input.edges ?? [],
      updatedAt: Date.now(),
    };
    this.db.createFlow(flow);
    this.db.appendEvent({
      projectId,
      type: 'flow_created',
      headline: `已创建新流程图：${title}（${kind}）`,
      plainDetail: `包含 ${String(nodes.length)} 个节点，已挂载到项目多 Flow 看板。`,
    });
    return this.getProjectDetail(projectId);
  }

  propagateUpstreamChange(
    projectId: string,
    flowId: string,
    triggerNodeId: string,
    reason = '上游需求或产物已更新',
  ): StaleImpactReport {
    this.db.getProject(projectId);
    const flow = this.db.getFlow(flowId);
    if (flow.projectId !== projectId) {
      throw new DirectorError(400, `Flow ${flowId} 不属于项目 ${projectId}`);
    }
    const triggerNode = flow.nodes.find(n => n.id === triggerNodeId);
    if (!triggerNode) {
      throw new DirectorError(404, `未找到上游触发节点: ${triggerNodeId}`);
    }

    const adj = new Map<string, string[]>();
    for (const edge of flow.edges) {
      const list = adj.get(edge.from) ?? [];
      list.push(edge.to);
      adj.set(edge.from, list);
    }

    const downstreamIds = new Set<string>();
    const queue = [...(adj.get(triggerNodeId) ?? [])];
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (downstreamIds.has(id)) continue;
      downstreamIds.add(id);
      for (const next of adj.get(id) ?? []) {
        if (!downstreamIds.has(next)) queue.push(next);
      }
    }

    const affectedNodes = flow.nodes.filter(n => downstreamIds.has(n.id) && n.status === 'completed');
    const sameFlowNodeIds = affectedNodes.map(n => n.id);
    if (sameFlowNodeIds.length > 0) {
      this.db.markNodesStale(flowId, sameFlowNodeIds);
    }

    const affectedFlows: Array<{ flowId: string; nodeIds: string[] }> = [];
    const allAffectedNodes: FlowNode[] = [...affectedNodes];
    const affectedTitles: string[] = affectedNodes.map(n => n.title);
    if (sameFlowNodeIds.length > 0) {
      affectedFlows.push({ flowId, nodeIds: sameFlowNodeIds });
    }

    // 跨 Flow 下游传播：沿 upstreamFlowIds 查找全部依赖当前 Flow 的下游专业 Flow
    const allFlows = this.db.listFlows(projectId);
    const downstreamFlowAdj = new Map<string, string[]>();
    for (const f of allFlows) {
      for (const upId of f.upstreamFlowIds ?? []) {
        const list = downstreamFlowAdj.get(upId) ?? [];
        list.push(f.id);
        downstreamFlowAdj.set(upId, list);
      }
    }
    const visitedFlowIds = new Set<string>([flowId]);
    const flowQueue = [...(downstreamFlowAdj.get(flowId) ?? [])];
    while (flowQueue.length > 0) {
      const dfId = flowQueue.shift()!;
      if (visitedFlowIds.has(dfId)) continue;
      visitedFlowIds.add(dfId);
      const df = allFlows.find(item => item.id === dfId);
      if (df) {
        const dfCompleted = df.nodes.filter(n => n.status === 'completed');
        if (dfCompleted.length > 0) {
          const dfNodeIds = dfCompleted.map(n => n.id);
          this.db.markNodesStale(df.id, dfNodeIds);
          affectedFlows.push({ flowId: df.id, nodeIds: dfNodeIds });
          allAffectedNodes.push(...dfCompleted);
          for (const node of dfCompleted) {
            affectedTitles.push(`${df.title}/${node.title}`);
          }
        }
      }
      for (const nextDfId of downstreamFlowAdj.get(dfId) ?? []) {
        if (!visitedFlowIds.has(nextDfId)) flowQueue.push(nextDfId);
      }
    }

    const affectedNodeIds = allAffectedNodes.map(n => n.id);
    const affectedFlowIds = affectedFlows.map(af => af.flowId);
    const estimatedReworkBudgetUsd = Number(
      allAffectedNodes.reduce((sum, n) => sum + Math.max(0, n.budgetLimitUsd), 0).toFixed(2),
    );

    const latestRun = this.db.getLatestRun(projectId);
    let gateId = '';
    if (affectedNodeIds.length > 0 && latestRun) {
      gateId = `gate-${randomUUID().slice(0, 8)}`;
      const payloadJson = JSON.stringify({
        flowId,
        triggerNodeId,
        affectedNodeIds,
        affectedFlowIds,
        affectedFlows,
        estimatedReworkBudgetUsd,
        reason,
      });
      this.db.insertGate({
        id: gateId,
        runId: latestRun.id,
        nodeId: triggerNodeId,
        kind: 'stale_reassess',
        title: `上游「${triggerNode.title}」变更：波及 ${String(affectedFlowIds.length)} 条 Flow / ${String(affectedNodeIds.length)} 个节点`,
        plainSummary: `变更原因：${reason}。受影响节点已标黄为 stale（${affectedTitles.join('、')}），预计重做预算上限 $${estimatedReworkBudgetUsd.toFixed(2)}。同意后将重置为待执行。`,
        riskLevel: 'medium',
        policyVersion: 'v0.7-phase3',
        payloadJson,
        payloadSha256: hashContent(payloadJson),
        expiresAt: Date.now() + 72 * 3600_000,
        status: 'pending',
      });
    }

    this.db.appendEvent({
      projectId,
      ...(latestRun ? { runId: latestRun.id } : {}),
      nodeId: triggerNodeId,
      type: 'upstream_stale_flagged',
      headline: `上游变更影响评估：波及 ${String(affectedFlowIds.length)} 条 Flow，${String(affectedNodeIds.length)} 个节点标黄为 stale`,
      plainDetail:
        affectedNodeIds.length > 0
          ? `受影响节点：${affectedTitles.join('、')}，预估重做预算 $${estimatedReworkBudgetUsd.toFixed(2)}。`
          : '下游暂无已完成节点受此变更影响。',
    });

    return {
      flowId,
      triggerNodeId,
      affectedNodeIds,
      ...(affectedFlowIds.length > 0 ? { affectedFlowIds } : {}),
      estimatedReworkBudgetUsd,
      gateId,
    };
  }

  listAgents(): AgentManifest[] {
    return this.db.listAgentManifests();
  }

  checkBeforeHiringAgent(input: {
    name: string;
    category: AgentCategory;
    summary: string;
    desiredCapabilities?: string[];
  }): AgentHireCheckResult {
    return checkBeforeHiring(this.db, this.config.jwsRoot, this.config.hubDataDir, input);
  }

  hireOrUpdateAgent(input: {
    id?: string;
    name: string;
    category: AgentCategory;
    summary: string;
    systemPrompt: string;
    skills?: string[];
    requiredCapabilities?: string[];
    contextContract?: AgentContextContractItem[];
    requestedCap?: Partial<AgentPermissionCap>;
    createdBy?: AgentManifest['createdBy'];
  }): AgentManifest {
    return hireOrUpdateAgent(this.db, input);
  }

  trialChatAgent(agentId: string, prompt: string, contextValues: Record<string, string> = {}) {
    const manifest = this.db.getAgentManifest(agentId);
    return trialChatAgent(manifest, prompt, contextValues);
  }

  upgradeAgentFromFeedback(agentId: string, feedback: string): AgentManifest {
    return upgradeAgentFromFeedback(this.db, agentId, feedback);
  }

  listLocalSkills(): SkillCatalogItem[] {
    return scanLocalSkills(this.config.jwsRoot, this.config.hubDataDir);
  }

  scanExternalSkill(pkg: {
    id: string;
    name: string;
    description?: string;
    sourceUrl: string;
    version: string;
    license: string;
    content: string;
    fileNames?: string[];
  }): SkillCatalogItem {
    return scanExternalSkillPackage(pkg);
  }

  authorTextSkill(input: { slug: string; name: string; description: string; instructions: string }): SkillCatalogItem {
    return authorPureTextSkill(this.config.hubDataDir, input);
  }

  listResources(): ResourceAsset[] {
    return this.db.listResourceAssets();
  }

  saveResourceRevision(input: {
    assetId?: string;
    kind?: ResourceKind;
    title?: string;
    author?: string;
    changeNote?: string;
    license?: string;
    content: string;
  }): ResourceAsset {
    return saveResourceRevision(this.db, this.resourceAssetsRoot, input);
  }

  diffResourceRevisions(assetId: string, fromVersion: string, toVersion: string) {
    const asset = this.db.getResourceAsset(assetId);
    return diffResourceRevisions(asset, fromVersion, toVersion);
  }

  rollbackResource(assetId: string, targetVersion: string, author = 'user'): ResourceAsset {
    return rollbackResourceAsset(this.db, this.resourceAssetsRoot, assetId, targetVersion, author);
  }

  claimResourceToProject(projectId: string, assetId: string, relativeDir = '.jws-resources'): CopiedResourceMeta {
    const project = this.db.getProject(projectId);
    const copy = claimResourceToProject(this.db, project, assetId, relativeDir);
    this.db.appendEvent({
      projectId,
      type: 'resource_claimed',
      headline: `已实体领用资源「${copy.sourceName} ${copy.sourceVersion}」`,
      plainDetail: `已复制至 ${copy.localPath}（SHA-256: ${copy.sourceSha256.slice(0, 12)}，许可证: ${copy.license}）。`,
    });
    return copy;
  }

  scanLocalRepos(): Promise<LocalRepoHealth[]> {
    return scanLocalRepositories(this.config.projectsRoot, this.db);
  }

  initLocalRepoGit(dirPath: string): Promise<{ path: string; branch: string; initialCommitSha: string }> {
    return initLocalGitRepository(this.config.projectsRoot, this.config.jwsRoot, dirPath);
  }

  async generateFlowFromPrompt(projectId: string, input: GenerateFlowInput): Promise<GenerateFlowResponse> {
    const prompt = input.prompt.trim();
    if (!prompt) {
      throw new DirectorError(400, '需求或改图描述不能为空');
    }
    const project = this.db.getProject(projectId);
    const mode = input.mode === 'new_flow' || input.mode === 'split_suite' ? input.mode : 'replace';

    if (mode !== 'new_flow') {
      const latest = this.db.getLatestRun(projectId);
      if (latest && (latest.status === 'running' || latest.status === 'merging_packaging')) {
        throw new DirectorError(409, '当前有正在执行的任务，请先急停或选择「另存为新 Flow」');
      }
    }

    const agents = this.db.listAgentManifests();
    const memories = this.db.listMemories(projectId, false);

    if (mode === 'split_suite') {
      const suite = await planFlowSuiteWithLeadAgent({
        config: this.config,
        runners: this.runners,
        project,
        prompt,
        agents,
        memories,
      });

      const slugToFlowId = new Map<string, string>();
      const createdFlowIds: string[] = [];
      const now = Date.now();

      for (let i = 0; i < suite.flows.length; i++) {
        const item = suite.flows[i];
        const flowId = `flow-${randomUUID().slice(0, 8)}`;
        const upstreamFlowIds = item.upstreamSlugs
          .map(s => slugToFlowId.get(s))
          .filter((id): id is string => Boolean(id));
        slugToFlowId.set(item.slug, flowId);
        createdFlowIds.push(flowId);

        const fullNodes: FlowNode[] = item.nodes.map(n => ({
          ...n,
          status: 'pending',
          artifactIds: [],
          retryCount: 0,
        }));

        this.db.createFlow({
          id: flowId,
          projectId,
          title: item.title,
          kind: item.kind,
          summary: item.summary,
          ...(upstreamFlowIds.length > 0 ? { upstreamFlowIds } : {}),
          version: 1,
          nodes: fullNodes,
          edges: item.edges,
          updatedAt: now + i,
        });
      }

      this.db.appendEvent({
        projectId,
        type: 'lead_flow_suite_generated',
        headline: `主 Agent 自动拆分为 ${String(createdFlowIds.length)} 条专业联动 Flow`,
        plainDetail: `${suite.rationale}（来源：${suite.source === 'llm' ? '模型智能拆分' : '本地专业领域拆解'}）`,
      });

      return {
        flowId: createdFlowIds[0] ?? this.db.getPrimaryFlow(projectId).id,
        createdFlowIds,
        rationale: suite.rationale,
        source: suite.source,
        detail: this.getProjectDetail(projectId),
      };
    }

    const existingFlow = input.flowId?.trim()
      ? this.db.getFlow(input.flowId.trim())
      : mode === 'new_flow'
        ? null
        : this.db.getPrimaryFlow(projectId);
    if (existingFlow && existingFlow.projectId !== projectId) {
      throw new DirectorError(400, `Flow ${existingFlow.id} 不属于项目 ${projectId}`);
    }

    const plan = this.adapters.planFlow
      ? await this.adapters.planFlow({
          project,
          prompt,
          existingFlow,
          agents,
          memories,
          kind: input.kind,
        })
      : await planFlowWithLeadAgent({
          config: this.config,
          runners: this.runners,
          project,
          prompt,
          existingFlow,
          agents,
          memories,
          preferredKind: input.kind,
        });

    const fullNodes: FlowNode[] = plan.nodes.map(n => ({
      ...n,
      status: 'pending',
      artifactIds: [],
      retryCount: 0,
    }));

    let targetFlowId: string;
    if (mode === 'new_flow' || !existingFlow) {
      targetFlowId = `flow-${randomUUID().slice(0, 8)}`;
      this.db.createFlow({
        id: targetFlowId,
        projectId,
        title: plan.title,
        kind: plan.kind,
        version: 1,
        nodes: fullNodes,
        edges: plan.edges,
        updatedAt: Date.now(),
      });
    } else {
      const replaced = this.db.replaceFlowGraph(existingFlow.id, {
        title: plan.title,
        kind: plan.kind,
        nodes: fullNodes,
        edges: plan.edges,
      });
      targetFlowId = replaced.id;
    }

    this.db.appendEvent({
      projectId,
      type: 'lead_flow_generated',
      headline: `主 Agent 自动${mode === 'new_flow' ? '新建' : '更新'}流程图：${plan.title}`,
      plainDetail: `${plan.rationale}（${String(fullNodes.length)} 节点 / ${String(plan.edges.length)} 连线，来源：${plan.source === 'llm' ? '模型智能规划' : '本地结构化拆解'}）`,
    });

    return {
      flowId: targetFlowId,
      rationale: plan.rationale,
      source: plan.source,
      detail: this.getProjectDetail(projectId),
    };
  }
}
