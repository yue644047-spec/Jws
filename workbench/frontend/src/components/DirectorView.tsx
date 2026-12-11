import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentManifest,
  ApprovalPolicy,
  CheckpointRollbackPreview,
  DirectorProject,
  DirectorProjectDetail,
  DirectorProjectLifecycle,
  FlowGraph,
  FlowKind,
  FlowNodeEditablePatch,
  ModelCapabilityEntry,
  ProjectMemorySection,
  RunStatus,
} from '../../../shared/director';
import { studioApi } from '../api';
import { FlowCanvas } from './FlowCanvas';

export interface DirectorSummary {
  status: RunStatus | null;
  pendingGates: number;
  actualCostUsd: number;
  budgetLimitUsd: number;
  runId: string | null;
}

const STATUS_LABELS: Record<string, string> = {
  discussing: '需求讨论中',
  planning: '拆解规划中',
  running: '自动执行中',
  merging_packaging: '合并与回归打包',
  awaiting_user: '待你最终验收',
  accepted: '验收已通过',
  merged: '已合入交付',
  interrupted: '已急停 / 中断保留现场',
  needs_intervention: '已暂停 · 待人工介入',
  failed: '已终止',
  pending: '待开始',
  queued: '排队等算力',
  reviewing: '只读独立验收中',
  completed: '已完成',
  stale: '上游变更待重估',
  blocked: '已阻塞待审批',
};

const FLOW_KIND_LABELS: Record<FlowKind, string> = {
  execution: '主线执行',
  blueprint: '蓝图架构',
  research: '技术调研',
  gameplay: '核心玩法',
  backend: '后端架构',
  frontend: '前端交互',
  art_audio: '视听资产',
  qa: '质量验收',
  release: '打包发布',
};

const LIFECYCLE_LABELS: Record<DirectorProjectLifecycle, string> = {
  active: '进行中',
  delivered: '已交付',
  archived: '已归档',
};

const POLICY_OPTIONS: Array<{ value: ApprovalPolicy; label: string; tip: string }> = [
  { value: 'strict', label: '严格', tip: '所有风险动作都需要你亲自确认' },
  { value: 'balanced', label: '平衡', tip: '低风险自动通过，中风险由独立强模型预审，高风险必须你确认' },
  { value: 'managed', label: '托管', tip: '尽量减少弹窗打扰，高风险红线仍必须人工确认' },
];

interface StarterPreset {
  id: 'software' | 'game' | 'research';
  label: string;
  nodeTitle: string;
  nodeSummary: string;
  criteria: string[];
  budget: number;
}

const STARTER_PRESETS: StarterPreset[] = [
  {
    id: 'software',
    label: '软件研发',
    nodeTitle: '功能开发与单测验收',
    nodeSummary: '按确认需求在隔离分支实现功能，通过自动化测试与只读验收。',
    criteria: ['实现需求约定的核心边界', '项目测试命令退出码为 0', '独立只读验收结论 PASS'],
    budget: 2.0,
  },
  {
    id: 'game',
    label: '游戏开发',
    nodeTitle: '核心玩法实现与验证',
    nodeSummary: '在隔离分支实现核心玩法循环，跑通检查并生成可试玩快照。',
    criteria: ['游戏核心循环可正常运行', '自动化检查通过且受保护测试完好', '独立只读验收通过后生成基线'],
    budget: 3.0,
  },
  {
    id: 'research',
    label: '技术调研',
    nodeTitle: '方案调研与原型验证',
    nodeSummary: '收集依据、验证可行性并输出可核对的选型报告与最小样例。',
    criteria: ['结论附带清晰来源与对比依据', '验证样例可复现跑通', '只读验收确认未编造事实'],
    budget: 1.5,
  },
];

type DrawerTab = 'logs' | 'snapshots' | 'settings' | null;

function normalizePath(p: string): string {
  return p.trim().replace(/\\/g, '/').replace(/\/+$/u, '').toLowerCase();
}

function parseTestDiff(payloadJson: string): string | null {
  try {
    const parsed = JSON.parse(payloadJson) as { diff?: unknown };
    return typeof parsed.diff === 'string' && parsed.diff.trim() ? parsed.diff : null;
  } catch {
    return null;
  }
}

export function DirectorView({
  projectName,
  projectCwd,
  latestSessionPrompt,
  compact = false,
  onSummaryChange,
}: {
  projectName: string;
  projectCwd: string;
  latestSessionPrompt?: string;
  compact?: boolean;
  onSummaryChange?: (summary: DirectorSummary) => void;
}) {
  const [projects, setProjects] = useState<DirectorProject[]>([]);
  const [loading, setLoading] = useState(true);
  const [rawDetail, setRawDetail] = useState<DirectorProjectDetail | null>(null);
  const setDetail = setRawDetail;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // 未启用起步配置
  const [presetId, setPresetId] = useState<StarterPreset['id']>('software');
  const [wizardGoal, setWizardGoal] = useState('');
  const [newTestCmd, setNewTestCmd] = useState('node --test');
  const [newProtected, setNewProtected] = useState('');
  const [newBudget, setNewBudget] = useState('2');

  // 统一指令输入与流程图状态
  const [commandText, setCommandText] = useState('');
  const [selectedFlowId, setSelectedFlowId] = useState<string>('');
  const [leadRationale, setLeadRationale] = useState<string | null>(null);
  const [addingNode, setAddingNode] = useState(false);
  const [addNodeTitle, setAddNodeTitle] = useState('');
  const [addNodeSummary, setAddNodeSummary] = useState('');
  const [addNodeAgentId, setAddNodeAgentId] = useState('');
  const [addNodeParentIds, setAddNodeParentIds] = useState<string[]>([]);

  // 底部默认折叠运维抽屉状态
  const [activeDrawer, setActiveDrawer] = useState<DrawerTab>(null);
  const [models, setModels] = useState<ModelCapabilityEntry[]>([]);
  const [agents, setAgents] = useState<AgentManifest[]>([]);
  const [rollbackPreview, setRollbackPreview] = useState<CheckpointRollbackPreview | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const [memSection, setMemSection] = useState<ProjectMemorySection>('confirmed_requirements');
  const [memTitle, setMemTitle] = useState('');
  const [memContent, setMemContent] = useState('');
  const [newFlowPrompt, setNewFlowPrompt] = useState('');
  const [nextIterOpen, setNextIterOpen] = useState(false);
  const [nextIterPrompt, setNextIterPrompt] = useState('');

  const lastSeqRef = useRef(0);
  const activeProjectIdRef = useRef<string | null>(null);
  const detailRequestEpochRef = useRef(0);

  const detail = useMemo(
    () =>
      rawDetail && normalizePath(rawDetail.project.cwd) === normalizePath(projectCwd)
        ? rawDetail
        : null,
    [rawDetail, projectCwd],
  );

  useEffect(() => {
    void studioApi.directorModels().then(setModels).catch(() => {});
    void studioApi.directorAgents().then(setAgents).catch(() => {});
  }, []);

  const selectedPreset = useMemo(
    () => STARTER_PRESETS.find(p => p.id === presetId) ?? STARTER_PRESETS[0]!,
    [presetId],
  );

  const matchedProject = useMemo(() => {
    const target = normalizePath(projectCwd);
    return projects.find(p => normalizePath(p.cwd) === target) ?? null;
  }, [projects, projectCwd]);

  const loadProjects = async () => {
    try {
      const list = await studioApi.directorProjects();
      setProjects(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载流程配置失败');
    } finally {
      setLoading(false);
    }
  };

  const loadDetail = async (id: string, incremental = false, expectedEpoch?: number) => {
    const epoch = expectedEpoch ?? detailRequestEpochRef.current;
    try {
      const next = await studioApi.directorProjectDetail(id, incremental ? lastSeqRef.current : 0);
      if (activeProjectIdRef.current !== id || detailRequestEpochRef.current !== epoch) {
        return;
      }
      setRawDetail(prev => {
        if (!incremental || !prev || prev.project.id !== id) {
          lastSeqRef.current = next.events[next.events.length - 1]?.seq ?? 0;
          return next;
        }
        const mergedEvents = [...prev.events];
        const seen = new Set(mergedEvents.map(e => e.seq));
        for (const evt of next.events) {
          if (!seen.has(evt.seq)) mergedEvents.push(evt);
        }
        lastSeqRef.current = mergedEvents[mergedEvents.length - 1]?.seq ?? lastSeqRef.current;
        return { ...next, events: mergedEvents };
      });
    } catch (err) {
      if (activeProjectIdRef.current !== id || detailRequestEpochRef.current !== epoch) {
        return;
      }
      setError(err instanceof Error ? err.message : '读取项目流程详情失败');
    }
  };

  useEffect(() => {
    void loadProjects();
  }, []);

  useEffect(() => {
    let cancelled = false;
    detailRequestEpochRef.current += 1;
    const epoch = detailRequestEpochRef.current;
    activeProjectIdRef.current = matchedProject?.id ?? null;

    setRawDetail(null);
    setSelectedFlowId('');
    setLeadRationale(null);
    setStatusBanner(null);
    setError(null);
    setRollbackPreview(null);
    setAddingNode(false);
    setNextIterOpen(false);
    setNextIterPrompt('');
    lastSeqRef.current = 0;

    if (!matchedProject) {
      return () => {
        cancelled = true;
      };
    }

    const projectId = matchedProject.id;
    void loadDetail(projectId, false, epoch);
    const timer = window.setInterval(() => {
      if (!cancelled) {
        void loadDetail(projectId, true, epoch);
      }
    }, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [matchedProject?.id, projectCwd]);

  useEffect(() => {
    if (!onSummaryChange) return;
    if (!detail) {
      onSummaryChange({ status: null, pendingGates: 0, actualCostUsd: 0, budgetLimitUsd: 0, runId: null });
      return;
    }
    const pendingGates = detail.gates.filter(g => g.status === 'pending').length;
    onSummaryChange({
      status: detail.latestRun?.status ?? null,
      pendingGates,
      actualCostUsd: detail.latestRun?.actualCostUsd ?? 0,
      budgetLimitUsd: detail.latestRun?.budgetLimitUsd ?? detail.project.budgetLimitUsd,
      runId: detail.latestRun?.id ?? null,
    });
  }, [detail, onSummaryChange]);

  const allFlows = useMemo(() => {
    if (!detail) return [];
    return detail.flows && detail.flows.length > 0 ? detail.flows : [detail.flow];
  }, [detail]);

  const activeFlow = useMemo(() => {
    if (!detail) return null;
    return allFlows.find(f => f.id === selectedFlowId) ?? detail.flow;
  }, [detail, allFlows, selectedFlowId]);

  const handleEnableFlowForCurrentProject = async () => {
    if (!projectCwd.trim()) {
      setError('当前会话未绑定有效目录');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const parsedBudget = Number(newBudget);
      const created = await studioApi.createDirectorProject({
        name: projectName.trim() || '当前项目',
        cwd: projectCwd.trim(),
        testCommand: newTestCmd.trim() || 'node --test',
        protectedTestPaths: newProtected.split(',').map(s => s.trim()).filter(Boolean),
        budgetLimitUsd: Number.isFinite(parsedBudget) && parsedBudget > 0 ? parsedBudget : selectedPreset.budget,
        nodeTitle: selectedPreset.nodeTitle,
        nodeSummary: selectedPreset.nodeSummary,
        acceptanceCriteria: selectedPreset.criteria,
      });
      await loadProjects();
      detailRequestEpochRef.current += 1;
      activeProjectIdRef.current = created.project.id;
      const initialGoal = wizardGoal.trim();
      if (initialGoal) {
        const planned = await studioApi.generateDirectorFlow(created.project.id, {
          prompt: initialGoal,
          mode: 'replace',
        });
        setRawDetail(planned.detail);
        setSelectedFlowId(planned.flowId);
        setLeadRationale(planned.rationale);
        setWizardGoal('');
        lastSeqRef.current = planned.detail.events[planned.detail.events.length - 1]?.seq ?? 0;
      } else {
        setRawDetail(created);
        lastSeqRef.current = created.events[created.events.length - 1]?.seq ?? 0;
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '开启流程指挥失败');
    } finally {
      setBusy(false);
    }
  };

  const handleAiGenerateFlow = async (mode: 'replace' | 'new_flow' | 'split_suite', overridePrompt?: string) => {
    const raw = overridePrompt ?? (mode === 'new_flow' ? newFlowPrompt || commandText : commandText);
    const promptText = raw.trim();
    if (!detail || !promptText) return;
    setBusy(true);
    setError(null);
    try {
      const res = await studioApi.generateDirectorFlow(detail.project.id, {
        prompt: promptText,
        mode,
        ...(mode === 'replace' && activeFlow ? { flowId: activeFlow.id } : {}),
      });
      setDetail(res.detail);
      setSelectedFlowId(res.flowId);
      setLeadRationale(res.rationale);
      if (!overridePrompt) {
        if (mode === 'new_flow') setNewFlowPrompt('');
        else setCommandText('');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '主 Agent 自动画流程图失败');
    } finally {
      setBusy(false);
    }
  };

  const handleStartRun = async () => {
    if (!detail || !activeFlow) return;
    const firstNode = activeFlow.nodes[0];
    const fallbackPrompt =
      latestSessionPrompt?.trim() ||
      `${activeFlow.title}：${firstNode?.plainSummary || firstNode?.title || detail.project.name}`;
    const promptToRun = commandText.trim() || fallbackPrompt;
    setBusy(true);
    setError(null);
    try {
      const updated = await studioApi.startDirectorRun(detail.project.id, {
        prompt: promptToRun,
        flowId: activeFlow.id,
      });
      if (commandText.trim()) setCommandText('');
      setDetail(updated);
      lastSeqRef.current = updated.events[updated.events.length - 1]?.seq ?? 0;
    } catch (err) {
      setError(err instanceof Error ? err.message : '启动自动推进失败');
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async () => {
    if (!detail?.latestRun) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await studioApi.stopDirectorRun(detail.latestRun.id);
      setDetail(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : '急停失败');
    } finally {
      setBusy(false);
    }
  };

  const handleResume = async () => {
    if (!detail?.latestRun) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await studioApi.resumeDirectorRun(detail.latestRun.id);
      setDetail(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : '恢复执行失败');
    } finally {
      setBusy(false);
    }
  };

  const handleMergeToMain = async () => {
    if (!detail?.latestRun) return;
    setBusy(true);
    setError(null);
    setStatusBanner(null);
    try {
      const updated = await studioApi.mergeAcceptedRunToMain(detail.latestRun.id);
      setDetail(updated);
      await loadProjects();
      setStatusBanner('已将验收通过的集成分支安全合入主分支，项目已标记为「已交付」。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '合入主分支失败');
    } finally {
      setBusy(false);
    }
  };

  const handleLifecycleChange = async (nextStatus: DirectorProjectLifecycle) => {
    if (!detail) return;
    setBusy(true);
    setError(null);
    setStatusBanner(null);
    try {
      const updated = await studioApi.setDirectorProjectLifecycle(detail.project.id, nextStatus);
      setDetail(updated);
      await loadProjects();
      setStatusBanner(`项目状态已更新为「${LIFECYCLE_LABELS[nextStatus]}」。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新项目生命周期状态失败');
    } finally {
      setBusy(false);
    }
  };

  const handleStartNextIteration = async () => {
    if (!detail || !nextIterPrompt.trim()) return;
    setBusy(true);
    setError(null);
    setStatusBanner(null);
    try {
      const res = await studioApi.startDirectorNextIteration(detail.project.id, nextIterPrompt.trim(), 'split_suite');
      setDetail(res.detail);
      setSelectedFlowId(res.flowId);
      setLeadRationale(res.rationale);
      setNextIterPrompt('');
      setNextIterOpen(false);
      await loadProjects();
      setStatusBanner(`已开启新一轮迭代并生成 ${String((res.createdFlowIds ?? [res.flowId]).length)} 条联动 Flow。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '开启下一轮迭代失败');
    } finally {
      setBusy(false);
    }
  };

  const handleDistillDelivery = async () => {
    if (!detail) return;
    setBusy(true);
    setError(null);
    setStatusBanner(null);
    try {
      const res = await studioApi.distillDirectorProject(detail.project.id, { enableL3: true });
      setDetail(res.detail);
      setStatusBanner(`已沉淀交付复盘文档「${res.asset.title}」（${res.asset.currentVersion}）到资源中心${res.l3Granted ? '，并已开启 L3 跨项目经验授权' : ''}。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '沉淀交付复盘失败');
    } finally {
      setBusy(false);
    }
  };

  const handleOnboardExisting = async () => {
    if (!projectCwd.trim()) {
      setError('当前会话未绑定有效目录');
      return;
    }
    setBusy(true);
    setError(null);
    setStatusBanner(null);
    try {
      const parsedBudget = Number(newBudget);
      const res = await studioApi.onboardExistingDirectorProject({
        name: projectName.trim() || '既有项目',
        cwd: projectCwd.trim(),
        goal: wizardGoal.trim() || undefined,
        budgetLimitUsd: Number.isFinite(parsedBudget) && parsedBudget > 0 ? parsedBudget : selectedPreset.budget,
      });
      await loadProjects();
      detailRequestEpochRef.current += 1;
      activeProjectIdRef.current = res.detail.project.id;
      setRawDetail(res.detail);
      setSelectedFlowId(res.createdFlowIds[0] ?? res.detail.flow.id);
      setWizardGoal('');
      lastSeqRef.current = res.detail.events[res.detail.events.length - 1]?.seq ?? 0;
      setStatusBanner(
        `已完成「${res.engine}」既有项目只读摸底，写入 ${String(res.memoriesCreated)} 条现状与工程记忆，生成 ${String(res.createdFlowIds.length)} 条 Flow。`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '接手已有项目失败');
    } finally {
      setBusy(false);
    }
  };

  const handlePolicyChange = async (policy: ApprovalPolicy) => {
    if (!detail) return;
    setError(null);
    try {
      const updatedProject = await studioApi.updateDirectorPolicy(detail.project.id, policy);
      setDetail(prev => (prev ? { ...prev, project: updatedProject } : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新审批策略失败');
    }
  };

  const handleDecideGate = async (gateId: string, decision: 'approved' | 'rejected') => {
    setBusy(true);
    setError(null);
    try {
      const updated = await studioApi.decideDirectorGate(gateId, decision, 'user');
      setDetail(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : '审批操作失败');
    } finally {
      setBusy(false);
    }
  };

  const applyFlowOperations = async (
    targetFlow: FlowGraph,
    opPrefix: string,
    operations: Parameters<typeof studioApi.patchDirectorFlow>[1]['operations'],
  ) => {
    setBusy(true);
    setError(null);
    try {
      const nextFlow = await studioApi.patchDirectorFlow(targetFlow.id, {
        baseVersion: targetFlow.version,
        opId: `${opPrefix}-${Date.now().toString(36)}`,
        actor: 'user',
        operations,
      });
      setDetail(prev =>
        prev
          ? {
              ...prev,
              flow: prev.flow.id === nextFlow.id ? nextFlow : prev.flow,
              flows: (prev.flows ?? [prev.flow]).map(f => (f.id === nextFlow.id ? nextFlow : f)),
            }
          : prev,
      );
      return nextFlow;
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新流程图失败');
      return null;
    } finally {
      setBusy(false);
    }
  };

  const pickDefaultAgentForFlow = (kind?: FlowKind): string => {
    const preferredByKind: Partial<Record<FlowKind, string[]>> = {
      blueprint: ['docs-architect', 'design-systems', 'project-lead-builtin'],
      research: ['researcher-builtin', 'research-intel'],
      frontend: ['dev-frontend-ui', 'dev-ui-design'],
      backend: ['dev-backend-arch', 'dev-desktop-node'],
      gameplay: ['dev-gameplay-ai', 'dev-godot', 'dev-unity', 'dev-web-2d'],
      art_audio: ['dev-tech-art-audio', 'dev-ui-design'],
      qa: ['qa-readonly', 'qa-test-security'],
      release: ['ops-release', 'dev-backend-arch'],
    };
    const candidates = (kind ? preferredByKind[kind] : undefined) ?? ['dev-backend-arch', 'dev-frontend-ui'];
    for (const id of candidates) {
      if (agents.some(a => a.id === id)) return id;
    }
    return agents.find(a => a.id !== 'agent-builder' && a.id !== 'dev-builtin')?.id ?? 'dev-builtin';
  };

  const handleAddNode = async () => {
    if (!detail || !activeFlow || !addNodeTitle.trim()) return;
    const newId = `node-${Date.now().toString(36)}`;
    const parents = addNodeParentIds.filter(id => activeFlow.nodes.some(n => n.id === id));
    const chosenAgentId = addNodeAgentId || pickDefaultAgentForFlow(activeFlow.kind);
    const chosenAgent = agents.find(a => a.id === chosenAgentId);
    const ops: Parameters<typeof studioApi.patchDirectorFlow>[1]['operations'] = [
      {
        op: 'add_node',
        node: {
          id: newId,
          title: addNodeTitle.trim(),
          plainSummary: addNodeSummary.trim() || `由「${chosenAgent?.name ?? chosenAgentId}」按岗位职责完成本节点目标`,
          inputs: parents.length > 0 ? parents.map(pid => activeFlow.nodes.find(n => n.id === pid)?.title ?? pid) : ['项目需求'],
          outputs: chosenAgent?.permissionCap.canWriteCode === false ? ['契约/方案或验收报告'] : ['代码改动与验收报告'],
          acceptanceCriteria: ['实现约定功能', '通过对应岗位验证标准'],
          budgetLimitUsd: detail.project.budgetLimitUsd,
          timeoutMs: 120_000,
          assignedAgentId: chosenAgentId,
          ...(chosenAgent && chosenAgent.skills.length > 0 ? { requiredSkills: chosenAgent.skills.slice(0, 3) } : {}),
        },
      },
      ...parents.map(pid => ({ op: 'add_edge' as const, from: pid, to: newId, label: '依赖推进' })),
    ];
    const next = await applyFlowOperations(activeFlow, `ui-add-${newId}`, ops);
    if (next) {
      setAddNodeTitle('');
      setAddNodeSummary('');
      setAddNodeAgentId('');
      setAddNodeParentIds([]);
      setAddingNode(false);
    }
  };

  const handleAddEdge = async (fromId: string, toId: string, label?: string) => {
    if (!activeFlow) return;
    await applyFlowOperations(activeFlow, `edge-${fromId}-${toId}`, [
      { op: 'add_edge', from: fromId, to: toId, ...(label ? { label } : {}) },
    ]);
  };

  const handleRemoveEdge = async (edgeId: string) => {
    if (!activeFlow) return;
    await applyFlowOperations(activeFlow, `rm-edge-${edgeId}`, [{ op: 'remove_edge', edgeId }]);
  };

  const handleUpdateNode = async (nodeId: string, patch: FlowNodeEditablePatch) => {
    if (!activeFlow) return;
    await applyFlowOperations(activeFlow, `upd-${nodeId}`, [{ op: 'update_node', nodeId, patch }]);
  };

  const handlePropagateStale = async (triggerNodeId: string) => {
    if (!detail || !activeFlow) return;
    setBusy(true);
    setError(null);
    try {
      const report = await studioApi.propagateDirectorStale(
        detail.project.id,
        activeFlow.id,
        triggerNodeId,
        '上游要求调整，标记受影响下游节点待重估',
      );
      await loadDetail(detail.project.id);
      setStatusBanner(
        report.affectedNodeIds.length > 0
          ? `已将 ${String(report.affectedNodeIds.length)} 个下游节点标为待重估（预估重做预算 $${report.estimatedReworkBudgetUsd.toFixed(2)}）。`
          : '下游暂无已完成节点受此改动影响。',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '下游影响评估失败');
    } finally {
      setBusy(false);
    }
  };

  const handleAddMemory = async () => {
    if (!detail || !memTitle.trim() || !memContent.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await studioApi.addDirectorMemory(detail.project.id, {
        section: memSection,
        title: memTitle.trim(),
        content: memContent.trim(),
      });
      setDetail(updated);
      setMemTitle('');
      setMemContent('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '写入共享记忆失败');
    } finally {
      setBusy(false);
    }
  };

  const handleDeactivateMemory = async (memoryId: string) => {
    if (!detail) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await studioApi.deactivateDirectorMemory(detail.project.id, memoryId);
      setDetail(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : '停用记忆失败');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleL3Grant = async () => {
    if (!detail) return;
    setBusy(true);
    setError(null);
    try {
      const nextGranted = !(detail.l3Grant?.granted ?? false);
      const updated = await studioApi.setDirectorL3Grant(
        detail.project.id,
        nextGranted,
        nextGranted ? '用户在流程指挥开启跨项目经验参考' : '用户在流程指挥收回跨项目权限',
      );
      setDetail(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新 L3 授权失败');
    } finally {
      setBusy(false);
    }
  };

  const handlePreviewRollback = async (checkpointId: string) => {
    setBusy(true);
    setError(null);
    setStatusBanner(null);
    try {
      const preview = await studioApi.previewCheckpointRollback(checkpointId);
      setRollbackPreview(preview);
      setActiveDrawer('snapshots');
    } catch (err) {
      setError(err instanceof Error ? err.message : '回滚预检失败');
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmRollback = async () => {
    if (!rollbackPreview) return;
    setBusy(true);
    setError(null);
    try {
      const res = await studioApi.rollbackCheckpoint(rollbackPreview.checkpointId);
      setDetail(res.detail);
      setRollbackPreview(null);
      setStatusBanner(
        res.safetyStashCreated
          ? `已回滚至 ${res.restoredCommit.slice(0, 8)}，原未提交改动已转存至 ${res.safetyRef}`
          : `已安全回滚至 ${res.restoredCommit.slice(0, 8)}`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '执行安全回滚失败');
    } finally {
      setBusy(false);
    }
  };

  const handleManualBackup = async () => {
    if (!detail) return;
    setBusy(true);
    setError(null);
    try {
      const info = await studioApi.createDirectorBackup();
      await loadDetail(detail.project.id);
      setStatusBanner(`已创建 SQLite 热备份：${info.fileName}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建热备份失败');
    } finally {
      setBusy(false);
    }
  };

  const latestRun = detail?.latestRun ?? null;
  const canStop = latestRun?.status === 'running' || latestRun?.status === 'merging_packaging';
  const canResume = latestRun?.status === 'interrupted' || latestRun?.status === 'needs_intervention';
  const pendingGates = detail ? detail.gates.filter(g => g.status === 'pending') : [];
  const latestEvent = detail && detail.events.length > 0 ? detail.events[detail.events.length - 1]! : null;
  const flowCurrent = activeFlow ?? detail?.flow ?? null;

  return (
    <div className={`director-shell${compact ? ' compact' : ''}`}>
      <main className="director-main">
        {error && (
          <div className="director-error">
            <span>{error}</span>
            <button type="button" className="director-btn-ghost" onClick={() => setError(null)}>关闭</button>
          </div>
        )}

        {statusBanner && (
          <div className="director-banner-ok">
            <span>{statusBanner}</span>
            <button type="button" className="flow-inspector-close" aria-label="关闭提示" onClick={() => setStatusBanner(null)}>×</button>
          </div>
        )}

        {loading && !detail ? (
          <div className="director-panel">正在读取「{projectName}」的流程状态…</div>
        ) : !detail || !flowCurrent ? (
          <div className="director-wizard-wrap">
            <div className="director-wizard-card">
              <div className="director-wizard-title-row">
                <h2>为「{projectName}」开启流程指挥</h2>
                <span className="mono">{projectCwd}</span>
              </div>

              <div className="director-pill-group" role="group" aria-label="项目类型">
                {STARTER_PRESETS.map(p => (
                  <button
                    key={p.id}
                    type="button"
                    className={`director-pill-btn${presetId === p.id ? ' active' : ''}`}
                    onClick={() => {
                      setPresetId(p.id);
                      setNewBudget(String(p.budget));
                    }}
                  >
                    {p.label}
                  </button>
                ))}
              </div>

              <div className="director-cmd-bar">
                <input
                  type="text"
                  placeholder="可选：输入要做的目标，开启时自动拆解流程图…"
                  value={wizardGoal}
                  disabled={busy}
                  onChange={e => setWizardGoal(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && !busy) {
                      e.preventDefault();
                      void handleEnableFlowForCurrentProject();
                    }
                  }}
                />
                {latestSessionPrompt && (
                  <button
                    type="button"
                    className="director-btn-ghost"
                    disabled={busy}
                    onClick={() => setWizardGoal(latestSessionPrompt)}
                  >
                    填入左侧需求
                  </button>
                )}
              </div>

              <details className="director-advanced">
                <summary>高级选项（测试命令、受保护路径、预算上限）</summary>
                <div className="director-advanced-grid">
                  <div className="director-field">
                    <label>自动测试命令</label>
                    <input type="text" value={newTestCmd} onChange={e => setNewTestCmd(e.target.value)} />
                  </div>
                  <div className="director-field">
                    <label>受保护测试路径（逗号分隔）</label>
                    <input type="text" placeholder="如：test/core.test.ts" value={newProtected} onChange={e => setNewProtected(e.target.value)} />
                  </div>
                  <div className="director-field">
                    <label>预算上限（USD）</label>
                    <input type="number" step="0.5" min="0.1" value={newBudget} onChange={e => setNewBudget(e.target.value)} />
                  </div>
                </div>
              </details>

              <div className="director-wizard-footer">
                <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                  {wizardGoal.trim() ? '将自动由主 Agent 拆解 DAG 流程图' : `初始起点：${selectedPreset.nodeTitle}`}
                </span>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="director-btn-ghost"
                    disabled={busy}
                    title="对已完成的本地老项目做只读结构摸底，写入现状记忆并拆出二期迭代 Flow"
                    onClick={() => void handleOnboardExisting()}
                  >
                    接手已有项目（只读摸底）
                  </button>
                  <button
                    type="button"
                    className="director-btn-primary"
                    disabled={busy}
                    onClick={() => void handleEnableFlowForCurrentProject()}
                  >
                    开启并生成流程图
                  </button>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <>
            {/* 第 1 层：单行精简操作栏 */}
            <div className="director-slim-bar">
              <div className="director-slim-left">
                <span className={`flow-kind-pill ${flowCurrent.kind ?? 'execution'}`}>
                  {FLOW_KIND_LABELS[flowCurrent.kind ?? 'execution']}
                </span>
                {allFlows.length > 1 ? (
                  <select
                    className="director-flow-select"
                    value={flowCurrent.id}
                    aria-label="切换流程图"
                    onChange={e => setSelectedFlowId(e.target.value)}
                  >
                    {allFlows.map(fl => (
                      <option key={fl.id} value={fl.id}>
                        [{FLOW_KIND_LABELS[fl.kind ?? 'execution']}] {fl.title} · {fl.nodes.length} 步
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="director-flow-pill">
                    {flowCurrent.title} · {flowCurrent.nodes.length} 步
                  </span>
                )}

                {detail.project.lifecycleStatus && detail.project.lifecycleStatus !== 'active' && (
                  <span className={`director-lifecycle-badge ${detail.project.lifecycleStatus}`}>
                    {LIFECYCLE_LABELS[detail.project.lifecycleStatus]}
                  </span>
                )}

                {detail.deliveryOverview && detail.deliveryOverview.totalFlows > 1 && (
                  <span
                    className="director-progress-chip"
                    title={`已完成 ${String(detail.deliveryOverview.completedFlows)} / ${String(detail.deliveryOverview.totalFlows)} 条专业 Flow`}
                  >
                    总进度 {detail.deliveryOverview.completedFlows}/{detail.deliveryOverview.totalFlows} Flow · {detail.deliveryOverview.completedNodes}/{detail.deliveryOverview.totalNodes} 步
                  </span>
                )}

                <span className={`director-badge ${latestRun?.status ?? 'pending'}`}>
                  {latestRun ? (STATUS_LABELS[latestRun.status] ?? latestRun.status) : '就绪'}
                </span>
              </div>

              <div className="director-slim-right">
                <span
                  className="director-cost-chip"
                  title={`已花 $${(latestRun?.actualCostUsd ?? 0).toFixed(3)} · 预占 $${(latestRun?.reservedBudgetUsd ?? 0).toFixed(3)} · 上限 $${(latestRun?.budgetLimitUsd ?? detail.project.budgetLimitUsd).toFixed(2)}`}
                >
                  ${(latestRun?.actualCostUsd ?? 0).toFixed(2)} / ${(latestRun?.budgetLimitUsd ?? detail.project.budgetLimitUsd).toFixed(2)}
                </span>

                {detail.project.lifecycleStatus === 'archived' ? (
                  <button
                    type="button"
                    className="director-btn-primary"
                    disabled={busy}
                    onClick={() => void handleLifecycleChange('active')}
                  >
                    恢复项目
                  </button>
                ) : canStop ? (
                  <button type="button" className="director-btn-stop" disabled={busy} onClick={() => void handleStop()}>
                    ■ 急停
                  </button>
                ) : canResume ? (
                  <button type="button" className="director-btn-primary" disabled={busy} onClick={() => void handleResume()}>
                    继续执行
                  </button>
                ) : latestRun?.status === 'accepted' ? (
                  <button type="button" className="director-btn-success" disabled={busy} onClick={() => void handleMergeToMain()}>
                    合入主分支
                  </button>
                ) : latestRun?.status === 'merged' || detail.project.lifecycleStatus === 'delivered' ? (
                  <button
                    type="button"
                    className="director-btn-primary"
                    disabled={busy}
                    onClick={() => setNextIterOpen(v => !v)}
                  >
                    开启二期迭代
                  </button>
                ) : (
                  <button type="button" className="director-btn-primary" disabled={busy} onClick={() => void handleStartRun()}>
                    开始执行
                  </button>
                )}
              </div>
            </div>

            {/* 第 2 层：统一指令条 + 待审批闸门 + 核心流程图 */}
            <div className="director-cmd-bar">
              <input
                type="text"
                placeholder="说说要做什么，或怎么调整流程图…"
                value={commandText}
                disabled={busy}
                onChange={e => setCommandText(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && commandText.trim() && !busy) {
                    e.preventDefault();
                    void handleAiGenerateFlow('replace');
                  }
                }}
              />
              <button
                type="button"
                className="director-btn-primary"
                disabled={busy || !commandText.trim()}
                onClick={() => void handleAiGenerateFlow('replace')}
              >
                自动画图 / 改图
              </button>
              <button
                type="button"
                className="director-btn-ghost"
                disabled={busy || !commandText.trim()}
                title="按架构/玩法/前后端/视听/验收领域自动拆分成多条联动子 Flow"
                onClick={() => void handleAiGenerateFlow('split_suite')}
              >
                拆成多条专业 Flow
              </button>
              {latestSessionPrompt && (
                <>
                  <button
                    type="button"
                    className="director-btn-ghost"
                    disabled={busy}
                    onClick={() => void handleAiGenerateFlow('replace', latestSessionPrompt)}
                  >
                    用左侧需求
                  </button>
                  <button
                    type="button"
                    className="director-btn-ghost"
                    disabled={busy}
                    onClick={() => void handleAiGenerateFlow('split_suite', latestSessionPrompt)}
                  >
                    按左侧拆多 Flow
                  </button>
                </>
              )}
            </div>

            {leadRationale && (
              <div className="flow-rationale-banner">
                <div>
                  <span>主 Agent 说明：</span>
                  {leadRationale}
                </div>
                <button
                  type="button"
                  className="flow-inspector-close"
                  aria-label="关闭拆图说明"
                  onClick={() => setLeadRationale(null)}
                >
                  ×
                </button>
              </div>
            )}

            {(detail.project.lifecycleStatus === 'delivered' ||
              detail.project.lifecycleStatus === 'archived' ||
              latestRun?.status === 'merged' ||
              detail.deliveryOverview?.allFlowsCompleted ||
              nextIterOpen) && (
              <div className="director-delivery-card">
                <div className="director-delivery-head">
                  <div>
                    <strong>
                      {detail.project.lifecycleStatus === 'archived'
                        ? '项目已归档'
                        : detail.project.lifecycleStatus === 'delivered' || latestRun?.status === 'merged'
                          ? '本轮项目已合入交付'
                          : '全部子 Flow 节点已完成'}
                    </strong>
                    {detail.project.deliverySummary && (
                      <span className="director-delivery-sub">{detail.project.deliverySummary}</span>
                    )}
                  </div>
                  <div className="director-delivery-actions">
                    <button
                      type="button"
                      className="director-btn-primary"
                      disabled={busy}
                      onClick={() => setNextIterOpen(v => !v)}
                    >
                      开启下一轮迭代
                    </button>
                    <button
                      type="button"
                      className="director-btn-ghost"
                      disabled={busy}
                      onClick={() => void handleDistillDelivery()}
                    >
                      沉淀复盘到资源中心
                    </button>
                    {detail.project.lifecycleStatus === 'archived' ? (
                      <button
                        type="button"
                        className="director-btn-ghost"
                        disabled={busy}
                        onClick={() => void handleLifecycleChange('active')}
                      >
                        恢复为进行中
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="director-btn-ghost"
                        disabled={busy}
                        onClick={() => void handleLifecycleChange('archived')}
                      >
                        归档项目
                      </button>
                    )}
                  </div>
                </div>

                {detail.deliveryOverview && (
                  <div className="director-delivery-metrics">
                    <span>
                      Flow 完成：{detail.deliveryOverview.completedFlows} / {detail.deliveryOverview.totalFlows}
                    </span>
                    <span>
                      节点完成：{detail.deliveryOverview.completedNodes} / {detail.deliveryOverview.totalNodes}
                    </span>
                    <span>累计花费：${detail.deliveryOverview.totalSpentUsd.toFixed(2)}</span>
                    <span>已合入交付次数：{detail.deliveryOverview.mergedRuns}</span>
                    {(detail.project.mergedCommitSha || detail.deliveryOverview.latestCheckpointRef) && (
                      <span className="mono">
                        基线：{detail.project.mergedCommitSha ? detail.project.mergedCommitSha.slice(0, 8) : detail.deliveryOverview.latestCheckpointRef}
                      </span>
                    )}
                  </div>
                )}

                {nextIterOpen && (
                  <div className="director-mem-row" style={{ marginTop: 4 }}>
                    <input
                      type="text"
                      placeholder="输入二期迭代或维护优化目标（主 Agent 将自动按领域拆出多条新 Flow）…"
                      value={nextIterPrompt}
                      disabled={busy}
                      onChange={e => setNextIterPrompt(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter' && nextIterPrompt.trim() && !busy) {
                          e.preventDefault();
                          void handleStartNextIteration();
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="director-btn-primary"
                      disabled={busy || !nextIterPrompt.trim()}
                      onClick={() => void handleStartNextIteration()}
                    >
                      按专业拆二期 Flow
                    </button>
                  </div>
                )}
              </div>
            )}

            {pendingGates.length > 0 && (
              <div className="director-gates-stack">
                {pendingGates.map(gate => {
                  const diffText = gate.kind === 'test_change' ? parseTestDiff(gate.payloadJson) : null;
                  return (
                    <div key={gate.id} className={`director-gate-card ${gate.kind}`} title={`内容哈希：${gate.payloadSha256}`}>
                      <div className="director-gate-top">
                        <strong>{gate.title}</strong>
                        <div className="director-gate-actions">
                          <button
                            type="button"
                            className="director-btn-success"
                            disabled={busy}
                            onClick={() => void handleDecideGate(gate.id, 'approved')}
                          >
                            同意放行
                          </button>
                          <button
                            type="button"
                            className="director-btn-ghost"
                            disabled={busy}
                            onClick={() => void handleDecideGate(gate.id, 'rejected')}
                          >
                            退回修改
                          </button>
                        </div>
                      </div>
                      <p style={{ whiteSpace: 'pre-wrap', fontSize: 12 }}>{gate.plainSummary}</p>
                      {diffText && (
                        <details>
                          <summary style={{ cursor: 'pointer', fontSize: 12 }}>查看受保护测试改动 Diff</summary>
                          <pre className="director-gate-diff">{diffText}</pre>
                        </details>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            <section className="director-panel director-flow-panel">
              {(() => {
                const upstreamFlows = allFlows.filter(f => (flowCurrent.upstreamFlowIds ?? []).includes(f.id));
                const downstreamFlows = allFlows.filter(f => (f.upstreamFlowIds ?? []).includes(flowCurrent.id));
                if (allFlows.length <= 1 && !flowCurrent.summary) return null;
                return (
                  <div className="flow-chain-bar">
                    {(upstreamFlows.length > 0 || downstreamFlows.length > 0) && (
                      <div className="flow-chain-row">
                        <span className="flow-chain-label">跨 Flow 协作链</span>
                        {upstreamFlows.length > 0 && (
                          <>
                            <div className="flow-chain-group">
                              {upstreamFlows.map(uf => (
                                <button
                                  key={uf.id}
                                  type="button"
                                  className="flow-chain-chip"
                                  onClick={() => setSelectedFlowId(uf.id)}
                                  title={uf.summary || uf.title}
                                >
                                  <span className={`flow-kind-pill mini ${uf.kind ?? 'execution'}`}>
                                    {FLOW_KIND_LABELS[uf.kind ?? 'execution']}
                                  </span>
                                  {uf.title}
                                </button>
                              ))}
                            </div>
                            <span className="flow-chain-arrow">→</span>
                          </>
                        )}
                        <span className="flow-chain-current">
                          <span className={`flow-kind-pill mini ${flowCurrent.kind ?? 'execution'}`}>
                            {FLOW_KIND_LABELS[flowCurrent.kind ?? 'execution']}
                          </span>
                          {flowCurrent.title}
                        </span>
                        {downstreamFlows.length > 0 && (
                          <>
                            <span className="flow-chain-arrow">→</span>
                            <div className="flow-chain-group">
                              {downstreamFlows.map(df => (
                                <button
                                  key={df.id}
                                  type="button"
                                  className="flow-chain-chip"
                                  onClick={() => setSelectedFlowId(df.id)}
                                  title={df.summary || df.title}
                                >
                                  <span className={`flow-kind-pill mini ${df.kind ?? 'execution'}`}>
                                    {FLOW_KIND_LABELS[df.kind ?? 'execution']}
                                  </span>
                                  {df.title}
                                </button>
                              ))}
                            </div>
                          </>
                        )}
                      </div>
                    )}
                    {flowCurrent.summary && <div className="flow-chain-summary">{flowCurrent.summary}</div>}
                  </div>
                );
              })()}
              {addingNode && (
                <div className="director-add-node-box">
                  <div className="director-mem-row">
                    <input
                      type="text"
                      placeholder="新节点名称（如：补充边界单测）"
                      value={addNodeTitle}
                      onChange={e => setAddNodeTitle(e.target.value)}
                    />
                    <input
                      type="text"
                      placeholder="一句话目标说明（可选）"
                      value={addNodeSummary}
                      onChange={e => setAddNodeSummary(e.target.value)}
                    />
                    <select
                      aria-label="指派专业 Agent 岗位"
                      value={addNodeAgentId || pickDefaultAgentForFlow(flowCurrent.kind)}
                      onChange={e => setAddNodeAgentId(e.target.value)}
                    >
                      {[
                        ...agents.filter(a => a.id !== 'agent-builder' && a.id !== 'dev-builtin'),
                        ...agents.filter(a => a.id === 'dev-builtin'),
                      ].map(a => (
                        <option key={a.id} value={a.id}>
                          {a.name}（{a.permissionCap.canWriteCode ? '工程轨' : a.category === 'qa' ? '只读验收' : '只读规划'}）
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="flow-parent-picker">
                    <span>前置依赖（不选则并行起步）：</span>
                    {flowCurrent.nodes.map(candidate => {
                      const checked = addNodeParentIds.includes(candidate.id);
                      return (
                        <label key={candidate.id} className={`flow-parent-chip${checked ? ' checked' : ''}`}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={e => {
                              setAddNodeParentIds(prev =>
                                e.target.checked ? [...prev, candidate.id] : prev.filter(id => id !== candidate.id),
                              );
                            }}
                          />
                          {candidate.title}
                        </label>
                      );
                    })}
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                    <button type="button" className="director-btn-ghost" onClick={() => setAddingNode(false)}>取消</button>
                    <button
                      type="button"
                      className="director-btn-primary"
                      disabled={busy || !addNodeTitle.trim()}
                      onClick={() => void handleAddNode()}
                    >
                      写入流程图
                    </button>
                  </div>
                </div>
              )}

              <FlowCanvas
                flow={flowCurrent}
                agents={agents}
                statusLabels={STATUS_LABELS}
                busy={busy}
                onAddEdge={handleAddEdge}
                onRemoveEdge={handleRemoveEdge}
                onUpdateNode={handleUpdateNode}
                onAddBranchFrom={parentIds => {
                  setAddNodeParentIds(parentIds);
                  setAddingNode(true);
                }}
                onPropagateStale={handlePropagateStale}
              />
            </section>

            {/* 第 3 层：底部默认折叠运维抽屉 */}
            <section className="director-drawer-shell">
              <div className="director-drawer-bar">
                <div className="director-drawer-tabs" role="tablist" aria-label="运维与记录抽屉">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeDrawer === 'logs'}
                    className={`director-drawer-tab${activeDrawer === 'logs' ? ' active' : ''}`}
                    onClick={() => setActiveDrawer(d => (d === 'logs' ? null : 'logs'))}
                  >
                    进展日志 ({detail.events.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeDrawer === 'snapshots'}
                    className={`director-drawer-tab${activeDrawer === 'snapshots' ? ' active' : ''}`}
                    onClick={() => setActiveDrawer(d => (d === 'snapshots' ? null : 'snapshots'))}
                  >
                    快照与回滚 ({(detail.checkpoints ?? []).length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeDrawer === 'settings'}
                    className={`director-drawer-tab${activeDrawer === 'settings' ? ' active' : ''}`}
                    onClick={() => setActiveDrawer(d => (d === 'settings' ? null : 'settings'))}
                  >
                    设置与记忆 ({(detail.memories ?? []).length})
                  </button>
                </div>

                {latestEvent && (
                  <span className="director-drawer-ticker" title={`${latestEvent.headline}：${latestEvent.plainDetail}`}>
                    最新：{latestEvent.headline}
                  </span>
                )}
              </div>

              {activeDrawer === 'logs' && (
                <div className="director-drawer-body">
                  {detail.attempts.length > 0 && (
                    <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                      尝试轨迹：{detail.attempts.map(a => `#${String(a.attemptIndex)} ${STATUS_LABELS[a.status] ?? a.status}`).join(' → ')}
                    </div>
                  )}
                  <div className="director-feed-list">
                    {detail.events.length === 0 ? (
                      <div className="director-empty-hint">暂无执行动作日志。</div>
                    ) : (
                      detail.events.slice().reverse().map(evt => (
                        <div key={evt.eventId} className="director-feed-item">
                          <span className="director-feed-seq">#{evt.seq}</span>
                          <div>
                            <strong>{evt.headline}</strong>
                            <div style={{ color: 'var(--muted)', fontSize: 12, marginTop: 2 }}>{evt.plainDetail}</div>
                          </div>
                          <span className="director-feed-time">
                            {new Date(evt.createdAt).toLocaleTimeString('zh-CN', { hour12: false })}
                          </span>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}

              {activeDrawer === 'snapshots' && (
                <div className="director-drawer-body">
                  <div className="director-panel-head">
                    <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                      {detail.checkpoints[0]
                        ? `最新快照：${detail.checkpoints[0].gitRef} (${detail.checkpoints[0].commitSha.slice(0, 8)})`
                        : '跑通一次自动验收打包后，这里会出现可回滚快照。'}
                    </span>
                    <button
                      type="button"
                      className="director-btn-ghost"
                      disabled={busy}
                      onClick={() => void handleManualBackup()}
                    >
                      热备份 ({(detail.backups ?? []).length})
                    </button>
                  </div>

                  {latestRun && (
                    <div className="director-merge-row">
                      <span>
                        {latestRun.status === 'accepted'
                          ? '本轮已完成最终验收（accepted），允许合入主分支。'
                          : `当前状态为「${STATUS_LABELS[latestRun.status] ?? latestRun.status}」，仅最终验收通过后才可合入主分支。`}
                      </span>
                      <button
                        type="button"
                        className="director-btn-success"
                        disabled={busy || latestRun.status !== 'accepted'}
                        onClick={() => void handleMergeToMain()}
                      >
                        安全合入主分支
                      </button>
                    </div>
                  )}

                  {(detail.checkpoints ?? []).length > 0 && (
                    <div className="director-cp-list">
                      {(detail.checkpoints ?? []).slice(0, 5).map(cp => (
                        <div key={cp.id} className="director-cp-item">
                          <div>
                            <strong>{cp.label}</strong>
                            <div style={{ fontSize: 11, color: 'var(--muted)' }}>
                              {cp.gitRef} · {cp.commitSha.slice(0, 8)}
                            </div>
                          </div>
                          <button
                            type="button"
                            className="director-btn-ghost"
                            disabled={busy}
                            onClick={() => void handlePreviewRollback(cp.id)}
                          >
                            预检并回滚
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  {rollbackPreview && (
                    <div className="director-rollback-preview">
                      <strong>回滚预检：{rollbackPreview.gitRef}</strong>
                      <p>
                        {rollbackPreview.isDirty
                          ? `检测到 ${String(rollbackPreview.dirtyFiles.length)} 个未提交改动（${rollbackPreview.dirtyFiles.slice(0, 4).join(', ')}），回滚前会自动转存至持久化引用 refs/jws/safety/*，不会丢失。`
                          : `工作区干净，将恢复至 ${rollbackPreview.gitCommit.slice(0, 8)}（涉及 ${String(rollbackPreview.changedFilesFromHead.length)} 个差异文件）。`}
                      </p>
                      <div className="director-gate-actions">
                        <button type="button" className="director-btn-primary" disabled={busy} onClick={() => void handleConfirmRollback()}>
                          确认安全回滚
                        </button>
                        <button type="button" className="director-btn-ghost" disabled={busy} onClick={() => setRollbackPreview(null)}>
                          取消
                        </button>
                      </div>
                    </div>
                  )}

                  {(detail.resourceCopies ?? []).length > 0 && (
                    <div className="director-checkpoint-bar" style={{ flexWrap: 'wrap' }}>
                      <span>已领用资源：</span>
                      {(detail.resourceCopies ?? []).slice(0, 6).map(copy => (
                        <span key={copy.id} className="director-mem-tag" title={`${copy.localPath}\nSHA256: ${copy.sourceSha256}`}>
                          {copy.sourceName} {copy.sourceVersion} ({copy.license})
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {activeDrawer === 'settings' && (
                <div className="director-drawer-body">
                  <div className="director-panel-head" style={{ flexWrap: 'wrap' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <span style={{ fontSize: 12, fontWeight: 600 }}>审批模式</span>
                      <div className="director-segmented" role="group" aria-label="审批模式">
                        {POLICY_OPTIONS.map(opt => (
                          <button
                            key={opt.value}
                            type="button"
                            title={opt.tip}
                            className={`director-seg-btn${detail.project.approvalPolicy === opt.value ? ' active' : ''}`}
                            onClick={() => void handlePolicyChange(opt.value)}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <button
                      type="button"
                      className={(detail.l3Grant?.granted ?? false) ? 'director-btn-success' : 'director-btn-ghost'}
                      disabled={busy}
                      onClick={() => void handleToggleL3Grant()}
                    >
                      {(detail.l3Grant?.granted ?? false) ? 'L3 跨项目经验：已授权' : 'L3 跨项目经验：已隔离'}
                    </button>
                  </div>

                  <div className="director-mem-row">
                    <input
                      type="text"
                      placeholder="按需求另存为新 Flow（不覆盖当前流程图）…"
                      value={newFlowPrompt}
                      disabled={busy}
                      onChange={e => setNewFlowPrompt(e.target.value)}
                    />
                    <button
                      type="button"
                      className="director-btn-ghost"
                      disabled={busy || !(newFlowPrompt.trim() || commandText.trim())}
                      onClick={() => void handleAiGenerateFlow('new_flow')}
                    >
                      另存为新 Flow
                    </button>
                  </div>

                  {models.length > 0 && (
                    <div className="director-model-strip">
                      {models.map(m => (
                        <span key={m.id} className={`director-model-chip ${m.available ? 'ok' : 'off'}`} title={m.reason}>
                          {m.id} · {Math.round(m.contextWindow / 1000)}k
                        </span>
                      ))}
                    </div>
                  )}

                  <div className="director-mem-list">
                    {(detail.memories ?? []).length === 0 ? (
                      <div className="director-empty-hint">暂无激活中的 L1 共享记忆，可下方写入项目约定或已确认需求。</div>
                    ) : (
                      (detail.memories ?? []).map(m => (
                        <div key={m.id} className="director-mem-item">
                          <div>
                            <strong>{m.title}</strong>
                            <span className="director-mem-tag">{m.section}</span>
                            <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>{m.content}</div>
                          </div>
                          <button
                            type="button"
                            className="director-btn-ghost"
                            disabled={busy}
                            onClick={() => void handleDeactivateMemory(m.id)}
                          >
                            停用
                          </button>
                        </div>
                      ))
                    )}
                  </div>

                  <div className="director-mem-form">
                    <div className="director-mem-row">
                      <select
                        value={memSection}
                        onChange={e => setMemSection(e.target.value as ProjectMemorySection)}
                      >
                        <option value="confirmed_requirements">已确认需求</option>
                        <option value="key_decisions">关键技术决策</option>
                        <option value="conventions">项目规范与约定</option>
                        <option value="known_issues">已知问题</option>
                        <option value="current_status">当前进展</option>
                      </select>
                      <input
                        placeholder="记忆标题（如：API 鉴权规范）"
                        value={memTitle}
                        onChange={e => setMemTitle(e.target.value)}
                      />
                    </div>
                    <div className="director-mem-row">
                      <input
                        placeholder="记忆内容（将注入后续开发与验收上下文）"
                        value={memContent}
                        onChange={e => setMemContent(e.target.value)}
                      />
                      <button
                        type="button"
                        className="director-btn-primary"
                        disabled={busy || !memTitle.trim() || !memContent.trim()}
                        onClick={() => void handleAddMemory()}
                      >
                        写入 L1 记忆
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </section>
          </>
        )}
      </main>
    </div>
  );
}
